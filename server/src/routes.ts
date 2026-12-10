import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { checkPassword, getSessionUser, issueToken, type SessionUser } from './auth.js';
import { one, query } from './db.js';
import { MEDIA_ROOT, processSubmission } from './media.js';
import {
  CUE_NOMINAL_MS,
  REHEARSAL_ROOT,
  getScript,
  listScripts,
  measureAudio,
  normalizeResponseClip,
  sessionJson,
} from './rehearsal.js';

declare module 'fastify' {
  interface FastifyRequest {
    user: SessionUser | null;
  }
}

const ANON = '匿名评委';

function submissionJson(s: any) {
  return {
    id: s.id,
    roleKey: s.role_key,
    roleName: s.role_name,
    version: s.version,
    status: s.status,
    durationSec: s.duration_sec,
    originalBytes: s.original_bytes ? Number(s.original_bytes) : null,
    createdAt: s.created_at,
    actor: { username: s.actor_username, displayName: s.actor_name },
    commentCount: s.comment_count !== undefined ? Number(s.comment_count) : undefined,
    hlsUrl: s.hls_path ? `/media/${s.hls_path}` : null,
    originalUrl: s.original_path ? `/media/${s.original_path}` : null,
    sprites: s.sprites
      ? { ...s.sprites, urlPattern: `/media/${s.sprites.urlPattern}` }
      : null,
  };
}

const SUB_SELECT = `
  SELECT s.*, r.name AS role_name, u.username AS actor_username, u.display_name AS actor_name,
    (SELECT COUNT(*) FROM comments c WHERE c.submission_id = s.id) AS comment_count
  FROM submissions s
  JOIN roles r ON r.key = s.role_key
  JOIN users u ON u.id = s.actor_id
`;

function commentJson(c: any, viewer: SessionUser) {
  const isJudge = viewer.role === 'judge';
  return {
    id: c.id,
    submissionId: c.submission_id,
    timeSec: c.time_sec,
    frameTimeSec: c.frame_time_sec,
    text: c.text,
    frameUrl: `/media/${c.frame_image_path}`,
    createdAt: c.created_at,
    judge: isJudge ? { username: c.judge_username, displayName: c.judge_name } : { displayName: ANON },
  };
}

export function registerRoutes(app: FastifyInstance) {
  const requireUser = (req: FastifyRequest, reply: FastifyReply): SessionUser | null => {
    if (!req.user) {
      reply.code(401).send({ error: '未登录' });
      return null;
    }
    return req.user;
  };
  const requireRole = (req: FastifyRequest, reply: FastifyReply, role: 'actor' | 'judge') => {
    const u = requireUser(req, reply);
    if (!u) return null;
    if (u.role !== role) {
      reply.code(403).send({ error: '权限不足' });
      return null;
    }
    return u;
  };

  // ---------- 认证 ----------
  app.post('/api/auth/login', async (req, reply) => {
    const { username, password } = (req.body ?? {}) as { username?: string; password?: string };
    if (!username || !password) return reply.code(400).send({ error: '缺少用户名或密码' });
    const u = await one<any>('SELECT * FROM users WHERE username = $1', [username]);
    if (!u || !checkPassword(password, u.password_hash)) {
      return reply.code(401).send({ error: '用户名或密码错误' });
    }
    reply.setCookie('arp_token', issueToken(u.id), {
      path: '/', httpOnly: true, sameSite: 'lax', maxAge: 7 * 24 * 3600,
    });
    return { user: { id: u.id, username: u.username, role: u.role, displayName: u.display_name } };
  });

  app.post('/api/auth/logout', async (_req, reply) => {
    reply.clearCookie('arp_token', { path: '/' });
    return { ok: true };
  });

  app.get('/api/auth/me', async (req) => ({ user: req.user }));

  // ---------- 角色 ----------
  app.get('/api/roles', async () => {
    const rows = await query('SELECT key, name, description, prompts FROM roles ORDER BY key');
    return { roles: rows };
  });

  // ---------- 提交 ----------
  app.get('/api/submissions', async (req, reply) => {
    const u = await requireUser(req, reply);
    if (!u) return;
    const { roleKey } = req.query as { roleKey?: string };
    const params: any[] = [];
    let where = '';
    if (u.role === 'actor') {
      params.push(u.id);
      where = 'WHERE s.actor_id = $1';
    } else {
      where = "WHERE s.status = 'ready'";
    }
    if (roleKey) {
      params.push(roleKey);
      where += ` AND s.role_key = $${params.length}`;
    }
    const rows = await query(`${SUB_SELECT} ${where} ORDER BY s.role_key, s.actor_id, s.version DESC`, params);
    return { submissions: rows.map(submissionJson) };
  });

  app.get('/api/submissions/:id', async (req, reply) => {
    const u = await requireUser(req, reply);
    if (!u) return;
    const { id } = req.params as { id: string };
    const s = await one<any>(`${SUB_SELECT} WHERE s.id = $1`, [id]);
    if (!s) return reply.code(404).send({ error: '提交不存在' });
    if (u.role === 'actor' && s.actor_id !== u.id) {
      return reply.code(403).send({ error: '只能查看自己的提交' });
    }
    return { submission: submissionJson(s) };
  });

  app.post('/api/submissions', async (req, reply) => {
    const u = await requireRole(req, reply, 'actor');
    if (!u) return;
    let roleKey = '';
    let fileSaved: { path: string; filename: string } | null = null;
    const id = `sub-${crypto.randomUUID()}`;
    for await (const part of req.parts()) {
      if (part.type === 'file') {
        const dest = path.join(MEDIA_ROOT, 'originals', `${id}.mp4`);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        await pipeline(part.file, fs.createWriteStream(dest));
        fileSaved = { path: dest, filename: part.filename || 'upload.mp4' };
      } else if (part.fieldname === 'roleKey') {
        roleKey = String(part.value);
      }
    }
    const role = await one('SELECT key FROM roles WHERE key = $1', [roleKey]);
    if (!role) return reply.code(400).send({ error: '角色不存在' });
    if (!fileSaved) return reply.code(400).send({ error: '缺少视频文件' });

    const row = await one<any>(
      `INSERT INTO submissions(id, actor_id, role_key, version, status, original_path, original_bytes)
       VALUES($1,$2,$3,
         COALESCE((SELECT MAX(version)+1 FROM submissions WHERE actor_id=$2 AND role_key=$3),1),
         'processing', $4, $5)
       RETURNING *`,
      [id, u.id, roleKey, `originals/${id}.mp4`, fs.statSync(fileSaved.path).size],
    );
    // 异步转码；失败置 failed
    void processSubmission(id, fileSaved.path)
      .then(async ({ durationSec, hlsPath, sprites }) => {
        await query(
          `UPDATE submissions SET status='ready', duration_sec=$2, hls_path=$3, sprites=$4 WHERE id=$1`,
          [id, durationSec, hlsPath, JSON.stringify(sprites)],
        );
      })
      .catch(async (err) => {
        console.error(`[media] 处理失败 ${id}:`, err);
        await query(`UPDATE submissions SET status='failed' WHERE id=$1`, [id]);
      });
    const full = await one<any>(`${SUB_SELECT} WHERE s.id = $1`, [id]);
    return reply.code(202).send({ submission: submissionJson(full) });
  });

  app.post('/api/submissions/:id/withdraw', async (req, reply) => {
    const u = await requireRole(req, reply, 'actor');
    if (!u) return;
    const { id } = req.params as { id: string };
    const s = await one<any>('SELECT * FROM submissions WHERE id = $1', [id]);
    if (!s) return reply.code(404).send({ error: '提交不存在' });
    if (s.actor_id !== u.id) return reply.code(403).send({ error: '只能撤回自己的提交' });
    if (s.status === 'withdrawn') return { submission: submissionJson(await one(`${SUB_SELECT} WHERE s.id=$1`, [id])) };
    await query(`UPDATE submissions SET status='withdrawn' WHERE id=$1`, [id]);
    return { submission: submissionJson(await one(`${SUB_SELECT} WHERE s.id=$1`, [id])) };
  });

  // ---------- 评语 ----------
  app.get('/api/submissions/:id/comments', async (req, reply) => {
    const u = await requireUser(req, reply);
    if (!u) return;
    const { id } = req.params as { id: string };
    const s = await one<any>('SELECT actor_id FROM submissions WHERE id = $1', [id]);
    if (!s) return reply.code(404).send({ error: '提交不存在' });
    if (u.role === 'actor' && s.actor_id !== u.id) {
      return reply.code(403).send({ error: '只能查看自己提交的评语' });
    }
    const rows = await query(
      `SELECT c.*, ju.username AS judge_username, ju.display_name AS judge_name
       FROM comments c JOIN users ju ON ju.id = c.judge_id
       WHERE c.submission_id = $1 ORDER BY c.time_sec`,
      [id],
    );
    return { comments: rows.map((c) => commentJson(c, u)) };
  });

  app.post('/api/submissions/:id/comments', async (req, reply) => {
    const u = await requireRole(req, reply, 'judge');
    if (!u) return;
    const { id } = req.params as { id: string };
    const s = await one<any>('SELECT id, status FROM submissions WHERE id = $1', [id]);
    if (!s) return reply.code(404).send({ error: '提交不存在' });

    let timeSec = NaN;
    let frameTimeSec: number | null = null;
    let text = '';
    let frameBuf: Buffer | null = null;
    for await (const part of req.parts()) {
      if (part.type === 'file') {
        const chunks: Buffer[] = [];
        for await (const chunk of part.file) chunks.push(chunk as Buffer);
        frameBuf = Buffer.concat(chunks);
      } else if (part.fieldname === 'timeSec') {
        timeSec = Number(part.value);
      } else if (part.fieldname === 'frameTimeSec') {
        const v = Number(part.value);
        frameTimeSec = Number.isFinite(v) ? v : null;
      } else if (part.fieldname === 'text') {
        text = String(part.value).slice(0, 4000);
      }
    }
    if (!Number.isFinite(timeSec) || timeSec < 0) return reply.code(400).send({ error: '缺少有效时点' });
    if (!text.trim()) return reply.code(400).send({ error: '评语内容为空' });
    if (!frameBuf || frameBuf.length < 100) {
      return reply.code(400).send({ error: '缺少画面截图：评语必须绑定真实看到的画面' });
    }

    const cid = `cmt-${crypto.randomUUID()}`;
    const frameRel = `frames/${cid}.jpg`;
    fs.mkdirSync(path.join(MEDIA_ROOT, 'frames'), { recursive: true });
    fs.writeFileSync(path.join(MEDIA_ROOT, frameRel), frameBuf);
    await query(
      `INSERT INTO comments(id, submission_id, judge_id, time_sec, frame_time_sec, text, frame_image_path)
       VALUES($1,$2,$3,$4,$5,$6,$7)`,
      [cid, id, u.id, timeSec, frameTimeSec, text.trim(), frameRel],
    );
    const c = await one<any>(
      `SELECT c.*, ju.username AS judge_username, ju.display_name AS judge_name
       FROM comments c JOIN users ju ON ju.id = c.judge_id WHERE c.id = $1`,
      [cid],
    );
    return reply.code(201).send({ comment: commentJson(c, u) });
  });

  app.get('/api/comments/:id', async (req, reply) => {
    const u = await requireUser(req, reply);
    if (!u) return;
    const { id } = req.params as { id: string };
    const c = await one<any>(
      `SELECT c.*, ju.username AS judge_username, ju.display_name AS judge_name
       FROM comments c JOIN users ju ON ju.id = c.judge_id WHERE c.id = $1`,
      [id],
    );
    if (!c) return reply.code(404).send({ error: '评语不存在' });
    const s = await one<any>(`${SUB_SELECT} WHERE s.id = $1`, [c.submission_id]);
    if (!s) return reply.code(404).send({ error: '关联提交不存在' });
    if (u.role === 'actor' && s.actor_id !== u.id) {
      return reply.code(403).send({ error: '只能查看自己提交的评语' });
    }
    const role = await one<any>('SELECT key, name, description, prompts FROM roles WHERE key = $1', [s.role_key]);
    return {
      comment: commentJson(c, u),
      submission: submissionJson(s),
      role,
      reviewUrl: `/review/${s.id}?t=${c.time_sec}`,
    };
  });

  // 评委查看自己发过的全部评语
  app.get('/api/my/comments', async (req, reply) => {
    const u = await requireRole(req, reply, 'judge');
    if (!u) return;
    const rows = await query(
      `SELECT c.*, ju.username AS judge_username, ju.display_name AS judge_name,
              s.role_key, r.name AS role_name, s.version, au.display_name AS actor_name
       FROM comments c
       JOIN users ju ON ju.id = c.judge_id
       JOIN submissions s ON s.id = c.submission_id
       JOIN roles r ON r.key = s.role_key
       JOIN users au ON au.id = s.actor_id
       WHERE c.judge_id = $1 ORDER BY c.created_at DESC`,
      [u.id],
    );
    return {
      comments: rows.map((c) => ({
        ...commentJson(c, u),
        roleName: c.role_name, version: c.version, actorName: c.actor_name,
      })),
    };
  });

  // ---------- 复试邀请 ----------
  app.post('/api/submissions/:id/invitations', async (req, reply) => {
    const u = await requireRole(req, reply, 'judge');
    if (!u) return;
    const { id } = req.params as { id: string };
    const { message } = (req.body ?? {}) as { message?: string };
    const s = await one<any>('SELECT id, actor_id, role_key FROM submissions WHERE id = $1', [id]);
    if (!s) return reply.code(404).send({ error: '提交不存在' });
    const iid = `inv-${crypto.randomUUID()}`;
    await query(
      `INSERT INTO invitations(id, submission_id, actor_id, judge_id, role_key, message)
       VALUES($1,$2,$3,$4,$5,$6)`,
      [iid, id, s.actor_id, u.id, s.role_key, (message ?? '').slice(0, 2000)],
    );
    return reply.code(201).send({ invitation: { id: iid } });
  });

  app.get('/api/invitations', async (req, reply) => {
    const u = await requireUser(req, reply);
    if (!u) return;
    if (u.role === 'actor') {
      const rows = await query(
        `SELECT i.id, i.message, i.created_at, r.name AS role_name, s.version
         FROM invitations i
         JOIN roles r ON r.key = i.role_key
         JOIN submissions s ON s.id = i.submission_id
         WHERE i.actor_id = $1 ORDER BY i.created_at DESC`,
        [u.id],
      );
      // 评委身份对演员匿名
      return { invitations: rows.map((r) => ({ ...r, judge: { displayName: ANON } })) };
    }
    const rows = await query(
      `SELECT i.id, i.message, i.created_at, r.name AS role_name, s.version,
              au.display_name AS actor_name
       FROM invitations i
       JOIN roles r ON r.key = i.role_key
       JOIN submissions s ON s.id = i.submission_id
       JOIN users au ON au.id = i.actor_id
       WHERE i.judge_id = $1 ORDER BY i.created_at DESC`,
      [u.id],
    );
    return { invitations: rows };
  });

  // ==================== 对戏（本地练习 / 录制 / 试演提交） ====================

  const scriptJson = (sc: any) => ({
    id: sc.id,
    roleKey: sc.role_key,
    version: sc.version,
    title: sc.title,
    lines: sc.lines,
    cues: sc.cues.map((c: any) => ({
      no: c.no,
      lineNo: c.lineNo,
      durationMs: c.durationMs,
      freq: c.freq,
      measuredMs: c.measuredMs,
      rmsDb: c.rmsDb,
      clipUrl: `/media/${c.clipPath}`,
    })),
  });

  // 台本列表（演员、评委均可读；台本与提示音轨同角色同版唯一）
  app.get('/api/rehearsal/scripts', async (req, reply) => {
    const u = await requireUser(req, reply);
    if (!u) return;
    const rows = await listScripts();
    return { scripts: rows.map(scriptJson) };
  });

  // 演员开一个练习会话（draft，可反复保存）
  app.post('/api/rehearsal/sessions', async (req, reply) => {
    const u = await requireRole(req, reply, 'actor');
    if (!u) return;
    const { scriptId } = (req.body ?? {}) as { scriptId?: string };
    const sc = scriptId ? await getScript(scriptId) : null;
    if (!sc) return reply.code(400).send({ error: '台本不存在' });
    const id = `rhs-${crypto.randomUUID()}`;
    await query(
      `INSERT INTO rehearsal_sessions(id, actor_id, script_id, status, cue_count, timeline)
       VALUES($1,$2,$3,'draft',3,'[]')`,
      [id, u.id, sc.id],
    );
    const row = await one('SELECT * FROM rehearsal_sessions WHERE id=$1', [id]);
    return reply.code(201).send({ session: await sessionJson(row, 'actor') });
  });

  // 会话列表：演员看自己的全部；评委只看已提交的试演
  app.get('/api/rehearsal/sessions', async (req, reply) => {
    const u = await requireUser(req, reply);
    if (!u) return;
    if (u.role === 'actor') {
      const rows = await query(
        `SELECT s.* FROM rehearsal_sessions s
         WHERE s.actor_id=$1 ORDER BY s.updated_at DESC`,
        [u.id],
      );
      return { sessions: await Promise.all(rows.map((s) => sessionJson(s, 'actor'))) };
    }
    const rows = await query(
      `SELECT s.* FROM rehearsal_sessions s
       WHERE s.status='submitted' ORDER BY s.updated_at DESC`,
    );
    return { sessions: await Promise.all(rows.map((s) => sessionJson(s, 'judge'))) };
  });

  // 单个会话：演员本人或（已提交后的）评委可读
  app.get('/api/rehearsal/sessions/:id', async (req, reply) => {
    const u = await requireUser(req, reply);
    if (!u) return;
    const { id } = req.params as { id: string };
    const s = await one<any>('SELECT * FROM rehearsal_sessions WHERE id=$1', [id]);
    if (!s) return reply.code(404).send({ error: '对戏会话不存在' });
    if (u.role === 'actor' && s.actor_id !== u.id) {
      return reply.code(403).send({ error: '只能查看自己的对戏会话' });
    }
    if (u.role === 'judge' && s.status !== 'submitted') {
      return reply.code(404).send({ error: '试演尚未提交' });
    }
    return { session: await sessionJson(s, u.role) };
  });

  // 逐段录制上传：提示音轨来自台本（不可替换），回应为演员本地录音
  app.post('/api/rehearsal/sessions/:id/takes', async (req, reply) => {
    const u = await requireRole(req, reply, 'actor');
    if (!u) return;
    const { id } = req.params as { id: string };
    const s = await one<any>('SELECT * FROM rehearsal_sessions WHERE id=$1', [id]);
    if (!s) return reply.code(404).send({ error: '对戏会话不存在' });
    if (s.actor_id !== u.id) return reply.code(403).send({ error: '只能录制自己的对戏会话' });
    if (s.status !== 'draft') return reply.code(409).send({ error: '试演已提交，会话锁定' });

    const sc = await getScript(s.script_id);
    if (!sc) return reply.code(500).send({ error: '台本丢失' });

    let cueNo = NaN;
    let attempt = 0;
    let confirmDelayMs: number | null = null;
    let feedbackMs: number | null = null;
    let clientCueMs: number | null = null;
    let reReadAtMs: number | null = null;
    let uploadPath: string | null = null;
    for await (const part of req.parts()) {
      if (part.type === 'file') {
        const dest = path.join(REHEARSAL_ROOT, 'incoming', `${crypto.randomUUID()}.webm`);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        await pipeline(part.file, fs.createWriteStream(dest));
        uploadPath = dest;
      } else if (part.fieldname === 'cueNo') {
        cueNo = Number(part.value);
      } else if (part.fieldname === 'attempt') {
        attempt = Number(part.value);
      } else if (part.fieldname === 'confirmDelayMs') {
        confirmDelayMs = Number(part.value);
      } else if (part.fieldname === 'feedbackMs') {
        feedbackMs = Number(part.value);
      } else if (part.fieldname === 'clientCueMs') {
        clientCueMs = Number(part.value);
      } else if (part.fieldname === 'reReadAtMs') {
        const v = Number(part.value);
        reReadAtMs = Number.isFinite(v) ? v : null;
      }
    }
    if (!Number.isInteger(cueNo) || cueNo < 1 || cueNo > 3) {
      return reply.code(400).send({ error: '提示段号无效（1-3）' });
    }
    if (!uploadPath) return reply.code(400).send({ error: '缺少回应录音' });

    const prior = await query<any>(
      'SELECT * FROM rehearsal_takes WHERE session_id=$1 AND cue_no=$2 ORDER BY attempt',
      [id, cueNo],
    );
    // 仅第二段允许局部重录；第一、三段已采用的提示与回应永远保持原样
    if (prior.length && cueNo !== 2) {
      return reply.code(409).send({ error: `第 ${cueNo} 段已锁定，不允许重录（仅第二段可重录）` });
    }
    const nextAttempt = prior.length ? prior[prior.length - 1].attempt + 1 : 1;
    if (attempt && attempt !== nextAttempt) {
      return reply.code(409).send({ error: `attempt 冲突，应为 ${nextAttempt}` });
    }
    if (nextAttempt > 2) return reply.code(409).send({ error: '第二段最多重录一次' });

    const cueMeta = sc.cues.find((c) => c.no === cueNo)!;
    const cueAbs = path.join(MEDIA_ROOT, cueMeta.clipPath);
    const cueMeasured = await measureAudio(cueAbs);
    const tailDeltaMs = cueMeasured.durationMs - cueMeta.durationMs;

    const norm = await normalizeResponseClip(id, cueNo, nextAttempt, uploadPath);
    fs.rmSync(uploadPath, { force: true });
    const respMeasured = await measureAudio(norm.absPath);

    const takeId = `rht-${crypto.randomUUID()}`;
    await query(
      `INSERT INTO rehearsal_takes(
         id, session_id, cue_no, attempt, cue_clip_path, response_clip_path,
         cue_duration_ms, response_duration_ms, cue_rms_db, response_rms_db,
         tail_delta_ms, confirm_delay_ms, feedback_ms)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [
        takeId, id, cueNo, nextAttempt, cueMeta.clipPath, norm.relPath,
        cueMeasured.durationMs, respMeasured.durationMs, cueMeasured.rmsDb, respMeasured.rmsDb,
        tailDeltaMs,
        Number.isFinite(confirmDelayMs as number) ? confirmDelayMs : null,
        Number.isFinite(feedbackMs as number) ? feedbackMs : null,
      ],
    );

    // 时间线追加（含客户端实测提示时长、重读说明标记），逐段来源可回查
    const timeline = Array.isArray(s.timeline) ? [...s.timeline] : [];
    timeline.push({
      cueNo,
      attempt: nextAttempt,
      nominalCueMs: CUE_NOMINAL_MS[cueNo],
      measuredCueMs: cueMeasured.durationMs,
      clientCueMs: Number.isFinite(clientCueMs as number) ? clientCueMs : null,
      tailDeltaMs,
      confirmDelayMs: Number.isFinite(confirmDelayMs as number) ? confirmDelayMs : null,
      feedbackMs: Number.isFinite(feedbackMs as number) ? feedbackMs : null,
      responseDurationMs: respMeasured.durationMs,
      responseRmsDb: respMeasured.rmsDb,
      reReadAtMs,
      at: new Date().toISOString(),
    });
    await query('UPDATE rehearsal_sessions SET timeline=$2, updated_at=now() WHERE id=$1', [id, JSON.stringify(timeline)]);

    const fresh = await one<any>('SELECT * FROM rehearsal_sessions WHERE id=$1', [id]);
    return reply.code(201).send({ session: await sessionJson(fresh, 'actor') });
  });

  // 整场保存：草稿态可多次保存，记录完整时间线快照
  app.post('/api/rehearsal/sessions/:id/save', async (req, reply) => {
    const u = await requireRole(req, reply, 'actor');
    if (!u) return;
    const { id } = req.params as { id: string };
    const s = await one<any>('SELECT * FROM rehearsal_sessions WHERE id=$1', [id]);
    if (!s) return reply.code(404).send({ error: '对戏会话不存在' });
    if (s.actor_id !== u.id) return reply.code(403).send({ error: '只能保存自己的对戏会话' });
    if (s.status !== 'draft') return reply.code(409).send({ error: '试演已提交，会话锁定' });
    const { timeline } = (req.body ?? {}) as { timeline?: unknown };
    await query(
      `UPDATE rehearsal_sessions SET timeline=$2, updated_at=now() WHERE id=$1`,
      [id, JSON.stringify(Array.isArray(timeline) ? timeline : s.timeline)],
    );
    const fresh = await one<any>('SELECT * FROM rehearsal_sessions WHERE id=$1', [id]);
    return { session: await sessionJson(fresh, 'actor'), savedAt: fresh.updated_at };
  });

  // 试演提交：三段回应齐备才允许；提交后锁定
  app.post('/api/rehearsal/sessions/:id/submit', async (req, reply) => {
    const u = await requireRole(req, reply, 'actor');
    if (!u) return;
    const { id } = req.params as { id: string };
    const s = await one<any>('SELECT * FROM rehearsal_sessions WHERE id=$1', [id]);
    if (!s) return reply.code(404).send({ error: '对戏会话不存在' });
    if (s.actor_id !== u.id) return reply.code(403).send({ error: '只能提交自己的对戏会话' });
    if (s.status === 'withdrawn') return reply.code(409).send({ error: '已撤回的会话不能再次提交' });
    const takes = await query<any>(
      'SELECT DISTINCT cue_no FROM rehearsal_takes WHERE session_id=$1',
      [id],
    );
    if (new Set(takes.map((t) => t.cue_no)).size !== 3) {
      return reply.code(400).send({ error: '三段提示的回应尚未录齐，不能提交试演' });
    }
    const { timeline } = (req.body ?? {}) as { timeline?: unknown };
    await query(
      `UPDATE rehearsal_sessions SET status='submitted', timeline=$2, updated_at=now() WHERE id=$1`,
      [id, JSON.stringify(Array.isArray(timeline) ? timeline : s.timeline)],
    );
    const fresh = await one<any>('SELECT * FROM rehearsal_sessions WHERE id=$1', [id]);
    return { session: await sessionJson(fresh, 'actor') };
  });

  // 撤回试演
  app.post('/api/rehearsal/sessions/:id/withdraw', async (req, reply) => {
    const u = await requireRole(req, reply, 'actor');
    if (!u) return;
    const { id } = req.params as { id: string };
    const s = await one<any>('SELECT * FROM rehearsal_sessions WHERE id=$1', [id]);
    if (!s) return reply.code(404).send({ error: '对戏会话不存在' });
    if (s.actor_id !== u.id) return reply.code(403).send({ error: '只能撤回自己的对戏会话' });
    await query(`UPDATE rehearsal_sessions SET status='withdrawn', updated_at=now() WHERE id=$1`, [id]);
    const fresh = await one<any>('SELECT * FROM rehearsal_sessions WHERE id=$1', [id]);
    return { session: await sessionJson(fresh, 'actor') };
  });
}
