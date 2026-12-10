import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { one, query } from './db.js';
import { ffmpegBin, MEDIA_ROOT, probeDuration } from './media.js';

const run = promisify(execFile);

export const REHEARSAL_ROOT = path.join(MEDIA_ROOT, 'rehearsal');
/** 相对 MEDIA_ROOT 的落盘路径 -> /media/<rel> 直接可访问 */
const absFromRel = (rel: string) => path.join(MEDIA_ROOT, rel);

/** 六行对白：三段对手提示（行 0/2/4）+ 三段演员回应（行 1/3/5）。 */
export interface RehearsalLine {
  no: number;
  speaker: 'partner' | 'actor';
  text: string;
}

export interface RehearsalCue {
  no: 1 | 2 | 3;
  lineNo: number;
  durationMs: number;
  freq: number;
}

export interface RehearsalScriptDef {
  title: string;
  lines: RehearsalLine[];
  cues: RehearsalCue[];
}

/** 对戏台本（与角色+版次绑定）：提示音轨时长固定 2s / 4s / 3s。 */
export function buildScriptDef(roleName: string, version: number): RehearsalScriptDef {
  return {
    title: `《客栈夜话》对戏台本 · ${roleName} · v${version}`,
    lines: [
      { no: 1, speaker: 'partner', text: '兄台留步，借问前方可是黑石渡？' },
      { no: 2, speaker: 'actor', text: '正是。渡头三里，过了枫树林便到。' },
      { no: 3, speaker: 'partner', text: '听闻渡口今夜有官身查夜，可有此事？' },
      { no: 4, speaker: 'actor', text: '风声而已；真要查，我这柄剑先不答应。' },
      { no: 5, speaker: 'partner', text: '好胆色。可愿同行，彼此有个照应？' },
      { no: 6, speaker: 'actor', text: '同行便可，但路怎么走，听我的。' },
    ],
    cues: [
      { no: 1, lineNo: 0, durationMs: 2000, freq: 440 },
      { no: 2, lineNo: 2, durationMs: 4000, freq: 520 },
      { no: 3, lineNo: 4, durationMs: 3000, freq: 600 },
    ],
  };
}

export const CUE_NOMINAL_MS: Record<number, number> = { 1: 2000, 2: 4000, 3: 3000 };

/**
 * 合成提示音轨：PCM s16le / 48kHz / 单声道 WAV，采样点数精确，
 * 首尾 20ms 淡入淡出避免爆音；实际可听尾点即标称时长。
 * 同一角色同一版的提示音轨只生成一次，不可变。
 */
export async function ensureCueClip(scriptId: string, cue: RehearsalCue): Promise<string> {
  const dir = path.join(REHEARSAL_ROOT, 'cues', scriptId);
  fs.mkdirSync(dir, { recursive: true });
  const rel = `rehearsal/cues/${scriptId}/cue-${cue.no}.wav`;
  const abs = absFromRel(rel);
  if (fs.existsSync(abs)) return rel;

  const dur = cue.durationMs / 1000;
  const fadeStart = Math.max(0, dur - 0.02);
  await run(ffmpegBin(), [
    '-y', '-loglevel', 'error',
    '-f', 'lavfi', '-i', `sine=frequency=${cue.freq}:duration=${dur}:sample_rate=48000`,
    '-af', `afade=t=in:st=0:d=0.02,afade=t=out:st=${fadeStart.toFixed(3)}:d=0.02`,
    '-ac', '1', '-c:a', 'pcm_s16le', abs,
  ], { maxBuffer: 1024 * 1024 });
  return rel;
}

/** astats 测量：时长(ms) 与整体 RMS 电平(dBFS)。输入任意浏览器录音容器，统一转 WAV 后测。 */
export async function measureAudio(file: string): Promise<{ durationMs: number; rmsDb: number | null }> {
  const durationSec = await probeDuration(file);
  let rmsDb: number | null = null;
  try {
    const { stderr } = await run(ffmpegBin(), [
      '-hide_banner', '-i', file, '-af', 'astats=metadata=1:reset=0', '-f', 'null', '-',
    ], { maxBuffer: 4 * 1024 * 1024 }).catch((e) => e as { stderr: string });
    const matches = String(stderr).match(/RMS level dB:\s*(-?inf|-?\d+(?:\.\d+)?)/g) ?? [];
    if (matches.length) {
      const last = matches[matches.length - 1].split(':')[1].trim();
      rmsDb = last === '-inf' ? null : Number(last);
    }
  } catch {
    /* astats 不可用时仅缺省音量 */
  }
  return { durationMs: Math.round(durationSec * 1000), rmsDb };
}

/** 浏览器录音（webm/ogg/mp4 等）统一转 48kHz 单声道 PCM WAV，返回落盘相对路径。 */
export async function normalizeResponseClip(
  sessionId: string,
  cueNo: number,
  attempt: number,
  srcFile: string,
): Promise<{ relPath: string; absPath: string }> {
  const dir = path.join(REHEARSAL_ROOT, 'takes', sessionId);
  fs.mkdirSync(dir, { recursive: true });
  const rel = `rehearsal/takes/${sessionId}/cue${cueNo}-a${attempt}.wav`;
  const abs = absFromRel(rel);
  await run(ffmpegBin(), [
    '-y', '-loglevel', 'error', '-i', srcFile,
    '-vn', '-ac', '1', '-ar', '48000', '-c:a', 'pcm_s16le', abs,
  ], { maxBuffer: 4 * 1024 * 1024 });
  return { relPath: rel, absPath: abs };
}

// ---------- 数据访问 ----------

export interface ScriptRow {
  id: string;
  role_key: string;
  version: number;
  title: string;
  lines: RehearsalLine[];
  cues: (RehearsalCue & { clipPath: string; measuredMs: number; rmsDb: number | null })[];
}

export async function listScripts(): Promise<ScriptRow[]> {
  return query<ScriptRow>('SELECT * FROM rehearsal_scripts ORDER BY role_key, version');
}

export async function getScript(id: string): Promise<ScriptRow | null> {
  return one<ScriptRow>('SELECT * FROM rehearsal_scripts WHERE id = $1', [id]);
}

/** 幂等播种：每个角色 v1 一份对戏台本，提示音轨缺失即合成。 */
export async function ensureRehearsalScripts(
  roles: { key: string; name: string; version?: number }[],
) {
  for (const role of roles) {
    const version = role.version ?? 1;
    const id = `rs-${role.key}-v${version}`;
    const def = buildScriptDef(role.name, version);
    const existing = await getScript(id);
    if (existing) continue;
    const cues: ScriptRow['cues'] = [];
    for (const cue of def.cues) {
      const clipPath = await ensureCueClip(id, cue);
      const abs = absFromRel(clipPath);
      const { durationMs, rmsDb } = await measureAudio(abs);
      cues.push({ ...cue, clipPath, measuredMs: durationMs, rmsDb });
    }
    await query(
      `INSERT INTO rehearsal_scripts(id, role_key, version, title, lines, cues)
       VALUES($1,$2,$3,$4,$5,$6)
       ON CONFLICT (role_key, version) DO NOTHING`,
      [id, role.key, version, def.title, JSON.stringify(def.lines), JSON.stringify(cues)],
    );
    console.log(`[rehearsal] 对戏台本已就绪: ${id}（提示 2s/4s/3s）`);
  }
}

export function takeJson(t: any) {
  return {
    id: t.id,
    cueNo: t.cue_no,
    attempt: t.attempt,
    cueClipUrl: `/media/${t.cue_clip_path}`,
    responseClipUrl: `/media/${t.response_clip_path}`,
    cueDurationMs: t.cue_duration_ms,
    responseDurationMs: t.response_duration_ms,
    cueRmsDb: t.cue_rms_db,
    responseRmsDb: t.response_rms_db,
    tailDeltaMs: t.tail_delta_ms,
    confirmDelayMs: t.confirm_delay_ms,
    feedbackMs: t.feedback_ms,
    recordedAt: t.recorded_at,
  };
}

export async function sessionJson(s: any, viewerRole: 'actor' | 'judge') {
  const script = await getScript(s.script_id);
  const takes = await query('SELECT * FROM rehearsal_takes WHERE session_id = $1 ORDER BY cue_no, attempt', [s.id]);
  const adopted: Record<number, any> = {};
  for (const t of takes) {
    // 每段采用最新一次（首录或重录）；一三段不允许重录，天然只有 attempt=1
    adopted[t.cue_no] = t;
  }
  return {
    id: s.id,
    status: s.status,
    cueCount: s.cue_count,
    timeline: s.timeline,
    createdAt: s.created_at,
    updatedAt: s.updated_at,
    script: script && {
      id: script.id,
      roleKey: script.role_key,
      version: script.version,
      title: script.title,
      lines: script.lines,
      cues: script.cues.map((c) => ({
        ...c,
        clipUrl: `/media/${c.clipPath}`,
      })),
    },
    takes: takes.map(takeJson),
    adoptedTakes: Object.values(adopted)
      .sort((a, b) => a.cue_no - b.cue_no)
      .map(takeJson),
    viewerRole,
  };
}
