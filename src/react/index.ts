import { useMemo, useSyncExternalStore } from "react";
import type { Chat, ConnectionState, Message, SendInput, UnreadState } from "../core/index.js";
import {
  ConnectionSource,
  ConversationSession,
  ConversationsSource,
  IDLE_VIEW,
  LOADING_LIST,
  LOADING_VIEW,
  quiet,
  UnreadSource,
  type ConversationsView,
  type ConversationView,
  type Live,
  type OlderPage,
} from "./session.js";

export type { ConversationsView, ConversationView, OlderPage } from "./session.js";

/** Your chat client, or null while it is not there yet (signed out, still loading). */
export type MaybeChat = Chat | null | undefined;

export interface UseConversationOptions {
  /**
   * Keeps the newest messages on the device, in the `persistence` of the chat, and shows them at once and offline.
   * `true` keeps 50 messages of each conversation; `keep` sets another number, up to 500. Default: off.
   */
  offline?: boolean | { keep?: number };
}

export interface UseConversation extends ConversationView {
  /**
   * Works at any time, also offline and while the conversation loads: the message shows at once and is sent when it can be.
   * Resolves when the server has it. You do not have to wait for it or catch its errors: `messages` shows both.
   */
  send(input: SendInput): Promise<Message>;
  /** Sends a failed message again. Pass its `clientMsgId`. */
  retry(clientMsgId: string): Promise<Message>;
  /** Loads older messages into `messages`. Calling it again while it runs is safe. */
  loadOlder(opts?: { limit?: number }): Promise<OlderPage>;
  /** Marks everything (or up to `seq`) as read. The hook never does this itself. */
  markRead(seq?: number): Promise<void>;
  typing(): void;
  stopTyping(): void;
}

const never = () => () => {};
const none = () => {};
const noConversation = () => quiet(Promise.reject<Message>(new Error("useConversation has no chat or conversation yet")));
const IDLE_ACTIONS = {
  send: noConversation,
  retry: noConversation,
  loadOlder: () => Promise.resolve<OlderPage>({ messages: [], hasMore: false }),
  markRead: () => Promise.resolve(),
  typing: none,
  stopTyping: none,
};

function useLive<T>(live: Live<T> | null, empty: T): T {
  const get = live ? live.get : () => empty;
  return useSyncExternalStore(live ? live.subscribe : never, get, () => empty);
}

/** One conversation, ready to show. The functions it returns never change, so they are safe in dependency lists. */
export function useConversation(chat: MaybeChat, conversationId: string | null | undefined, opts: UseConversationOptions = {}): UseConversation {
  const keep = keepCount(opts.offline);
  const session = useMemo(() => (chat && conversationId ? new ConversationSession(chat, conversationId, keep) : null), [chat, conversationId, keep]);
  const view = useLive(session, conversationId ? LOADING_VIEW : IDLE_VIEW);
  const { send, retry, loadOlder, markRead, typing, stopTyping } = session ?? IDLE_ACTIONS;
  return { ...view, send, retry, loadOlder, markRead, typing, stopTyping };
}

/** The user's conversations, newest activity first. */
export function useConversations(chat: MaybeChat): ConversationsView {
  return useLive(
    useMemo(() => (chat ? new ConversationsSource(chat) : null), [chat]),
    LOADING_LIST,
  );
}

export function useConnection(chat: MaybeChat): ConnectionState {
  return useLive(
    useMemo(() => (chat ? new ConnectionSource(chat) : null), [chat]),
    "disconnected",
  );
}

const NO_UNREAD: UnreadState = { total: 0, totalUnmuted: 0, conversations: [], byConversation: {}, latest: null, capped: false, stale: false };

/** Unread counts, e.g. for a badge. */
export function useUnread(chat: MaybeChat): UnreadState {
  return useLive(
    useMemo(() => (chat ? new UnreadSource(chat) : null), [chat]),
    NO_UNREAD,
  );
}

function keepCount(offline: UseConversationOptions["offline"]): number {
  if (!offline) return 0;
  const keep = (offline === true ? undefined : offline.keep) ?? 50;
  return Number.isFinite(keep) ? Math.min(500, Math.max(1, Math.floor(keep))) : 50;
}
