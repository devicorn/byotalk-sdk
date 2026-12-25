// One conversation: message window, gapless event application, receipts, typing (docs/09 §3–4, docs/08 §7).
import type { Chat } from "./chat.js";
import { ChatError } from "./errors.js";
import { MessageStore } from "./store.js";
import type { Attachment, Json, Member, MemberEvent, Message, UploadInput, Unsubscribe, WireData } from "./types.js";
import { backoffDelay, Emitter, path, uuidv7 } from "./util.js";

export interface ServerMessage {
  id: string;
  conversationId: string;
  seq: number;
  senderId: string;
  text: string | null;
  replyTo: string | null;
  attachments: Attachment[];
  metadata: Json;
  version: number;
  createdAt: string;
  editedAt: string | null;
  deletedAt: string | null;
}

export interface ServerConversation {
  id: string;
  type: "direct" | "group" | "livestream";
  name: string | null;
  metadata: Json;
  lastSeq: number;
  members?: { userId: string; role: "owner" | "member" }[];
  lastReadSeq?: number;
  muted?: boolean;
  /** Livestream only. */
  viewersCanSend?: boolean;
}

export const toMessage = (m: ServerMessage, clientMsgId: string | null = null): Message => ({
  ...m,
  clientMsgId,
  status: "sent",
});

const TYPING_EXPIRY_MS = 6_000;
const TYPING_THROTTLE_MS = 3_000;

export class Conversation {
  readonly id: string;
  readonly type: "direct" | "group" | "livestream";
  name: string | null;
  metadata: Json;
  members: Member[];
  muted = false;
  /** Last contiguous event applied. */
  lastSeq: number;
  readonly messages = new MessageStore();

  private emitter = new Emitter();
  private typingUsers = new Map<string, ReturnType<typeof setTimeout>>();
  private lastTypingSent = 0;
  private held: { seq: number; e: string; d: WireData }[] = [];
  private catchingUp: Promise<void> | null = null;
  private gapFailures = 0;
  /** The loaded window can no longer be continued event by event: the next catch-up reloads it. */
  private stale = false;
  private reloads = 0;
  private closed = false;
  /** Internal: the last catch-up did not finish, so events may be missing. The next sync tries again. */
  behind = false;
  private catchUpTimer: ReturnType<typeof setTimeout> | null = null;
  removed = false;
  /** True while the server has messages older than the oldest one loaded; loadOlder() pages through them. */
  get hasOlder(): boolean {
    return this.older || this.messages.trimmed;
  }
  private older = false;
  private emittedUnread = 0;

  constructor(
    private readonly chat: Chat,
    c: ServerConversation,
  ) {
    this.id = c.id;
    this.type = c.type;
    this.name = c.name;
    this.metadata = c.metadata ?? {};
    this.members = (c.members ?? []).map((m) => ({ ...m }));
    this.lastSeq = c.lastSeq;
    this.muted = c.muted ?? false;
    if (c.muted !== undefined) chat.tracker.muted(c.id, c.muted);
    this.emittedUnread = this.unreadCount;
  }

  /** Unread messages from others, from the client's one unread tracker (`chat.unread`). */
  get unreadCount(): number {
    return this.chat.tracker.get().byConversation[this.id]?.count ?? 0;
  }

  /** Sets the count as if the server reported it at the current lastSeq. */
  set unreadCount(n: number) {
    const lastSeq = Math.max(this.chat.tracker.get().byConversation[this.id]?.lastSeq ?? 0, this.lastSeq);
    this.chat.tracker.syncRow({ id: this.id, lastSeq, unreadCount: n });
  }

  /** Internal: called after each tracker change; emits "unread" only when this count changed. */
  emitUnread() {
    const n = this.unreadCount;
    if (n === this.emittedUnread) return;
    this.emittedUnread = n;
    this.emitter.emit("unread", n);
  }

  on(event: "message.new" | "message.updated" | "message.deleted" | "message.failed", cb: (m: Message) => void): Unsubscribe;
  on(event: "typing", cb: (userIds: string[]) => void): Unsubscribe;
  on(event: "receipt", cb: (r: { userId: string; lastReadSeq: number; lastDeliveredSeq: number }) => void): Unsubscribe;
  on(event: "member.added" | "member.removed", cb: (e: MemberEvent) => void): Unsubscribe;
  on(event: "updated" | "removed", cb: () => void): Unsubscribe;
  on(event: "unread", cb: (count: number) => void): Unsubscribe;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(event: string, cb: (...a: any[]) => void): Unsubscribe {
    return this.emitter.on(event, cb);
  }

  // ------------------------------------------------------------------ loading

  /** Loads the latest page (called once when the conversation object is created). */
  async loadLatest(limit = 50) {
    const page = await this.page({ limit });
    this.messages.upsertMany(page.data.map((m) => toMessage(m)));
    return (this.older = page.hasMore);
  }

  private page(query: { limit: number; before?: number }) {
    return this.chat.rest.request<{ data: ServerMessage[]; hasMore: boolean }>("GET", path`/v1/conversations/${this.id}/messages`, { query });
  }

  /** Older page before the oldest loaded message. Rejects with HistoryUnavailableError when the customer DB is down. */
  async loadOlder(opts: { limit?: number } = {}): Promise<{ messages: Message[]; hasMore: boolean }> {
    const before = this.messages.oldestSeq;
    if (before === null || before <= 1) {
      this.older = false;
      return { messages: [], hasMore: false };
    }
    const reloads = this.reloads;
    const page = await this.page({ before, limit: opts.limit ?? 50 });
    // The window was replaced meanwhile: this page does not join up with the new one.
    if (reloads !== this.reloads) return this.loadOlder(opts);
    const msgs = page.data.map((m) => toMessage(m));
    this.messages.upsertMany(msgs, true);
    this.older = page.hasMore;
    return { messages: msgs, hasMore: page.hasMore };
  }

  // ------------------------------------------------------------------ sending

  /** Resolves on ack. Network problems do not reject: the message stays pending and is retried. */
  send(input: { text?: string; replyTo?: string; attachments?: (string | Attachment)[]; metadata?: Json }): Promise<Message> {
    const clientMsgId = uuidv7();
    const attachments = (input.attachments ?? []).map((a) => (typeof a === "string" ? a : a.id));
    const pending: Message = {
      id: null,
      clientMsgId,
      conversationId: this.id,
      seq: null,
      senderId: this.chat.userId ?? "",
      text: input.text ?? null,
      replyTo: input.replyTo ?? null,
      attachments: (input.attachments ?? []).filter((a): a is Attachment => typeof a !== "string"),
      metadata: input.metadata ?? {},
      version: 1,
      status: "sending",
      createdAt: new Date().toISOString(),
      editedAt: null,
      deletedAt: null,
    };
    this.messages.addPending(pending);
    if (this.lastTypingSent) {
      this.chat.transport.send("typing", { cid: this.id, state: "stop" });
      this.lastTypingSent = 0;
    }
    return this.chat.outbox.enqueue({
      clientMsgId,
      cid: this.id,
      payload: {
        cid: this.id,
        clientMsgId,
        ...(input.text !== undefined ? { text: input.text } : {}),
        ...(input.replyTo ? { replyTo: input.replyTo } : {}),
        ...(attachments.length ? { attachments } : {}),
        ...(input.metadata ? { metadata: input.metadata } : {}),
      },
      ...(pending.attachments.length ? { attachments: pending.attachments } : {}),
      createdAt: Date.now(),
    });
  }

  /** Retries a failed message with the same clientMsgId (dedup makes this safe). */
  retry(clientMsgId: string): Promise<Message> {
    const m = this.messages.getByClientId(clientMsgId);
    if (!m || m.id !== null) return Promise.reject(new ChatError({ code: "not_found", type: "not_found", message: "No failed message with that clientMsgId" }));
    this.messages.markSending(clientMsgId);
    return this.chat.outbox.retry(clientMsgId);
  }

  async edit(messageId: string, input: { text?: string; metadata?: Json }): Promise<Message> {
    const cur = this.messages.get(messageId);
    const undo = this.messages.patch(messageId, { ...input, editedAt: new Date().toISOString() });
    try {
      const expectedVersion = cur?.version ?? (await this.chat.rest.request<ServerMessage>("GET", path`/v1/messages/${messageId}`)).version;
      const m = await this.chat.rest.request<ServerMessage>("PATCH", path`/v1/messages/${messageId}`, { body: { ...input, expectedVersion } });
      const msg = toMessage(m, cur?.clientMsgId ?? null);
      this.messages.upsert(msg);
      return msg;
    } catch (err) {
      undo?.();
      throw err;
    }
  }

  async delete(messageId: string): Promise<void> {
    const undo = this.messages.patch(messageId, { text: null, attachments: [], metadata: {}, deletedAt: new Date().toISOString() });
    try {
      await this.chat.rest.request("DELETE", path`/v1/messages/${messageId}`);
    } catch (err) {
      undo?.();
      throw err;
    }
  }

  /** Marks everything up to `seq` (default: latest) as read. Monotonic on the server. */
  async markRead(seq?: number): Promise<void> {
    const target = seq ?? this.latestSeq();
    if (!target) return;
    // Optimistic: the badge clears now. The server's read is monotonic, so the ack may be further ahead.
    this.chat.tracker.ownRead(this.id, target);
    type Ack = { lastReadSeq?: number } | undefined;
    const viaRest = () => this.chat.rest.request<Ack>("POST", path`/v1/conversations/${this.id}/read`, { body: { seq: target } });
    const ack = this.chat.transport.isOpen
      ? await this.chat.transport.request<Ack>("read", { cid: this.id, seq: target }).catch((err) => {
          // The socket dropped before the ack. Reading twice is harmless; a lost read brings the badge back.
          if (err instanceof ChatError && (err.code === "network" || err.code === "timeout")) return viaRest();
          throw err;
        })
      : await viaRest();
    this.chat.noteRead(this.id, Math.max(target, typeof ack?.lastReadSeq === "number" ? ack.lastReadSeq : 0));
  }

  /** Call on every keystroke; sends at most one `typing start` per 3 s. */
  typing(): void {
    const now = Date.now();
    if (now - this.lastTypingSent < TYPING_THROTTLE_MS) return;
    this.lastTypingSent = now;
    this.chat.transport.send("typing", { cid: this.id, state: "start" });
  }

  /** Stops the typing indicator (e.g. on blur). */
  stopTyping(): void {
    if (!this.lastTypingSent) return;
    this.lastTypingSent = 0;
    this.chat.transport.send("typing", { cid: this.id, state: "stop" });
  }

  upload(file: UploadInput, opts: { onProgress?: (p: number) => void; signal?: AbortSignal } = {}): Promise<Attachment> {
    return this.chat.uploader.upload(this.id, file, opts);
  }

  async addMembers(userIds: string[]) {
    await this.chat.rest.request("POST", path`/v1/conversations/${this.id}/members`, { body: { userIds } });
  }

  async removeMember(userId: string) {
    await this.chat.rest.request("DELETE", `/v1/conversations/${this.id}/members/${encodeURIComponent(userId)}`);
  }

  async leave() {
    await this.removeMember(this.chat.userId!);
  }

  async mute() {
    await this.chat.rest.request("PUT", path`/v1/conversations/${this.id}/mute`);
    this.muted = true;
    this.chat.tracker.muted(this.id, true);
  }

  async unmute() {
    await this.chat.rest.request("DELETE", path`/v1/conversations/${this.id}/mute`);
    this.muted = false;
    this.chat.tracker.muted(this.id, false);
  }

  async update(input: { name?: string; metadata?: Json }) {
    await this.chat.rest.request("PATCH", path`/v1/conversations/${this.id}`, { body: input });
  }

  /** Members whose read watermark is at or past `seq` (excluding the sender of that message). */
  readBy(seq: number): string[] {
    const sender = this.messages.items.find((m) => m.seq === seq)?.senderId;
    return this.members.filter((m) => (m.lastReadSeq ?? 0) >= seq && m.userId !== sender).map((m) => m.userId);
  }

  get typingUserIds(): string[] {
    return [...this.typingUsers.keys()];
  }

  private latestSeq(): number {
    let max = 0;
    for (const m of this.messages.items) if (m.seq !== null && m.seq > max) max = m.seq;
    return Math.max(max, this.lastSeq);
  }

  // ------------------------------------------------------------------ incoming (called by Chat)

  /** Applies one stream event in seq order; holds it and catches up when there is a gap. */
  applyEvent(seq: number, e: string, d: WireData) {
    if (seq <= this.lastSeq) return;
    if (this.catchingUp || seq > this.lastSeq + 1) {
      this.held.push({ seq, e, d });
      if (!this.catchingUp && !this.catchUpTimer) this.catchUp().catch(() => {}); // failures reschedule themselves
      return;
    }
    this.apply(seq, e, d);
    if (this.held.length) this.drain();
  }

  /** Applies the held events that are next in order. True when a gap is left. */
  private drain(): boolean {
    const held = this.held.sort((a, b) => a.seq - b.seq);
    this.held = [];
    for (const h of held) {
      if (h.seq === this.lastSeq + 1) this.apply(h.seq, h.e, h.d);
      else if (h.seq > this.lastSeq) this.held.push(h);
    }
    return this.held.length > 0;
  }

  private apply(seq: number, e: string, d: WireData) {
    this.lastSeq = seq;
    switch (e) {
      case "message.new": {
        const m = toMessage(d.message);
        this.messages.upsert(m);
        const mine = m.senderId === this.chat.userId;
        // The tracker skips own messages and seqs it already counted (a replay after reconnect or sync).
        this.chat.trackMessage(this.id, seq, d.message);
        if (!mine) {
          this.chat.receipts.delivered(this.id, seq);
          this.clearTyping(m.senderId);
        }
        this.emitter.emit("message.new", this.messages.get(m.id!) ?? m);
        return;
      }
      case "message.updated": {
        const m = toMessage(d.message);
        this.messages.upsert(m);
        this.emitter.emit("message.updated", this.messages.get(m.id!) ?? m);
        return;
      }
      case "message.deleted": {
        const seqOf = this.messages.get(d.id)?.seq;
        if (seqOf != null) this.chat.tracker.deleted(this.id, seqOf);
        this.messages.patch(d.id, { text: null, attachments: [], metadata: {}, deletedAt: d.deletedAt });
        const m = this.messages.get(d.id);
        if (m) this.emitter.emit("message.deleted", m);
        return;
      }
      case "member.added":
        for (const u of d.userIds as string[]) if (!this.members.some((m) => m.userId === u)) this.members.push({ userId: u, role: "member" });
        this.emitter.emit("member.added", d);
        return;
      case "member.removed":
        this.members = this.members.filter((m) => m.userId !== d.userId);
        this.emitter.emit("member.removed", d);
        if (d.userId === this.chat.userId) this.markRemoved();
        return;
      case "conversation.created":
        if (d.conversation?.members) this.members = d.conversation.members.map((m: Member) => ({ ...m }));
        return;
      case "conversation.updated":
        if (d.changes?.name !== undefined) this.name = d.changes.name;
        if (d.changes?.metadata !== undefined) this.metadata = d.changes.metadata;
        this.emitter.emit("updated");
        return;
    }
  }

  /** Fetches events after lastSeq and applies the held live events; reloads the latest page when that cannot work. */
  catchUp(): Promise<void> {
    if (this.catchingUp) return this.catchingUp;
    if (this.catchUpTimer) clearTimeout(this.catchUpTimer);
    this.catchUpTimer = null;
    this.catchingUp = (async () => {
      try {
        if (!this.stale) {
          try {
            await this.fetchEvents();
            // A gap the server does not fill (yet) counts as a failure: never ask again without a pause.
            if (this.held.length && ++this.gapFailures >= 3) this.stale = true;
          } catch (err) {
            if (!(err instanceof ChatError && err.code === "resync_required") && ++this.gapFailures < 3) throw err;
            this.stale = true;
          }
        }
        if (this.stale) await this.reload();
        this.behind = this.drain();
        if (!this.behind) this.gapFailures = 0;
      } catch (err) {
        this.behind = true;
        // Not a member any more, deleted, signed out: asking again cannot help.
        if (err instanceof ChatError && !err.retryable) {
          this.held = [];
          this.gapFailures = 0;
          this.behind = false;
        }
        throw err;
      } finally {
        this.catchingUp = null;
        if (this.behind) this.scheduleCatchUp();
      }
    })();
    return this.catchingUp;
  }

  private async fetchEvents() {
    for (;;) {
      const before = this.lastSeq;
      const page = await this.chat.rest.request<{ data: { seq: number; type: string; [k: string]: unknown }[]; hasMore: boolean }>(
        "GET",
        path`/v1/conversations/${this.id}/events`,
        { query: { after: this.lastSeq, limit: 200 } },
      );
      for (const ev of page.data) {
        const { seq, type, ...d } = ev;
        if (seq === this.lastSeq + 1) this.apply(seq, type, d);
      }
      const gap = this.drain();
      if (this.lastSeq === before || (!page.hasMore && !gap)) return; // no progress: never spin
    }
  }

  /** Held events would otherwise wait for the next live event. Offline, the sync after the next hello does it. */
  private scheduleCatchUp() {
    if (this.catchUpTimer || this.removed || this.closed) return;
    this.catchUpTimer = setTimeout(() => {
      this.catchUpTimer = null;
      if (!this.removed && this.chat.transport.isOpen) this.catchUp().catch(() => {});
    }, backoffDelay(this.gapFailures, 500, 15_000));
  }

  /** resync_required: drop the window, reload the latest page, continue from the server's lastSeq. */
  async resync(): Promise<void> {
    this.stale = true;
    await this.catchingUp?.catch(() => {});
    if (this.stale) await this.catchUp();
  }

  /** Replaces the window only once the new one is here; live events are held meanwhile. */
  private async reload() {
    this.stale = false;
    try {
      const c = await this.chat.rest.request<ServerConversation>("GET", path`/v1/conversations/${this.id}`);
      const page = await this.page({ limit: 50 });
      this.reloads++;
      this.messages.clear();
      this.messages.upsertMany(page.data.map((m) => toMessage(m)));
      this.older = page.hasMore;
      this.lastSeq = c.lastSeq;
      this.members = (c.members ?? []).map((m) => ({ ...this.members.find((x) => x.userId === m.userId), ...m }));
      this.name = c.name;
      this.metadata = c.metadata ?? {};
    } catch (err) {
      this.stale = true;
      this.gapFailures++;
      throw err;
    }
    // Events between the old and the new lastSeq were skipped: their messages were never counted.
    this.chat.scheduleBaseline();
    this.emitter.emit("updated");
  }

  /** Internal: the client now belongs to another user; this object asks the server nothing more. */
  close() {
    this.closed = true;
    if (this.catchUpTimer) clearTimeout(this.catchUpTimer);
    this.catchUpTimer = null;
  }

  onReceipt(r: { userId: string; lastReadSeq?: number; lastDeliveredSeq?: number }) {
    let m = this.members.find((x) => x.userId === r.userId);
    if (!m) this.members.push((m = { userId: r.userId, role: "member" }));
    if (r.lastReadSeq !== undefined) m.lastReadSeq = Math.max(m.lastReadSeq ?? 0, r.lastReadSeq);
    if (r.lastDeliveredSeq !== undefined) m.lastDeliveredSeq = Math.max(m.lastDeliveredSeq ?? 0, r.lastDeliveredSeq);
    if (m.lastReadSeq !== undefined && (m.lastDeliveredSeq ?? 0) < m.lastReadSeq) m.lastDeliveredSeq = m.lastReadSeq;
    this.emitter.emit("receipt", { userId: r.userId, lastReadSeq: m.lastReadSeq ?? 0, lastDeliveredSeq: m.lastDeliveredSeq ?? 0 });
  }

  onTyping(userId: string, state: "start" | "stop") {
    if (userId === this.chat.userId) return;
    if (state === "stop") return this.clearTyping(userId);
    clearTimeout(this.typingUsers.get(userId));
    this.typingUsers.set(userId, setTimeout(() => this.clearTyping(userId), TYPING_EXPIRY_MS));
    this.emitter.emit("typing", this.typingUserIds);
  }

  private clearTyping(userId: string) {
    const t = this.typingUsers.get(userId);
    if (!t) return;
    clearTimeout(t);
    this.typingUsers.delete(userId);
    this.emitter.emit("typing", this.typingUserIds);
  }

  emitFailed(m: Message) {
    this.emitter.emit("message.failed", m);
  }

  markRemoved() {
    if (this.removed) return;
    this.removed = true;
    this.emitter.emit("removed");
    this.chat.dropConversation(this.id);
  }
}
