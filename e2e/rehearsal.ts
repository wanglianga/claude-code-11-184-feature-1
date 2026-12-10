/**
 * 对戏（本地练习 / 录制 / 试演提交）端到端验证 —— 新 Chromium。
 *
 * 使用 Chromium 假音视频设备（--use-fake-device-for-media-stream）产生稳定音频流，
 * 交错执行：本地试听 → 三段录制（第二段提示尾声重读说明）→ 仅重录第二段 →
 * 整场保存 → 试演提交 → 评委逐段回查。
 *
 * 核心断言：
 *  - 三段提示标称 2/4/3s，提示尾点与实际可听尾点误差 ≤ 80ms；
 *  - 确认接话的操作反馈 ≤ 150ms；
 *  - 第一、三段已采用的提示与回应在第二段重录后保持原样（音轨来源 URL 不变、attempt=1）；
 *  - 第二段重录后采用第 2 次，逐段时间线/来源/重读标记可回查；
 *  - 准备音频量（提示 RMS）与回应录音 RMS 均为有限值；提交状态评委侧正确可见。
 */
import { chromium, type Page } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:8080';
const ROOT = path.resolve(import.meta.dirname, '..');
const REPORT_DIR = path.join(ROOT, 'e2e', 'report');
const TAIL_LIMIT = 80;
const FEEDBACK_LIMIT = 150;
const NOMINAL = { 1: 2000, 2: 4000, 3: 3000 } as Record<number, number>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const assertions: { name: string; ok: boolean; detail: string }[] = [];
const assert = (name: string, ok: boolean, detail: string) => {
  assertions.push({ name, ok, detail });
  console.log(`${ok ? '✓' : '✗'} ${name}: ${detail}`);
};

async function login(page: Page, username: string, password: string) {
  await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' });
  await page.fill('[data-testid="login-username"]', username);
  await page.fill('[data-testid="login-password"]', password);
  await page.click('[data-testid="login-submit"]');
  await page.waitForSelector('[data-testid="whoami"]', { timeout: 30000 });
}

async function phase(page: Page): Promise<string> {
  return page.getAttribute('[data-testid="rehearsal-phase"]', 'data-phase') ?? '';
}

/** 等录制台进入某阶段 */
async function waitPhase(page: Page, want: string, timeout = 20000) {
  await page.waitForFunction(
    (w) => document.querySelector('[data-testid="rehearsal-phase"]')?.getAttribute('data-phase') === w,
    want,
    { timeout },
  );
}

async function waitCuePhase(page: Page, cueNo: number) {
  await page.waitForFunction(
    (n) => {
      const el = document.querySelector('[data-testid="rehearsal-phase"]');
      return el?.getAttribute('data-cue') === String(n) && el.getAttribute('data-phase') === 'cue';
    },
    cueNo,
    { timeout: 20000 },
  );
}

async function activeLineSpeaker(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    const el = document.querySelector('.script-line[data-active="true"]');
    return el ? el.getAttribute('data-speaker') : null;
  });
}

/**
 * 跑完一段：等提示播完（cue2 在尾声触发重读）→ 确认接话（测反馈）→
 * 回应录音（观察音量表）→ 结束本段。
 */
async function runCueCycle(page: Page, cueNo: number, doReread: boolean) {
  // 先确认确实进入了本段的提示阶段（消除自动推进的竞态）
  await waitCuePhase(page, cueNo);

  // 边录边切换台本：提示期高亮对手行
  await page.waitForFunction(
    () => document.querySelector('.script-line[data-active="true"]')?.getAttribute('data-speaker') === 'partner',
    undefined,
    { timeout: 5000 },
  );
  const speakerDuringCue = await activeLineSpeaker(page);

  // 提示播放中：cue2 在快结束（≥75%）时重读说明
  if (doReread) {
    let clicked = false;
    const t0 = Date.now();
    while (Date.now() - t0 < 15000 && !clicked) {
      const p = await phase(page);
      if (p !== 'cue') break;
      const ratio = await page.evaluate(() => {
        const el = document.querySelector('[data-testid="cue-progress"]');
        const e = Number(el?.getAttribute('data-elapsed') ?? 0);
        const d = Number(el?.getAttribute('data-duration') ?? 1);
        return e / d;
      });
      if (ratio >= 0.75) {
        const disabled = await page.isDisabled('[data-testid="reread-btn"]');
        if (!disabled) {
          await page.click('[data-testid="reread-btn"]');
          clicked = true;
        }
      }
      await sleep(50);
    }
    assert(`第${cueNo}段提示尾声重读`, clicked, `重读按钮在提示 ≥75% 时可点并已触发`);
    await page.waitForSelector('[data-testid="reread-mark"]', { timeout: 5000 });
  }

  await waitPhase(page, 'await-confirm');
  // 确认接话：测量从点击到进入 response 阶段的反馈时延（UI 侧观测）
  const tClick = Date.now();
  await page.click('[data-testid="confirm-btn"]');
  await waitPhase(page, 'response');
  const uiFeedbackMs = Date.now() - tClick;

  // 边录边切换台本：回应期高亮演员行（与提示期对手行不同）
  await page.waitForFunction(
    () => document.querySelector('.script-line[data-active="true"]')?.getAttribute('data-speaker') === 'actor',
    undefined,
    { timeout: 5000 },
  );
  const speakerDuringResponse = await activeLineSpeaker(page);

  // 回应录音：假设备信号间歇，持续采样 ~2.2s 捕捉电平峰值
  const levels: number[] = [];
  for (let i = 0; i < 22; i++) {
    levels.push(Number((await page.getAttribute('[data-testid="mic-meter"]', 'data-level')) ?? 0));
    await sleep(100);
  }
  const maxLevel = Math.max(...levels);

  await page.click('[data-testid="stop-btn"]');
  await waitPhase(page, 'done').catch(() => undefined);
  return { uiFeedbackMs, maxLevel, speakerDuringCue, speakerDuringResponse };
}

async function adoptedRow(page: Page, n: number) {
  const sel = `[data-testid="adopted-take-${n}"]`;
  await page.waitForFunction(
    (s) => (document.querySelector(s)?.getAttribute('data-cue-url') ?? '') !== '',
    sel,
    { timeout: 20000 },
  );
  const attrs = await page.evaluate((s) => {
    const el = document.querySelector(s)!;
    return {
      attempt: el.getAttribute('data-attempt'),
      locked: el.getAttribute('data-locked'),
      cueUrl: el.getAttribute('data-cue-url'),
      respUrl: el.getAttribute('data-resp-url'),
      tail: Number(el.querySelector('[data-tail-delta]')?.getAttribute('data-tail-delta')),
      feedback: Number(el.querySelector('[data-feedback]')?.getAttribute('data-feedback')),
    };
  }, sel);
  return attrs;
}

async function main() {
  fs.mkdirSync(REPORT_DIR, { recursive: true });
  const browser = await chromium.launch({
    headless: true,
    args: [
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
    ],
  });
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  const page = await context.newPage();
  const metrics: any = { cycles: [] };

  console.log('== 演员登录，进入对戏台 ==');
  await login(page, 'actor1', 'actor1');
  await page.goto(`${BASE}/rehearsal`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="rehearsal-script-select"]', { timeout: 15000 });
  await page.waitForFunction(
    () => document.querySelectorAll('[data-testid="rehearsal-script-select"] option').length > 0,
    undefined,
    { timeout: 15000 },
  );

  // 台本：六行对白、三段 2/4/3s 提示，提示含 RMS（准备音频量）
  const lineCount = await page.$$eval('[data-testid^="script-line-"]', (els) => els.length);
  assert('六行对白', lineCount === 6, `台本对白行数 ${lineCount}`);
  const cueDurs = await page.$$eval('[data-testid^="practice-cue-"]', (els) =>
    els.map((e) => e.textContent?.match(/（(\d)s）/)?.[1]).map(Number),
  );
  assert('三段提示 2/4/3s', JSON.stringify(cueDurs) === '[2,4,3]', `提示时长(s) ${JSON.stringify(cueDurs)}`);
  const scriptMeta = await page.evaluate(async () => {
    const r = await fetch('/api/rehearsal/scripts', { credentials: 'same-origin' });
    return r.json();
  });
  const cueRms = scriptMeta.scripts[0].cues.map((c: any) => c.rmsDb);
  assert(
    '准备音频量可测',
    cueRms.every((v: number) => Number.isFinite(v)),
    `三段提示 RMS(dBFS) ${cueRms.map((v: number) => v.toFixed(1)).join('/')}`,
  );

  console.log('== 本地练习：试听第 2 段提示（4s），不录音 ==');
  await page.click('[data-testid="practice-cue-2"]');
  await page.waitForFunction(
    () => {
      const a = document.querySelector('[data-testid="practice-audio"]') as HTMLAudioElement;
      return a && !a.paused && Number.isFinite(a.duration) && a.duration > 0;
    },
    undefined,
    { timeout: 10000 },
  );
  const practiceDur = await page.evaluate(
    () => (document.querySelector('[data-testid="practice-audio"]') as HTMLAudioElement).duration,
  );
  assert('本地练习试听', Math.abs(practiceDur - 4) <= 0.05, `练习试听时长 ${practiceDur.toFixed(3)}s（标称 4s）`);
  await page.waitForFunction(
    () => (document.querySelector('[data-testid="practice-audio"]') as HTMLAudioElement).ended,
    undefined,
    { timeout: 10000 },
  );

  console.log('== 开始对戏：建会话 + 麦克风 + 预载提示音 ==');
  await page.click('[data-testid="rehearsal-start"]');
  await page.waitForSelector('[data-testid="rehearsal-phase"]', { timeout: 20000 });
  await page.waitForSelector('[data-testid="mic-meter"]', { timeout: 20000 });
  const sessionId = await page.evaluate(async () => {
    const r = await fetch('/api/rehearsal/sessions', { credentials: 'same-origin' });
    const d = await r.json();
    return d.sessions[0].id as string;
  });
  console.log(`  会话 ${sessionId}`);

  const before: Record<number, any> = {};

  console.log('== 首录三段（边录边切换台本；第二段尾声重读） ==');
  for (const n of [1, 2, 3]) {
    const m = await runCueCycle(page, n, n === 2);
    const row = await adoptedRow(page, n);
    before[n] = row;
    metrics.cycles.push({ cue: n, attempt: Number(row.attempt), ...m });
    assert(
      `第${n}段边录边切换台本`,
      m.speakerDuringCue === 'partner' && m.speakerDuringResponse === 'actor',
      `提示期高亮 ${m.speakerDuringCue} → 回应期高亮 ${m.speakerDuringResponse}`,
    );
    assert(
      `第${n}段尾点误差≤80ms`,
      Math.abs(row.tail) <= TAIL_LIMIT,
      `实测尾差 ${row.tail}ms（标称 ${NOMINAL[n]}ms）`,
    );
    assert(
      `第${n}段反馈≤150ms`,
      Number.isFinite(row.feedback) && row.feedback <= FEEDBACK_LIMIT,
      `服务端记录反馈 ${row.feedback}ms；UI 切阶段 ${m.uiFeedbackMs}ms`,
    );
    assert(`第${n}段回应音量可测`, m.maxLevel > 0.05, `音量表峰值 ${m.maxLevel.toFixed(3)}`);
  }

  // 一三段锁定、首次 attempt=1
  assert('第一段锁定且首录', before[1].locked === 'true' && before[1].attempt === '1', `locked=${before[1].locked} attempt=${before[1].attempt}`);
  assert('第三段锁定且首录', before[3].locked === 'true' && before[3].attempt === '1', `locked=${before[3].locked} attempt=${before[3].attempt}`);
  assert('第二段首录为第1次', before[2].attempt === '1', `attempt=${before[2].attempt}`);

  console.log('== 仅重录第二段（含再次重读） ==');
  await page.waitForSelector('[data-testid="rerecord-cue2"]:not([disabled])', { timeout: 10000 });
  await page.click('[data-testid="rerecord-cue2"]');
  await waitPhase(page, 'cue');
  await runCueCycle(page, 2, true);
  // 等重录结果落库并渲染：第二段采用第 2 次、回应音轨切换到 a2
  await page.waitForFunction(
    () => {
      const el = document.querySelector('[data-testid="adopted-take-2"]');
      const url = el?.getAttribute('data-resp-url') ?? '';
      return el?.getAttribute('data-attempt') === '2' && url.includes('cue2-a2');
    },
    undefined,
    { timeout: 15000 },
  );
  await page.waitForFunction(
    () => document.querySelectorAll('[data-testid="timeline-event"]').length === 4,
    undefined,
    { timeout: 10000 },
  );
  const after2 = await adoptedRow(page, 2);
  const after1 = await adoptedRow(page, 1);
  const after3 = await adoptedRow(page, 3);

  assert('第二段重录后采用第2次', after2.attempt === '2', `adopted attempt=${after2.attempt}`);
  assert(
    '第一段保持原样',
    after1.attempt === '1' && after1.cueUrl === before[1].cueUrl && after1.respUrl === before[1].respUrl,
    'attempt=1 且提示/回应音轨 URL 均未变',
  );
  assert(
    '第三段保持原样',
    after3.attempt === '1' && after3.cueUrl === before[3].cueUrl && after3.respUrl === before[3].respUrl,
    'attempt=1 且提示/回应音轨 URL 均未变',
  );
  assert('第二段回应音轨已更换', after2.respUrl !== before[2].respUrl, `旧 ${before[2].respUrl} → 新 ${after2.respUrl}`);
  assert('第二段提示音轨仍为台本原文件', after2.cueUrl === before[2].cueUrl, `提示来源 ${after2.cueUrl}`);

  // 时间线：4 个录制事件，第二段两次且带重读标记
  const tl = await page.$$eval('[data-testid="timeline-event"]', (els) =>
    els.map((e) => ({
      cue: Number(e.getAttribute('data-cue')),
      attempt: Number(e.getAttribute('data-attempt')),
      reread: e.getAttribute('data-reread'),
    })),
  );
  const cue2Events = tl.filter((e) => e.cue === 2);
  assert(
    '时间线逐段可回查',
    tl.length === 4 && cue2Events.length === 2 && cue2Events.every((e) => e.reread && e.reread !== ''),
    `事件 ${tl.length} 条；第二段 ${cue2Events.length} 次且均含重读标记`,
  );

  console.log('== 整场保存 ==');
  await page.click('[data-testid="save-session"]');
  await page.waitForSelector('[data-testid="toast"]', { timeout: 10000 });
  const savedTimeline = await page.evaluate(async (sid) => {
    const r = await fetch(`/api/rehearsal/sessions/${sid}`, { credentials: 'same-origin' });
    const d = await r.json();
    return { len: d.session.timeline.length, status: d.session.status };
  }, sessionId);
  assert('整场保存时间线', savedTimeline.len === 4 && savedTimeline.status === 'draft', `保存后时间线 ${savedTimeline.len} 条，状态 ${savedTimeline.status}`);

  console.log('== 提交试演 ==');
  await page.click('[data-testid="submit-audition"]');
  await page.waitForFunction(
    () => document.querySelector('[data-testid="session-status"]')?.getAttribute('data-status') === 'submitted',
    undefined,
    { timeout: 10000 },
  );
  const submitLocked = await page.isDisabled('[data-testid="rerecord-cue2"]');
  assert('提交后会话锁定', submitLocked, '提交后重录按钮禁用');

  console.log('== 评委侧逐段回查 ==');
  await page.click('text=退出登录');
  await page.waitForSelector('[data-testid="login-submit"]', { timeout: 15000 });
  await login(page, 'judge1', 'judge1');
  await page.goto(`${BASE}/rehearsal`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector(`[data-session-id="${sessionId}"]`, { timeout: 15000 });
  await page.click(`[data-testid="open-rehearsal-${sessionId}"]`);
  await page.waitForSelector('[data-testid="rehearsal-detail"]', { timeout: 15000 });

  const detailStatus = await page.getAttribute('[data-testid="rehearsal-detail"]', 'data-status').catch(() => '');
  const detailStatusText = await page.textContent('[data-testid="detail-status"]');
  assert(
    '评委看到已提交试演',
    detailStatus === 'submitted' && (detailStatusText ?? '').includes('已提交'),
    `data-status=${detailStatus}，文本 ${detailStatusText?.trim()}`,
  );

  for (const n of [1, 2, 3]) {
    const d = await page.evaluate((nn) => {
      const el = document.querySelector(`[data-testid="detail-take-${nn}"]`)!;
      return {
        attempt: el.getAttribute('data-attempt'),
        locked: el.getAttribute('data-locked'),
        cueSrc: el.querySelector(`[data-testid="cue-source-${nn}"]`)?.textContent,
        respSrc: el.querySelector(`[data-testid="resp-source-${nn}"]`)?.textContent,
        tail: Number(el.querySelector('[data-tail-delta]')?.getAttribute('data-tail-delta')),
        feedback: Number(el.querySelector('[data-feedback]')?.getAttribute('data-feedback')),
      };
    }, n);
    const expectAttempt = n === 2 ? '2' : '1';
    assert(
      `评委回查第${n}段版本`,
      d.attempt === expectAttempt && (n === 2 ? d.locked === 'false' : d.locked === 'true'),
      `attempt=${d.attempt} locked=${d.locked}`,
    );
    assert(
      `评委回查第${n}段指标`,
      Math.abs(d.tail) <= TAIL_LIMIT && d.feedback <= FEEDBACK_LIMIT,
      `尾差 ${d.tail}ms / 反馈 ${d.feedback}ms`,
    );
    assert(
      `评委回查第${n}段来源与音频`,
      !!d.cueSrc && d.cueSrc.startsWith('/media/rehearsal/cues/') &&
      !!d.respSrc && d.respSrc.startsWith('/media/rehearsal/takes/'),
      `提示 ${d.cueSrc}；回应 ${d.respSrc}`,
    );
    // 音频元素可加载
    const cueOk = await page.evaluate((nn) => {
      const a = document.querySelector(`[data-testid="detail-cue-audio-${nn}"]`) as HTMLAudioElement;
      return a && a.src.startsWith('http');
    }, n);
    assert(`评委第${n}段音频可试听`, cueOk, 'audio 元素 src 有效');
  }

  // 回应 RMS 有限（准备/录音音频量）
  const respRms = await page.$$eval('[data-testid="detail-timeline-event"]', (els) =>
    els.map((e) => e.textContent),
  );
  const allHaveDb = respRms.every((t) => /dBFS|静音/.test(t ?? ''));
  assert('整场时间线含音频量', allHaveDb && respRms.length === 4, `${respRms.length} 条事件均带 RMS/时长`);

  // 报告
  const report = {
    generatedAt: new Date().toISOString(),
    browser: 'Chromium (Playwright) fake media stream',
    limits: { tailDeltaMs: TAIL_LIMIT, feedbackMs: FEEDBACK_LIMIT },
    metrics,
    assertions,
  };
  fs.writeFileSync(path.join(REPORT_DIR, 'rehearsal-report.json'), JSON.stringify(report, null, 2));
  const md = [
    '# 对戏 E2E 验证报告',
    '',
    `- 时间：${report.generatedAt}`,
    `- 设备：${report.browser}`,
    `- 指标上限：尾点误差 ${TAIL_LIMIT}ms、操作反馈 ${FEEDBACK_LIMIT}ms`,
    '',
    '## 断言',
    ...assertions.map((a) => `- ${a.ok ? '✅' : '❌'} **${a.name}** — ${a.detail}`),
    '',
    '## 各段录制指标',
    '| 段 | 采用次数 | UI反馈(ms) | 音量表峰值 |',
    '|---|---|---|---|',
    ...metrics.cycles.map((c: any) => `| ${c.cue} | ${c.attempt} | ${c.uiFeedbackMs} | ${c.maxLevel.toFixed(3)} |`),
    '',
  ].join('\n');
  fs.writeFileSync(path.join(REPORT_DIR, 'rehearsal-report.md'), md);

  const failed = assertions.filter((a) => !a.ok);
  console.log(`\n== 对戏验证完成：${assertions.length - failed.length}/${assertions.length} 断言通过 ==`);
  await browser.close();
  process.exit(failed.length ? 1 : 0);
}

main().catch(async (e) => {
  console.error('对戏 E2E 失败:', e);
  try {
    fs.mkdirSync(REPORT_DIR, { recursive: true });
  } catch {
    /* ignore */
  }
  process.exit(2);
});
