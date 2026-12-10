export interface User {
  id: string;
  username: string;
  role: 'actor' | 'judge';
  displayName: string;
}

export interface Role {
  key: string;
  name: string;
  description: string;
  prompts: [number, string][];
}

export interface SpriteMeta {
  interval: number;
  cols: number;
  rows: number;
  perSheet: number;
  w: number;
  h: number;
  sheets: number;
  urlPattern: string;
}

export interface Submission {
  id: string;
  roleKey: string;
  roleName: string;
  version: number;
  status: 'processing' | 'ready' | 'withdrawn' | 'failed';
  durationSec: number | null;
  originalBytes: number | null;
  createdAt: string;
  actor: { username: string; displayName: string };
  commentCount?: number;
  hlsUrl: string | null;
  originalUrl: string | null;
  sprites: SpriteMeta | null;
}

export interface CommentItem {
  id: string;
  submissionId: string;
  timeSec: number;
  frameTimeSec: number | null;
  text: string;
  frameUrl: string;
  createdAt: string;
  judge: { username?: string; displayName: string };
  roleName?: string;
  version?: number;
  actorName?: string;
}

export interface Invitation {
  id: string;
  message: string;
  created_at: string;
  role_name: string;
  version: number;
  judge?: { displayName: string };
  actor_name?: string;
}

// ---------- 对戏（本地练习 / 录制 / 试演提交） ----------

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
  measuredMs?: number;
  rmsDb?: number | null;
  clipUrl: string;
}

export interface RehearsalScript {
  id: string;
  roleKey: string;
  version: number;
  title: string;
  lines: RehearsalLine[];
  cues: RehearsalCue[];
}

export interface RehearsalTake {
  id: string;
  cueNo: number;
  attempt: number;
  cueClipUrl: string;
  responseClipUrl: string;
  cueDurationMs: number;
  responseDurationMs: number;
  cueRmsDb: number | null;
  responseRmsDb: number | null;
  tailDeltaMs: number | null;
  confirmDelayMs: number | null;
  feedbackMs: number | null;
  recordedAt: string;
}

export interface RehearsalTimelineEvent {
  cueNo: number;
  attempt: number;
  nominalCueMs: number;
  measuredCueMs: number;
  clientCueMs: number | null;
  tailDeltaMs: number;
  confirmDelayMs: number | null;
  feedbackMs: number | null;
  responseDurationMs: number;
  responseRmsDb: number | null;
  reReadAtMs: number | null;
  at: string;
}

export interface RehearsalSession {
  id: string;
  status: 'draft' | 'submitted' | 'withdrawn';
  cueCount: number;
  timeline: RehearsalTimelineEvent[];
  createdAt: string;
  updatedAt: string;
  script: RehearsalScript;
  takes: RehearsalTake[];
  adoptedTakes: RehearsalTake[];
  viewerRole: 'actor' | 'judge';
}

async function request(path: string, init?: RequestInit) {
  const res = await fetch(path, { credentials: 'same-origin', ...init });
  if (!res.ok) {
    const body = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(body.error || `请求失败 ${res.status}`);
  }
  return res.json();
}

export const api = {
  get: (path: string) => request(path),
  post: (path: string, body?: unknown) =>
    request(path, {
      method: 'POST',
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),
  postForm: (path: string, form: FormData) =>
    request(path, { method: 'POST', body: form }),
};
