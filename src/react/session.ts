import { ChatError } from "../core/errors.js";
import type { Chat, ConnectionState, Conversation, ConversationSummary, Message, SendInput, Unsubscribe, UnreadState } from "../core/index.js";
import { historyOf } from "./history.js";

/** A value that is kept up to date while somebody listens. The shape that React's useSyncExternalStore needs. */
export abstract class Live<T> {
  private listeners = new Set<() => void>();

  constructor(private value: T) {}

  readonly get = (): T => this.value;

  readonly subscribe = (cb: () => void): Unsubscribe => {
    this.listeners.add(cb);
    if (this.listeners.size === 1) this.start();
    return () => {
      if (this.listeners.delete(cb) && this.listeners.size === 0) this.stop();
    };
  };

  protected set(value: T) {
    this.value = value;
    for (const cb of [...this.listeners]) cb();
  }

  protected abstract start(): void;
  protected abstract stop(): void;
}

export interface ConversationView {
  /** The loaded conversation, for everything that the hook does not wrap (members, edits, reactions, uploads). */
  conversation: Conversation | null;
  /** Oldest first. Contains your messages that wait to be sent (`status: "sending"`) or failed (`status: "failed"`). */
  messages: readonly Message[];
  /** The conversation is not loaded yet. Saved messages may be shown already. */
  loading: boolean;
  /** The messages come from the device, not from the server yet. */
  saved: boolean;
  /** Why the conversation could not be loaded. Stays null while the hook tries again, e.g. offline. */
  error: ChatError | null;
  hasOlder: boolean;
  loadingOlder: boolean;
  typingUserIds: readonly string[];
  unread: number;
  connection: ConnectionState;
}

export interface OlderPage {
  messages: Message[];
  hasMore: boolean;
}

const NOBODY: readonly string[] = [];
const NOTHING: readonly Message[] = [];
const SAVE_DELAY_MS = 500;

export const LOADING_VIEW: ConversationView = {
  conversation: null,
  messages: NOTHING,
  loading: true,
  saved: false,
  error: null,
  hasOlder: false,
  loadingOlder: false,
  typingUserIds: NOBODY,
  unread: 0,
  connection: "disconnected",
};
export const IDLE_VIEW: ConversationView = { ...LOADING_VIEW, loading: false };

/** One conversation on the screen: saved messages first, then the live ones, and what the user writes at any time. */
export class ConversationSession extends Live<ConversationView> {
  private user: string | null = null;
  private conv: Conversation | null = null;
  private messages: readonly Message[] = NOTHING;
  private saved: Message[] = [];
  /** Messages that were sent before the conversation was loaded. */
  private acked: Message[] = [];
  private error: ChatError | null = null;
  private older: Promise<OlderPage> | null = null;
  /** Changes when the session stops or another user signs in: messages read from the device for the earlier one are ignored. */
  private gen = 0;
  /** The request that loads the conversation; an answer to any other one is ignored. */
  private opening: object | null = null;
  private attempt = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private offs: Unsubscribe[] = [];
  private convOffs: Unsubscribe[] = [];

  /** `keep`: how many messages stay on the device; 0 saves nothing. */
  constructor(
    private readonly chat: Chat,
    private readonly id: string,
    private readonly keep: number,
  ) {
    super({ ...LOADING_VIEW, connection: chat.connectionState });
  }

  protected start() {
    this.offs = [
      this.chat.on("connection", (state) => {
        this.checkUser();
        if (this.conv && this.chat.cached(this.id) !== this.conv) this.detach();
        // "syncing": the server answers already. "connected" can wait for unsent messages, so it is only the second chance.
        if ((state === "syncing" || state === "connected") && !this.conv) {
          this.attempt = 0;
          // A request from the time without a connection may still wait for its next try.
          this.opening = null;
          this.open();
        }
        this.update();
      }),
      this.chat.outbox.watch((cid, sent) => {
        if (this.conv || (cid !== null && cid !== this.id)) return;
        if (sent) this.acked.push(sent);
        this.merge();
        this.update();
      }),
    ];
    if (this.chat.userId !== this.user) this.reset();
    const conv = this.conv;
    if (conv && !conv.removed && this.chat.cached(this.id) === conv) this.attach(conv);
    else {
      this.conv = null;
      this.merge();
      this.loadSaved();
      this.open();
    }
    this.update();
  }

  protected stop() {
    this.gen++;
    this.opening = null;
    this.older = null;
    for (const off of [...this.offs, ...this.convOffs]) off();
    this.offs = [];
    this.convOffs = [];
    this.clearRetry();
    this.save();
  }

  /** Works at any time, also offline and before the conversation is loaded. Resolves when the server has the message. */
  readonly send = (input: SendInput): Promise<Message> => {
    if (this.conv) return quiet(this.conv.send(input));
    const outbox = this.chat.outbox;
    return quiet(outbox.enqueue(outbox.create(this.id, input)));
  };

  readonly retry = (clientMsgId: string): Promise<Message> => quiet(this.conv ? this.conv.retry(clientMsgId) : this.chat.outbox.retry(clientMsgId));

  readonly loadOlder = (opts?: { limit?: number }): Promise<OlderPage> => {
    if (this.older) return this.older;
    if (!this.conv?.hasOlder) return Promise.resolve({ messages: [], hasMore: false });
    const run = quiet(this.conv.loadOlder(opts));
    const done = () => {
      if (this.older !== run) return;
      this.older = null;
      this.update();
    };
    this.older = run;
    run.then(done, done);
    this.update();
    return run;
  };

  readonly markRead = (seq?: number): Promise<void> => (this.conv ? quiet(this.conv.markRead(seq)) : Promise.resolve());
  readonly typing = (): void => this.conv?.typing();
  readonly stopTyping = (): void => this.conv?.stopTyping();

  /** The user is known after the first connection, and can change with the next sign-in. */
  private checkUser() {
    const user = this.chat.userId;
    if (user === this.user) return;
    if (this.user === null) {
      this.user = user;
      if (this.conv) this.saveSoon();
      else this.loadSaved();
      return;
    }
    this.reset();
    this.loadSaved();
    this.open();
  }

  private reset() {
    this.user = this.chat.userId;
    this.gen++;
    this.opening = null;
    this.older = null;
    this.detach();
    this.clearRetry();
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    this.saved = [];
    this.acked = [];
    this.error = null;
    this.attempt = 0;
    this.merge();
  }

  private open() {
    if (this.opening) return;
    const run = (this.opening = {});
    this.clearRetry();
    this.chat.conversations.get(this.id).then(
      (conv) => {
        if (this.opening !== run) return;
        this.opening = null;
        if (conv.removed) this.removed();
        else this.attach(conv);
        this.update();
      },
      (err: ChatError) => {
        if (this.opening !== run) return;
        this.opening = null;
        this.openFailed(err);
        this.update();
      },
    );
  }

  private openFailed(err: ChatError) {
    // Not instanceof: an app can have two copies of the class (ESM and CommonJS).
    if (err.retryable || err.type === "network") {
      // Offline: the next "connected" opens it.
      if (this.chat.connectionState !== "connected") return;
      const wait = Math.min(30_000, 1000 * 2 ** this.attempt++);
      this.retryTimer = setTimeout(() => this.open(), wait);
      return;
    }
    this.error = err;
    if (err.type === "not_found" || err.status === 404) this.forget();
  }

  private removed() {
    this.error = new ChatError({ code: "not_found", type: "not_found", message: "You are not in this conversation any more" });
    this.forget();
  }

  /** Deleted, or the user is not a member any more: the messages leave the device too. */
  private forget() {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    this.saved = [];
    this.acked = [];
    this.merge();
    if (this.keep && this.chat.userId === this.user) void historyOf(this.chat).drop(this.id);
  }

  private attach(conv: Conversation) {
    this.detach();
    this.conv = conv;
    this.error = null;
    this.attempt = 0;
    // What was written while the conversation was loading is not in it yet.
    this.chat.outbox.restore(conv);
    const missing = this.acked.filter((m) => !conv.messages.get(m.id!));
    if (missing.length) conv.messages.upsertMany(missing);
    this.saved = [];
    this.acked = [];
    const update = () => this.update();
    this.convOffs = [
      conv.messages.subscribe((items) => {
        this.messages = items;
        this.saveSoon();
        this.update();
      }),
      conv.on("typing", update),
      conv.on("unread", update),
      conv.on("receipt", update),
      conv.on("updated", update),
      conv.on("member.added", update),
      conv.on("member.removed", update),
      conv.on("removed", () => {
        this.detach();
        this.removed();
        this.update();
      }),
    ];
  }

  private detach() {
    for (const off of this.convOffs) off();
    this.convOffs = [];
    this.conv = null;
  }

  private loadSaved() {
    if (!this.keep) return;
    const gen = this.gen;
    void historyOf(this.chat)
      .load(this.id)
      .then((messages) => {
        if (gen !== this.gen || this.conv || this.error || !messages.length) return;
        this.saved = messages;
        this.merge();
        this.update();
      });
  }

  private saveSoon() {
    if (!this.keep || this.saveTimer) return;
    this.saveTimer = setTimeout(() => this.save(), SAVE_DELAY_MS);
  }

  private save() {
    if (!this.saveTimer) return;
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    // Another user may be signed in by now: these messages are not theirs.
    if (!this.conv || this.chat.userId !== this.user) return;
    void historyOf(this.chat).save(this.id, this.messages.filter((m) => m.id !== null).slice(-this.keep));
  }

  private clearRetry() {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  /** The messages to show before the conversation is loaded. */
  private merge() {
    if (this.conv) return;
    const known = new Set(this.saved.map((m) => m.id));
    const list = [...this.saved, ...this.acked.filter((m) => !known.has(m.id)), ...this.chat.outbox.pending(this.id)];
    this.messages = list.length ? list : NOTHING;
  }

  private update() {
    const conv = this.conv;
    this.set({
      conversation: conv,
      messages: this.messages,
      loading: !conv && !this.error,
      saved: !conv && this.saved.length > 0,
      error: this.error,
      hasOlder: conv?.hasOlder ?? false,
      loadingOlder: this.older !== null,
      typingUserIds: conv?.typingUserIds ?? NOBODY,
      unread: conv ? conv.unreadCount : (this.chat.unread.get().byConversation[this.id]?.count ?? 0),
      connection: this.chat.connectionState,
    });
  }
}

export interface ConversationsView {
  conversations: readonly ConversationSummary[];
  /** The list did not arrive yet. */
  loading: boolean;
}

export const LOADING_LIST: ConversationsView = { conversations: [], loading: true };

export class ConversationsSource extends Live<ConversationsView> {
  private off: Unsubscribe | null = null;
  constructor(private readonly chat: Chat) {
    super(LOADING_LIST);
  }
  protected start() {
    this.off = this.chat.conversations.watch((conversations) => this.set({ conversations, loading: false }));
  }
  protected stop() {
    this.off?.();
  }
}

export class ConnectionSource extends Live<ConnectionState> {
  private off: Unsubscribe | null = null;
  constructor(private readonly chat: Chat) {
    super(chat.connectionState);
  }
  protected start() {
    this.off = this.chat.on("connection", (state) => this.set(state));
    if (this.get() !== this.chat.connectionState) this.set(this.chat.connectionState);
  }
  protected stop() {
    this.off?.();
  }
}

export class UnreadSource extends Live<UnreadState> {
  private off: Unsubscribe | null = null;
  constructor(private readonly chat: Chat) {
    super(chat.unread.get());
  }
  protected start() {
    this.off = this.chat.unread.watch((state) => this.set(state));
  }
  protected stop() {
    this.off?.();
  }
}

/** Nobody has to wait for the promise: the message shows the failure. Who does wait still gets the error. */
export function quiet<T>(p: Promise<T>): Promise<T> {
  p.catch(() => {});
  return p;
}
