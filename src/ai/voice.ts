// The conversation of one call (docs/20-AI.md §4.4): whose turn it is, what is said, and what was heard.
// Knows nothing about sockets or codecs: `Line` carries 20 ms frames of 48 kHz samples.
import { CALL_RATE, dbfs, encodeWav, fade, FRAME_MS, FRAME_SAMPLES, Framer, Leveller, Resampler, rms, STT_RATE, toInt16 } from "./audio.js";
import { guard, statusOf, STT_TIMEOUT_MS, TimeoutError, TTS_TIMEOUT_MS, within } from "./flow.js";
import { Speakers } from "./mind.js";
import { isBackchannel, isInvented, isMadeUp, SentenceChunker, speakable } from "./text.js";
import { Ear, energyDetector, strictDetector, type VoiceDetector } from "./turns.js";
import { AgentError, type AgentMessage, type AgentSettings, type AgentUser, type SpeechToText, type TextToSpeech } from "./types.js";

export interface Line {
  send(frame: Int16Array, level: number): void;
  /** Drops what was sent but not played yet. Resolves with the number of dropped frames. */
  clear(): Promise<number>;
  hangUp(): void;
}

export interface TranscriptEntry {
  role: "user" | "assistant";
  /** The speaker. The agent's own user id for its replies. */
  userId: string;
  text: string;
  at: Date;
  interrupted?: boolean;
  /** What the agent said without its fillers ("One moment, please."), when there was one. Empty if there was nothing else. */
  answer?: string;
}

export interface ThinkRequest {
  messages: AgentMessage[];
  user: AgentUser;
  signal: AbortSignal;
  endCall: () => void;
  /** In a group: the name in front of what `user` said. */
  asker?: string;
  /** Called before a tool runs: what was said so far is spoken now instead of after the tool. */
  onTool?: () => Promise<boolean>;
}

/** What the agent says while the caller waits for the answer. */
export interface FillerOptions {
  /** While the model thinks: short sounds such as "Hmm." or "Okay." One is said when the answer takes longer than `afterMs`. */
  thinking?: string | string[];
  /** When a tool starts and nothing of the answer was said yet, for example "Let me check that for you." */
  tool?: string | string[];
  /** How long the caller waits before a `thinking` filler. Default: 700. */
  afterMs?: number;
}

/** A sentence, or several to choose from, for both cases. Or separate ones for thinking and for tools. */
export type Filler = string | string[] | FillerOptions;

/** Where the time between the end of a question and the start of its answer went, in milliseconds. */
export interface TurnTiming {
  /** From the last word of the caller to the first sound of the agent, a filler included. */
  totalMs: number;
  /**
   * From the last word of the caller to the first sound of the answer itself: `listenMs`, `thinkMs` and `speakMs` together.
   * `null` when the caller heard only a filler, because they spoke again or the call ended.
   */
  answerMs: number | null;
  /** The caller heard a filler first. */
  filler: boolean;
  /** From the last word until the turn was over: the pause, and speech to text if it took longer. */
  listenMs: number;
  /** The last request to speech to text. It usually runs during the pause. */
  sttMs: number;
  /** From the end of the turn to the first sentence of the model. A filler does not count. */
  thinkMs: number;
  /** From the first sentence to its first sound. */
  speakMs: number;
}

export interface SilenceOptions {
  /**
   * How long the caller may be quiet before the agent speaks up. Of several, the first is for the first time, and so on:
   * `[15_000, 40_000]` checks in twice. `[]` never does. Default `[12_000, 12_000]`.
   */
  checkInAfterMs?: number | number[];
  /** How long the caller may be quiet after the last check-in before the agent says goodbye and hangs up. `false`: never. Default 12 000. */
  hangUpAfterMs?: number | false;
  /** What the agent is told to do when it checks in. Default: ask briefly whether they are still there. */
  instructions?: string;
}

export interface VoiceOptions {
  line: Line;
  stt: SpeechToText;
  tts: TextToSpeech;
  think: (req: ThinkRequest) => AsyncIterable<string>;
  settings: () => Promise<AgentSettings>;
  agentId: string;
  /** The name to listen for in group calls. */
  name: string;
  group: boolean;
  /** Earlier chat messages of the same conversation. */
  history: AgentMessage[];
  detector?: () => VoiceDetector;
  /** Only takes clear voices and text the model is sure about for speech. */
  strict?: boolean;
  /** Said when an answer takes long, for example "One moment, please." */
  filler?: Filler;
  silence?: SilenceOptions;
  /** Sound of fixed sentences, shared by the calls of an agent. */
  sounds?: SoundCache;
  onTurn?: (timing: TurnTiming, user: AgentUser) => void;
  onError: (e: AgentError) => void;
}

const AHEAD_MS = 300;
const BETWEEN_SENTENCES = 5;
const PRIME_MS = 400;
/** Quiet time before each question to a silent caller, and before the goodbye after the last one. */
const CHECK_IN_MS = [12_000, 12_000];
const HANG_UP_MS = 12_000;
const STT_LIMITED_MS = 60_000;
const MAX_FAILURES = 3;
const FOLLOW_UP_MS = 10_000;
const HISTORY_LIMIT = 100;
/** A reply waits this long for somebody whose words are not known yet, then asks speech to text whether there are any. */
const HOLD_PROBE_MS = 700;
/** Nothing recognised after this time: it is noise, and the agent speaks. */
const HOLD_MAX_MS = 2_500;
/** The same while speech to text has not answered yet: a slow provider does not turn words into noise. */
const HOLD_TRANSCRIBING_MS = 8_000;
/** Whoever starts to talk this soon after the greeting began has not heard it yet. */
const CROSSING_MS = 700;
const FILLER_MS = 700;
const MAX_SOUNDS = 24;
/** Below this peak nobody hears anything. Some voices return such audio for a single short word. */
const AUDIBLE = 0.005;
/** What stays of the silence before the first word. */
const LEAD_IN = Math.round(0.04 * CALL_RATE);
const SPEAK_ATTEMPTS = 3;
const FALLBACK = "Sorry, I had a problem. Could you say that again, please?";
/** How much speech it takes to interrupt the agent. */
const BARGE_IN_MS = { off: Infinity, low: 500, normal: 400, high: 200 } as const;
const MAX_BARGE_IN_MS = 1_000;

/** The voice detector goes on for 240 ms after a sound, so a click or a knock reaches about this much. */
const MIN_HOLD_MS = 300;
/** Pause after a complete sentence, unless the settings name a pause. */
const FINISHED_PAUSE_MS = 450;

/** The greeting, the fillers and the fallback are the same in every call: they are made once, and then play at once. */
export class SoundCache {
  private readonly made = new Map<string, Float32Array[]>();

  get(key: string): Float32Array[] | undefined {
    const sound = this.made.get(key);
    if (sound) {
      this.made.delete(key);
      this.made.set(key, sound);
    }
    return sound;
  }

  set(key: string, sound: Float32Array[]): void {
    this.made.set(key, sound);
    if (this.made.size > MAX_SOUNDS) this.made.delete(this.made.keys().next().value!);
  }
}

interface Segment {
  text: string;
  frames: Int16Array[];
  done: boolean;
  filler?: boolean;
}

interface Listener {
  ear: Ear;
  user: AgentUser;
  /** The reply waits for this person, since `heldAt`. */
  holding: boolean;
  heldAt: number;
  during: Reply | null;
  /** The greeting that this turn began before. It is not interrupted by "Hello?". */
  before: Reply | null;
  /** A sound that does not end comes from here. The agent does not wait for it. */
  ignored: boolean;
  /** How often noise stopped the agent since this person last said something. */
  falseAlarms: number;
}

/** What a reply said: everything, and the part that is not a filler. */
interface Said {
  all: string;
  answer: string;
}

const wordsOf = (parts: Pick<Segment, "text" | "filler">[]): Said => {
  const join = (p: typeof parts) => p.map((s) => s.text).join(" ");
  return { all: join(parts), answer: join(parts.filter((s) => !s.filler)) };
};

export const fillersOf = (f: Filler | undefined): Fillers => {
  const o: FillerOptions = typeof f === "string" || Array.isArray(f) ? { thinking: f, tool: f } : (f ?? {});
  const list = (x: string | string[] | undefined) => [x ?? []].flat().map((t) => speakable(t)).filter(Boolean);
  return { thinking: list(o.thinking), tool: list(o.tool), afterMs: o.afterMs ?? FILLER_MS };
};

interface Fillers {
  thinking: string[];
  tool: string[];
  afterMs: number;
}

/** One reply: its sentences, their sound, and how far it was played. */
class Reply {
  /** Who is answered: tools and context act for this person, whoever speaks meanwhile. */
  constructor(readonly user: AgentUser | null) {}

  readonly controller = new AbortController();
  readonly segments: Segment[] = [];
  /** No more sentences will come. */
  closed = false;
  failed = false;
  endCall = false;
  greeting = false;
  timing: { spokeUntil: number; over: number; sttMs: number; text?: number; first?: number; filler?: boolean } | null = null;
  /** Set while playback is stopped because somebody talks. */
  held = false;
  clearing: Promise<void> | null = null;
  audible = false;
  audibleSince = 0;
  segment = 0;
  frame = 0;
  private fadeIn = false;
  private sent: [segment: number, frame: number][] = [];
  private waiting: { ready: () => boolean; resolve: () => void }[] = [];

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  /** Something of the answer itself is there. */
  get answered(): boolean {
    return this.segments.some((s) => !s.filler);
  }

  add(text: string, filler = false): void {
    if (this.timing && !filler) this.timing.text ??= performance.now();
    this.segments.push({ text, frames: [], done: false, filler });
    this.poke();
  }

  /** The sound that `next` returned last belongs to a filler. */
  get filling(): boolean {
    return this.segments[this.segment]?.filler === true;
  }

  next(): Int16Array | null {
    for (let s = this.segments[this.segment]; s && this.frame >= s.frames.length && s.done; s = this.segments[this.segment]) {
      this.segment++;
      this.frame = 0;
    }
    const f = this.segments[this.segment]?.frames[this.frame];
    if (!f) return null;
    this.sent.push([this.segment, this.frame]);
    if (this.sent.length > 200) this.sent.shift();
    this.frame++;
    if (!this.audible) this.audibleSince = performance.now();
    this.audible = true;
    if (!this.fadeIn) return f;
    this.fadeIn = false;
    return fade(f, "in");
  }

  rewind(frames: number): void {
    this.fadeIn = true;
    const from = this.sent.splice(Math.max(0, this.sent.length - frames))[0];
    if (from) [this.segment, this.frame] = from;
  }

  get finished(): boolean {
    return this.closed && this.segments.slice(this.segment).every((s, i) => s.done && (i === 0 ? this.frame : 0) >= s.frames.length);
  }

  /** The last sentence is being spoken, and it is a question. */
  get asking(): boolean {
    return this.closed && this.segment >= this.segments.length - 1 && /[?？؟]["'”’)]*$/.test(this.segments.at(-1)?.text ?? "");
  }

  /** What was said, and the part of it that is an answer: a model that reads its own fillers starts to write them. */
  text(): Said {
    return wordsOf(this.segments);
  }

  heard(): Said {
    const out = this.segments.slice(0, this.segment).map(({ text, filler }) => ({ text, filler }));
    const s = this.segments[this.segment];
    if (s && this.frame) {
      // Speech takes about 65 ms per character. Used while the length of the sentence is not known yet.
      const total = s.done ? s.frames.length : Math.max(s.frames.length, (s.text.length * 65) / FRAME_MS);
      const w = s.text.split(" ");
      const n = Math.floor((w.length * this.frame) / total);
      if (n) out.push({ text: w.slice(0, n).join(" "), filler: s.filler });
    }
    return wordsOf(out);
  }

  /** Resolves when `ready` holds, rejects when the reply is dropped. */
  async until(ready: () => boolean): Promise<void> {
    this.signal.throwIfAborted();
    if (ready()) return;
    await new Promise<void>((resolve, reject) => {
      const w = { ready, resolve };
      this.waiting.push(w);
      this.signal.addEventListener("abort", () => reject(this.signal.reason), { once: true });
    });
  }

  poke(): void {
    this.waiting = this.waiting.filter((w) => !w.ready() || void w.resolve());
  }
}

/** `say` speaks a fixed text. `instead` replaces the fallback text if the model fails. */
interface Answer {
  say?: string;
  instead?: string;
  endCall?: boolean;
  failed?: boolean;
  greeting?: boolean;
  user?: AgentUser;
  timing?: Reply["timing"];
}

/** A fixed text, cut the way it is spoken. */
function sentences(text: string): string[] {
  const chunker = new SentenceChunker();
  return [...chunker.push(text.trim()), ...chunker.flush()].map((s) => speakable(s)).filter(Boolean);
}

export class VoiceSession {
  readonly transcript: TranscriptEntry[] = [];
  private readonly history: AgentMessage[];
  private readonly ears = new Map<string, Listener>();
  private readonly leveller = new Leveller();
  private primed = false;
  private settings!: AgentSettings;
  private reply: Reply | null = null;
  private playedUntil = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private work: Promise<void> = Promise.resolve();
  private busy = 0;
  /** People who spoke while the agent could not be interrupted, and what they said. Each gets an answer. */
  private readonly queued = new Map<string, { user: AgentUser; turns: AgentMessage[] }>();
  private readonly speakers = new Speakers();
  private failures = 0;
  /** After a 429 from speech to text, turns are transcribed once instead of also during pauses. */
  private sttLimitedUntil = 0;
  private sttMs = 0;
  private checkIns = 0;
  /** The time for this call is over. */
  private leaving = false;
  private readonly checkInAfter: number[];
  private quietSince = 0;
  private lastReplyAt = -Infinity;
  private fallbackSound: { text: string; frames: Int16Array[] } | null = null;
  private lastUser: AgentUser | null = null;
  /** The greeting, made while the call connects. It is played by `start`. */
  private opening: { reply: Reply; note: AgentMessage } | null = null;
  private started = false;
  private stopped = false;
  private n = 0;
  private readonly controller = new AbortController();
  private readonly sounds: SoundCache;
  private readonly fillers: Fillers;
  private lastFiller = "";

  constructor(private readonly o: VoiceOptions) {
    this.history = [...o.history];
    this.sounds = o.sounds ?? new SoundCache();
    this.fillers = fillersOf(o.filler);
    this.checkInAfter = [o.silence?.checkInAfterMs ?? CHECK_IN_MS].flat();
  }

  /** Starts listening. With `caller`, the greeting is prepared at once, so that it is ready when the call has connected. */
  async open(caller?: AgentUser): Promise<void> {
    this.settings = await this.o.settings();
    if (this.stopped) return;
    this.quietSince = performance.now();
    this.timer = setInterval(() => this.tick(), FRAME_MS);
    if (caller && !this.started && !this.o.group && !this.reply && !this.transcript.length) this.opening = this.greet(caller);
    void this.prepare();
  }

  /** Makes the sounds that are the same in every call, for a session that is not used for a call. */
  async warm(): Promise<void> {
    this.settings = await this.o.settings();
    if (this.settings.callsEnabled === false || this.stopped) return;
    await this.prepare();
  }

  /** Greets the caller. In a group call the agent waits until it is spoken to. */
  start(user: AgentUser): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.lastUser ??= user;
    if (this.o.group || this.reply || this.transcript.length) return;
    const { reply } = this.opening ?? this.greet(user);
    this.opening = null;
    this.play(reply);
  }

  private greet(user: AgentUser): { reply: Reply; note: AgentMessage } {
    const before = this.o.history.length ? " The messages above are from your earlier chat with this person." : "";
    const note = this.note(`[The call has connected.${before} Greet the caller.]`);
    const greeting = this.settings.greeting?.trim();
    return { note, reply: this.create({ ...(greeting ? { say: greeting } : { instead: "Hello! How can I help you?", user }), greeting: true }) };
  }

  hear(stream: string, user: AgentUser, frame: Int16Array, timestamp: number): void {
    if (this.stopped || !this.timer) return;
    this.earOf(stream, user).ear.push(frame, timestamp, performance.now());
  }

  /** The speaker's audio ended (left, or the device changed). */
  gone(stream: string): void {
    const e = this.ears.get(stream);
    if (!e) return;
    this.ears.delete(stream);
    e.ear.close();
    e.holding = false;
    this.release();
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.controller.abort();
    for (const { ear } of this.ears.values()) ear.close();
    this.ears.clear();
    this.dropOpening();
    const r = this.reply;
    this.reply = null;
    if (r) {
      r.controller.abort();
      this.reportUnanswered(r);
      this.agentSaid(r.heard(), true);
    }
  }

  // ---------------------------------------------------------------- listening

  private earOf(stream: string, user: AgentUser): Listener {
    const known = this.ears.get(stream);
    if (known) return known;
    const ear = new Ear({
      detector: (this.o.detector ?? (this.o.strict ? strictDetector : energyDetector))(),
      transcribe: (pcm, signal) => this.transcribe(pcm, signal),
      pauseMs: () => this.settings.pauseMs ?? 600,
      finishedPauseMs: () => this.settings.pauseMs ?? FINISHED_PAUSE_MS,
      early: () => performance.now() >= this.sttLimitedUntil,
      onStart: () => {
        e.during = this.reply;
        const g = this.reply?.greeting ? this.reply : null;
        e.before = g && (!g.audible || performance.now() - g.audibleSince < CROSSING_MS) ? g : null;
        this.quietSince = performance.now();
      },
      onVoice: (ms) => {
        const r = this.reply;
        // A click or a knock stops nothing. Before the first sound little is lost by waiting; afterwards it takes more.
        if (r && !e.holding && !e.ignored && e.before !== r && ms >= (r.audible ? this.bargeInMs(e) : MIN_HOLD_MS)) {
          e.during ??= r;
          e.holding = true;
          e.heldAt = performance.now();
          this.hold(r);
        }
      },
      onEnd: (text, how, quietMs) => {
        const now = performance.now();
        const turn = { during: e.during, before: e.before, ignored: e.ignored || how !== "pause", timing: { spokeUntil: now - quietMs, over: now, sttMs: this.sttMs } };
        e.during = e.before = null;
        e.ignored = how !== "pause";
        this.busy++;
        this.work = this.work
          .then(() => this.take(e, text, turn))
          .catch((err: unknown) => this.o.onError(new AgentError("internal", "The call could not process what was said", { cause: err })))
          .finally(() => {
            this.busy--;
            this.quietSince = performance.now();
          });
      },
    });
    const e: Listener = { ear, user, holding: false, heldAt: 0, during: null, before: null, ignored: false, falseAlarms: 0 };
    this.ears.set(stream, e);
    return e;
  }

  /** Where noise stopped the agent before, it takes more to stop it, until this person says something. */
  private bargeInMs(e: Listener): number {
    const ms = BARGE_IN_MS[this.settings.interruptions ?? "normal"];
    return Math.max(ms, Math.min(MAX_BARGE_IN_MS, ms * 2 ** e.falseAlarms));
  }

  private async transcribe(pcm: Int16Array, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    const wav = encodeWav(pcm, STT_RATE);
    for (let attempt = 0; ; attempt++) {
      const timeout = new AbortController();
      const began = performance.now();
      const either = AbortSignal.any([signal, timeout.signal]);
      try {
        const text = await within(this.o.stt.transcribe({ wav, pcm, sampleRate: STT_RATE, language: this.settings.language ?? undefined, ...(this.o.strict ? { strict: true } : {}), signal: either }), { signal, ms: STT_TIMEOUT_MS });
        this.sttMs = performance.now() - began;
        return isInvented(text) || (this.o.strict && isMadeUp(text, pcm.length / STT_RATE)) ? "" : text;
      } catch (err) {
        if (signal.aborted) throw err;
        const limited = statusOf(err) === 429;
        if (limited) this.sttLimitedUntil = performance.now() + STT_LIMITED_MS;
        // Asking again at once only uses up more of the limit.
        if (attempt < 1 && !limited) continue;
        this.o.onError(err instanceof AgentError ? err : new AgentError("stt_failed", "Speech to text failed", { cause: err }));
        throw err;
      } finally {
        timeout.abort();
      }
    }
  }

  /** Somebody finished talking. Runs one at a time. */
  private async take(e: Listener, text: string | null, turn: Pick<Listener, "during" | "before" | "ignored"> & { timing: Reply["timing"] }): Promise<void> {
    const { during, before } = turn;
    const held = e.holding || turn.ignored;
    e.holding = false;
    if (this.stopped) return;
    const said = text?.trim() ?? "";
    if (said) e.falseAlarms = 0;
    else if (text !== null && held && during?.audible) e.falseAlarms++;
    if (text !== null && !said) return this.release();
    // "Mhm" while listening is not a turn, unless it answers the question just asked.
    if (during && !during.asking && isBackchannel(said)) return this.release();

    const r = this.reply;
    if (said) {
      this.checkIns = 0;
      this.lastUser = e.user;
    }
    if (said && before) {
      // Said before the greeting was heard. "Hello?" is answered by the greeting; a question is answered after it.
      const asked = this.said(said, false, e.user);
      if (said.split(/\s+/).length > 2 && (!this.o.group || this.named(said))) {
        if (this.reply) this.queue(e.user, asked);
        else this.respond({ user: e.user, timing: turn.timing });
      }
      return this.release();
    }
    if (r?.audible && (turn.ignored || this.settings.interruptions === "off")) {
      if (said) this.queue(e.user, this.said(said, false, e.user));
      return this.release();
    }
    // Somebody else talks before the answer to the first person is heard: that answer still comes.
    if (said && r && this.o.group && !r.audible && r.user && r.user.id !== e.user.id) {
      const turn = this.said(said, false, e.user);
      if (this.named(said)) this.queue(e.user, turn);
      return this.release();
    }
    const named = !this.o.group || this.named(said) || r !== null || performance.now() - this.lastReplyAt < FOLLOW_UP_MS;
    if (r) {
      if (!said) return this.release();
      await this.cut(r);
      if (this.stopped) return;
    }
    if (said) {
      this.said(said, false, e.user);
      if (named) this.respond({ user: e.user, timing: turn.timing });
    } else if (!this.o.group) {
      // Transcribing failed: ask again instead of staying silent.
      this.failures++;
      this.respond({ say: this.settings.fallback?.trim() || FALLBACK, failed: true });
    }
  }

  private named(text: string): boolean {
    const plain = (s: string) => ` ${s.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim()} `;
    const name = plain(this.o.name);
    return name.trim() !== "" && plain(text).includes(name);
  }

  // ---------------------------------------------------------------- playing

  private hold(r: Reply): void {
    if (r.held) return;
    r.held = true;
    if (!r.audible) return;
    const left = Math.max(0, Math.ceil((this.playedUntil - performance.now()) / FRAME_MS));
    r.clearing = this.o.line
      .clear()
      .catch(() => left)
      .then((dropped) => {
        r.rewind(dropped);
        this.playedUntil = 0;
        r.clearing = null;
      });
  }

  /** It was only noise or a "mhm": go on where the agent stopped. */
  private release(): void {
    if (this.reply && ![...this.ears.values()].some((e) => e.holding)) this.reply.held = false;
  }

  private async cut(r: Reply): Promise<void> {
    this.hold(r);
    r.controller.abort();
    await r.clearing;
    if (this.reply !== r) return;
    this.reply = null;
    this.reportUnanswered(r);
    this.agentSaid(r.heard(), true);
  }

  private tick(): void {
    const now = performance.now();
    for (const e of this.ears.values()) {
      e.ear.tick(now);
      if (!e.holding || !e.ear.talking || e.ear.heard) continue;
      const heldMs = now - e.heldAt;
      // First, because whoever talks on after a pause has just cancelled the request that was running.
      if (heldMs >= HOLD_PROBE_MS && heldMs < HOLD_TRANSCRIBING_MS && now >= this.sttLimitedUntil) e.ear.probe();
      if (heldMs >= (e.ear.transcribing ? HOLD_TRANSCRIBING_MS : HOLD_MAX_MS)) {
        e.holding = false;
        e.ignored = true;
        this.release();
      }
    }
    const r = this.reply;
    if (r) {
      r.poke();
      if (!r.held && !r.clearing) {
        while (this.playedUntil < now + AHEAD_MS) {
          const f = r.next();
          if (!f) break;
          this.report(r, now);
          this.o.line.send(f, Math.min(127, Math.round(-dbfs(rms(f, 32768)))));
          this.playedUntil = Math.max(now, this.playedUntil) + FRAME_MS;
        }
        if (r.finished && now >= this.playedUntil) this.finish(r);
      }
      this.quietSince = now;
    } else if (this.busy || [...this.ears.values()].some((e) => e.ear.talking && !e.ignored)) {
      this.quietSince = now;
    } else if (this.leaving) {
      this.goodbye();
    } else if (this.started && !this.o.group && now - this.quietSince > this.patience()) {
      this.checkIn();
    }
  }

  private report(r: Reply, now: number): void {
    const t = r.timing;
    if (!t || !r.user) return;
    t.first ??= now;
    t.filler ||= r.filling;
    if (!r.filling) this.tellTiming(r, now, true);
  }

  /** Only a filler was heard. These are the slowest turns: they must not be missing from the report. */
  private reportUnanswered(r: Reply): void {
    if (r.timing?.first !== undefined) this.tellTiming(r, performance.now(), false);
  }

  private tellTiming(r: Reply, now: number, answered: boolean): void {
    const t = r.timing!;
    r.timing = null;
    const text = t.text ?? now;
    const ms = Math.round;
    this.o.onTurn?.(
      {
        totalMs: ms(t.first! - t.spokeUntil),
        answerMs: answered ? ms(now - t.spokeUntil) : null,
        filler: t.filler === true,
        listenMs: ms(t.over - t.spokeUntil),
        sttMs: ms(t.sttMs),
        thinkMs: ms(text - t.over),
        speakMs: ms(now - text),
      },
      r.user!,
    );
  }

  private finish(r: Reply): void {
    this.reply = null;
    this.lastReplyAt = performance.now();
    this.reportUnanswered(r);
    this.agentSaid(r.text(), false);
    if (!r.failed) this.failures = 0;
    if (r.endCall || this.failures >= MAX_FAILURES) return this.o.line.hangUp();
    const [waiting] = this.queued.values();
    if (!waiting) return;
    // The model must see the question after the reply that was spoken meanwhile.
    for (const t of waiting.turns) this.history.push(...this.history.splice(this.history.indexOf(t), 1));
    this.respond({ user: waiting.user });
  }

  private queue(user: AgentUser, turn: AgentMessage): void {
    const waiting = this.queued.get(user.id);
    if (waiting) waiting.turns.push(turn);
    else this.queued.set(user.id, { user, turns: [turn] });
  }

  /** How long the caller may stay quiet now. */
  private patience(): number {
    const hangUp = this.o.silence?.hangUpAfterMs ?? HANG_UP_MS;
    return this.checkInAfter[this.checkIns] ?? (hangUp === false ? Infinity : hangUp);
  }

  /** Ends the call politely: with a goodbye as soon as nobody is speaking. */
  wrapUp(): void {
    this.leaving = true;
  }

  private goodbye(): void {
    if (!this.lastUser) return this.o.line.hangUp();
    this.note("[The time for this call is over. Say so and say goodbye in one or two short sentences; the call ends after them.]");
    this.respond({ instead: "Our time for this call is over. Goodbye!", endCall: true });
  }

  private checkIn(): void {
    if (this.checkIns++ >= this.checkInAfter.length) {
      this.note("[The caller has not answered. Say goodbye in one sentence; the call ends after it.]");
      this.respond({ instead: "I cannot hear you, so I will hang up now. Goodbye!", endCall: true });
    } else {
      const what = this.o.silence?.instructions?.trim() || "Ask briefly whether they are still there.";
      this.note(`[The caller has been silent for a while. ${what}]`);
      this.respond({ instead: "Are you still there?" });
    }
  }

  // ---------------------------------------------------------------- answering

  private respond(how: Answer): void {
    this.dropOpening();
    this.play(this.create(how));
  }

  /** Somebody spoke before the greeting: it is not needed any more. */
  private dropOpening(): void {
    if (!this.opening) return;
    const { reply, note } = this.opening;
    this.opening = null;
    reply.controller.abort();
    this.history.splice(this.history.indexOf(note), 1);
  }

  private play(r: Reply): void {
    this.reply = r;
    // Somebody may already be talking again.
    for (const e of this.ears.values()) {
      if (e.ear.talking && !e.ignored) {
        e.during = r;
        if (r.greeting) {
          e.before = r;
          continue;
        }
        // So far it may be a noise: `onVoice` decides when there is more of it.
        if (e.ear.voiced < MIN_HOLD_MS) continue;
        e.holding = true;
        e.heldAt = performance.now();
        r.held = true;
      }
    }
  }

  private create(how: Answer): Reply {
    const user = how.user ?? (how.say === undefined ? this.lastUser : null);
    // One person's answer covers everything they said.
    if (user) this.queued.delete(user.id);
    const r = new Reply(user);
    r.endCall = how.endCall ?? false;
    r.failed = how.failed ?? false;
    r.greeting = how.greeting ?? false;
    r.timing = how.timing ?? null;
    void this.write(r, how);
    void this.voice(r).catch((err: unknown) => {
      if (r.signal.aborted) return;
      this.fail(r, err instanceof AgentError ? err : new AgentError("tts_failed", "Text to speech failed", { cause: err }));
      // Keep what can still be heard and stop there.
      const usable = r.segments.filter((s) => (s.done ||= s.frames.length > 0));
      r.segments.length = usable.length;
      if (!usable.length && this.fallbackSound) r.segments.push({ ...this.fallbackSound, done: true });
      r.closed = true;
    });
    return r;
  }

  private fail(r: Reply, e: AgentError): void {
    if (!r.failed) this.failures++;
    r.failed = true;
    this.o.onError(e);
  }

  /** Any of them, but not the one that was said last. */
  private pick(from: string[]): string {
    const others = from.filter((t) => t !== this.lastFiller);
    return (this.lastFiller = others[Math.floor(Math.random() * others.length)] ?? from[0]!);
  }

  private async write(r: Reply, how: { say?: string; instead?: string }): Promise<void> {
    const add = (sentence: string) => {
      const text = speakable(sentence);
      if (!r.closed && /[\p{L}\p{N}]/u.test(text)) r.add(text);
    };
    // `instead` is set when nobody asked anything: the greeting, a check-in or the goodbye.
    let filled = "";
    const fill = (from: string[]) => {
      // After "Hmm." the caller can still hear what the agent is doing, but never the same kind of sentence twice.
      if (how.instead !== undefined || !from.length || r.answered || from.includes(filled) || r.closed || r.signal.aborted) return;
      r.add((filled = this.pick(from)), true);
    };
    const slow = how.say === undefined && r.user && !r.greeting ? setTimeout(() => !filled && fill(this.fillers.thinking), this.fillers.afterMs) : undefined;
    try {
      this.settings = await this.o.settings();
      const chunker = new SentenceChunker();
      if (how.say !== undefined) {
        for (const s of chunker.push(how.say)) add(s);
      } else {
        const onTool = async () => {
          for (const s of chunker.flush()) add(s);
          fill(this.fillers.tool);
          return true;
        };
        const req = { onTool, messages: this.history.slice(-HISTORY_LIMIT), user: r.user!, asker: this.o.group ? this.speakers.label(r.user!) : undefined, signal: r.signal, endCall: () => void (r.endCall = true) };
        for await (const piece of this.o.think(req)) for (const s of chunker.push(piece)) add(s);
      }
      for (const s of chunker.flush()) add(s);
      if (!r.answered && !r.closed && !r.endCall && !r.signal.aborted) throw new AgentError("llm_failed", "The model returned no text");
    } catch (err) {
      if (r.signal.aborted) return;
      this.fail(r, err instanceof AgentError ? err : new AgentError("llm_failed", "The model failed", { cause: err }));
      if (!r.answered) add(how.instead ?? (this.settings.fallback?.trim() || FALLBACK));
    } finally {
      clearTimeout(slow);
    }
    r.closed = true;
    r.poke();
  }

  /** Turns sentences into sound, one sentence ahead of the one being played. */
  private async voice(r: Reply): Promise<void> {
    for (let i = 0; ; i++) {
      await r.until(() => i < r.segments.length || r.closed);
      const s = r.segments[i];
      if (!s) return;
      await r.until(() => i <= r.segment + 1);
      const framer = new Framer();
      for await (const x of this.prime(this.speak(s.text, r.signal))) {
        r.signal.throwIfAborted();
        s.frames.push(...framer.push(toInt16(this.leveller.process(x))));
      }
      s.frames.push(...framer.flush());
      for (let k = 0; k < BETWEEN_SENTENCES; k++) s.frames.push(new Int16Array(FRAME_SAMPLES));
      s.done = true;
    }
  }

  /** Holds back the first moment of the first sentence of a call, to measure how loud this voice is. */
  private async *prime(sound: AsyncIterable<Float32Array>): AsyncGenerator<Float32Array> {
    const first: Float32Array[] = [];
    let n = 0;
    for await (const x of sound) {
      if (this.primed) {
        yield x;
        continue;
      }
      first.push(x);
      n += x.length;
      if (n < (PRIME_MS / 1000) * CALL_RATE) continue;
      for (const y of first) this.leveller.prime(y);
      this.primed = true;
      yield* first.splice(0);
    }
    yield* first;
  }

  private async *speak(text: string, signal: AbortSignal): AsyncGenerator<Float32Array> {
    const s = this.settings;
    const key = this.isFixed(text) ? JSON.stringify([text, s.voice, s.language, s.speed]) : null;
    const ready = key && this.sounds.get(key);
    if (ready) {
      yield* ready;
      return;
    }
    for (let attempt = 1; ; attempt++) {
      const made: Float32Array[] = [];
      let any = false;
      let lead = new Float32Array(0);
      // Silence before the first word only makes the caller wait.
      const heard = (x: Float32Array): Float32Array | null => {
        if (!any) {
          const start = x.findIndex((v) => Math.abs(v) > AUDIBLE);
          const all = new Float32Array(lead.length + x.length);
          all.set(lead);
          all.set(x, lead.length);
          if (start < 0) {
            lead = all.slice(-LEAD_IN);
            return null;
          }
          x = all.slice(Math.max(0, lead.length + start - LEAD_IN));
          any = true;
        }
        if (key) made.push(x);
        return x;
      };
      let resampler: Resampler | null = null;
      try {
        const req = { text, voice: s.voice ?? undefined, language: s.language ?? undefined, speed: s.speed ?? undefined };
        for await (const a of guard((sig) => this.o.tts.speak({ ...req, signal: sig }), { signal, ms: TTS_TIMEOUT_MS })) {
          if (!a.samples.length) continue;
          resampler ??= new Resampler(a.sampleRate, CALL_RATE);
          const x = heard(resampler.push(a.samples));
          if (x) yield x;
        }
        if (!resampler) throw new AgentError("tts_failed", "The text to speech provider returned no audio");
        const rest = heard(resampler.flush());
        if (rest) yield rest;
        if (any) {
          if (key) this.sounds.set(key, made);
          return;
        }
        if (attempt < SPEAK_ATTEMPTS) continue;
        // One lost sentence is better than the end of the answer.
        this.o.onError(new AgentError("tts_failed", "The text to speech provider returned silence"));
        return;
      } catch (err) {
        if (signal.aborted || any || attempt > 1 || err instanceof TimeoutError) throw err;
      }
    }
  }

  private isFixed(text: string): boolean {
    const fallback = this.settings.fallback?.trim() || FALLBACK;
    return this.fillers.thinking.includes(text) || this.fillers.tool.includes(text) || text === speakable(fallback) || [this.settings.greeting ?? "", fallback].some((t) => sentences(t).includes(text));
  }

  private async prepare(): Promise<void> {
    const greeting = this.o.group ? [] : sentences(this.settings.greeting ?? "");
    // The greeting comes first: it is needed first. A greeting that is already being made is not made twice.
    if (this.opening && greeting.length) await this.opening.reply.until(() => false).catch(() => {});
    await this.make(greeting);
    await this.prepareFallback();
    await this.make([...new Set([...this.fillers.thinking, ...this.fillers.tool])]);
  }

  private async make(texts: string[]): Promise<void> {
    try {
      for (const text of texts) for await (const _ of this.speak(text, this.controller.signal));
    } catch {
      // It is made when it is needed.
    }
  }

  /** Kept ready, because it is needed exactly when a provider does not work. */
  private async prepareFallback(): Promise<void> {
    const text = speakable(this.settings.fallback?.trim() || FALLBACK);
    try {
      const framer = new Framer();
      const level = new Leveller();
      const frames: Int16Array[] = [];
      for await (const x of this.speak(text, this.controller.signal)) frames.push(...framer.push(toInt16(level.process(x))));
      this.fallbackSound = { text, frames: [...frames, ...framer.flush()] };
    } catch {
      // The first reply reports the problem.
    }
  }

  // ---------------------------------------------------------------- remembering

  private note(content: string): AgentMessage {
    const note: AgentMessage = { id: `note-${++this.n}`, role: "user", content };
    this.history.push(note);
    return note;
  }

  private agentSaid(said: Said, interrupted: boolean): void {
    this.said(said.all, interrupted, undefined, said.answer);
  }

  /** `remembered` is what the model reads later, when that is not everything. */
  private said(text: string, interrupted: boolean, user?: AgentUser, remembered = text): AgentMessage {
    const mark = interrupted ? { interrupted } : {};
    if (text) this.transcript.push({ role: user ? "user" : "assistant", userId: user?.id ?? this.o.agentId, text, at: new Date(), ...mark, ...(remembered === text ? {} : { answer: remembered }) });
    const content = user && this.o.group ? this.speakers.line(user, text) : remembered;
    const turn: AgentMessage = { id: `turn-${++this.n}`, role: user ? "user" : "assistant", content, ...mark };
    if (remembered) this.history.push(turn);
    return turn;
  }
}
