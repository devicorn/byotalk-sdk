import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Mind } from "../../src/ai/mind.js";
import type { Brain } from "../../src/ai/types.js";
import type { ChatServer } from "../../src/server/index.js";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const sleep = (s: number) => new Promise<void>((r) => setTimeout(r, s * 1000));

/** Runs one reply of a model that shows a sign of life every `every` seconds and writes "done" after `total`. */
async function answer(channel: "chat" | "voice", every: number, total: number, sign = "") {
  let runs = 0;
  const brain: Brain = {
    kind: "byotalk-llm",
    name: "m",
    tools: true,
    async *stream() {
      runs++;
      if (sign) yield "<think>";
      for (let t = every; t <= total; t += every) {
        await sleep(every);
        yield sign;
      }
      yield sign ? "</think>done" : "done";
    },
  };
  const server = { request: async () => ({ settings: {} }) } as unknown as ChatServer;
  const mind = new Mind({ server, agentId: "ai", name: () => "Mia", brain, tools: [], instructions: "", context: undefined, settings: {}, voices: new Set(), onError: () => {} });
  const pieces: string[] = [];
  const read = async () => {
    const info = { channel, agentId: "ai", conversationId: "c1", user: { id: "u1", name: "Asha", metadata: {} } };
    for await (const t of mind.reply({ info, group: false, messages: [{ id: "m1", role: "user", content: "hi" }], signal: new AbortController().signal, pause: async () => {} })) pieces.push(t);
  };
  const result = read().then(() => "ok", (e: { code?: string }) => e.code);
  await vi.advanceTimersByTimeAsync(900_000);
  return { result: await result, pieces, runs };
}

describe("waiting for the model", () => {
  it("lets a chat model think for longer than the idle limit, and sends no empty text", async () => {
    expect(await answer("chat", 20, 120)).toEqual({ result: "ok", pieces: ["done"], runs: 1 });
  });
  it("counts thinking written between tags as a sign of life", async () => {
    expect(await answer("chat", 20, 120, "hmm ")).toEqual({ result: "ok", pieces: ["done"], runs: 1 });
  });
  it("gives up on a chat model that hangs, after one more try", async () => {
    expect(await answer("chat", 60, 60)).toEqual({ result: "llm_failed", pieces: [], runs: 2 });
  });
  it("gives up on a chat model that never stops thinking", async () => {
    expect(await answer("chat", 20, 600)).toEqual({ result: "llm_failed", pieces: [], runs: 2 });
  });
  it("does not leave a caller in silence while the model thinks", async () => {
    expect(await answer("voice", 5, 40)).toEqual({ result: "llm_failed", pieces: [], runs: 2 });
  });
});
