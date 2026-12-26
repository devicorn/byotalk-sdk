// The client: connection machine, sync engine, outbox, receipts, presence (docs/09-SDK-DESIGN.md §3–4).
import { SDK_VERSION } from "./version.js";
import { AuthManager, SECRET_KEY_MESSAGE, type TokenSource } from "./auth.js";
import { Conversation, toMessage, type ServerConversation, type ServerMessage } from "./conversation.js";
import { ChatError } from "./errors.js";
import { memoryPersistence, safePersistence } from "./persistence.js";
import { RestClient } from "./rest.js";
import { Transport, type WebSocketCtor } from "./transport.js";
import type { Attachment, ConnectionState, ConversationSummary, Json, Message, Page, PersistenceAdapter, Presence, SearchHit, Unsubscribe, WireData, WireFrame } from "./types.js";
import { UnreadTracker, type PreviewMode, type UnreadConversation, type UnreadState } from "./unread.js";
import { backoffDelay, callAll, Emitter, path, uuidv7 } from "./util.js";
import { Uploader } from "./uploader.js";

export { SDK_VERSION };

export interface ChatOptions {
  env: string;
  /** A token, or a function that returns one (called before expiry and after token_expired). */
  token: TokenSource;
  /**
   * The id of the signed-in user, when your app knows it before connecting. Data on the device is stored per user: with it,
   * messages written while the app starts offline are stored at once, and `byotalk/react` can show saved messages offline.
   */
  userId?: string;
  baseUrl?: string;
  realtimeUrl?: string;
  persistence?: PersistenceAdapter;
  logLevel?: "silent" | "error" | "warn" | "info" | "debug";
  /** Override for environments without a global WebSocket. */
  WebSocket?: WebSocketCtor;
  /** Identifies the platform in the connect URL (react-native sets "react-native"). */
  sdkName?: string;
  /**
   * Unread counts (`chat.unread`). `preview`: what the latest-message preview keeps ("sender" by default; "full" adds the
   * text, "none" drops the sender). `persistPreview`: also store previews in the persisted snapshot (off by default).
   */
  unread?: { preview?: PreviewMode; persistPreview?: boolean };
}

/** A new message: text, a reply, uploaded attachments (or their ids) and your own data. */
export interface SendInput {
  text?: string;
  replyTo?: string;
  attachments?: (string | Attachment)[];
  metadata?: Json;
}

interface OutboxEntry {
  clientMsgId: string;
  cid: string;
  payload: Json;
  createdAt: number;
  /** The payload holds only attachment ids; these are kept to show the message after a restart. */
  attachments?: Attachment[];
}

const OUTBOX_TTL_MS = 24 * 3600_000;
/** After this many failed attempts a message no longer holds back the later ones of its conversation. */
const HOLD_ATTEMPTS = 5;

/**
 * Pending sends keyed by clientMsgId; flushed after every hello; persisted when an adapter is given. Each conversation
 * sends one message at a time, oldest first, so messages arrive in the order they were written.
 */
class Outbox {
  private entries = new Map<string, OutboxEntry>();
  private waiters = new Map<string, { resolve: (m: Message) => void; reject: (e: ChatError) => void }[]>();
  private failedEntries = new Map<string, { entry: OutboxEntry; error: ChatError }>();
  /** The running send loop of each conversation. */
  private pumps = new Map<string, Promise<void>>();
  private attempts = new Map<string, number>();
  /** Messages waiting for their next attempt. */
  private resendTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private watchers = new Set<(cid: string | null, sent?: Message) => void>();
  /** The stored messages are read once per user. */
  private loaded: { user: string; run: Promise<void> } | null = null;
  /** Changes with every clear(): work that started before it must not bring anything back. */
  private epoch = 0;

  constructor(private readonly chat: Chat) {}

  /** Internal: called when messages of a conversation wait, fail or are sent (`sent` is that message); null means all conversations. */
  watch(cb: (cid: string | null, sent?: Message) => void): Unsubscribe {
    this.watchers.add(cb);
    return () => void this.watchers.delete(cb);
  }

  /** Builds a new message for a conversation that may not be loaded; pass it to enqueue(). */
  create(cid: string, input: SendInput): OutboxEntry {
    const clientMsgId = uuidv7();
    const all = input.attachments ?? [];
    const known = all.filter((a): a is Attachment => typeof a !== "string");
    return {
      clientMsgId,
      cid,
      payload: {
        cid,
        clientMsgId,
        ...(input.text !== undefined ? { text: input.text } : {}),
        ...(input.replyTo ? { replyTo: input.replyTo } : {}),
        ...(all.length ? { attachments: all.map((a) => (typeof a === "string" ? a : a.id)) } : {}),
        ...(input.metadata ? { metadata: input.metadata } : {}),
      },
      ...(known.length ? { attachments: known } : {}),
      createdAt: Date.now(),
    };
  }

  enqueue(e: OutboxEntry): Promise<Message> {
    this.entries.set(e.clientMsgId, e);
    void this.persist();
    callAll(this.watchers, e.cid);
    return this.start(e);
  }

  retry(clientMsgId: string): Promise<Message> {
    const failed = this.failedEntries.get(clientMsgId);
    if (failed) {
      this.failedEntries.delete(clientMsgId);
      this.entries.set(clientMsgId, { ...failed.entry, createdAt: Date.now() });
      void this.persist();
      callAll(this.watchers, failed.entry.cid);
    }
    const e = this.entries.get(clientMsgId);
    if (!e) return Promise.reject(new ChatError({ code: "not_found", type: "not_found", message: "Message is not in the outbox" }));
    this.cancelResend(clientMsgId);
    return this.start(e);
  }

  get size() {
    return this.entries.size;
  }

  async flush() {
    for (const id of [...this.resendTimers.keys()]) this.cancelResend(id);
    await Promise.all([...new Set([...this.entries.values()].map((e) => e.cid))].map((cid) => this.pump(cid)));
  }

  /** Shows the messages that are not sent yet, e.g. those of an earlier session. */
  restore(conv: Conversation) {
    for (const m of this.pending(conv.id)) if (!conv.messages.getByClientId(m.clientMsgId!)) conv.messages.addPending(m);
  }

  /** The messages of a conversation that wait to be sent or failed, oldest first. */
  pending(cid: string): Message[] {
    return [...[...this.entries.values()].map((entry) => ({ entry, error: undefined })), ...this.failedEntries.values()]
      .filter((x) => x.entry.cid === cid)
      .sort((a, b) => a.entry.createdAt - b.entry.createdAt)
      .map((x) => this.toPending(x.entry, x.error));
  }

  toPending(e: OutboxEntry, error?: ChatError): Message {
    const m = this.toMessage(e, { id: null, seq: null, createdAt: new Date(e.createdAt).toISOString(), status: error ? "failed" : "sending" });
    return error ? { ...m, error } : m;
  }

  private toMessage(e: OutboxEntry, state: Pick<Message, "id" | "seq" | "createdAt" | "status">): Message {
    return {
      ...state,
      conversationId: e.cid,
      senderId: this.chat.userId ?? "",
      clientMsgId: e.clientMsgId,
      version: 1,
      text: (e.payload.text as string) ?? null,
      replyTo: (e.payload.replyTo as string) ?? null,
      attachments: e.attachments ?? [],
      metadata: (e.payload.metadata as Json) ?? {},
      editedAt: null,
      deletedAt: null,
    };
  }

  private start(e: OutboxEntry): Promise<Message> {
    const p = new Promise<Message>((resolve, reject) => this.waiters.set(e.clientMsgId, [...(this.waiters.get(e.clientMsgId) ?? []), { resolve, reject }]));
    void this.pump(e.cid);
    return p;
  }

  private takeWaiters(clientMsgId: string) {
    const list = this.waiters.get(clientMsgId) ?? [];
    this.waiters.delete(clientMsgId);
    return list;
  }

  /** The oldest message to send now, or null: one that waits for its next attempt holds back the later ones. */
  private next(cid: string): OutboxEntry | null {
    for (const e of [...this.entries.values()].filter((x) => x.cid === cid).sort((a, b) => a.createdAt - b.createdAt)) {
      if (!this.resendTimers.has(e.clientMsgId)) return e;
      if ((this.attempts.get(e.clientMsgId) ?? 0) < HOLD_ATTEMPTS) return null;
    }
    return null;
  }

  private pump(cid: string): Promise<void> {
    const running = this.pumps.get(cid);
    if (running) return running;
    if (!this.chat.transport.isOpen || !this.next(cid)) return Promise.resolve();
    const run: { done?: Promise<void> } = {};
    run.done = (async () => {
      for (let e = this.next(cid); e && this.chat.transport.isOpen; e = this.next(cid)) if (!(await this.sendOne(e))) break;
      // In the same tick as the last next(): a message added from here on starts a new loop.
      if (this.pumps.get(cid) === run.done) this.pumps.delete(cid);
    })();
    this.pumps.set(cid, run.done);
    return run.done;
  }

  /** False: stop the loop (the socket closed, or the outbox was cleared). */
  private async sendOne(e: OutboxEntry): Promise<boolean> {
    if (Date.now() - e.createdAt > OUTBOX_TTL_MS) {
      this.failed(e, new ChatError({ code: "expired", type: "invalid_request", message: "Message was not sent within 24 hours" }));
      return true;
    }
    try {
      const ack = await this.chat.transport.request<{ clientMsgId: string; id: string; seq: number; createdAt: string }>("message.send", e.payload);
      if (this.entries.get(e.clientMsgId) !== e) return false;
      this.attempts.delete(e.clientMsgId);
      this.entries.delete(e.clientMsgId);
      void this.persist();
      const conv = this.chat.cached(e.cid);
      conv?.messages.reconcile(e.clientMsgId, ack);
      const msg = conv?.messages.get(ack.id) ?? this.toMessage(e, { id: ack.id, seq: ack.seq, createdAt: ack.createdAt, status: "sent" });
      callAll(this.watchers, e.cid, msg);
      for (const w of this.takeWaiters(e.clientMsgId)) w.resolve(msg);
      return true;
    } catch (err) {
      if (this.entries.get(e.clientMsgId) !== e) return false;
      const ce = err instanceof ChatError ? err : new ChatError({ code: "internal", message: String(err) });
      if (ce.code === "network") return false; // resent after the next hello
      // On a socket that stays open no hello comes to resend it: retry with backoff (same clientMsgId, the server dedupes).
      if (ce.retryable || ce.code === "timeout") this.scheduleResend(e, ce.code === "rate_limited" ? ce.retryAfterMs : undefined);
      else this.failed(e, ce);
      return true;
    }
  }

  private scheduleResend(e: OutboxEntry, delayMs?: number) {
    let delay = delayMs;
    if (!delay) {
      const attempt = this.attempts.get(e.clientMsgId) ?? 0;
      this.attempts.set(e.clientMsgId, attempt + 1);
      delay = backoffDelay(attempt, 1_000, 30_000);
    }
    const timer = setTimeout(() => {
      this.resendTimers.delete(e.clientMsgId);
      void this.pump(e.cid);
    }, delay);
    this.resendTimers.set(e.clientMsgId, timer);
  }

  private cancelResend(clientMsgId: string) {
    clearTimeout(this.resendTimers.get(clientMsgId));
    this.resendTimers.delete(clientMsgId);
  }

  private failed(e: OutboxEntry, err: ChatError) {
    this.attempts.delete(e.clientMsgId);
    this.entries.delete(e.clientMsgId);
    void this.persist();
    this.failedEntries.set(e.clientMsgId, { entry: e, error: err }); // retry() can resend it with the same clientMsgId
    const conv = this.chat.cached(e.cid);
    conv?.messages.markFailed(e.clientMsgId, err);
    const m = conv?.messages.getByClientId(e.clientMsgId);
    const waiters = this.takeWaiters(e.clientMsgId);
    if (m) conv!.emitFailed(m);
    callAll(this.watchers, e.cid);
    for (const w of waiters) w.reject(err);
  }

  /** Reads the messages that an earlier session left; does nothing while the user is not known. */
  load(): Promise<void> {
    const user = this.chat.userId;
    if (!user) return Promise.resolve();
    if (this.loaded?.user !== user) this.loaded = { user, run: this.read() };
    return this.loaded.run;
  }

  private async read() {
    const epoch = this.epoch;
    const raw = await this.chat.persistence.get(this.chat.key("outbox"));
    if (!raw || epoch !== this.epoch) return;
    try {
      for (const e of JSON.parse(raw) as OutboxEntry[]) if (!this.entries.has(e.clientMsgId)) this.entries.set(e.clientMsgId, e);
    } catch {
      /* corrupt entry: ignore */
    }
    if (this.entries.size) callAll(this.watchers, null);
  }

  /** The user signed out or another one signed in: nothing written by the old user may be sent any more. */
  clear() {
    this.epoch++;
    this.loaded = null;
    for (const t of this.resendTimers.values()) clearTimeout(t);
    const err = new ChatError({ code: "signed_out", type: "authentication", message: "Signed out before the message was sent" });
    const waiters = [...this.waiters.values()].flat();
    for (const m of [this.resendTimers, this.attempts, this.entries, this.failedEntries, this.waiters, this.pumps]) m.clear();
    for (const w of waiters) w.reject(err);
    callAll(this.watchers, null);
  }

  async persist() {
    if (!this.chat.userId) return;
    // Never write over what an earlier session left before it was read.
    const epoch = this.epoch;
    await this.load();
    if (epoch !== this.epoch) return;
    await this.chat.persistence.set(this.chat.key("outbox"), JSON.stringify([...this.entries.values()]));
  }
}

/** Delivered acks batched to at most one frame per second (docs/08 §10). */
class ReceiptBatcher {
  private pending = new Map<string, number>();
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly chat: Chat) {}

  delivered(cid: string, seq: number) {
    this.pending.set(cid, Math.max(this.pending.get(cid) ?? 0, seq));
    this.timer ??= setTimeout(() => this.flush(), 1_000);
  }

  flush() {
    this.timer = null;
    if (!this.pending.size || !this.chat.transport.isOpen) return;
    const items = [...this.pending].map(([cid, seq]) => ({ cid, seq }));
    this.pending.clear();
    this.chat.transport.send("delivered", { items });
  }
}

export class Chat {
  /** `dev:<userId>`; accepted only by development environments with dev tokens enabled. */
  static devToken(userId: string): string {
    return `dev:${userId}`;
  }

  readonly env: string;
  readonly rest: RestClient;
  readonly transport: Transport;
  readonly persistence: PersistenceAdapter;
  readonly outbox: Outbox;
  readonly receipts: ReceiptBatcher;
  readonly uploader: Uploader;
  private emitter = new Emitter();
  private convs = new Map<string, Conversation>();
  private loading = new Map<string, Promise<Conversation>>();
  private summaries = new Map<string, ConversationSummary>();
  private summaryWatchers = new Set<(list: ConversationSummary[]) => void>();
  private presenceWatchers = new Map<number, { userIds: string[]; cb: (p: Presence) => void }>();
  private presenceSeq = 0;
  private live = new Set<string>();
  private syncCursor: string | null = null;
  private connectWaiters: { resolve: () => void; reject: (e: ChatError) => void; promise?: Promise<void> }[] = [];
  private _userId: string | null = null;
  private readonly level: number;
  /** Internal: the one source of unread counts (docs/unread.md). */
  readonly tracker: UnreadTracker;
  private syncChain: Promise<void> = Promise.resolve();
  /** The next sync goes without a cursor: a cursor delta never carries reads, so only a full sync confirms every count. */
  private wantBaseline = false;
  private baselined = false;
  private fullInFlight = false;
  private unreadWatched = false;
  private baselineTimer: ReturnType<typeof setTimeout> | null = null;
  private snapshotTimer: ReturnType<typeof setTimeout> | null = null;
  private unreadLoad: Promise<void> | null = null;
  private summaryNotify = false;
  private refreshing: Promise<void> | null = null;
  private refreshNext: Promise<void> | null = null;
  /** The last load of the list did not finish: the next sync loads it, even when no conversation changed. */
  private listStale = false;
  /** Follow-ups to requests that failed on a socket that stays open. */
  private retries = new Map<string, ReturnType<typeof setTimeout>>();
  /** Internal: run at the start of disconnect(), while the socket is still open. */
  readonly closers = new Set<() => void>();
  /** Internal: run by clearLocalData(). Each stops writing messages to the device and waits for a write that is under way. */
  readonly cleaners = new Set<() => Promise<void>>();

  constructor(opts: ChatOptions) {
    if (!opts?.env) throw new ChatError({ code: "invalid_request", type: "invalid_request", message: "env is required" });
    if (!opts.token) throw new ChatError({ code: "invalid_request", type: "invalid_request", message: "token is required" });
    if (typeof opts.token === "string" && opts.token.startsWith("sk_")) {
      throw new ChatError({ code: "invalid_request", type: "invalid_request", message: SECRET_KEY_MESSAGE });
    }
    this.env = opts.env;
    const auth = new AuthManager(opts.token);
    this.rest = new RestClient(opts.baseUrl ?? "https://api.byotalk.com", opts.env, auth);
    const WS = opts.WebSocket ?? (globalThis as { WebSocket?: WebSocketCtor }).WebSocket;
    if (!WS) throw new ChatError({ code: "invalid_request", type: "invalid_request", message: "No WebSocket implementation available; pass options.WebSocket" });
    this.transport = new Transport({
      realtimeUrl: opts.realtimeUrl ?? "wss://rt.byotalk.com",
      env: opts.env,
      sdk: `${opts.sdkName ?? "js"}/${SDK_VERSION}`,
      auth,
      WebSocket: WS,
    });
    this.persistence = safePersistence(opts.persistence ?? memoryPersistence());
    this.outbox = new Outbox(this);
    this.receipts = new ReceiptBatcher(this);
    this.uploader = new Uploader(this.rest);
    this.level = { silent: 0, error: 1, warn: 2, info: 3, debug: 4 }[opts.logLevel ?? "warn"];
    if (opts.userId) this._userId = opts.userId;
    else if (typeof opts.token === "string" && opts.token.startsWith("dev:")) this._userId = opts.token.slice(4);
    this.tracker = new UnreadTracker({
      me: () => this._userId ?? undefined,
      requestSync: () => this.scheduleBaseline(),
      preview: opts.unread?.preview,
      persistPreview: opts.unread?.persistPreview,
    });
    // Runs once per burst (the tracker coalesces changes in a microtask).
    this.tracker.subscribe(() => {
      for (const conv of this.convs.values()) conv.emitUnread();
      this.notifySummaries();
      this.scheduleSnapshot();
    });

    this.transport.on("state", (s: ConnectionState) => this.emitter.emit("connection", s));
    this.transport.on("error", (e: ChatError) => {
      this.log(1, "error", e.code);
      this.emitter.emit("error", e);
      // "failed" is always followed by its error: connect() must report the real reason.
      if (this.transport.state === "failed") this.rejectConnect(e);
    });
    this.transport.on("hello", () => void this.afterHello());
    this.transport.on("frame", (f: WireFrame) => this.onFrame(f));
  }

  get userId(): string | null {
    return this._userId;
  }

  get connectionState(): ConnectionState {
    return this.transport.state;
  }

  /** Namespaced persistence key for this environment and user. */
  key(name: string) {
    return `byotalk:${this.env}:${this._userId ?? "anon"}:${name}`;
  }

  /** Resolves once connected (hello received and sync finished). */
  connect(): Promise<void> {
    if (this.transport.state === "connected") return Promise.resolve();
    let waiter!: (typeof this.connectWaiters)[number];
    const p = new Promise<void>((resolve, reject) => (waiter = { resolve, reject }));
    waiter.promise = p;
    this.connectWaiters.push(waiter);
    if (this.transport.state === "failed") this.transport.state = "disconnected";
    void this.loadUnread();
    this.transport.start();
    return p;
  }

  /**
   * Deletes what this user left in persistence (unsent messages, sync cursor, unread snapshot, messages saved by `byotalk/react`).
   * Call on sign-out, before disconnect.
   */
  async clearLocalData(): Promise<void> {
    this.cancelSnapshot();
    // In memory too: on the next sign-in with this client they would be sent as that user, or written back.
    this.outbox.clear();
    this.syncCursor = null;
    await Promise.all([...["outbox", "cursor", "unread"].map((k) => this.persistence.delete(this.key(k))), this.deleteHistory()]);
  }

  /** The messages that `byotalk/react` saved: one key per conversation, and a list of those conversations. */
  private async deleteHistory() {
    const index = this.key("history");
    const prefix = this.key("history:"); // before the first await: the user may change meanwhile
    await Promise.all([...this.cleaners].map((stop) => stop()));
    const raw = await this.persistence.get(index);
    if (!raw) return;
    let ids: string[] = [];
    try {
      ids = JSON.parse(raw) as string[];
    } catch {
      /* corrupt list: nothing to find with it */
    }
    await Promise.all(ids.map((id) => this.persistence.delete(prefix + id)));
    await this.persistence.delete(index); // last: a delete that fails can be tried again
  }

  /** Closes the connection and leaves an active call. A `connect()` that has not finished rejects with `disconnected`. */
  async disconnect(): Promise<void> {
    for (const close of [...this.closers]) close();
    this.suspend();
    const err = new ChatError({ code: "disconnected", type: "network", message: "disconnect() was called before the connection was ready" });
    for (const w of this.connectWaiters.splice(0)) {
      w.promise?.catch(() => {}); // often nobody waits for it any more: not an unhandled rejection
      w.reject(err);
    }
  }

  /** Internal: closes the socket and keeps everything else, for an app in the background. `connect()` resumes. */
  suspend() {
    this.receipts.flush();
    this.cancelSnapshot();
    for (const t of this.retries.values()) clearTimeout(t);
    this.retries.clear();
    if (this.baselineTimer) clearTimeout(this.baselineTimer); // wantBaseline stays set: the next hello does it
    this.baselineTimer = null;
    this.transport.stop();
  }

  /**
   * Unread counts for every conversation, from one tracker that live events, sync, receipts and markRead all feed.
   * `get()` returns the same object until something changes; `subscribe` fits React's useSyncExternalStore.
   * `watch` calls back now and on every change; the first watch asks the server for a full baseline once.
   */
  readonly unread = {
    get: (): UnreadState => this.tracker.get(),
    subscribe: (cb: (state: UnreadState) => void): Unsubscribe => this.tracker.subscribe((state) => cb(state)),
    watch: (cb: (state: UnreadState) => void): Unsubscribe => {
      const off = this.tracker.subscribe((state) => cb(state));
      cb(this.tracker.get());
      if (!this.unreadWatched) {
        this.unreadWatched = true;
        if (!this.baselined && !this.fullInFlight) {
          if (this.transport.isOpen) void this.runSync(true).catch(() => {});
          else this.wantBaseline = true; // the hello's sync does it
        }
      }
      return off;
    },
  };

  on(event: "connection", cb: (s: ConnectionState) => void): Unsubscribe;
  on(event: "error", cb: (e: ChatError) => void): Unsubscribe;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(event: string, cb: (...a: any[]) => void): Unsubscribe {
    return this.emitter.on(event, cb);
  }

  private log(level: number, ...args: unknown[]) {
    // Never log message text or tokens: only codes and ids are passed here.
    if (level <= this.level) console.warn("[byotalk]", ...args);
  }

  /** Tries again on the same connection; a new hello starts everything afresh. */
  private retryLater(key: string, attempt: number, err: unknown, fn: () => void) {
    if (err instanceof ChatError && !err.retryable && err.code !== "timeout" && err.code !== "network") return;
    const hello = this.transport.hello;
    if (!this.transport.isOpen) return;
    clearTimeout(this.retries.get(key));
    const timer = setTimeout(() => {
      this.retries.delete(key);
      if (this.transport.isOpen && this.transport.hello === hello) fn();
    }, backoffDelay(attempt, 2_000, 60_000));
    this.retries.set(key, timer);
  }

  private rejectConnect(e: ChatError) {
    for (const w of this.connectWaiters.splice(0)) w.reject(e);
  }

  // ------------------------------------------------------------------ sync after hello (docs/08 §7.2)

  private async afterHello() {
    const hello = this.transport.hello!;
    const firstUser = this._userId === null || this._userId !== hello.userId;
    if (this._userId !== null && this._userId !== hello.userId) {
      // Another user on the same client: their counts start from their own snapshot and a full sync.
      this.cancelSnapshot();
      this.tracker.clear();
      this.unreadLoad = null;
      this.baselined = false;
      this.wantBaseline = true;
      this.outbox.clear();
      for (const conv of this.convs.values()) conv.close();
      this.convs.clear();
      this.loading.clear();
      this.summaries.clear();
      this.live.clear();
      this.notifySummaries(); // a watcher must not keep the previous user's list
    }
    this._userId = hello.userId;
    if (firstUser || this.syncCursor === null) {
      this.syncCursor = await this.persistence.get(this.key("cursor"));
      await this.outbox.load();
      await this.outbox.persist(); // messages queued before the first hello had no user to be stored under
      for (const conv of this.convs.values()) this.outbox.restore(conv);
    }
    await this.loadUnread();
    // Own read receipts sent while this socket was down are lost: a watched badge re-confirms after every reconnect.
    if (this.unreadWatched) this.wantBaseline = true;
    // The socket may drop at any await: the reconnect's hello runs this again and resolves the waiters.
    if (!this.transport.isOpen || this.transport.hello !== hello) return;
    this.transport.setState("syncing");
    // A sync that fails is tried again; the socket is up and serves live events meanwhile.
    await Promise.all([this.syncOrRetry(), this.outbox.flush(), this.rewatchPresence(), this.rejoinLive()]);
    if (!this.transport.isOpen || this.transport.hello !== hello) return;
    this.transport.setState("connected");
    for (const w of this.connectWaiters.splice(0)) w.resolve();
  }

  private async syncOrRetry(attempt = 0): Promise<void> {
    try {
      await this.runSync();
    } catch (err) {
      this.log(2, "sync failed", err instanceof ChatError ? err.code : String(err));
      this.retryLater("sync", attempt, err, () => void this.syncOrRetry(attempt + 1));
    }
  }

  /** Syncs run one at a time so an older reply never lands after a newer one. `full` sends no cursor. */
  private runSync(full = false): Promise<void> {
    const run = this.syncChain.then(() => this.doSync(full));
    this.syncChain = run.catch(() => {});
    return run;
  }

  private async doSync(force: boolean) {
    const full = force || this.wantBaseline;
    this.wantBaseline = false;
    this.fullInFlight = full;
    // A full reply lists every membership and no `removed`: what we knew before the request and is missing was removed.
    const known = [...new Set([...this.convs.keys(), ...this.summaries.keys()])];
    let r: { conversations: { id: string; lastSeq: number; unreadCount: number }[]; removed: string[]; cursor: string; fullReload: boolean };
    try {
      r = await this.transport.request("sync", { cursor: full ? null : this.syncCursor }, 10_000);
    } catch (err) {
      if (full) this.wantBaseline = true;
      throw err;
    } finally {
      this.fullInFlight = false;
    }
    if (r.fullReload) this.baselined = true;
    // Counts first, catch-up after: the replayed message.new events are then at or below the row's lastSeq and are not counted again.
    const rows = r.conversations.map((c) => ({ id: c.id, lastSeq: c.lastSeq, unreadCount: c.unreadCount }));
    if (r.fullReload) this.tracker.fullReload(rows);
    else for (const row of rows) this.tracker.syncRow(row);
    for (const c of r.conversations) {
      const conv = this.convs.get(c.id);
      if (conv && c.lastSeq > conv.lastSeq) await conv.catchUp().catch(() => {});
    }
    // An earlier catch-up failed: the cursor is past those events, so this reply need not list the conversation.
    for (const conv of this.convs.values()) if (conv.behind) void conv.catchUp().catch(() => {});
    const removed = new Set(r.removed);
    if (r.fullReload) {
      const listed = new Set(r.conversations.map((c) => c.id));
      // Livestreams can be watched without membership, so a missing one proves nothing.
      const isLive = (id: string) => this.live.has(id) || (this.convs.get(id) ?? this.summaries.get(id))?.type === "livestream";
      for (const id of known) if (!listed.has(id) && !isLive(id) && (this.convs.has(id) || this.summaries.has(id))) removed.add(id);
    }
    for (const id of removed) {
      this.tracker.removed(id);
      const conv = this.convs.get(id);
      if (conv) conv.markRemoved();
      else this.summaries.delete(id);
    }
    // A row carries no last message: a summary behind it is stale.
    if (r.fullReload || this.listStale || r.conversations.some((c) => c.lastSeq > (this.summaries.get(c.id)?.lastSeq ?? -1))) await this.refreshOrRetry();
    else this.notifySummaries();
    this.syncCursor = r.cursor;
    await this.persistence.set(this.key("cursor"), r.cursor);
  }

  // ------------------------------------------------------------------ incoming frames

  private onFrame(f: WireFrame) {
    switch (f.t) {
      case "event": {
        if (!f.cid || f.seq === undefined || !f.e) return;
        const conv = this.convs.get(f.cid);
        // A conversation object feeds the tracker itself, in seq order after any catch-up.
        if (conv) conv.applyEvent(f.seq, f.e, f.d);
        else if (f.e === "message.new") this.trackMessage(f.cid, f.seq, f.d.message);
        else if (f.e === "message.deleted") this.trackDeleted(f.cid, f.d.id);
        this.updateSummary({ e: f.e, cid: f.cid, seq: f.seq, d: f.d });
        if (f.e === "conversation.created" && !conv) this.notifySummaries();
        return;
      }
      case "receipt":
        // The server sends our own read receipts too: another device read this conversation.
        if (f.d.userId === this._userId && typeof f.d.lastReadSeq === "number") this.noteRead(f.d.cid, f.d.lastReadSeq);
        this.convs.get(f.d.cid)?.onReceipt(f.d);
        return;
      case "typing":
        this.convs.get(f.d.cid)?.onTyping(f.d.userId, f.d.state);
        return;
      case "presence":
        callAll([...this.presenceWatchers.values()].filter((w) => w.userIds.includes(f.d.userId)).map((w) => w.cb), f.d);
        return;
      case "resync_required":
        this.convs.get(f.d.cid)?.resync().catch(() => {}); // it retries by itself
        return;
      case "resync_hint":
        void this.syncOrRetry();
        return;
    }
  }

  private updateSummary(f: { e: string; cid: string; seq: number; d: WireData }) {
    const s = this.summaries.get(f.cid);
    if (f.e === "member.removed" && f.d.userId === this._userId) {
      this.tracker.removed(f.cid);
      this.summaries.delete(f.cid);
      if (this.refreshing) void this.refreshOrRetry(); // the list being fetched may still have it
      return this.notifySummaries();
    }
    if (!s) {
      // A livestream you only watch is never in the list: its messages must not reload the list each time.
      const watched = this.live.has(f.cid) || this.convs.get(f.cid)?.type === "livestream";
      if (f.e === "conversation.created" || (f.e === "message.new" && !watched)) void this.refreshOrRetry();
      return;
    }
    const next: ConversationSummary = { ...s, lastSeq: Math.max(s.lastSeq, f.seq) };
    const last = s.lastMessage;
    // An event the summary already has (replayed, or older than a fetched list) must not bring back an old message.
    if (f.e === "message.new" && f.seq > s.lastSeq) {
      next.lastMessage = f.d.message;
      next.lastActivityAt = f.d.message.createdAt ?? new Date().toISOString();
    } else if (f.e === "message.updated" && last && f.d.message?.id === last.id) {
      next.lastMessage = f.d.message;
    } else if (f.e === "message.deleted" && last && f.d.id === last.id) {
      next.lastMessage = { ...last, text: null, attachments: [], metadata: {}, deletedAt: f.d.deletedAt ?? new Date().toISOString() };
    }
    if (f.e === "conversation.updated") {
      if (f.d.changes?.name !== undefined) next.name = f.d.changes.name;
      if (f.d.changes?.metadata !== undefined) next.metadata = f.d.changes.metadata;
    }
    this.summaries.set(f.cid, next);
    this.notifySummaries();
  }

  /** Internal: the user read a conversation up to `seq` (here or on another device). */
  noteRead(cid: string, seq: number) {
    this.tracker.ownRead(cid, seq);
    const s = this.summaries.get(cid);
    if (!s) return;
    this.summaries.set(cid, { ...s, lastReadSeq: Math.max(s.lastReadSeq, seq) });
    this.notifySummaries();
  }

  /** Internal: a message reached this conversation (livestreams you only watch have no unread count). */
  trackMessage(cid: string, seq: number, m: { id: string; senderId: string; text: string | null; attachments?: unknown[]; createdAt?: string } | undefined) {
    if (!m || this.live.has(cid)) return;
    const type = m.text == null && m.attachments?.length ? "attachment" : "text";
    this.tracker.message({ conversationId: cid, id: m.id, seq, senderId: m.senderId, type, text: m.text, createdAt: m.createdAt ?? null });
  }

  /** A message.deleted event carries the message id, not its seq: find the seq locally, or skip (the next full sync fixes it). */
  private trackDeleted(cid: string, messageId: string) {
    const last = this.summaries.get(cid)?.lastMessage;
    const preview = this.tracker.get().byConversation[cid]?.preview;
    const seq = last?.id === messageId ? last.seq : preview?.messageId === messageId ? preview.seq : null;
    if (seq != null) this.tracker.deleted(cid, seq);
  }

  /** Internal: counts may be missing events (a conversation resync jumped ahead): ask for a full sync. */
  scheduleBaseline() {
    this.wantBaseline = true;
    if (this.baselineTimer || !this.transport.isOpen) return; // not open: the next hello's sync is the full one
    this.baselineTimer = setTimeout(() => {
      this.baselineTimer = null;
      // Not open: the next hello's sync is a full one. Already done by another sync: nothing to do.
      if (this.transport.isOpen && this.wantBaseline) void this.runSync().catch(() => {});
    }, 500);
  }

  private loadUnread(): Promise<void> {
    if (!this._userId) return Promise.resolve();
    return (this.unreadLoad ??= (async () => {
      const before = this.tracker.get();
      const raw = await this.persistence.get(this.key("unread")).catch(() => null);
      // Live data arrived while reading: it is newer than any snapshot.
      if (!raw || this.tracker.get() !== before) return;
      try {
        this.tracker.fromSnapshot(JSON.parse(raw));
        this.wantBaseline = true; // a snapshot is only a display cache until a full sync confirms it
      } catch {
        /* corrupt snapshot: ignore */
      }
    })());
  }

  private scheduleSnapshot() {
    if (this.snapshotTimer || !this._userId || this.transport.state === "disconnected") return;
    this.snapshotTimer = setTimeout(() => {
      this.snapshotTimer = null;
      if (!this._userId) return;
      void Promise.resolve(this.persistence.set(this.key("unread"), JSON.stringify(this.tracker.toSnapshot()))).catch(() => {});
    }, 1_000);
  }

  private cancelSnapshot() {
    if (this.snapshotTimer) clearTimeout(this.snapshotTimer);
    this.snapshotTimer = null;
  }

  /** A summary with the tracker's count (the server's unreadCount in a summary is only an input). */
  private withUnread(s: ConversationSummary, byId: Record<string, UnreadConversation>): ConversationSummary {
    const u = byId[s.id];
    return { ...s, unreadCount: u?.count ?? 0, muted: u?.muted ?? s.muted };
  }

  /** Feeds REST summaries to the tracker (they also carry lastReadSeq and muted). */
  private trackSummaries(list: ConversationSummary[]) {
    for (const s of list) {
      const m = s.lastMessage;
      const lastMessage =
        m && m.id != null && m.seq != null
          ? { id: m.id, seq: m.seq, senderId: m.senderId, type: m.text == null && m.attachments?.length ? "attachment" : "text", text: m.text, createdAt: m.createdAt }
          : null;
      this.tracker.syncRow({ id: s.id, lastSeq: s.lastSeq, unreadCount: s.unreadCount, lastReadSeq: s.lastReadSeq, muted: s.muted, lastMessage });
    }
  }

  /** At most one list per microtask: an event and the unread change it causes give one callback. */
  private notifySummaries() {
    if (!this.summaryWatchers.size || this.summaryNotify) return;
    this.summaryNotify = true;
    queueMicrotask(() => {
      this.summaryNotify = false;
      if (!this.summaryWatchers.size) return;
      const byId = this.tracker.get().byConversation;
      const list = [...this.summaries.values()].map((s) => this.withUnread(s, byId)).sort((a, b) => (a.lastActivityAt < b.lastActivityAt ? 1 : -1));
      callAll(this.summaryWatchers, list);
    });
  }

  /** One request at a time; calls made meanwhile share one more after it. */
  private refreshSummaries(): Promise<void> {
    if (!this.summaryWatchers.size) return Promise.resolve();
    if (this.refreshing) {
      return (this.refreshNext ??= this.refreshing
        .catch(() => {})
        .then(() => {
          this.refreshNext = null;
          return this.refreshSummaries();
        }));
    }
    return (this.refreshing = this.fetchSummaries().finally(() => (this.refreshing = null)));
  }

  private async refreshOrRetry(attempt = 0): Promise<void> {
    try {
      await this.refreshSummaries();
    } catch (err) {
      this.retryLater("summaries", attempt, err, () => void this.refreshOrRetry(attempt + 1));
    }
  }

  private async fetchSummaries() {
    const user = this._userId;
    this.listStale = true;
    const page = await this.rest.request<Page<ConversationSummary>>("GET", "/v1/conversations", { query: { limit: 100 } });
    if (user !== null && user !== this._userId) return; // the previous user's list
    this.trackSummaries(page.data);
    const before = new Map(this.summaries);
    this.summaries.clear();
    for (const s of page.data) this.putSummary(s, before.get(s.id));
    this.listStale = false;
    this.notifySummaries();
  }

  /** Events that came while the request ran are newer than its answer. */
  private putSummary(s: ConversationSummary, old: ConversationSummary | undefined) {
    const newer = old && old.lastSeq > s.lastSeq;
    this.summaries.set(s.id, newer ? { ...s, lastSeq: old.lastSeq, lastMessage: old.lastMessage, lastActivityAt: old.lastActivityAt } : s);
  }

  // ------------------------------------------------------------------ conversations

  /** Internal: a conversation object already in memory. */
  cached(id: string) {
    return this.convs.get(id);
  }

  dropConversation(id: string) {
    this.convs.delete(id);
    this.tracker.removed(id);
    this.summaries.delete(id);
    this.notifySummaries();
  }

  private async materialize(c: ServerConversation): Promise<Conversation> {
    const existing = this.loading.get(c.id) ?? this.convs.get(c.id);
    if (existing) return existing;
    const p = (async () => {
      const conv = new Conversation(this, c);
      this.convs.set(c.id, conv);
      try {
        await conv.loadLatest();
        this.outbox.restore(conv);
        if (c.lastReadSeq !== undefined) {
          const me = conv.members.find((m) => m.userId === this._userId);
          if (me) me.lastReadSeq = c.lastReadSeq;
        }
        const members = await this.rest.request<{ data: { userId: string; role: "owner" | "member"; lastReadSeq: number; lastDeliveredSeq: number }[] }>(
          "GET",
          path`/v1/conversations/${c.id}/members`,
        );
        conv.members = members.data.map((m) => ({ userId: m.userId, role: m.role, lastReadSeq: m.lastReadSeq, lastDeliveredSeq: m.lastDeliveredSeq }));
        if (this.transport.isOpen) await conv.catchUp().catch(() => {});
        return conv;
      } catch (err) {
        this.convs.delete(c.id);
        throw err;
      } finally {
        this.loading.delete(c.id);
      }
    })();
    this.loading.set(c.id, p);
    return p;
  }

  readonly conversations = {
    /** The one-to-one conversation with `userId` (created on first use). */
    direct: async (userId: string): Promise<Conversation> => {
      const c = await this.rest.request<ServerConversation>("POST", "/v1/conversations", { body: { type: "direct", members: [userId] }, idempotent: true });
      return this.materialize(c);
    },
    create: async (input: { name?: string; members: string[]; metadata?: Json }): Promise<Conversation> => {
      const c = await this.rest.request<ServerConversation>("POST", "/v1/conversations", { body: { type: "group", ...input }, idempotent: true });
      return this.materialize(c);
    },
    get: async (id: string): Promise<Conversation> => {
      const hit = this.loading.get(id) ?? this.convs.get(id); // a loading one has no messages or members yet
      if (hit) return hit;
      return this.materialize(await this.rest.request<ServerConversation>("GET", path`/v1/conversations/${id}`));
    },
    list: async (opts: { limit?: number; cursor?: string } = {}): Promise<Page<ConversationSummary>> => {
      const page = await this.rest.request<Page<ConversationSummary>>("GET", "/v1/conversations", { query: { limit: opts.limit, cursor: opts.cursor } });
      this.trackSummaries(page.data);
      for (const s of page.data) this.putSummary(s, this.summaries.get(s.id));
      const byId = this.tracker.get().byConversation;
      return { ...page, data: page.data.map((s) => this.withUnread(s, byId)) };
    },
    /** Live list sorted by activity; updated by events and sync. */
    watch: (cb: (list: ConversationSummary[]) => void): Unsubscribe => {
      this.summaryWatchers.add(cb);
      void this.refreshSummaries().catch((e) => this.emitter.emit("error", e));
      return () => this.summaryWatchers.delete(cb);
    },
  };

  // ------------------------------------------------------------------ livestreams

  readonly livestreams = {
    /** A livestream hosted by you (and `hosts`). Viewers watch it with `join()`; `viewersCanSend: false` makes it read-only. */
    create: async (input: { name?: string; hosts?: string[]; metadata?: Json; viewersCanSend?: boolean } = {}): Promise<Conversation> => {
      const { hosts = [], ...rest } = input;
      const c = await this.rest.request<ServerConversation>("POST", "/v1/conversations", { body: { type: "livestream", members: hosts, ...rest }, idempotent: true });
      return this.materialize(c);
    },
    /**
     * Watch a livestream without becoming a member: its messages arrive on the returned conversation like any other,
     * `send()` works unless the channel is read-only, and the watch is renewed after every reconnect.
     */
    join: async (id: string): Promise<Conversation> => {
      const conv = await this.conversations.get(id);
      const added = !this.live.has(id);
      this.live.add(id);
      try {
        if (this.transport.isOpen) await this.transport.request("live.join", { cid: id });
      } catch (err) {
        if (added) this.live.delete(id); // the caller sees the failure: do not join behind their back later
        throw err;
      }
      return conv;
    },
    leave: async (id: string): Promise<void> => {
      this.live.delete(id);
      if (this.transport.isOpen) await this.transport.request("live.leave", { cid: id }).catch(() => {});
    },
    /** Current number of viewers. */
    viewers: async (id: string): Promise<number> => (await this.rest.request<{ viewers?: number }>("GET", path`/v1/conversations/${id}`)).viewers ?? 0,
  };

  private async rejoinLive() {
    await Promise.all([...this.live].map((cid) => this.rejoin(cid)));
  }

  private async rejoin(cid: string, attempt = 0): Promise<void> {
    if (!this.live.has(cid)) return;
    try {
      await this.transport.request("live.join", { cid });
    } catch (err) {
      this.retryLater(`live:${cid}`, attempt, err, () => void this.rejoin(cid, attempt + 1));
    }
    await this.convs.get(cid)?.catchUp().catch(() => {});
  }

  // ------------------------------------------------------------------ presence

  readonly presence = {
    /** Online/offline for these users (union of all watches ≤ 200 per connection). */
    watch: (userIds: string[], cb: (p: Presence) => void): Unsubscribe => {
      const id = ++this.presenceSeq;
      this.presenceWatchers.set(id, { userIds: [...new Set(userIds)], cb });
      void this.rewatchPresence(id);
      return () => {
        this.presenceWatchers.delete(id);
        void this.rewatchPresence();
      };
    },
  };

  private async rewatchPresence(snapshotFor?: number, attempt = 0) {
    if (!this.transport.isOpen) return;
    const union = [...new Set([...this.presenceWatchers.values()].flatMap((w) => w.userIds))].slice(0, 200);
    if (!union.length && !snapshotFor) {
      await this.transport.request("presence.watch", { userIds: [] }).catch(() => {});
      return;
    }
    const r = await this.transport.request<{ presence: Presence[] }>("presence.watch", { userIds: union }).catch((err: unknown) => {
      this.retryLater("presence", attempt, err, () => void this.rewatchPresence(undefined, attempt + 1));
      return null;
    });
    if (!r) return;
    for (const [id, w] of this.presenceWatchers) {
      if (snapshotFor !== undefined && id !== snapshotFor) continue;
      for (const p of r.presence) if (w.userIds.includes(p.userId)) w.cb(p);
    }
  }

  // ------------------------------------------------------------------ search

  /**
   * Semantic search over the conversations you are a member of (livestreams excluded), best match first. Needs
   * search enabled for the environment (`search_disabled` otherwise). `limit` 1–50, default 20.
   */
  async search(query: string, opts: { conversationId?: string; limit?: number } = {}): Promise<SearchHit[]> {
    const r = await this.rest.request<{ data: { message: ServerMessage; score: number }[] }>("POST", "/v1/search", { body: { query, ...opts } });
    return r.data.map((d) => ({ message: toMessage(d.message), score: d.score }));
  }

  // ------------------------------------------------------------------ attachments

  readonly attachments = {
    /** Short-lived download link for an attachment you can see (default 5 minutes, 60–3600 s). */
    url: (attachmentId: string, expiresIn?: number): Promise<{ url: string; expiresAt: string }> =>
      this.rest.request("GET", `/v1/attachments/${encodeURIComponent(attachmentId)}/url`, { query: { expiresIn } }),
  };

  // ------------------------------------------------------------------ push

  readonly push = {
    register: async (input: { provider: "fcm" | "apns" | "expo"; token: string }) => {
      await this.rest.request("POST", "/v1/push/devices", { body: input, idempotent: true });
    },
    unregister: async (token: string) => {
      await this.rest.request("DELETE", `/v1/push/devices/${encodeURIComponent(token)}`);
    },
  };
}

export { toMessage };
export type { ServerMessage };
