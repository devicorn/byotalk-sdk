// One call: the sockets, the codec and the voice session, joined (docs/20-AI.md §3 and §4.4).
import { Signaling } from "../calls/signaling.js";
import type { CallInfo, MediaGrant } from "../calls/types.js";
import type { WebSocketCtor } from "../core/transport.js";
import { backoffDelay, sleep } from "../core/util.js";
import { loadOpus, type OpusDecoder, type OpusEncoder } from "./opus.js";
import type { VoiceDetector } from "./turns.js";
import { AgentError, type AgentMessage, type AgentSettings, type AgentUser, type SpeechToText, type TextToSpeech } from "./types.js";
import { type Filler, type SilenceOptions, type SoundCache, type ThinkRequest, type TranscriptEntry, type TurnTiming, VoiceSession } from "./voice.js";

export interface CallLinkOptions {
  call: CallInfo;
  WS: WebSocketCtor;
  agentId: string;
  name: string;
  group: boolean;
  caller: AgentUser;
  history: AgentMessage[];
  stt: SpeechToText;
  tts: TextToSpeech;
  detector?: (() => VoiceDetector) | undefined;
  strict?: boolean;
  filler?: Filler | undefined;
  silence?: SilenceOptions | undefined;
  /** The agent says goodbye and leaves after this time. */
  maxMs?: number | undefined;
  sounds?: SoundCache | undefined;
  onTurn?: (timing: TurnTiming, user: AgentUser) => void;
  settings: () => Promise<AgentSettings>;
  think: (r: ThinkRequest) => AsyncIterable<string>;
  user: (id: string) => Promise<AgentUser>;
  isAgent: (id: string) => Promise<boolean>;
  /** Asks the API for a new token for the media server. */
  join: () => Promise<MediaGrant>;
  leave: () => Promise<unknown>;
  onError: (e: AgentError) => void;
}

const REJOIN_MS = 30_000;
/** Between the first sign of the caller and the greeting: their speaker needs a moment. */
const SETTLE_MS = 200;
const NO_MICROPHONE_MS = 1_500;
const NOBODY_MS = 45_000;
/** For the last words when the time of a call is over. */
const GOODBYE_MS = 30_000;
/** After the last person left: somebody whose app restarts may come back. */
const ALONE_MS = 5_000;
const CLOSED_ENDED = 4000;
const VERSION = 1;

export class CallLink {
  readonly done: Promise<TranscriptEntry[]>;
  private finish!: (t: TranscriptEntry[]) => void;
  private readonly session: VoiceSession;
  private signaling: Signaling | null = null;
  private encoder: OpusEncoder | null = null;
  private newDecoder: (() => OpusDecoder) | null = null;
  private readonly streams = new Map<number, { key: string; user: AgentUser; decoder: OpusDecoder }>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private connection = 0;
  /** Everybody else in the call. */
  private readonly others = new Set<string>();
  /** Left since the last join request: the answer to it may still name them. */
  private readonly departed = new Set<string>();
  private present = false;
  private opened = false;
  private greet = false;
  private bridged = false;
  private over = false;

  constructor(private readonly o: CallLinkOptions) {
    this.done = new Promise((r) => (this.finish = r));
    this.session = new VoiceSession({
      line: {
        send: (frame, level) => this.send(frame, level),
        clear: () =>
          this.bridged
            ? this.signaling!.request<{ dropped: number }>("audioClear", {}, 1_000).then(
                (r) => r.dropped,
                () => 0,
              )
            : Promise.resolve(0),
        hangUp: () => void this.hangUp(),
      },
      stt: o.stt,
      tts: o.tts,
      think: o.think,
      settings: o.settings,
      agentId: o.agentId,
      name: o.name,
      group: o.group,
      history: o.history,
      ...(o.detector ? { detector: o.detector } : {}),
      ...(o.strict ? { strict: true } : {}),
      ...(o.filler ? { filler: o.filler } : {}),
      ...(o.silence ? { silence: o.silence } : {}),
      ...(o.sounds ? { sounds: o.sounds } : {}),
      ...(o.onTurn ? { onTurn: o.onTurn } : {}),
      onError: o.onError,
    });
  }

  /** Resolves when the agent is in the call and listens. */
  async start(): Promise<void> {
    try {
      const opus = await loadOpus();
      if (this.over) return;
      this.encoder = opus.encoder();
      this.newDecoder = opus.decoder;
      // The greeting is made while the call connects.
      await Promise.all([this.connect(), this.session.open(this.o.caller)]);
      if (this.over) return;
      this.opened = true;
      if (this.greet) this.session.start(this.o.caller);
      this.after(NOBODY_MS, () => void this.leaveIfAlone());
      if (this.o.maxMs) {
        this.after(this.o.maxMs, () => this.session.wrapUp());
        this.after(this.o.maxMs + GOODBYE_MS, () => void this.hangUp());
      }
    } catch (e) {
      if (this.over) return; // the caller hung up meanwhile
      await this.hangUp();
      throw e instanceof AgentError ? e : new AgentError("call_failed", "The agent could not join the call", { cause: e });
    }
  }

  /** Leaves the call. A call with one other person ends. */
  async hangUp(): Promise<void> {
    if (this.over) return;
    this.end();
    await this.o.leave().catch(() => {}); // already over, or the server notices the closed connection
  }

  /** The call is over. */
  end(): void {
    if (this.over) return;
    this.over = true;
    this.session.stop();
    this.disconnect();
    for (const t of this.timers) clearTimeout(t);
    this.encoder?.close();
    this.encoder = null;
    this.finish(this.session.transcript);
  }

  private async connect(): Promise<void> {
    const grant = await this.o.join();
    if (this.over) return;
    const mine = ++this.connection;
    const signaling = new Signaling(
      this.o.WS,
      (t, d) => mine === this.connection && this.onNotify(t, d),
      (code) => mine === this.connection && this.onClose(code),
      (data) => mine === this.connection && this.onAudio(data),
    );
    this.signaling = signaling;
    try {
      await signaling.open(grant.url);
      // From here on people come and go: the lists change with every notice, also before `join` returns.
      this.others.clear();
      this.departed.clear();
      const { peers } = await signaling.request<{ peers?: string[] }>("join", { token: grant.token });
      for (const id of peers ?? []) if (id !== this.o.agentId && !this.departed.has(id)) this.others.add(id);
      await signaling.request("audioBridge");
      if (this.over) return signaling.close();
      this.bridged = true;
      if (this.others.size) this.seen(NO_MICROPHONE_MS);
      // The last person may have left while the connection was down.
      if (this.present) this.after(ALONE_MS, () => void this.leaveIfAlone());
    } catch (e) {
      if (mine === this.connection) this.disconnect();
      throw e;
    }
  }

  private disconnect(): void {
    this.connection++;
    this.bridged = false;
    this.signaling?.close();
    this.signaling = null;
    for (const id of [...this.streams.keys()]) this.drop(id);
  }

  private onClose(code: number): void {
    // While connect() runs, its own requests fail and report the problem.
    if (this.over || !this.bridged) return;
    this.disconnect();
    if (code === CLOSED_ENDED) this.end();
    else void this.reconnect();
  }

  /** The server keeps the agent's place for a short time. */
  private async reconnect(): Promise<void> {
    const until = performance.now() + REJOIN_MS;
    for (let attempt = 0; !this.over; attempt++) {
      try {
        return await this.connect();
      } catch (e) {
        const status = (e as { status?: number }).status;
        const gone = status !== undefined && status >= 400 && status < 500 && status !== 429;
        if (gone || performance.now() > until) {
          if (!gone) this.o.onError(new AgentError("call_failed", "The connection to the call was lost", { cause: e }));
          return this.hangUp();
        }
        await sleep(backoffDelay(attempt, 300, 4_000));
      }
    }
  }

  private onNotify(t: string, d: Record<string, unknown>): void {
    const userId = String(d["userId"] ?? "");
    if (t === "audioStream") {
      // The sound of a shared screen is not somebody talking to the agent.
      if (d["source"] !== "mic" || userId === this.o.agentId) return;
      const id = Number(d["stream"]);
      this.drop(id);
      const stream = { key: `${this.connection}:${id}`, user: { id: userId, name: null, metadata: {} } as AgentUser, decoder: this.newDecoder!() };
      this.streams.set(id, stream);
      void this.o.user(userId).then((u) => Object.assign(stream.user, u));
      this.seen(0);
    } else if (t === "audioStreamClosed") {
      this.drop(Number(d["stream"]));
    } else if (t === "peerJoined" && userId !== this.o.agentId) {
      this.others.add(userId);
      this.departed.delete(userId);
      this.seen(NO_MICROPHONE_MS);
    } else if (t === "peerLeft") {
      this.others.delete(userId);
      this.departed.add(userId);
      this.after(ALONE_MS, () => void this.leaveIfAlone());
    }
  }

  /** A group call goes on as long as somebody is in it. AI agents do not count, or two of them would never leave. */
  private async leaveIfAlone(): Promise<void> {
    if (!this.bridged) return; // checked again after the reconnect
    const agents = await Promise.all([...this.others].map((id) => this.o.isAgent(id).catch(() => false)));
    if (!this.over && agents.length === this.others.size && agents.every(Boolean)) await this.hangUp();
  }

  private onAudio(data: Uint8Array): void {
    if (data[0] !== VERSION || data.length < 7) return;
    const s = this.streams.get(data[1]!);
    if (!s) return;
    const timestamp = new DataView(data.buffer, data.byteOffset).getUint32(2);
    let pcm: Int16Array;
    try {
      pcm = s.decoder.decode(data.subarray(6));
    } catch {
      return; // one damaged packet
    }
    this.session.hear(s.key, s.user, pcm, timestamp);
  }

  private send(frame: Int16Array, level: number): void {
    if (!this.bridged || !this.encoder) return;
    const packet = this.encoder.encode(frame);
    const out = new Uint8Array(packet.length + 2);
    out[0] = VERSION;
    out[1] = level;
    out.set(packet, 2);
    this.signaling?.sendBinary(out);
  }

  private drop(id: number): void {
    const s = this.streams.get(id);
    if (!s) return;
    this.streams.delete(id);
    this.session.gone(s.key);
    s.decoder.close();
  }

  private seen(waitMs: number): void {
    this.present = true;
    this.after(waitMs + SETTLE_MS, () => {
      this.greet = true;
      if (this.opened) this.session.start(this.o.caller);
    });
  }

  private after(ms: number, run: () => void): void {
    const t = setTimeout(() => {
      this.timers.delete(t);
      if (!this.over) run();
    }, ms);
    this.timers.add(t);
  }
}
