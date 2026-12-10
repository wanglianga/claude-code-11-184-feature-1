import pg from 'pg';

const { Pool } = pg;

export const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL || 'postgres://ccdev:ccdev@127.0.0.1:5432/ccdev',
  max: 8,
});

export async function query<T = any>(text: string, params?: any[]): Promise<T[]> {
  const res = await pool.query(text, params);
  return res.rows as T[];
}

export async function one<T = any>(text: string, params?: any[]): Promise<T | null> {
  const rows = await query<T>(text, params);
  return rows[0] ?? null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('actor','judge')),
  display_name TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS roles (
  key TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  prompts JSONB NOT NULL DEFAULT '[]'
);
CREATE TABLE IF NOT EXISTS submissions (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL REFERENCES users(id),
  role_key TEXT NOT NULL REFERENCES roles(key),
  version INT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('processing','ready','withdrawn','failed')),
  duration_sec REAL,
  original_path TEXT,
  hls_path TEXT,
  sprites JSONB,
  original_bytes BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(actor_id, role_key, version)
);
CREATE TABLE IF NOT EXISTS comments (
  id TEXT PRIMARY KEY,
  submission_id TEXT NOT NULL REFERENCES submissions(id),
  judge_id TEXT NOT NULL REFERENCES users(id),
  time_sec REAL NOT NULL,
  frame_time_sec REAL,
  text TEXT NOT NULL,
  frame_image_path TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS invitations (
  id TEXT PRIMARY KEY,
  submission_id TEXT NOT NULL REFERENCES submissions(id),
  actor_id TEXT NOT NULL REFERENCES users(id),
  judge_id TEXT NOT NULL REFERENCES users(id),
  role_key TEXT NOT NULL,
  message TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- 对戏台本：与角色、版次绑定（同一角色同一版只有一份台本+提示音轨）
CREATE TABLE IF NOT EXISTS rehearsal_scripts (
  id TEXT PRIMARY KEY,
  role_key TEXT NOT NULL REFERENCES roles(key),
  version INT NOT NULL,
  title TEXT NOT NULL,
  lines JSONB NOT NULL,
  cues JSONB NOT NULL,
  UNIQUE(role_key, version)
);
-- 对戏练习/试演会话：draft 可反复保存，submitted 即试演提交
CREATE TABLE IF NOT EXISTS rehearsal_sessions (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL REFERENCES users(id),
  script_id TEXT NOT NULL REFERENCES rehearsal_scripts(id),
  status TEXT NOT NULL CHECK (status IN ('draft','submitted','withdrawn')),
  cue_count INT NOT NULL,
  timeline JSONB NOT NULL DEFAULT '[]',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- 逐段录制：每段提示与回应各一条音轨；attempt=1 首录，cue2 允许 attempt=2 局部重录
CREATE TABLE IF NOT EXISTS rehearsal_takes (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES rehearsal_sessions(id) ON DELETE CASCADE,
  cue_no INT NOT NULL,
  attempt INT NOT NULL,
  cue_clip_path TEXT NOT NULL,
  response_clip_path TEXT NOT NULL,
  cue_duration_ms INT NOT NULL,
  response_duration_ms INT NOT NULL,
  cue_rms_db REAL,
  response_rms_db REAL,
  tail_delta_ms REAL,
  confirm_delay_ms REAL,
  feedback_ms REAL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(session_id, cue_no, attempt)
);
CREATE INDEX IF NOT EXISTS idx_rehearsal_sessions_actor ON rehearsal_sessions(actor_id);
CREATE INDEX IF NOT EXISTS idx_rehearsal_takes_session ON rehearsal_takes(session_id);
`;

export async function migrate() {
  // 容器编排下数据库可能尚未就绪，重试等待
  let lastErr: unknown;
  for (let i = 0; i < 30; i++) {
    try {
      await pool.query(SCHEMA);
      return;
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  throw lastErr;
}
