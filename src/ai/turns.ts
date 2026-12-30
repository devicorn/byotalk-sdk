// Decides when a person starts and stops talking (docs/20-AI.md §4.4). One Ear per speaker.
import { CALL_RATE, dbfs, FRAME_MS, Resampler, rms, STT_RATE, toFloat, toInt16 } from "./audio.js";
import { looksFinished, looksUnfinished } from "./text.js";

/** Says whether a 20 ms frame (48 kHz mono) contains speech. Called for every frame, in order. */
export type VoiceDetector = (frame: Int16Array) => boolean;

const FLOOR_FRAMES = 250;
const FLOOR_MIN_DB = -65;
/** Louder rooms than this do not make the agent deaf: there the pitch decides. */
const FLOOR_MAX_DB = -45;
const THRESHOLD_MIN_DB = -50;
const ABOVE_FLOOR_DB = 12;
/** Voices in the background are this much quieter than the person at the phone. */
const BELOW_SPEAKER_DB = 25;
const SPEAKER_THRESHOLD_MAX_DB = -40;
/** Speech without pitch (whispering, "sss") counts when it is this loud. */
const LOUD_DB = -35;
const LOUD_ABOVE_FLOOR_DB = 15;
/** Sounds without pitch belong to the word around them for this long. */
const PITCH_HOLD_FRAMES = 12;
const PITCH_MIN = 0.5;

/** How regular the last 40 ms are, 0 to 1. Voices repeat 70 to 400 times a second; noise does not repeat. */
function pitchMeter(): { push: (frame: Int16Array) => void; strength: () => number } {
  const RATE = 4000;
  const x = new Float32Array((RATE * 40) / 1000);
  const step = CALL_RATE / RATE;
  let before = 0;
  let high = 0;
  return {
    push(frame) {
      const n = Math.floor(frame.length / step);
      x.copyWithin(0, n);
      for (let i = 0; i < n; i++) {
        let sum = 0;
        for (let k = 0; k < step; k++) sum += frame[i * step + k]!;
        const v = sum / step;
        // Removes what is below about 100 Hz: hum, wind, a hand on the phone.
        high = 0.855 * (high + v - before);
        before = v;
        x[x.length - n + i] = high;
      }
    },
    strength() {
      const at = (lag: number) => {
        let xy = 0;
        let xx = 0;
        let yy = 0;
        for (let i = lag; i < x.length; i++) {
          const a = x[i]!;
          const b = x[i - lag]!;
          xy += a * b;
          xx += a * a;
          yy += b * b;
        }
        return xx && yy ? xy / Math.sqrt(xx * yy) : 0;
      };
      let best = 0;
      let [a, b] = [at(9), at(10)];
      for (let lag = 11; lag <= 58; lag++) {
        const c = at(lag);
        if (b >= a && b >= c && b > best) best = b;
        [a, b] = [b, c];
      }
      return best;
    },
  };
}

/**
 * Speech is louder than the background of the last five seconds and has a pitch. The background is not the quietest
 * moment: noise suppression in phones drops to nothing now and then, which would make every other sound look loud.
 */
export function energyDetector(): VoiceDetector {
  const recent: number[] = [];
  const pitch = pitchMeter();
  let sincePitch = Infinity;
  let speaker = -Infinity;
  return (frame) => {
    const db = Math.max(FLOOR_MIN_DB, dbfs(rms(frame, 32768)));
    recent.push(db);
    if (recent.length > FLOOR_FRAMES) recent.shift();
    // Until there is something to compare with, assume a quiet line.
    const floor = recent.length < 10 ? FLOOR_MIN_DB : [...recent].sort((a, b) => a - b)[Math.floor(recent.length / 10)]!;
    pitch.push(frame);
    sincePitch++;
    speaker -= 2 * (FRAME_MS / 1000);
    const threshold = Math.max(THRESHOLD_MIN_DB, Math.min(FLOOR_MAX_DB, floor) + ABOVE_FLOOR_DB, Math.min(SPEAKER_THRESHOLD_MAX_DB, speaker - BELOW_SPEAKER_DB));
    if (db <= threshold) return false;
    if (pitch.strength() >= PITCH_MIN) {
      sincePitch = 0;
      speaker = speaker === -Infinity ? db - 10 : Math.max(speaker, Math.min(db, speaker + 1));
    }
    return sincePitch <= PITCH_HOLD_FRAMES || (db > LOUD_DB && db > floor + LOUD_ABOVE_FLOOR_DB);
  };
}

/** Noise looks regular for a moment. A vowel stays regular for at least this many frames. */
const VOWEL_FRAMES = 3;
/** The ring of a knock dies away faster than this from one frame to the next, a vowel does not. */
const RING_FALL_DB = 3;
const STRICT_PITCH_HOLD_FRAMES = 14;
const STRICT_BELOW_SPEAKER_DB = 20;
const STRICT_SPEAKER_THRESHOLD_MAX_DB = -36;

/**
 * For `calls.noise: "strict"`: only a sound with a pitch that lasts is speech, however loud it is. Taps, wind, typing and
 * people in the background stop the agent less often. The price: it does not hear whispering, and very soft speakers less well.
 */
export function strictDetector(): VoiceDetector {
  const recent: number[] = [];
  const pitch = pitchMeter();
  let vowel = 0;
  let last = FLOOR_MIN_DB;
  let sincePitch = Infinity;
  let speaker = -Infinity;
  return (frame) => {
    const db = Math.max(FLOOR_MIN_DB, dbfs(rms(frame, 32768)));
    recent.push(db);
    if (recent.length > FLOOR_FRAMES) recent.shift();
    const floor = recent.length < 10 ? FLOOR_MIN_DB : [...recent].sort((a, b) => a - b)[Math.floor(recent.length / 10)]!;
    pitch.push(frame);
    const steady = db > last - RING_FALL_DB;
    last = db;
    sincePitch++;
    speaker -= 2 * (FRAME_MS / 1000);
    const threshold = Math.max(THRESHOLD_MIN_DB, Math.min(FLOOR_MAX_DB, floor) + ABOVE_FLOOR_DB, Math.min(STRICT_SPEAKER_THRESHOLD_MAX_DB, speaker - STRICT_BELOW_SPEAKER_DB));
    if (db <= threshold) {
      vowel = 0;
      return false;
    }
    vowel = steady && pitch.strength() >= PITCH_MIN ? vowel + 1 : 0;
    if (vowel >= VOWEL_FRAMES) {
      sincePitch = 0;
      speaker = speaker === -Infinity ? db - 10 : Math.max(speaker, Math.min(db, speaker + 1));
    }
    return sincePitch <= STRICT_PITCH_HOLD_FRAMES;
  };
}

export const UNFINISHED_PAUSE_MS = 1400;
const PRE_ROLL_FRAMES = 20;
/** Transcribing starts this early in a pause. */
const EARLY_MS = 200;
/** A pause this long is one, for a speaker who hardly ever stops, and ends the turn after a click. */
const BREATH_MS = 300;
const MAX_EARLY = 4;
const STALL_MS = 150;
const MAX_GAP_MS = 1000;
const MAX_PART_MS = 30_000;
/** Shorter sounds are clicks and coughs. */
const MIN_VOICED_MS = 100;
/** With less speech than this a piece is hard to understand on its own, so it is sent again with what follows. */
const KEEP_VOICED_MS = 1000;
/** Without a pause for this long, look whether there are words at all. Doubles each time there are none. */
const PROBE_MS = 5_000;
const PROBE_LIMITED_MS = 8_000;
const MAX_PROBE_MS = 40_000;
/** Nobody talks this long without taking a breath: answer what was said so far. */
const MAX_UNBROKEN_MS = 20_000;
const MAX_TURN_MS = 90_000;

/** Why a turn is over: a pause, a sound that turned out to have no words, or a sound that does not end. */
export type TurnEnd = "pause" | "noise" | "endless";

export interface EarOptions {
  detector: VoiceDetector;
  /** 16 kHz samples. Rejects when the audio could not be transcribed. */
  transcribe: (pcm: Int16Array, signal: AbortSignal) => Promise<string>;
  /** Pause that ends a turn. Read whenever it is needed, so settings can change during a call. */
  pauseMs: () => number;
  /** A shorter pause is enough after a sentence that is complete. Default: `pauseMs`. */
  finishedPauseMs?: () => number;
  /** False: transcribe only when the turn is over, one request per turn. Default true. */
  early?: () => boolean;
  onStart: () => void;
  /** Called for every frame with speech; `ms` is the amount of speech in this turn so far. */
  onVoice: (ms: number) => void;
  /** The turn is over. "" means that nothing was said, null that transcribing failed. */
  onEnd: (text: string | null, how: TurnEnd, quietMs: number) => void;
}

interface Attempt {
  controller: AbortController;
  /** Goes on although the sound goes on. */
  forced: boolean;
  /** How many pieces of audio it covers. */
  upTo: number;
  /** undefined while running, null after a failure. */
  text: string | null | undefined;
  /** The amount of speech in it. */
  voicedMs: number;
  /** Its own piece of the turn, without the parts before it. Null when there was nothing new to send. */
  own: Part | null;
}

/** A piece of a turn that is not sent again. */
interface Part {
  pcm: Int16Array;
  text: Promise<string | null>;
  /** The second and last request, after a failure. */
  again?: Promise<string | null>;
}

export class Ear {
  private readonly down = new Resampler(CALL_RATE, STT_RATE);
  private recent: Int16Array[] = [];
  private flags: boolean[] = [];
  private audio: Int16Array[] | null = null;
  private audioMs = 0;
  private voicedMs = 0;
  private silentMs = 0;
  private turnMs = 0;
  private unbrokenMs = 0;
  private early = 0;
  private turn = 0;
  private words = false;
  private probing = false;
  private probeAfter = PROBE_MS;
  private nextProbe = 0;
  /** A provider that just failed is not asked again at once. */
  private noProbeBefore = 0;
  private attempt: Attempt | null = null;
  /** What was said before the last pauses, and finished 30 second parts of a very long turn. `audio` starts after them. */
  private parts: Part[] = [];
  /** The amount of speech in `audio`. */
  private partVoicedMs = 0;
  /** Requests that went on although talking went on. */
  private kept: AbortController[] = [];
  private partSignal = new AbortController();
  private nextTimestamp: number | null = null;
  private lastFrameAt = 0;
  private stalledMs = 0;
  private closed = false;

  constructor(private readonly o: EarOptions) {}

  get talking(): boolean {
    return this.audio !== null;
  }

  /** The amount of speech in the turn that is going on. */
  get voiced(): number {
    return this.audio ? this.voicedMs : 0;
  }

  /** Words were recognised in the turn that is going on. */
  get heard(): boolean {
    return this.audio !== null && this.words;
  }

  /** Speech to text is working on the turn that is going on. */
  get transcribing(): boolean {
    return this.audio !== null && (this.probing || (this.attempt !== null && this.attempt.text === undefined));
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
      this.voicedMs = this.partVoicedMs = 3 * ms;
      this.silentMs = 0;
      this.turnMs = this.audioMs;
      this.unbrokenMs = 0;
      this.early = 0;
      this.turn++;
      this.words = false;
      this.probing = false;
      this.nextProbe = this.probeAfter;
      this.noProbeBefore = 0;
      this.o.onStart();
      this.o.onVoice(this.voicedMs);
      return;
    }
    this.turnMs += ms;
    this.unbrokenMs += ms;
    if (voice) {
      this.voicedMs += ms;
      this.partVoicedMs += ms;
    }
    if (voice && this.flags.slice(-3).filter(Boolean).length >= 2) {
      // Talking goes on: what was transcribed so far is only a part.
      this.silentMs = 0;
      this.resume();
      this.o.onVoice(this.voicedMs);
      if (this.attempt || !this.audio) return;
      const early = this.o.early?.() ?? true;
      if (this.unbrokenMs >= MAX_UNBROKEN_MS && this.words) this.start(true);
      else if (this.turnMs >= MAX_TURN_MS) this.start(true);
      else if (!this.words && this.turnMs >= (early ? this.nextProbe : Math.max(this.nextProbe, PROBE_LIMITED_MS))) this.probe();
      else if (this.audioMs >= MAX_PART_MS && !this.probing) this.cutPart();
    } else {
      this.silence(ms);
    }
  }

  /** Looks whether the sound so far contains words, without waiting for a pause. No words: the turn is over. */
  probe(): void {
    if (!this.audio || this.words || this.probing || this.attempt || this.voicedMs < MIN_VOICED_MS || this.turnMs < this.noProbeBefore) return;
    const turn = this.turn;
    const audio = this.audio;
    const upTo = audio.length;
    this.probing = true;
    this.nextProbe = this.turnMs + this.probeAfter;
    void this.o.transcribe(join(audio), this.partSignal.signal).catch(() => null).then((text) => {
      if (this.closed || turn !== this.turn || !this.audio) return;
      this.probing = false;
      if (text === null) {
        this.noProbeBefore = this.turnMs + this.probeAfter;
        return;
      }
      if (text.trim()) return this.understood();
      // A pause has begun, or an earlier part had words: the usual way decides.
      if (this.attempt || this.words || this.parts.length || this.audio !== audio) return;
      this.probeAfter = Math.min(MAX_PROBE_MS, this.probeAfter * 2);
      this.end("", "noise", upTo);
    });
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
    this.attempt?.controller.abort();
    this.attempt = null;
    for (const c of this.kept) c.abort();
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
      // More than that is there after a turn that was ended while the sound went on: it shrinks step by step.
      this.recent.splice(0, Math.min(2, this.recent.length - PRE_ROLL_FRAMES));
    }
  }

  private silence(ms: number): void {
    if (!this.audio) return;
    this.silentMs += ms;
    if (this.silentMs >= BREATH_MS) this.unbrokenMs = 0;
    this.check();
  }

  private check(): void {
    if (!this.audio) return;
    const pause = this.o.pauseMs();
    if (this.attempt?.forced) {
      if (this.attempt.text !== undefined) this.end(this.attempt.text ?? "", "endless", this.attempt.upTo);
      return;
    }
    if (this.voicedMs < MIN_VOICED_MS && !this.parts.length) {
      if (this.silentMs >= Math.min(pause, BREATH_MS)) this.end("");
      return;
    }
    if (!this.attempt) {
      // Transcribing during the pause saves its time. Hesitant speakers would make this expensive, so it is limited.
      if (this.silentMs >= pause || (this.silentMs >= EARLY_MS && this.early < MAX_EARLY && (this.o.early?.() ?? true))) this.start();
      return;
    }
    const { text } = this.attempt;
    if (text === undefined) return;
    // No words: whoever waits for this sound can go on.
    const enough = text === ""
      ? Math.min(pause, BREATH_MS)
      : text === null
        ? pause
        : looksUnfinished(text)
          ? Math.max(pause, UNFINISHED_PAUSE_MS)
          : looksFinished(text)
            ? Math.min(pause, this.o.finishedPauseMs?.() ?? pause)
            : pause;
    if (this.silentMs < enough) return;
    this.end(text);
  }

  private start(forced = false): void {
    const controller = new AbortController();
    // Only a click since the last part: there is nothing new to understand.
    const own = this.parts.length && this.partVoicedMs < MIN_VOICED_MS ? null : this.ask(controller.signal);
    const attempt: Attempt = { controller, forced, upTo: this.audio!.length, text: undefined, voicedMs: this.partVoicedMs, own };
    this.attempt = attempt;
    if (!forced) this.early++;
    const before = this.parts.map(async (p) => (await p.text) ?? (await (p.again ??= this.o.transcribe(p.pcm, this.partSignal.signal).catch(() => null))));
    void Promise.all(own ? [...before, own.text] : before).then((texts) => {
      if (this.attempt !== attempt) return;
      const known = texts.filter((t) => t !== null);
      attempt.text = known.length ? known.map((t) => t.trim()).filter(Boolean).join(" ") : null;
      if (attempt.text) this.understood();
      this.check();
    });
  }

  private cutPart(): void {
    this.parts.push(this.ask(this.partSignal.signal));
    this.audio = [];
    this.audioMs = 0;
    this.partVoicedMs = 0;
  }

  /** Has the sound since the last part transcribed. */
  private ask(signal: AbortSignal): Part {
    const pcm = join(this.audio!);
    return { pcm, text: this.o.transcribe(pcm, signal).catch(() => null) };
  }

  /** Talking goes on after a pause. What was sent during the pause is kept, so that no sound is paid for twice. */
  private resume(): void {
    const { attempt } = this;
    if (!attempt || attempt.forced) return;
    this.attempt = null;
    const { own } = attempt;
    // Without words, after a failure or with too little speech the whole piece is sent again later.
    if (!own || attempt.text === "" || attempt.text === null || attempt.voicedMs < KEEP_VOICED_MS) return attempt.controller.abort();
    this.parts.push(own);
    this.kept.push(attempt.controller);
    this.audio = this.audio!.slice(attempt.upTo);
    this.audioMs = (this.audio.reduce((n, a) => n + a.length, 0) / STT_RATE) * 1000;
    this.partVoicedMs -= attempt.voicedMs;
    const { turn } = this;
    void own.text.then((text) => {
      if (this.closed || turn !== this.turn || !this.audio) return;
      if (text?.trim()) this.understood();
      // It was a noise. It must not count as something that was said.
      else if (text !== null) this.parts = this.parts.filter((p) => p !== own);
    });
  }

  private understood(): void {
    this.words = true;
    this.probeAfter = PROBE_MS;
  }

  /** `upTo`: the sound goes on, and what came after this piece belongs to the next turn. */
  private end(text: string | null, how: TurnEnd = "pause", upTo?: number): void {
    const quietMs = this.silentMs;
    if (upTo !== undefined) this.recent = this.audio!.slice(upTo);
    this.audio = null;
    this.attempt = null;
    this.parts = [];
    this.kept = [];
    this.flags = [];
    this.o.onEnd(text, how, quietMs);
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
