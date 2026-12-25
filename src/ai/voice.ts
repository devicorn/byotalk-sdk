// The conversation of one call (docs/20-AI.md §4.4): whose turn it is, what is said, and what was heard.
// Knows nothing about sockets or codecs: `Line` carries 20 ms frames of 48 kHz samples.
import { CALL_RATE, dbfs, encodeWav, fade, FRAME_MS, FRAME_SAMPLES, Framer, Leveller, Resampler, rms, STT_RATE, toInt16 } from "./audio.js";
import { guard, TimeoutError, within } from "./flow.js";
import { Speakers } from "./mind.js";
import { isBackchannel, SentenceChunker, speakable } from "./text.js";
import { Ear, energyDetector, type VoiceDetector } from "./turns.js";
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
}

export interface ThinkRequest {
  messages: AgentMessage[];
  user: AgentUser;
  signal: AbortSignal;
  endCall: () => void;
  /** In a group: the name in front of what `user` said. */
  asker?: string;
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
  onError: (e: AgentError) => void;
}

const AHEAD_MS = 300;
const BETWEEN_SENTENCES = 5;
const PRIME_MS = 400;
const IDLE_MS = 12_000;
const STT_TIMEOUT_MS = 10_000;
const STT_LIMITED_MS = 60_000;
const TTS_TIMEOUT_MS = 10_000;
const MAX_FAILURES = 3;
const FOLLOW_UP_MS = 10_000;
const HISTORY_LIMIT = 100;
const FALLBACK = "Sorry, I had a problem. Could you say that again, please?";
/** How much speech it takes to interrupt the agent. */
const BARGE_IN_MS = { off: Infinity, low: 500, normal: 250, high: 150 } as const;

interface Segment {
  text: string;
  frames: Int16Array[];
  done: boolean;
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
  /** Set while playback is stopped because somebody talks. */
  held = false;
  clearing: Promise<void> | null = null;
  audible = false;
  segment = 0;
  frame = 0;
  private fadeIn = false;
  private sent: [segment: number, frame: number][] = [];
  private waiting: { ready: () => boolean; resolve: () => void }[] = [];

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  add(text: string): void {
    this.segments.push({ text, frames: [], done: false });
    this.poke();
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

  text(): string {
    return this.segments.map((s) => s.text).join(" ");
  }

  heard(): string {
    const out = this.segments.slice(0, this.segment).map((s) => s.text);
    const s = this.segments[this.segment];
    if (s && this.frame) {
      // Speech takes about 65 ms per character. Used while the length of the sentence is not known yet.
      const total = s.done ? s.frames.length : Math.max(s.frames.length, (s.text.length * 65) / FRAME_MS);
      const w = s.text.split(" ");
      const n = Math.floor((w.length * this.frame) / total);
      if (n) out.push(w.slice(0, n).join(" "));
    }
    return out.join(" ");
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

/** A 429, as `status` (endpoints, most SDKs) or `statusCode` (Vercel AI SDK), on the error or its cause. */
function isRateLimited(err: unknown): boolean {
  const is429 = (e: unknown) => typeof e === "object" && e !== null && ((e as { status?: unknown }).status === 429 || (e as { statusCode?: unknown }).statusCode === 429);
  return is429(err) || is429((err as { cause?: unknown } | null)?.cause);
}

export class VoiceSession {
  readonly transcript: TranscriptEntry[] = [];
  private readonly history: AgentMessage[];
  private readonly ears = new Map<string, { ear: Ear; user: AgentUser; holding: boolean; during: Reply | null }>();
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
  private checkIns = 0;
  private quietSince = 0;
  private lastReplyAt = -Infinity;
  private fallbackSound: { text: string; frames: Int16Array[] } | null = null;
  private lastUser: AgentUser | null = null;
  private started = false;
  private stopped = false;
  private n = 0;
  private readonly controller = new AbortController();

  constructor(private readonly o: VoiceOptions) {
    this.history = [...o.history];
  }

  /** Starts listening. */
  async open(): Promise<void> {
    this.settings = await this.o.settings();
    if (this.stopped) return;
    this.quietSince = performance.now();
    this.timer = setInterval(() => this.tick(), FRAME_MS);
    void this.prepareFallback();
  }

  /** Greets the caller. In a group call the agent waits until it is spoken to. */
  start(user: AgentUser): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.lastUser ??= user;
    if (this.o.group || this.reply || this.transcript.length) return;
    const before = this.o.history.length ? " The messages above are from your earlier chat with this person." : "";
    this.note(`[The call has connected.${before} Greet the caller.]`);
    const greeting = this.settings.greeting?.trim();
    this.respond(greeting ? { say: greeting } : { instead: "Hello! How can I help you?" });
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
    const r = this.reply;
    this.reply = null;
    if (r) {
      r.controller.abort();
      this.said(r.heard(), true);
    }
  }

  // ---------------------------------------------------------------- listening

  private earOf(stream: string, user: AgentUser) {
    const known = this.ears.get(stream);
    if (known) return known;
    const ear = new Ear({
      detector: (this.o.detector ?? energyDetector)(),
      transcribe: (pcm, signal) => this.transcribe(pcm, signal),
      pauseMs: () => this.settings.pauseMs ?? 600,
      early: () => performance.now() >= this.sttLimitedUntil,
      onStart: () => {
        e.during = this.reply;
        this.quietSince = performance.now();
      },
      onVoice: (ms) => {
        const r = this.reply;
        // Before the first sound nothing is lost by waiting; afterwards it takes more than a short noise.
        if (r && !e.holding && (!r.audible || ms >= BARGE_IN_MS[this.settings.interruptions ?? "normal"])) {
          e.during ??= r;
          e.holding = true;
          this.hold(r);
        }
      },
      onEnd: (text) => {
        this.busy++;
        this.work = this.work
          .then(() => this.take(e, text))
          .catch((err: unknown) => this.o.onError(new AgentError("internal", "The call could not process what was said", { cause: err })))
          .finally(() => {
            this.busy--;
            this.quietSince = performance.now();
          });
      },
    });
    const e = { ear, user, holding: false, during: null as Reply | null };
    this.ears.set(stream, e);
    return e;
  }

  private async transcribe(pcm: Int16Array, signal: AbortSignal): Promise<string> {
    const wav = encodeWav(pcm, STT_RATE);
    for (let attempt = 0; ; attempt++) {
      const timeout = new AbortController();
      const either = AbortSignal.any([signal, timeout.signal]);
      try {
        return await within(this.o.stt.transcribe({ wav, pcm, sampleRate: STT_RATE, language: this.settings.language ?? undefined, signal: either }), { signal, ms: STT_TIMEOUT_MS });
      } catch (err) {
        if (signal.aborted) throw err;
        const limited = isRateLimited(err);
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
  private async take(e: { user: AgentUser; holding: boolean; during: Reply | null }, text: string | null): Promise<void> {
    const { during } = e;
    e.during = null;
    e.holding = false;
    if (this.stopped) return;
    const said = text?.trim() ?? "";
    if (text !== null && !said) return this.release();
    // "Mhm" while listening is not a turn, unless it answers the question just asked.
    if (during && !during.asking && isBackchannel(said)) return this.release();

    const r = this.reply;
    if (said) {
      this.checkIns = 0;
      this.lastUser = e.user;
    }
    if (r?.audible && this.settings.interruptions === "off") {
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
      if (named) this.respond({ user: e.user });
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
    this.said(r.heard(), true);
  }

  private tick(): void {
    const now = performance.now();
    for (const { ear } of this.ears.values()) ear.tick(now);
    const r = this.reply;
    if (r) {
      r.poke();
      if (!r.held && !r.clearing) {
        while (this.playedUntil < now + AHEAD_MS) {
          const f = r.next();
          if (!f) break;
          this.o.line.send(f, Math.min(127, Math.round(-dbfs(rms(f, 32768)))));
          this.playedUntil = Math.max(now, this.playedUntil) + FRAME_MS;
        }
        if (r.finished && now >= this.playedUntil) this.finish(r);
      }
      this.quietSince = now;
    } else if (this.busy || [...this.ears.values()].some((e) => e.ear.talking)) {
      this.quietSince = now;
    } else if (this.started && !this.o.group && now - this.quietSince > IDLE_MS) {
      this.checkIn();
    }
  }

  private finish(r: Reply): void {
    this.reply = null;
    this.lastReplyAt = performance.now();
    this.said(r.text(), false);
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

  private checkIn(): void {
    if (++this.checkIns > 2) {
      this.note("[The caller has not answered. Say goodbye in one sentence; the call ends after it.]");
      this.respond({ instead: "I cannot hear you, so I will hang up now. Goodbye!", endCall: true });
    } else {
      this.note("[The caller has been silent for a while. Ask briefly whether they are still there.]");
      this.respond({ instead: "Are you still there?" });
    }
  }

  // ---------------------------------------------------------------- answering

  /** `say` speaks a fixed text. `instead` replaces the fallback text if the model fails. */
  private respond(how: { say?: string; instead?: string; endCall?: boolean; failed?: boolean; user?: AgentUser }): void {
    const user = how.user ?? (how.say === undefined ? this.lastUser : null);
    // One person's answer covers everything they said.
    if (user) this.queued.delete(user.id);
    const r = new Reply(user);
    r.endCall = how.endCall ?? false;
    r.failed = how.failed ?? false;
    this.reply = r;
    // Somebody may already be talking again.
    for (const e of this.ears.values()) {
      if (e.ear.talking) {
        e.during = r;
        e.holding = true;
        r.held = true;
      }
    }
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
  }

  private fail(r: Reply, e: AgentError): void {
    if (!r.failed) this.failures++;
    r.failed = true;
    this.o.onError(e);
  }

  private async write(r: Reply, how: { say?: string; instead?: string }): Promise<void> {
    const add = (sentence: string) => {
      const text = speakable(sentence);
      if (!r.closed && /[\p{L}\p{N}]/u.test(text)) r.add(text);
    };
    try {
      this.settings = await this.o.settings();
      const chunker = new SentenceChunker();
      if (how.say !== undefined) {
        for (const s of chunker.push(how.say)) add(s);
      } else {
        const req = { messages: this.history.slice(-HISTORY_LIMIT), user: r.user!, asker: this.o.group ? this.speakers.label(r.user!) : undefined, signal: r.signal, endCall: () => void (r.endCall = true) };
        for await (const piece of this.o.think(req)) for (const s of chunker.push(piece)) add(s);
      }
      for (const s of chunker.flush()) add(s);
      if (!r.segments.length && !r.closed && !r.endCall && !r.signal.aborted) throw new AgentError("llm_failed", "The model returned no text");
    } catch (err) {
      if (r.signal.aborted) return;
      this.fail(r, err instanceof AgentError ? err : new AgentError("llm_failed", "The model failed", { cause: err }));
      if (!r.segments.length) add(how.instead ?? (this.settings.fallback?.trim() || FALLBACK));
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
    for (let attempt = 0; ; attempt++) {
      let any = false;
      let resampler: Resampler | null = null;
      try {
        const req = { text, voice: s.voice ?? undefined, language: s.language ?? undefined, speed: s.speed ?? undefined };
        for await (const a of guard((sig) => this.o.tts.speak({ ...req, signal: sig }), { signal, ms: TTS_TIMEOUT_MS })) {
          if (!a.samples.length) continue;
          resampler ??= new Resampler(a.sampleRate, CALL_RATE);
          any = true;
          yield resampler.push(a.samples);
        }
        if (!resampler) throw new AgentError("tts_failed", "The text to speech provider returned no audio");
        yield resampler.flush();
        return;
      } catch (err) {
        if (signal.aborted || any || attempt || err instanceof TimeoutError) throw err;
      }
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

  private note(content: string): void {
    this.history.push({ id: `note-${++this.n}`, role: "user", content });
  }

  private said(text: string, interrupted: boolean, user?: AgentUser): AgentMessage {
    const mark = interrupted ? { interrupted } : {};
    if (text) this.transcript.push({ role: user ? "user" : "assistant", userId: user?.id ?? this.o.agentId, text, at: new Date(), ...mark });
    const content = user && this.o.group ? this.speakers.line(user, text) : text;
    const turn: AgentMessage = { id: `turn-${++this.n}`, role: user ? "user" : "assistant", content, ...mark };
    if (text) this.history.push(turn);
    return turn;
  }
}
