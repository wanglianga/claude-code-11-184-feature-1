import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, type RehearsalSession } from '../api';

/** 评委对戏评阅大厅：只看已提交试演，进入逐段时间线/来源回查。 */
export default function RehearsalJudgePage() {
  const [sessions, setSessions] = useState<RehearsalSession[]>([]);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    const d = await api.get('/api/rehearsal/sessions');
    setSessions(d.sessions);
  }, []);

  useEffect(() => {
    load().catch((e) => setError(e.message));
  }, [load]);

  return (
    <div className="page">
      <h2>评委对戏评阅（提示与回应逐段核对）</h2>
      {error && <p className="error">{error}</p>}
      <div className="card-row" data-testid="rehearsal-judge-list">
        {sessions.map((s) => (
          <div className="card" key={s.id} data-session-id={s.id} data-status={s.status}>
            <div className="card-title">{s.script.title}</div>
            <div className="muted">
              状态 {s.status === 'submitted' ? '已提交' : s.status} · 采用段数 {s.adoptedTakes.length}/3
            </div>
            <Link className="btn btn-primary" data-testid={`open-rehearsal-${s.id}`} to={`/rehearsal/session/${s.id}`}>
              逐段回查
            </Link>
          </div>
        ))}
        {sessions.length === 0 && <p className="muted">暂无已提交的试演</p>}
      </div>
    </div>
  );
}
