// Decides when a person starts and stops talking (docs/20-AI.md §4.4). One Ear per speaker.
import { CALL_RATE, dbfs, FRAME_MS, Resampler, rms, STT_RATE, toFloat, toInt16 } from "./audio.js";
import { looksUnfinished } from "./text.js";

/** Says whether a 20 ms frame (48 kHz mono) contains speech. Called for every frame, in order. */
export type VoiceDetector = (frame: Int16Array) => boolean;

const FLOOR_FRAMES = 100;
const FLOOR_MIN_DB = -65;
const THRESHOLD_MIN_DB = -50;
const ABOVE_FLOOR_DB = 12;

/** Loudness against the background noise, which is the quietest moment of the last two seconds. */
export function energyDetector(): VoiceDetector {
  const recent: number[] = [];
  return (frame) => {
    const db = Math.max(FLOOR_MIN_DB, dbfs(rms(frame, 32768)));
    recent.push(db);
    if (recent.length > FLOOR_FRAMES) recent.shift();
    // Until there is something to compare with, assume a quiet line.
    const floor = recent.length < 10 ? FLOOR_MIN_DB : Math.min(...recent);
    return db > Math.max(THRESHOLD_MIN_DB, floor + ABOVE_FLOOR_DB);
  };
}

export const UNFINISHED_PAUSE_MS = 1400;
const PRE_ROLL_FRAMES = 20;
const EARLY_MS = 300;
const MAX_EARLY = 4;
const STALL_MS = 150;
const MAX_GAP_MS = 1000;
const MAX_PART_MS = 30_000;
/** Shorter sounds are clicks and coughs. */
const MIN_VOICED_MS = 100;

export interface EarOptions {
  detector: VoiceDetector;
  /** 16 kHz samples. Rejects when the audio could not be transcribed. */
  transcribe: (pcm: Int16Array, signal: AbortSignal) => Promise<string>;
  /** Pause that ends a turn. Read whenever it is needed, so settings can change during a call. */
  pauseMs: () => number;
  /** False: transcribe only when the turn is over, one request per turn. Default true. */
  early?: () => boolean;
  onStart: () => void;
  /** Called for every frame with speech; `ms` is the amount of speech in this turn so far. */
  onVoice: (ms: number) => void;
  /** The turn is over. "" means that nothing was said, null that transcribing failed. */
  onEnd: (text: string | null) => void;
}

interface Attempt {
  controller: AbortController;
  /** undefined while running, null after a failure. */
  text: string | null | undefined;
}

export class Ear {
  private readonly down = new Resampler(CALL_RATE, STT_RATE);
  private recent: Int16Array[] = [];
  private flags: boolean[] = [];
  private audio: Int16Array[] | null = null;
  private audioMs = 0;
  private voicedMs = 0;
  private silentMs = 0;
  private early = 0;
  private attempt: Attempt | null = null;
  /** Finished 30 second parts of a very long turn. */
  private parts: Promise<string | null>[] = [];
  private partSignal = new AbortController();
  private nextTimestamp: number | null = null;
  private lastFrameAt = 0;
  private stalledMs = 0;
  private closed = false;

  constructor(private readonly o: EarOptions) {}

  get talking(): boolean {
    return this.audio !== null;
  }

  /** One decoded frame. `timestamp` is the RTP timestamp in 48 kHz samples. */
  push(frame: Int16Array, timestamp: number, now: number): void {
    if (this.closed) return;
    if (this.nextTimestamp !== null) {
      // Timestamps wrap at 32 bits. A negative gap is a late packet or a restarted sender.
      const gapMs = (((timestamp - this.nextTimestamp) | 0) / CALL_RATE) * 1000;
      if (gapMs >= FRAME_MS) {
        this.append(new Int16Array(Math.round((Math.min(gapMs, MAX_GAP_MS) / 1000) * STT_RATE)));
        this.silence(Math.max(0, gapMs - this.stalledMs));
      }
    }
    this.nextTimestamp = (timestamp + frame.length) >>> 0;
    this.lastFrameAt = now;
    this.stalledMs = 0;

    const ms = (frame.length / CALL_RATE) * 1000;
    const voice = this.o.detector(frame);
    this.flags.push(voice);
    if (this.flags.length > 5) this.flags.shift();
    this.append(toInt16(this.down.push(toFloat(frame))));

    if (!this.audio) {
      if (this.flags.filter(Boolean).length < 3) return;
      this.audio = this.recent;
      this.recent = [];
      this.audioMs = (this.audio.reduce((n, a) => n + a.length, 0) / STT_RATE) * 1000;
      this.voicedMs = 3 * ms;
      this.silentMs = 0;
      this.early = 0;
      this.o.onStart();
      this.o.onVoice(this.voicedMs);
      return;
    }
    if (voice) this.voicedMs += ms;
    if (voice && this.flags.slice(-3).filter(Boolean).length >= 2) {
      // Talking goes on: what was transcribed so far is only a part.
      this.silentMs = 0;
      this.dropAttempt();
      this.o.onVoice(this.voicedMs);
      if (this.audioMs >= MAX_PART_MS) this.cutPart();
    } else {
      this.silence(ms);
    }
  }

  /** Call regularly: a muted microphone sends nothing at all, which is silence too. */
  tick(now: number): void {
    if (!this.audio || now - this.lastFrameAt < STALL_MS) return;
    const ms = now - this.lastFrameAt - this.stalledMs;
    this.stalledMs += ms;
    this.silence(ms);
  }

  close(): void {
    this.closed = true;
    this.dropAttempt();
    this.partSignal.abort();
    this.audio = null;
  }

  private append(pcm: Int16Array): void {
    if (!pcm.length) return;
    if (this.audio) {
      this.audio.push(pcm);
      this.audioMs += (pcm.length / STT_RATE) * 1000;
    } else {
      this.recent.push(pcm);
      if (this.recent.length > PRE_ROLL_FRAMES) this.recent.shift();
    }
  }

  private silence(ms: number): void {
    if (!this.audio) return;
    this.silentMs += ms;
    this.check();
  }

  private check(): void {
    if (!this.audio) return;
    const pause = this.o.pauseMs();
    if (this.voicedMs < MIN_VOICED_MS && !this.parts.length) {
      if (this.silentMs >= Math.min(pause, EARLY_MS)) this.end("");
      return;
    }
    if (!this.attempt) {
      // Transcribing during the pause saves its time. Hesitant speakers would make this expensive, so it is limited.
      if (this.silentMs >= pause || (this.silentMs >= EARLY_MS && this.early < MAX_EARLY && (this.o.early?.() ?? true))) this.start();
      return;
    }
    const { text } = this.attempt;
    if (text === undefined || this.silentMs < pause) return;
    if (text && looksUnfinished(text) && this.silentMs < Math.max(pause, UNFINISHED_PAUSE_MS)) return;
    this.end(text);
  }

  private start(): void {
    const attempt: Attempt = { controller: new AbortController(), text: undefined };
    this.attempt = attempt;
    this.early++;
    const last = this.o.transcribe(join(this.audio!), attempt.controller.signal);
    void Promise.all([...this.parts, last.catch(() => null)]).then((texts) => {
      if (this.attempt !== attempt) return;
      const known = texts.filter((t) => t !== null);
      attempt.text = known.length ? known.map((t) => t.trim()).filter(Boolean).join(" ") : null;
      this.check();
    });
  }

  private cutPart(): void {
    this.parts.push(this.o.transcribe(join(this.audio!), this.partSignal.signal).catch(() => null));
    this.audio = [];
    this.audioMs = 0;
  }

  private dropAttempt(): void {
    this.attempt?.controller.abort();
    this.attempt = null;
  }

  private end(text: string | null): void {
    this.audio = null;
    this.attempt = null;
    this.parts = [];
    this.flags = [];
    this.o.onEnd(text);
  }
}

function join(chunks: Int16Array[]): Int16Array {
  const out = new Int16Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}
