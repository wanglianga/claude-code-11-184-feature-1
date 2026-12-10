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
