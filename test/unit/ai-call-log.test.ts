import { describe, expect, it, vi } from "vitest";
import { callLines, saveCall } from "../../src/ai/call-log.js";
import { mergeSettings } from "../../src/ai/mind.js";
import type { TranscriptEntry } from "../../src/ai/voice.js";

const at = new Date("2026-12-26T10:00:00Z");
const ana = (text: string): TranscriptEntry => ({ role: "user", userId: "ana", text, at });
const mia = (text: string, more: Partial<TranscriptEntry> = {}): TranscriptEntry => ({ role: "assistant", userId: "mia", text, at, ...more });
const texts = (t: TranscriptEntry[]) => callLines(t).map((l) => `${l.userId}: ${l.text}`);

function save(transcript: TranscriptEntry[], o: { send?: (...a: unknown[]) => Promise<unknown>; edit?: never } = {}) {
  const send = vi.fn(o.send ?? (async () => ({})));
  const done = saveCall({ server: { messages: { send } } as never, agentId: "mia", callId: "call_1", conversationId: "c1", transcript, ...(o.edit ? { edit: o.edit } : {}) });
  return { send, done };
}

describe("the lines of a call", () => {
  it("joins what one person said until somebody else speaks", () => {
    expect(texts([mia("Hello."), ana("Hi."), ana("I need a table."), mia("For how many?")])).toEqual(["mia: Hello.", "ana: Hi. I need a table.", "mia: For how many?"]);
  });

  it("leaves out waiting phrases and noises", () => {
    expect(texts([ana("Hmm."), ana("Is it open?"), mia("One moment, please. Yes, until ten.", { answer: "Yes, until ten." }), mia("One moment, please.", { answer: "" })])).toEqual([
      "ana: Is it open?",
      "mia: Yes, until ten.",
    ]);
  });

  it("does not repeat an agent that asks a silent caller again and again", () => {
    expect(texts([ana("Hi."), mia("Hello."), mia("Are you there?"), mia("Are you there?"), mia("Goodbye.")])).toEqual(["ana: Hi.", "mia: Hello. Are you there?"]);
  });
});

describe("saving a call", () => {
  it("writes every line as a message of the person who said it, in order", async () => {
    const { send, done } = save([mia("Hello."), ana("Hi."), mia("How can I help?")]);
    await done;
    expect(send.mock.calls.map(([c, m]) => [c, (m as { senderId: string }).senderId, (m as { text: string }).text])).toEqual([["c1", "mia", "Hello."], ["c1", "ana", "Hi."], ["c1", "mia", "How can I help?"]]);
    expect((send.mock.calls[0]![1] as { metadata: object }).metadata).toEqual({ ai: true, aiAnswered: 0, callId: "call_1", at: at.toISOString() });
  });

  it("uses the same message ids when it runs again, and different ones for each line", async () => {
    const ids = async () => {
      const { send, done } = save([mia("Hello."), ana("Hi.")]);
      await done;
      return send.mock.calls.map(([, m]) => (m as { clientMsgId: string }).clientMsgId);
    };
    const first = await ids();
    expect(await ids()).toEqual(first);
    expect(new Set(first).size).toBe(2);
  });

  it("writes nothing when the caller said nothing", async () => {
    const { send, done } = save([mia("Hello."), ana("Hmm")]);
    await done;
    expect(send).not.toHaveBeenCalled();
  });

  it("splits what is longer than a message may be, without losing a word", async () => {
    const long = Array.from({ length: 1_500 }, (_, i) => `word${i}`).join(" ");
    const { send, done } = save([ana(long)]);
    await done;
    const parts = send.mock.calls.map(([, m]) => (m as { text: string }).text);
    expect(parts.length).toBeGreaterThan(1);
    expect(Math.max(...parts.map((p) => p.length))).toBeLessThanOrEqual(5_000);
    expect(parts.join(" ").split(/\s+/)).toEqual(long.split(" "));
  });

  it("writes what the function returns, and nothing when it throws", async () => {
    const upper = save([ana("Hi.")], { edit: ((lines: { text: string }[]) => lines.map((l) => ({ ...l, text: l.text.toUpperCase() }))) as never });
    await upper.done;
    expect((upper.send.mock.calls[0]![1] as { text: string }).text).toBe("HI.");
    const broken = save([ana("Hi.")], { edit: (() => { throw new Error("no"); }) as never });
    await expect(broken.done).rejects.toThrow("no");
    expect(broken.send).not.toHaveBeenCalled();
  });

  it("stops at the first line that cannot be written: no gaps in the middle", async () => {
    let n = 0;
    const { send, done } = save([mia("Hello."), ana("Hi."), mia("Bye.")], { send: async () => { if (++n === 2) throw Object.assign(new Error("gone"), { status: 404 }); } });
    await expect(done).rejects.toThrow("gone");
    expect(send).toHaveBeenCalledTimes(2);
  });
});

describe("the settings for calls", () => {
  it("are off without the options, and the portal wins", () => {
    expect(mergeSettings({}, {})).toMatchObject({ callHistory: null, callTranscript: null, maxCallMinutes: null });
    expect(mergeSettings({ callTranscript: true, callHistory: 5 }, { callTranscript: false, callHistory: 0 })).toMatchObject({ callTranscript: false, callHistory: 0 });
    expect(mergeSettings({ callTranscript: true, maxCallMinutes: 10 }, {})).toMatchObject({ callTranscript: true, maxCallMinutes: 10 });
  });
});
