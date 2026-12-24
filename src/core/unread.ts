/**
 * UnreadTracker: single source of truth for unread counts (docs/unread.md).
 * Pure state machine. No I/O, no timers except the injected `schedule`.
 * Every input is guarded by a message seq, so replays, races and late receipts
 * cannot move a count the wrong way.
 */

export const UNREAD_CAP = 99;

export type PreviewMode = "full" | "sender" | "none";

export interface UnreadPreview {
  conversationId: string;
  messageId: string;
  seq: number;
  /** null when preview mode is "none". */
  senderId: string | null;
  type: string;
  /** Plain, sanitized text. null for non-text messages or when mode is not "full". */
  text: string | null;
  createdAt: string | null;
}

export interface UnreadConversation {
  conversationId: string;
  count: number;
  lastSeq: number;
  lastReadSeq: number;
  /** null = not known (server did not say). */
  muted: boolean | null;
  preview: UnreadPreview | null;
}

export interface UnreadState {
  /** Sum of counts over all conversations. */
  total: number;
  /** Sum of counts over conversations that are not muted. Use this for badges. */
  totalUnmuted: number;
  /** Conversations with count > 0. */
  conversations: UnreadConversation[];
  byConversation: Record<string, UnreadConversation>;
  /** Newest unread preview among unmuted conversations. */
  latest: UnreadPreview | null;
  /** True when any conversation count is at the cap (99). */
  capped: boolean;
  /** True while the numbers come from a stored snapshot and no server reply has confirmed them. */
  stale: boolean;
}

export interface UnreadMessageInput {
  conversationId: string;
  id: string;
  seq: number;
  senderId: string;
  type?: string;
  text?: string | null;
  createdAt?: string | null;
}

export interface UnreadSyncRow {
  id: string;
  lastSeq: number;
  unreadCount: number;
  lastReadSeq?: number;
  muted?: boolean;
  lastMessage?: Omit<UnreadMessageInput, "conversationId"> | null;
}

export interface UnreadSnapshot {
  v: 1;
  conversations: {
    id: string;
    count: number;
    lastSeq: number;
    lastReadSeq: number;
    muted: boolean | null;
    baseSeq: number | null;
    preview?: UnreadPreview | null;
  }[];
}

export interface UnreadTrackerOptions {
  me: () => string | undefined;
  /** Ask the owner of the tracker for a (debounced) sync. Deduped by the tracker. */
  requestSync?: () => void;
  /** Coalesces change notifications. Default: queueMicrotask. */
  schedule?: (fn: () => void) => void;
  preview?: PreviewMode;
  persistPreview?: boolean;
}

export type UnreadListener = (state: UnreadState, changed: string[]) => void;

interface Entry {
  id: string;
  count: number;
  lastSeq: number;
  lastReadSeq: number;
  muted: boolean | null;
  baseSeq: number | null;
  recent: number[];
  preview: UnreadPreview | null;
  previewOrder: number;
}

// eslint-disable-next-line no-control-regex
const BIDI_AND_CONTROL = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** Plain one-line preview text: whitespace collapsed, control and bidi chars removed, 120 code points max. */
export function sanitizePreview(text: string, max = 120): string {
  const flat = text.replace(/\s+/g, " ").replace(BIDI_AND_CONTROL, "").trim();
  const points = Array.from(flat);
  return points.length > max ? points.slice(0, max).join("") + "…" : flat;
}

/** Badge text: 0 gives "", above `max` gives `${max}+`. */
export function formatBadge(n: number, max = 9): string {
  if (!Number.isFinite(n) || n <= 0) return "";
  return n > max ? `${max}+` : String(Math.floor(n));
}

export class UnreadTracker {
  private entries = new Map<string, Entry>();
  private listeners = new Set<UnreadListener>();
  private cache: UnreadState | null = null;
  private dirty = new Set<string>();
  private notifyScheduled = false;
  private syncPending = false;
  private stale = false;
  private order = 0;
  private readonly mode: PreviewMode;
  private readonly schedule: (fn: () => void) => void;

  constructor(private readonly opts: UnreadTrackerOptions) {
    this.mode = opts.preview ?? "sender";
    this.schedule = opts.schedule ?? ((fn) => queueMicrotask(fn));
  }

  /** Stable object until something changes. */
  get(): UnreadState {
    if (this.cache) return this.cache;
    const byConversation: Record<string, UnreadConversation> = {};
    const conversations: UnreadConversation[] = [];
    let total = 0;
    let totalUnmuted = 0;
    let capped = false;
    let latest: Entry | null = null;
    for (const e of this.entries.values()) {
      const view = this.view(e);
      byConversation[e.id] = view;
      if (e.count <= 0) continue;
      conversations.push(view);
      total += e.count;
      if (e.count >= UNREAD_CAP) capped = true;
      if (e.muted === true) continue;
      totalUnmuted += e.count;
      if (e.preview && (!latest || e.previewOrder > latest.previewOrder)) latest = e;
    }
    this.cache = {
      total,
      totalUnmuted,
      conversations,
      byConversation,
      latest: latest?.preview ?? null,
      capped,
      stale: this.stale,
    };
    return this.cache;
  }

  subscribe(cb: UnreadListener): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  // ---- inputs ----

  message(m: UnreadMessageInput): void {
    const e = this.entry(m.conversationId);
    if (m.seq <= e.lastSeq) return;
    e.lastSeq = m.seq;
    const me = this.opts.me();
    if (me === undefined || m.senderId !== me) {
      e.count = Math.min(UNREAD_CAP, e.count + 1);
      e.recent.push(m.seq);
      if (e.recent.length > UNREAD_CAP) e.recent.shift();
      this.setPreview(e, m);
    }
    this.touch(e.id);
  }

  syncRow(row: UnreadSyncRow): void {
    const e = this.entry(row.id);
    if (row.lastReadSeq !== undefined) e.lastReadSeq = Math.max(e.lastReadSeq, row.lastReadSeq);
    // A row older than the last confirmed one (a late reply) carries no news about the count.
    if (e.baseSeq === null || row.lastSeq >= e.baseSeq) {
      const extra = e.recent.filter((s) => s > row.lastSeq).length;
      e.recent = e.recent.filter((s) => s > row.lastSeq);
      // The server counted before a read we already know about: never more than the seqs after that read.
      const server = Math.min(Math.max(0, row.unreadCount), Math.max(0, row.lastSeq - e.lastReadSeq));
      e.count = Math.min(UNREAD_CAP, server + extra);
      e.lastSeq = Math.max(e.lastSeq, row.lastSeq);
      e.baseSeq = row.lastSeq;
    }
    if (row.muted !== undefined) e.muted = row.muted;
    if (row.lastMessage && (!e.preview || row.lastMessage.seq > e.preview.seq)) {
      this.setPreview(e, { ...row.lastMessage, conversationId: row.id }, true);
    }
    if (e.count === 0) e.preview = null;
    this.syncPending = false;
    this.touch(e.id);
  }

  fullReload(rows: UnreadSyncRow[]): void {
    const keep = new Set<string>();
    for (const r of rows) {
      keep.add(r.id);
      this.syncRow(r);
    }
    for (const id of [...this.entries.keys()]) {
      if (keep.has(id)) continue;
      this.entries.delete(id);
      this.touch(id);
    }
    this.stale = false;
    this.syncPending = false;
    this.touch("");
  }

  /** The signed-in user read up to `seq` (local markRead, or own receipt from another device). */
  ownRead(conversationId: string, seq: number): void {
    const e = this.entry(conversationId);
    if (seq <= e.lastReadSeq) return;
    e.lastReadSeq = seq;
    e.recent = e.recent.filter((s) => s > seq);
    if (e.preview && e.preview.seq <= seq) e.preview = null;
    let sync = false;
    if (seq >= e.lastSeq) {
      e.count = 0;
      e.recent = [];
      e.preview = null;
    } else if (e.baseSeq !== null && seq >= e.baseSeq) {
      e.count = e.recent.length;
    } else {
      sync = true;
    }
    this.touch(e.id);
    if (sync) this.wantSync();
  }

  deleted(conversationId: string, seq: number): void {
    const e = this.entries.get(conversationId);
    if (!e) return;
    const i = e.recent.indexOf(seq);
    if (i < 0) return;
    e.recent.splice(i, 1);
    e.count = Math.max(0, e.count - 1);
    if (e.preview?.seq === seq) e.preview = null;
    if (e.count === 0) e.preview = null;
    this.touch(e.id);
  }

  removed(conversationId: string): void {
    if (this.entries.delete(conversationId)) this.touch(conversationId);
  }

  muted(conversationId: string, muted: boolean): void {
    const e = this.entry(conversationId);
    if (e.muted === muted) return;
    e.muted = muted;
    this.touch(e.id);
  }

  markStale(): void {
    if (this.stale) return;
    this.stale = true;
    this.touch("");
  }

  clear(): void {
    this.entries.clear();
    this.stale = false;
    this.syncPending = false;
    this.touch("");
  }

  // ---- snapshot (display cache only) ----

  toSnapshot(): UnreadSnapshot {
    const conversations = [...this.entries.values()].map((e) => {
      const row: UnreadSnapshot["conversations"][number] = {
        id: e.id,
        count: e.count,
        lastSeq: e.lastSeq,
        lastReadSeq: e.lastReadSeq,
        muted: e.muted,
        baseSeq: e.baseSeq,
      };
      if (this.opts.persistPreview && e.preview) row.preview = e.preview;
      return row;
    });
    return { v: 1, conversations };
  }

  fromSnapshot(s: unknown): void {
    if (!s || typeof s !== "object" || (s as UnreadSnapshot).v !== 1) return;
    const rows = (s as UnreadSnapshot).conversations;
    if (!Array.isArray(rows)) return;
    this.entries.clear();
    for (const r of rows) {
      if (!r || typeof r.id !== "string") continue;
      const num = (n: unknown) => (typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : 0);
      const e = this.entry(r.id);
      e.count = Math.min(UNREAD_CAP, num(r.count));
      e.lastSeq = num(r.lastSeq);
      e.lastReadSeq = num(r.lastReadSeq);
      e.muted = typeof r.muted === "boolean" ? r.muted : null;
      e.baseSeq = typeof r.baseSeq === "number" ? r.baseSeq : null;
      if (this.opts.persistPreview && r.preview && e.count > 0) {
        e.preview = r.preview;
        e.previewOrder = ++this.order;
      }
    }
    this.stale = true;
    this.touch("");
  }

  // ---- internals ----

  private entry(id: string): Entry {
    let e = this.entries.get(id);
    if (!e) {
      e = { id, count: 0, lastSeq: 0, lastReadSeq: 0, muted: null, baseSeq: null, recent: [], preview: null, previewOrder: 0 };
      this.entries.set(id, e);
    }
    return e;
  }

  private view(e: Entry): UnreadConversation {
    return { conversationId: e.id, count: e.count, lastSeq: e.lastSeq, lastReadSeq: e.lastReadSeq, muted: e.muted, preview: e.preview };
  }

  private setPreview(e: Entry, m: UnreadMessageInput, fromSync = false): void {
    const type = m.type ?? "text";
    const text = this.mode === "full" && type === "text" && typeof m.text === "string" ? sanitizePreview(m.text) : null;
    e.preview = {
      conversationId: e.id,
      messageId: m.id,
      seq: m.seq,
      senderId: this.mode === "none" ? null : m.senderId,
      type,
      text,
      createdAt: m.createdAt ?? null,
    };
    // A sync preview is not a fresh arrival: keep it behind live ones.
    e.previewOrder = fromSync ? e.previewOrder || ++this.order : ++this.order;
  }

  private wantSync(): void {
    if (this.syncPending || !this.opts.requestSync) return;
    this.syncPending = true;
    this.opts.requestSync();
  }

  private touch(id: string): void {
    this.cache = null;
    if (id) this.dirty.add(id);
    if (this.notifyScheduled) return;
    this.notifyScheduled = true;
    this.schedule(() => {
      this.notifyScheduled = false;
      const changed = [...this.dirty];
      this.dirty.clear();
      const state = this.get();
      for (const cb of [...this.listeners]) {
        try {
          cb(state, changed);
        } catch {
          // A listener error must never break the SDK loop.
        }
      }
    });
  }
}
