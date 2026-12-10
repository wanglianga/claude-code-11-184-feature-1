/**
 * 对戏录制引擎（框架无关）。
 *
 * 计时基准：提示音用 AudioBufferSourceNode 在 AudioContext 硬件时钟上调度，
 * 采样精确；提示尾点 = 起始 contextTime + buffer.duration，与台本标称时长
 * （2s/4s/3s）之差即尾点误差。回应录音用 MediaRecorder，确认接话点击到
 * recorder.onstart 的间隔即操作反馈时延。
 */

export interface LoadedCue {
  no: number;
  nominalMs: number;
  buffer: AudioBuffer;
  url: string;
}

export interface CueRunResult {
  cueNo: number;
  blob: Blob;
  mimeType: string;
  /** 客户端实测提示音时长（ms），与标称值比较 */
  clientCueMs: number;
  /** 提示尾点误差：实测 - 标称（ms） */
  tailDeltaMs: number;
  /** 提示尾点 -> 演员确认接话 的等待（ms） */
  confirmDelayMs: number;
  /** 确认点击 -> 录音实际开始 的反馈时延（ms） */
  feedbackMs: number;
  /** 第二段提示播放中"重读说明"的相对时点（ms），未重读为 null */
  reReadAtMs: number | null;
  /** 回应录音解码时长（ms）与客户端 RMS(dBFS) */
  responseDurationMs: number;
  responseRmsDb: number | null;
}

export type RecorderPhase = 'idle' | 'cue' | 'await-confirm' | 'response' | 'done';

export interface RunCallbacks {
  onPhase?: (phase: RecorderPhase, cueNo: number) => void;
  onMeter?: (level01: number, rmsDb: number | null) => void;
  onReread?: (offsetMs: number) => void;
  /** 提示播放进度（ms），用于"快结束时重读"与高亮切换 */
  onCueProgress?: (elapsedMs: number, durationMs: number) => void;
  /** 提供确认接话的 Promise：UI 按钮触发 resolve */
  waitConfirm: () => Promise<void>;
  /** 提供停止录音的 Promise：UI 按钮触发 resolve */
  waitStop: () => Promise<void>;
  /** 是否允许重读说明（仅第二段） */
  allowReread: boolean;
  registerReread?: (fn: () => void) => void;
}

export class RehearsalRecorder {
  ctx: AudioContext;
  private stream: MediaStream;
  private recorder: MediaRecorder | null = null;
  private analyser: AnalyserNode;
  private source: MediaStreamAudioSourceNode;
  private meterRaf = 0;
  private chunks: Blob[] = [];
  readonly mimeType: string;

  constructor(ctx: AudioContext, stream: MediaStream) {
    this.ctx = ctx;
    this.stream = stream;
    this.source = ctx.createMediaStreamSource(stream);
    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 2048;
    this.source.connect(this.analyser);
    const candidates = [
      'audio/webm;codecs=opus',
      'audio/webm',
      'audio/ogg;codecs=opus',
      'audio/mp4',
    ];
    this.mimeType = candidates.find((t) => MediaRecorder.isTypeSupported(t)) ?? '';
  }

  static async create(): Promise<RehearsalRecorder> {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
    const Ctx = window.AudioContext || (window as any).webkitAudioContext;
    const ctx = new Ctx({ latencyHint: 'interactive' });
    if (ctx.state === 'suspended') await ctx.resume();
    return new RehearsalRecorder(ctx, stream);
  }

  /** 预取并解码三段提示音（同一角色同一版，不可变），保证调度时零网络抖动。 */
  async loadCues(cues: { no: number; durationMs: number; clipUrl: string }[]): Promise<LoadedCue[]> {
    const out: LoadedCue[] = [];
    for (const c of cues) {
      const res = await fetch(c.clipUrl);
      const arr = await res.arrayBuffer();
      const buffer = await this.ctx.decodeAudioData(arr.slice(0));
      out.push({ no: c.no, nominalMs: c.durationMs, buffer, url: c.clipUrl });
    }
    return out;
  }

  private startMeter(cb: RunCallbacks['onMeter']) {
    const buf = new Uint8Array(this.analyser.fftSize);
    const tick = () => {
      this.analyser.getByteTimeDomainData(buf);
      let sumSq = 0;
      for (let i = 0; i < buf.length; i++) {
        const v = (buf[i] - 128) / 128;
        sumSq += v * v;
      }
      const rms = Math.sqrt(sumSq / buf.length);
      const db = rms > 0 ? 20 * Math.log10(rms) : null;
      cb?.(Math.min(1, rms * 3), db);
      this.meterRaf = requestAnimationFrame(tick);
    };
    tick();
  }

  private stopMeter() {
    cancelAnimationFrame(this.meterRaf);
  }

  /** 解码录音 Blob，得精确时长与整段 RMS(dBFS)。 */
  private async analyzeBlob(blob: Blob): Promise<{ durationMs: number; rmsDb: number | null }> {
    const arr = await blob.arrayBuffer();
    const ac = new OfflineAudioContext(1, 1, 48000);
    const buf = await ac.decodeAudioData(arr.slice(0));
    const data = buf.getChannelData(0);
    let sumSq = 0;
    for (let i = 0; i < data.length; i++) sumSq += data[i] * data[i];
    const rms = Math.sqrt(sumSq / Math.max(1, data.length));
    return {
      durationMs: Math.round(buf.duration * 1000),
      rmsDb: rms > 0 ? 20 * Math.log10(rms) : null,
    };
  }

  async runCue(cue: LoadedCue, cb: RunCallbacks): Promise<CueRunResult> {
    const ctx = this.ctx;
    // ---- 播放对手提示（采样精确调度） ----
    cb.onPhase?.('cue', cue.no);
    const src = ctx.createBufferSource();
    src.buffer = cue.buffer;
    src.connect(ctx.destination);
    const startCtx = ctx.currentTime + 0.06;
    src.start(startCtx);
    const cueEndCtx = startCtx + cue.buffer.duration;
    const clientCueMs = Math.round(cue.buffer.duration * 1000);

    let reReadAtMs: number | null = null;
    cb.registerReread?.(() => {
      if (!cb.allowReread) return;
      const off = Math.max(0, (ctx.currentTime - startCtx) * 1000);
      reReadAtMs = Math.round(off);
      cb.onReread?.(reReadAtMs);
    });

    // 进度回调，直到提示播完
    await new Promise<void>((resolve) => {
      const timer = window.setInterval(() => {
        const elapsed = Math.max(0, (ctx.currentTime - startCtx) * 1000);
        cb.onCueProgress?.(Math.min(elapsed, clientCueMs), clientCueMs);
        if (ctx.currentTime >= cueEndCtx) {
          window.clearInterval(timer);
          resolve();
        }
      }, 40);
    });
    cb.onCueProgress?.(clientCueMs, clientCueMs);

    // ---- 听完才允许确认接话 ----
    cb.onPhase?.('await-confirm', cue.no);
    await cb.waitConfirm();
    const confirmDelayMs = Math.round(Math.max(0, (ctx.currentTime - cueEndCtx) * 1000));

    // ---- 开始录回应，测操作反馈时延 ----
    const clickPerf = performance.now();
    this.chunks = [];
    const rec = new MediaRecorder(this.stream, this.mimeType ? { mimeType: this.mimeType } : undefined);
    this.recorder = rec;
    const started = new Promise<void>((resolve) => rec.addEventListener('start', () => resolve(), { once: true }));
    rec.ondataavailable = (e) => {
      if (e.data.size > 0) this.chunks.push(e.data);
    };
    rec.start(250);
    await started;
    const feedbackMs = Math.round(performance.now() - clickPerf);

    cb.onPhase?.('response', cue.no);
    this.startMeter(cb.onMeter);
    await cb.waitStop();
    this.stopMeter();

    const stopped = new Promise<Blob>((resolve) => {
      rec.onstop = () => resolve(new Blob(this.chunks, { type: rec.mimeType || this.mimeType || 'audio/webm' }));
    });
    rec.stop();
    const blob = await stopped;
    cb.onPhase?.('done', cue.no);

    const { durationMs, rmsDb } = await this.analyzeBlob(blob);
    return {
      cueNo: cue.no,
      blob,
      mimeType: rec.mimeType || this.mimeType || 'audio/webm',
      clientCueMs,
      tailDeltaMs: clientCueMs - cue.nominalMs,
      confirmDelayMs,
      feedbackMs,
      reReadAtMs,
      responseDurationMs: durationMs,
      responseRmsDb: rmsDb,
    };
  }

  close() {
    this.stopMeter();
    try {
      this.recorder?.stop();
    } catch {
      /* 已停止 */
    }
    this.stream.getTracks().forEach((t) => t.stop());
    void this.ctx.close();
  }
}
