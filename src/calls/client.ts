// Calls for a Chat client: incoming-call events, starting and joining calls, call history (docs/09 §9).
import type { Chat } from "../core/chat.js";
import { ChatError } from "../core/errors.js";
import type { WebSocketCtor } from "../core/transport.js";
import type { Page, Unsubscribe } from "../core/types.js";
import { Emitter, path } from "../core/util.js";
import { Call, mediaError, type LocalTracks } from "./call.js";
import type { CallInfo, CallKind, CallOptions, MediaGrant } from "./types.js";

const AUDIO = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };

const cancelled = () => new ChatError({ code: "cancelled", type: "invalid_request", message: "The call was cancelled" });

function stopTracks(local: LocalTracks) {
  for (const t of Object.values(local)) t?.stop();
}

/** Rejects as soon as `signal` aborts; a result that arrives later goes to `discard`. */
function abortable<T>(work: Promise<T>, signal: AbortSignal | undefined, discard: (late: T) => void): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const abort = () => {
      reject(cancelled());
      work.then(discard, () => {});
    };
    signal.addEventListener("abort", abort);
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export class CallClient {
  readonly WS: WebSocketCtor;
  private calls = new Map<string, Call>();
  private emitter = new Emitter();
  private current: Call | null = null;
  /** Settles when no start() is in progress. */
  private starting: Promise<unknown> = Promise.resolve();
  /** Goes up at every sign-out: a start() that still waits for the microphone must not ring as the next user. */
  private session = 0;
  private readonly unsubscribe: Unsubscribe[] = [];

  constructor(
    readonly chat: Chat,
    readonly options: CallOptions = {},
  ) {
    const WS = options.WebSocket ?? (globalThis as { WebSocket?: WebSocketCtor }).WebSocket;
    if (!WS) throw new ChatError({ code: "invalid_request", type: "invalid_request", message: "No WebSocket implementation available; pass options.WebSocket" });
    this.WS = WS;
    const onFrame = (f: { t: string; d?: { call?: CallInfo } }) => {
      if (f.t === "call" && f.d?.call) this.onSnapshot(f.d.call);
    };
    // After every (re)connect: pick up calls that started ringing while we were offline.
    // The chat socket also reconnects when the network changes (React Native has no "online" event).
    const onHello = () => {
      void this.refresh().catch(() => {});
      this.current?.networkChanged();
    };
    // chat.disconnect() hangs up: without the chat nothing could end the call, and the microphone would stay on.
    const onClose = () => {
      this.session++;
      void this.current?.leave();
    };
    chat.closers.add(onClose);
    this.unsubscribe.push(chat.transport.on("frame", onFrame), chat.transport.on("hello", onHello), () => chat.closers.delete(onClose));
    if (chat.transport.isOpen) void this.refresh().catch(() => {});
  }

  /** Hangs up the active call and stops listening. For a client you replace while the chat goes on; chat.disconnect() hangs up by itself. */
  async dispose(): Promise<void> {
    this.session++;
    for (const off of this.unsubscribe.splice(0)) off();
    await this.current?.leave();
  }

  /** Internal: the signed-in user id. */
  get me(): string {
    return this.chat.userId ?? "";
  }

  /** The call with live media on this device, if any. */
  get active(): Call | null {
    return this.current;
  }

  /** A call this client knows about. */
  get(callId: string): Call | undefined {
    return this.calls.get(callId);
  }

  on(event: "incoming", cb: (call: Call) => void): Unsubscribe;
  on(event: "call", cb: (call: Call) => void): Unsubscribe;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(event: string, cb: (...a: any[]) => void): Unsubscribe {
    return this.emitter.on(event, cb);
  }

  /**
   * Starts a call in a conversation and rings the other members. Asks for the microphone (and camera for
   * video) first, so nobody is rung if permission is denied. If the conversation already has a live call,
   * you join it instead. Abort `signal` to cancel while the call is still starting (the screen was closed):
   * the devices are released, nobody keeps ringing, and this rejects with code "cancelled".
   */
  async start(conversationId: string, opts: { video?: boolean; metadata?: Record<string, unknown>; signal?: AbortSignal } = {}): Promise<Call> {
    if (opts.signal?.aborted) throw cancelled();
    const warnings: ChatError[] = [];
    const session = this.session;
    const local = await abortable(this.acquire(!!opts.video, (e) => warnings.push(e)), opts.signal, stopTracks);
    // One at a time: a cancelled start hangs up before the next one, which could otherwise join the same call.
    const turn = this.starting.then(() => {
      if (session === this.session) return this.ring(conversationId, opts, local, warnings);
      stopTracks(local);
      throw cancelled();
    });
    this.starting = turn.catch(() => {});
    return turn;
  }

  private async ring(conversationId: string, opts: { video?: boolean; metadata?: Record<string, unknown>; signal?: AbortSignal }, local: LocalTracks, warnings: ChatError[]): Promise<Call> {
    const { signal } = opts;
    const kind: CallKind = opts.video ? "video" : "audio";
    if (signal?.aborted) {
      stopTracks(local);
      throw cancelled();
    }
    let out: { call: CallInfo; created: boolean; media: MediaGrant | null };
    try {
      out = await this.rpc("call.start", "/v1/calls", { cid: conversationId, kind, metadata: opts.metadata }, { conversationId, kind, metadata: opts.metadata });
    } catch (err) {
      stopTracks(local);
      throw err;
    }
    const live = this.calls.get(out.call.id);
    if (live && live === this.current && live.state !== "ended") {
      stopTracks(local); // a second tap on the call button: this device is already in that call
      return live;
    }
    const call = new Call(this, out.call, "connecting", local);
    this.track(call);
    for (const e of warnings) call.warn(e);
    if (!out.media || out.call.status === "ended") {
      call.finish(); // e.g. ended at once because the other person is busy
      return call;
    }
    const abort = () => void call.leave();
    signal?.addEventListener("abort", abort);
    try {
      await this.takeOver(call);
      if (!signal?.aborted) await call.connect(out.media);
      if (signal?.aborted) throw cancelled();
    } catch (err) {
      await call.leave();
      throw signal?.aborted ? cancelled() : err;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
    return call;
  }

  /** Joins a live call you were not rung for (a group call already in progress). */
  async join(callId: string, opts: { video?: boolean } = {}): Promise<Call> {
    const info = await this.chat.rest.request<CallInfo>("GET", `/v1/calls/${encodeURIComponent(callId)}`);
    let call = this.calls.get(callId);
    if (!call || call.state === "ended") {
      call = new Call(this, info, "incoming");
      this.track(call);
    }
    await call.accept({ video: opts.video ?? info.kind === "video" });
    return call;
  }

  /** Calls you are part of that are ringing or in progress (from the server). */
  async live(): Promise<Call[]> {
    await this.refresh();
    return [...this.calls.values()].filter((c) => c.state !== "ended");
  }

  /** Call history, newest first; all your calls or one conversation's. */
  history(opts: { conversationId?: string; limit?: number; cursor?: string } = {}): Promise<Page<CallInfo>> {
    return this.chat.rest.request("GET", "/v1/calls", { query: { conversationId: opts.conversationId, limit: opts.limit, cursor: opts.cursor } });
  }

  // ------------------------------------------------------------------ internal

  private async refresh() {
    const page = await this.chat.rest.request<Page<CallInfo>>("GET", "/v1/calls", { query: { live: true, limit: 20 } });
    for (const info of page.data) this.onSnapshot(info);
    // Calls we thought were live but the server no longer lists ended while we were away.
    for (const c of this.calls.values()) {
      if (c.state !== "ended" && !page.data.some((i) => i.id === c.id)) {
        const info = await this.chat.rest.request<CallInfo>("GET", path`/v1/calls/${c.id}`).catch(() => null);
        if (info) c.update(info);
      }
    }
  }

  private onSnapshot(info: CallInfo) {
    const known = this.calls.get(info.id);
    if (known) return known.update(info);
    const mine = info.participants.find((p) => p.userId === this.me);
    if (info.status === "ended" || mine?.state !== "ringing") return; // not ringing here: nothing to show
    const call = new Call(this, info, "incoming");
    this.track(call);
    this.emitter.emit("incoming", call);
  }

  private track(call: Call) {
    this.calls.set(call.id, call);
    // Forget finished calls after a while so the map does not grow forever.
    call.on("ended", () => setTimeout(() => this.calls.get(call.id) === call && this.calls.delete(call.id), 60_000));
    this.emitter.emit("call", call);
  }

  /** One call with media per device: answering or starting another call hangs up the current one. */
  async takeOver(call: Call) {
    const cur = this.current;
    this.current = call;
    this.chat.transport.busy = true;
    if (cur && cur !== call && cur.state !== "ended") await cur.leave().catch(() => {});
  }

  release(call: Call) {
    if (this.current !== call) return;
    this.current = null;
    this.chat.transport.busy = false;
  }

  devices(): NonNullable<CallOptions["mediaDevices"]> {
    const md = this.options.mediaDevices ?? (globalThis as { navigator?: { mediaDevices?: MediaDevices } }).navigator?.mediaDevices;
    if (!md) throw new ChatError({ code: "unsupported", type: "invalid_request", message: "No mediaDevices here; pass options.mediaDevices (react-native-webrtc on React Native)" });
    return md;
  }

  /**
   * Microphone (required) and camera (optional: if it fails the call continues audio-only and `onWarning`
   * gets the error). One getUserMedia call, so browsers show one permission prompt.
   */
  async acquire(video: boolean, onWarning: (e: ChatError) => void): Promise<LocalTracks> {
    const md = this.devices();
    const v = this.options.video ?? {};
    const videoC = { width: { ideal: v.width ?? 1280 }, height: { ideal: v.height ?? 720 }, frameRate: { ideal: v.frameRate ?? 30 }, facingMode: "user" };
    if (video) {
      try {
        const s = await md.getUserMedia({ audio: AUDIO, video: videoC });
        return { mic: s.getAudioTracks()[0], camera: s.getVideoTracks()[0] };
      } catch (err) {
        onWarning(mediaError(err));
      }
    }
    try {
      const s = await md.getUserMedia({ audio: AUDIO });
      return { mic: s.getAudioTracks()[0] };
    } catch (err) {
      throw mediaError(err);
    }
  }

  /** Socket frame when connected, else the REST equivalent (both return the same body). */
  async rpc<T>(frame: string, path: string, d: Record<string, unknown>, restBody?: Record<string, unknown>): Promise<T> {
    if (this.chat.transport.isOpen) return this.chat.transport.request<T>(frame, d, 10_000);
    return this.chat.rest.request<T>("POST", path, restBody ? { body: restBody } : {});
  }
}
