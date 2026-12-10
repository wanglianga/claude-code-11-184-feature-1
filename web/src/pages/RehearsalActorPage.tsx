import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  api,
  type RehearsalScript,
  type RehearsalSession,
  type RehearsalTake,
  type RehearsalTimelineEvent,
} from '../api';
import { RehearsalRecorder, type LoadedCue, type RecorderPhase } from '../rehearsal/recorder';

const NOMINAL_MS: Record<number, number> = { 1: 2000, 2: 4000, 3: 3000 };
const TAIL_LIMIT_MS = 80;
const FEEDBACK_LIMIT_MS = 150;

type SetupState = 'idle' | 'starting' | 'ready' | 'error';

interface LastMetric {
  cueNo: number;
  attempt: number;
  tailDeltaMs: number;
  feedbackMs: number;
  confirmDelayMs: number;
  clientCueMs: number;
  responseDurationMs: number;
  responseRmsDb: number | null;
  reReadAtMs: number | null;
}

export default function RehearsalActorPage() {
  const [scripts, setScripts] = useState<RehearsalScript[]>([]);
  const [scriptId, setScriptId] = useState('');
  const [sessions, setSessions] = useState<RehearsalSession[]>([]);
  const [session, setSession] = useState<RehearsalSession | null>(null);
  const [setupState, setSetupState] = useState<SetupState>('idle');
  const [phase, setPhase] = useState<RecorderPhase>('idle');
  const [currentCue, setCurrentCue] = useState<number | null>(null);
  const [progress, setProgress] = useState({ elapsed: 0, duration: 0 });
  const [meter, setMeter] = useState(0);
  const [rereadOffset, setRereadOffset] = useState<number | null>(null);
  const [lastMetric, setLastMetric] = useState<LastMetric | null>(null);
  const [toast, setToast] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const recorderRef = useRef<RehearsalRecorder | null>(null);
  const cuesRef = useRef<LoadedCue[]>([]);
  const confirmResolver = useRef<(() => void) | null>(null);
  const stopResolver = useRef<(() => void) | null>(null);
  const rereadFnRef = useRef<(() => void) | null>(null);
  const runningRef = useRef(false);

  const loadScripts = useCallback(async () => {
    const d = await api.get('/api/rehearsal/scripts');
    setScripts(d.scripts);
    setScriptId((prev) => prev || d.scripts[0]?.id || '');
  }, []);

  const loadSessions = useCallback(async () => {
    const d = await api.get('/api/rehearsal/sessions');
    setSessions(d.sessions);
  }, []);

  useEffect(() => {
    loadScripts().catch((e) => setError(e.message));
    loadSessions().catch(console.error);
  }, [loadScripts, loadSessions]);

  // 离开页面时释放麦克风与 AudioContext
  useEffect(() => () => recorderRef.current?.close(), []);

  const script = scripts.find((s) => s.id === scriptId) ?? null;

  const adoptedByCue = useCallback(
    (cueNo: number): RehearsalTake | undefined =>
      session?.adoptedTakes.find((t) => t.cueNo === cueNo),
    [session],
  );

  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(''), 2600);
  };

  // ---------- 本地练习：仅试听提示，不录音 ----------
  const practiceAudioRef = useRef<HTMLAudioElement | null>(null);
  const [practiceCue, setPracticeCue] = useState<number | null>(null);
  const practicePlay = async (cueNo: number) => {
    if (!script) return;
    const cue = script.cues.find((c) => c.no === cueNo);
    if (!cue) return;
    const el = practiceAudioRef.current;
    if (!el) return;
    el.src = cue.clipUrl;
    setPracticeCue(cueNo);
    await el.play();
  };

  // ---------- 开始：建会话 + 麦克风 + 预解码提示音 ----------
  const start = async () => {
    if (!script) return;
    setSetupState('starting');
    setError('');
    try {
      const created = await api.post('/api/rehearsal/sessions', { scriptId: script.id });
      const sess: RehearsalSession = created.session;
      const recorder = await RehearsalRecorder.create();
      const loaded = await recorder.loadCues(
        script.cues.map((c) => ({ no: c.no, durationMs: c.durationMs, clipUrl: c.clipUrl })),
      );
      recorderRef.current = recorder;
      cuesRef.current = loaded;
      setSession(sess);
      setSetupState('ready');
      showToast('麦克风就绪，提示音已预载（同角色同版，不可替换）');
      void runCue(1, sess, true);
    } catch (e) {
      setSetupState('error');
      setError((e as Error).message);
    }
  };

  const runCue = async (cueNo: number, sess: RehearsalSession, autoAdvance: boolean) => {
    const recorder = recorderRef.current;
    const cue = cuesRef.current.find((c) => c.no === cueNo);
    if (!recorder || !cue || runningRef.current) return;
    runningRef.current = true;
    setCurrentCue(cueNo);
    setRereadOffset(null);
    setLastMetric(null);
    setProgress({ elapsed: 0, duration: cue.nominalMs });
    try {
      const result = await recorder.runCue(cue, {
        allowReread: cueNo === 2,
        waitConfirm: () =>
          new Promise<void>((resolve) => {
            confirmResolver.current = resolve;
          }),
        waitStop: () =>
          new Promise<void>((resolve) => {
            stopResolver.current = resolve;
          }),
        registerReread: (fn) => {
          rereadFnRef.current = fn;
        },
        onPhase: (p) => setPhase(p),
        onCueProgress: (elapsed, duration) => setProgress({ elapsed, duration }),
        onMeter: (level) => setMeter(level),
        onReread: (offset) => {
          setRereadOffset(offset);
          showToast(`已在第二段提示第 ${(offset / 1000).toFixed(2)}s 重读说明`);
        },
      });

      // 上传本段（提示音轨仍引用台本原文件，回应为本段录音）
      setBusy(true);
      const form = new FormData();
      const ext = result.mimeType.includes('ogg') ? 'ogg' : result.mimeType.includes('mp4') ? 'mp4' : 'webm';
      form.append('response', result.blob, `cue${cueNo}.${ext}`);
      form.append('cueNo', String(cueNo));
      form.append('attempt', String(sess.adoptedTakes.filter((t) => t.cueNo === cueNo).length + 1));
      form.append('confirmDelayMs', String(result.confirmDelayMs));
      form.append('feedbackMs', String(result.feedbackMs));
      form.append('clientCueMs', String(result.clientCueMs));
      if (result.reReadAtMs !== null) form.append('reReadAtMs', String(result.reReadAtMs));
      const saved = await api.postForm(`/api/rehearsal/sessions/${sess.id}/takes`, form);
      setSession(saved.session);
      setLastMetric({
        cueNo,
        attempt: saved.session.adoptedTakes.find((t: RehearsalTake) => t.cueNo === cueNo)?.attempt ?? 1,
        tailDeltaMs: result.tailDeltaMs,
        feedbackMs: result.feedbackMs,
        confirmDelayMs: result.confirmDelayMs,
        clientCueMs: result.clientCueMs,
        responseDurationMs: result.responseDurationMs,
        responseRmsDb: result.responseRmsDb,
        reReadAtMs: result.reReadAtMs,
      });
      showToast(`第 ${cueNo} 段已保存（反馈 ${result.feedbackMs}ms，尾点误差 ${result.tailDeltaMs}ms）`);

      // 自动推进下一段（重录第二段时不推进）
      if (autoAdvance && cueNo < 3) {
        setTimeout(() => void runCue(cueNo + 1, saved.session, true), 400);
      } else {
        setPhase('done');
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      runningRef.current = false;
      setBusy(false);
      confirmResolver.current = null;
      stopResolver.current = null;
      rereadFnRef.current = null;
    }
  };

  const confirmSpeak = () => confirmResolver.current?.();
  const stopResponse = () => stopResolver.current?.();
  const rereadInstruction = () => rereadFnRef.current?.();

  // 仅重录第二段（不自动推进，第一、三段不受影响）
  const rerecordCue2 = async () => {
    if (!session || runningRef.current) return;
    setError('');
    await runCue(2, session, false);
    await loadSessions();
  };

  const saveWhole = async () => {
    if (!session) return;
    const d = await api.post(`/api/rehearsal/sessions/${session.id}/save`, {
      timeline: session.timeline,
    });
    setSession(d.session);
    showToast('整场已保存（草稿，可继续练习）');
    await loadSessions();
  };

  const submitAudition = async () => {
    if (!session) return;
    const d = await api.post(`/api/rehearsal/sessions/${session.id}/submit`, {
      timeline: session.timeline,
    });
    setSession(d.session);
    showToast('试演已提交，评委可逐段回查');
    await loadSessions();
  };

  const withdraw = async () => {
    if (!session) return;
    const d = await api.post(`/api/rehearsal/sessions/${session.id}/withdraw`, {});
    setSession(d.session);
    await loadSessions();
  };

  const allThree = session ? [1, 2, 3].every((n) => adoptedByCue(n)) : false;
  const cue2Attempts = session?.takes.filter((t) => t.cueNo === 2).length ?? 0;
  const canRerecord2 =
    !!session && session.status === 'draft' && allThree && cue2Attempts < 2 && !runningRef.current;
  const cue2NearEnd =
    currentCue === 2 && phase === 'cue' && progress.elapsed >= progress.duration * 0.75;

  return (
    <div className="page rehearsal-page">
      <h2>演员对戏 · 本地练习 / 录制 / 试演提交</h2>
      {error && <p className="error">{error}</p>}

      <section>
        <h3>选择台本（音轨与台本同角色、同版）</h3>
        <div className="upload-row">
          <select
            data-testid="rehearsal-script-select"
            value={scriptId}
            disabled={setupState === 'ready'}
            onChange={(e) => setScriptId(e.target.value)}
          >
            {scripts.map((s) => (
              <option key={s.id} value={s.id}>
                {s.title}
              </option>
            ))}
          </select>
          {setupState !== 'ready' && (
            <button
              className="btn btn-primary"
              data-testid="rehearsal-start"
              disabled={!script || setupState === 'starting'}
              onClick={start}
            >
              {setupState === 'starting' ? '准备麦克风…' : '开始对戏（练习+录制）'}
            </button>
          )}
          {session && (
            <span className="muted" data-testid="session-status" data-status={session.status}>
              会话状态：{session.status === 'draft' ? '草稿' : session.status === 'submitted' ? '已提交' : '已撤回'}
            </span>
          )}
        </div>
      </section>

      {script && (
        <section>
          <h3>六行对白与三段提示（提示时长 2s / 4s / 3s）</h3>
          <ul className="script-lines" data-testid="script-lines">
            {script.lines.map((line) => {
              const cue = script.cues.find((c) => c.lineNo === line.no - 1);
              // 边录边切换台本：提示/等待期高亮对手行，回应期高亮对应演员行
              const activeCue = script.cues.find((c) => c.no === currentCue);
              const activeLineNo =
                activeCue && (phase === 'cue' || phase === 'await-confirm')
                  ? activeCue.lineNo + 1
                  : activeCue && phase === 'response'
                    ? activeCue.lineNo + 2
                    : null;
              const active = activeLineNo === line.no;
              return (
                <li
                  key={line.no}
                  data-testid={`script-line-${line.no}`}
                  data-speaker={line.speaker}
                  data-active={active ? 'true' : 'false'}
                  className={`script-line ${line.speaker === 'partner' ? 'partner' : 'actor'}`}
                >
                  <b>{line.speaker === 'partner' ? '对手' : '我（演员）'}：</b>
                  {line.text}
                  {cue && (
                    <button
                      className="btn btn-ghost practice-btn"
                      data-testid={`practice-cue-${cue.no}`}
                      data-playing={practiceCue === cue.no ? 'true' : 'false'}
                      onClick={() => void practicePlay(cue.no)}
                    >
                      试听提示{cue.no}（{cue.durationMs / 1000}s）
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {setupState === 'ready' && session && (
        <section className="recorder-panel">
          <h3>录制控制台</h3>
          <div
            className="phase-badge"
            data-testid="rehearsal-phase"
            data-phase={phase}
            data-cue={currentCue ?? ''}
          >
            当前：{phase === 'idle' ? '待命' : phase === 'cue' ? `播放第 ${currentCue} 段提示` :
              phase === 'await-confirm' ? `第 ${currentCue} 段提示结束，请确认接话` :
              phase === 'response' ? `录制第 ${currentCue} 段回应` : '三段完成'}
          </div>

          <div className="cue-progress" data-testid="cue-progress"
            data-elapsed={Math.round(progress.elapsed)}
            data-duration={Math.round(progress.duration)}>
            <div className="cue-progress-bar" style={{ width: `${progress.duration ? (progress.elapsed / progress.duration) * 100 : 0}%` }} />
          </div>

          <div className="meter-row">
            <span className="muted">麦克风音量</span>
            <div className="meter" data-testid="mic-meter" data-level={meter.toFixed(3)}>
              <div className="meter-fill" style={{ width: `${meter * 100}%` }} />
            </div>
          </div>

          <div className="control-row">
            <button
              className="btn btn-primary"
              data-testid="confirm-btn"
              disabled={phase !== 'await-confirm'}
              onClick={confirmSpeak}
            >
              确认接话（第 {currentCue} 段）
            </button>
            <button
              className="btn"
              data-testid="stop-btn"
              disabled={phase !== 'response'}
              onClick={stopResponse}
            >
              结束本段
            </button>
            <button
              className="btn"
              data-testid="reread-btn"
              disabled={!cue2NearEnd}
              onClick={rereadInstruction}
            >
              重读说明（仅第二段提示尾声）
            </button>
          </div>
          {rereadOffset !== null && (
            <p className="muted" data-testid="reread-mark">
              第二段提示第 {(rereadOffset / 1000).toFixed(2)}s 重读说明
            </p>
          )}
        </section>
      )}

      {session && (
        <section>
          <h3>逐段时间线与来源回查</h3>
          <table className="data-table" data-testid="take-table">
            <thead>
              <tr>
                <th>段</th><th>采用次数</th><th>提示标称/实测(ms)</th><th>尾点误差</th>
                <th>确认等待(ms)</th><th>反馈(ms)</th><th>回应时长(ms)</th><th>回应音量(dBFS)</th><th>音轨</th>
              </tr>
            </thead>
            <tbody>
              {[1, 2, 3].map((n) => {
                const t = adoptedByCue(n);
                const attempts = session.takes.filter((x) => x.cueNo === n);
                return (
                  <tr key={n} data-testid={`adopted-take-${n}`}
                    data-attempt={t?.attempt ?? ''}
                    data-locked={n === 2 ? 'false' : 'true'}
                    data-cue-url={t?.cueClipUrl ?? ''}
                    data-resp-url={t?.responseClipUrl ?? ''}>
                    <td>第 {n} 段（{NOMINAL_MS[n] / 1000}s 提示）</td>
                    <td>{attempts.length} 次{attempts.length > 1 ? '（已局部重录）' : ''}</td>
                    <td>{t ? `${NOMINAL_MS[n]} / ${t.cueDurationMs}` : '—'}</td>
                    <td>
                      {t ? (
                        <span data-tail-delta={t.tailDeltaMs ?? ''}
                          className={Math.abs(t.tailDeltaMs ?? 0) <= TAIL_LIMIT_MS ? 'ok' : 'bad'}>
                          {t.tailDeltaMs} ms
                        </span>
                      ) : '—'}
                    </td>
                    <td>{t?.confirmDelayMs ?? '—'}</td>
                    <td>
                      {t ? (
                        <span data-feedback={t.feedbackMs ?? ''}
                          className={(t.feedbackMs ?? 0) <= FEEDBACK_LIMIT_MS ? 'ok' : 'bad'}>
                          {t.feedbackMs}
                        </span>
                      ) : '—'}
                    </td>
                    <td>{t?.responseDurationMs ?? '—'}</td>
                    <td>{t?.responseRmsDb === null || t?.responseRmsDb === undefined ? '—' : t.responseRmsDb.toFixed(1)}</td>
                    <td>
                      {t && (
                        <>
                          <audio controls src={t.cueClipUrl} data-testid={`cue-audio-${n}`} />
                          <audio controls src={t.responseClipUrl} data-testid={`resp-audio-${n}`} />
                        </>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>

          <h3>时间线事件（逐段来源，含重读标记）</h3>
          <ul className="timeline-list" data-testid="timeline-list">
            {(session.timeline as RehearsalTimelineEvent[]).map((ev, i) => (
              <li key={i} data-testid="timeline-event"
                data-cue={ev.cueNo}
                data-attempt={ev.attempt}
                data-reread={ev.reReadAtMs ?? ''}>
                第{ev.cueNo}段 · 第{ev.attempt}次 · 提示 {ev.measuredCueMs}ms（标称 {ev.nominalCueMs}，
                尾差 {ev.tailDeltaMs}ms）· 确认等待 {ev.confirmDelayMs}ms · 反馈 {ev.feedbackMs}ms
                {ev.reReadAtMs !== null ? ` · 重读说明@${ev.reReadAtMs}ms` : ''}
              </li>
            ))}
            {session.timeline.length === 0 && <li className="muted">暂无录制事件</li>}
          </ul>

          <div className="control-row">
            <button className="btn" data-testid="rerecord-cue2" disabled={!canRerecord2} onClick={() => void rerecordCue2()}>
              只重录第二段（第一、三段保持原样）
            </button>
            <button className="btn" data-testid="save-session" disabled={session.status !== 'draft' || busy} onClick={() => void saveWhole()}>
              整场保存
            </button>
            <button className="btn btn-primary" data-testid="submit-audition" disabled={!allThree || session.status !== 'draft'} onClick={() => void submitAudition()}>
              提交试演
            </button>
            {session.status === 'submitted' && (
              <button className="btn btn-ghost" data-testid="withdraw-session" onClick={() => void withdraw()}>
                撤回试演
              </button>
            )}
          </div>
        </section>
      )}

      <section>
        <h3>我的对戏会话</h3>
        <table className="data-table" data-testid="rehearsal-sessions">
          <thead><tr><th>台本</th><th>状态</th><th>段数</th><th>更新时间</th><th></th></tr></thead>
          <tbody>
            {sessions.map((s) => (
              <tr key={s.id} data-session-id={s.id} data-status={s.status}>
                <td>{s.script.title}</td>
                <td>{s.status === 'draft' ? '草稿' : s.status === 'submitted' ? '已提交' : '已撤回'}</td>
                <td>{s.adoptedTakes.length}/3</td>
                <td>{new Date(s.updatedAt).toLocaleString('zh-CN')}</td>
                <td><Link className="link" to={`/rehearsal/session/${s.id}`}>查看</Link></td>
              </tr>
            ))}
            {sessions.length === 0 && <tr><td colSpan={5} className="muted">暂无会话</td></tr>}
          </tbody>
        </table>
      </section>

      {lastMetric && (
        <div className="toast" data-testid="last-metric"
          data-tail-delta={lastMetric.tailDeltaMs}
          data-feedback={lastMetric.feedbackMs}>
          第{lastMetric.cueNo}段：尾点误差 {lastMetric.tailDeltaMs}ms（≤80）、
          反馈 {lastMetric.feedbackMs}ms（≤150）、确认等待 {lastMetric.confirmDelayMs}ms
        </div>
      )}
      {toast && <div className="toast" data-testid="toast">{toast}</div>}
      <audio ref={practiceAudioRef} data-testid="practice-audio"
        onEnded={() => setPracticeCue(null)} onPause={() => setPracticeCue(null)} />
    </div>
  );
}
