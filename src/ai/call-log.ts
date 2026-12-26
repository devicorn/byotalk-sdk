import type { ChatServer } from "../server/index.js";
import { messageId, retry } from "./chat.js";
import type { MaybePromise } from "./types.js";
import type { TranscriptEntry } from "./voice.js";

/** One message of the transcript of a call: what one person said until somebody else spoke. */
export interface CallLine {
  role: "user" | "assistant";
  userId: string;
  text: string;
  at: Date;
}

/** Changes the lines before they are written into the chat, for example to translate them or to leave something out. */
export type EditTranscript = (lines: CallLine[], call: { callId: string; conversationId: string }) => MaybePromise<CallLine[]>;

/** The API allows 5,000 characters in a message. */
const MAX_TEXT = 4_800;
/** Of the agent in a row: an answer, and one "Are you still there?" after it. */
const MAX_IN_A_ROW = 2;
const RETRY_MS = [1_000, 3_000];
/** Sounds, not words. */
const SOUND = /^(?:h+m+|m{2,}|u+h+|u+m+|a+h+|e+r+m*|हम्+म*|ह्म+)$/iu;

const bare = (text: string) => text.replace(/[\p{P}\p{S}\s]+/gu, " ").trim();

/** The call as people would write it down: no waiting phrases, no noises, one line until somebody else speaks. */
export function callLines(transcript: readonly TranscriptEntry[]): CallLine[] {
  const lines: CallLine[] = [];
  let inARow = 0;
  for (const { role, userId, text, answer = text, at, interrupted } of transcript) {
    const said = answer.trim();
    const words = bare(said);
    if (!words || (role === "user" && SOUND.test(words))) continue;
    if (role === "user") inARow = 0;
    else if (!interrupted && ++inARow > MAX_IN_A_ROW) continue;
    const last = lines.at(-1);
    if (last?.userId === userId && last.text.length + said.length < MAX_TEXT) last.text += ` ${said}`;
    else lines.push({ role, userId, text: said, at });
  }
  return lines;
}

/** Cut between words, where there are any. */
function pieces(text: string): string[] {
  const out: string[] = [];
  let rest = text.trim();
  while (rest.length > MAX_TEXT) {
    const space = rest.lastIndexOf(" ", MAX_TEXT);
    const end = space > MAX_TEXT / 2 ? space : MAX_TEXT;
    out.push(rest.slice(0, end).trim());
    rest = rest.slice(end).trim();
  }
  return rest ? [...out, rest] : out;
}

/**
 * Writes a call into its chat, each line as a message of the person who said it. No agent answers these messages.
 * The ids depend only on the call, so a second try never writes a line twice.
 */
export async function saveCall(o: {
  server: ChatServer;
  agentId: string;
  callId: string;
  conversationId: string;
  transcript: readonly TranscriptEntry[];
  edit?: EditTranscript;
}): Promise<void> {
  const { server, agentId, callId, conversationId } = o;
  let lines = callLines(o.transcript);
  // Nobody spoke to the agent: a chat with only its greeting helps nobody.
  if (!lines.some((l) => l.role === "user")) return;
  if (o.edit) lines = await o.edit(lines, { callId, conversationId });
  let n = 0;
  for (const { userId, text, at } of lines) {
    for (const part of pieces(text)) {
      const clientMsgId = messageId(agentId, "call", callId, n++);
      const metadata = { ai: true, aiAnswered: 0, callId, at: new Date(at).toISOString() };
      await retry(() => server.messages.send(conversationId, { senderId: userId, text: part, clientMsgId, metadata }), RETRY_MS);
    }
  }
}
