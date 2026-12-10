import { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, type RehearsalSession } from '../api';

const NOMINAL_MS: Record<number, number> = { 1: 2000, 2: 4000, 3: 3000 };
const TAIL_LIMIT_MS = 80;
const FEEDBACK_LIMIT_MS = 150;

/** 对戏会话详情：演员与评委共用，逐段回查提示/回应来源、时间线与指标。 */
export default function RehearsalSessionPage() {
  const { id = '' } = useParams();
  const [s, setS] = useState<RehearsalSession | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    const d = await api.get(`/api/rehearsal/sessions/${id}`);
    setS(d.session);
  }, [id]);

  useEffect(() => {
    load().catch((e) => setError(e.message));
  }, [load]);

  if (error) return <div className="page"><p className="error">{error}</p></div>;
  if (!s) return <div className="loading">加载中…</div>;

  return (
    <div className="page" data-testid="rehearsal-detail" data-session-id={s.id} data-status={s.status}>
      <h2>{s.script.title}</h2>
      <p className="muted">
        角色 {s.script.roleKey} · 版次 v{s.script.version} · 状态
        <b data-testid="detail-status"> {s.status === 'draft' ? '草稿' : s.status === 'submitted' ? '已提交' : '已撤回'}</b>
      </p>

      <section>
        <h3>台本（六行对白）</h3>
        <ul className="script-lines">
          {s.script.lines.map((l) => (
            <li key={l.no} className={`script-line ${l.speaker === 'partner' ? 'partner' : 'actor'}`}
              data-speaker={l.speaker}>
              <b>{l.speaker === 'partner' ? '对手' : '演员'}：</b>{l.text}
            </li>
          ))}
        </ul>
      </section>

      <section>
        <h3>逐段来源回查（第一、三段锁定原样，第二段可含重录）</h3>
        <table className="data-table" data-testid="detail-take-table">
          <thead>
            <tr>
              <th>段</th><th>采用版本</th><th>提示音来源</th><th>回应音来源</th>
              <th>提示标称/实测</th><th>尾点误差(≤80ms)</th><th>反馈(≤150ms)</th><th>试听</th>
            </tr>
          </thead>
          <tbody>
            {[1, 2, 3].map((n) => {
              const t = s.adoptedTakes.find((x) => x.cueNo === n);
              const attempts = s.takes.filter((x) => x.cueNo === n);
              return (
                <tr key={n} data-testid={`detail-take-${n}`}
                  data-attempt={t?.attempt ?? ''}
                  data-locked={n === 2 ? 'false' : 'true'}>
                  <td>第{n}段（{NOMINAL_MS[n] / 1000}s）</td>
                  <td>
                    第 {t?.attempt ?? '—'} 次
                    {n !== 2 && <span className="muted">（锁定，不可重录）</span>}
                    {n === 2 && attempts.length > 1 && <span className="muted">（局部重录后采用第 {t?.attempt} 次）</span>}
                  </td>
                  <td className="clip-path" data-testid={`cue-source-${n}`}>{t?.cueClipUrl ?? '—'}</td>
                  <td className="clip-path" data-testid={`resp-source-${n}`}>{t?.responseClipUrl ?? '—'}</td>
                  <td>{t ? `${NOMINAL_MS[n]} / ${t.cueDurationMs}ms` : '—'}</td>
                  <td>
                    {t ? (
                      <span className={Math.abs(t.tailDeltaMs ?? 0) <= TAIL_LIMIT_MS ? 'ok' : 'bad'}
                        data-testid={`detail-tail-${n}`} data-tail-delta={t.tailDeltaMs ?? ''}>
                        {t.tailDeltaMs} ms
                      </span>
                    ) : '—'}
                  </td>
                  <td>
                    {t ? (
                      <span className={(t.feedbackMs ?? 0) <= FEEDBACK_LIMIT_MS ? 'ok' : 'bad'}
                        data-testid={`detail-feedback-${n}`} data-feedback={t.feedbackMs ?? ''}>
                        {t.feedbackMs} ms
                      </span>
                    ) : '—'}
                  </td>
                  <td>
                    {t && (
                      <>
                        <audio controls src={t.cueClipUrl} data-testid={`detail-cue-audio-${n}`} />
                        <audio controls src={t.responseClipUrl} data-testid={`detail-resp-audio-${n}`} />
                      </>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>

      <section>
        <h3>整场时间线（逐段可回查，含重读标记）</h3>
        <ul className="timeline-list" data-testid="detail-timeline">
          {s.timeline.map((ev, i) => (
            <li key={i} data-testid="detail-timeline-event"
              data-cue={ev.cueNo} data-attempt={ev.attempt} data-reread={ev.reReadAtMs ?? ''}>
              第{ev.cueNo}段 · 第{ev.attempt}次录制 · 提示实测 {ev.measuredCueMs}ms（标称 {ev.nominalCueMs}ms，
              尾差 {ev.tailDeltaMs}ms）· 确认等待 {ev.confirmDelayMs}ms · 操作反馈 {ev.feedbackMs}ms ·
              回应 {ev.responseDurationMs}ms / {ev.responseRmsDb === null ? '静音' : `${ev.responseRmsDb.toFixed(1)}dBFS`}
              {ev.reReadAtMs !== null ? ` · 第二段尾声重读说明@${ev.reReadAtMs}ms` : ''}
            </li>
          ))}
          {s.timeline.length === 0 && <li className="muted">暂无事件</li>}
        </ul>
      </section>

      <Link className="btn btn-ghost" to={s.viewerRole === 'judge' ? '/judge' : '/actor'}>返回</Link>
    </div>
  );
}
