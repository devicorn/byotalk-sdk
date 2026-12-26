import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveLLMs, resolveSTTs, resolveTTSs } from "../../src/ai/fallback.js";
import { AgentError, type AgentTool, type Brain, type LLMRequest, type SpeechToText, type STTRequest, type TextToSpeech, type TTSRequest } from "../../src/ai/types.js";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const sleep = (s: number) => new Promise<void>((r) => setTimeout(r, s * 1000));
const http = (status: number) => new AgentError("llm_failed", `HTTP ${status}`, { cause: { status } });
const never = () => new Promise<never>(() => {});

let errors: AgentError[] = [];
let asked: string[] = [];
beforeEach(() => {
  errors = [];
  asked = [];
});
const report = (e: AgentError) => void errors.push(e);

function brain(name: string, stream: (req: LLMRequest) => AsyncIterable<string>, tools = true): Brain {
  return { kind: "byotalk-llm", name, tools, stream: (req) => (asked.push(name), stream(req)) };
}
const says = (name: string, ...pieces: string[]) => brain(name, async function* () { yield* pieces; });
const fails = (name: string, error: unknown = new Error("down"), ...before: string[]) =>
  brain(name, async function* () { yield* before; throw error; });
const hangs = (name: string) => brain(name, async function* () { yield await never(); });

function request(o: { channel?: "chat" | "voice"; tools?: AgentTool[]; signal?: AbortSignal } = {}): LLMRequest {
  const signal = o.signal ?? new AbortController().signal;
  const info = { channel: o.channel ?? "chat", agentId: "ai", conversationId: "c1", user: { id: "u1", name: "Asha", metadata: {} } };
  return { ...info, system: "", messages: [], tools: o.tools ?? [], toolContext: { ...info, signal, pause: async () => {} }, signal };
}

/** The text of one reply, and the error that ended it. */
async function read(b: Brain, req = request(), wait = 100): Promise<{ text: string; error?: unknown }> {
  const out: { text: string; error?: unknown } = { text: "" };
  const reading = (async () => {
    for await (const t of b.stream(req)) out.text += t;
  })().catch((e: unknown) => void (out.error = e));
  await vi.advanceTimersByTimeAsync(wait * 1000);
  await reading;
  return out;
}

describe("a list of models", () => {
  it("asks the next model when one fails, and reports the switch", async () => {
    const llm = resolveLLMs([fails("a", http(500)), says("b", "hi")], report);
    expect(llm.name).toBe("a, b");
    expect(await read(llm)).toEqual({ text: "hi" });
    expect(errors.map((e) => [e.code, e.message])).toEqual([["llm_failed", '"a" failed, trying "b": HTTP 500']]);
  });

  it("does not report text of unknown errors, which may quote a message", async () => {
    const secret = new Error("bad input: my address is …");
    await read(resolveLLMs([fails("a", secret), says("b", "hi")], report));
    expect(errors[0]!.message).toBe('"a" failed, trying "b"');
    expect(errors[0]!.cause).toBe(secret);
  });

  it("asks the next model when one hangs, within the time a caller waits", async () => {
    expect(await read(resolveLLMs([hangs("a"), says("b", "hi")], report), request({ channel: "voice" }), 8)).toEqual({ text: "hi" });
    expect(errors[0]!.message).toContain("No answer within 7.5 seconds");
  });

  it("does not let thinking use up the time of a caller", async () => {
    const thinks = brain("a", async function* () { for (;;) { await sleep(1); yield ""; } });
    expect(await read(resolveLLMs([thinks, says("b", "hi")], report), request({ channel: "voice" }), 8)).toEqual({ text: "hi" });
  });

  it("lets a chat model think for as long as it shows signs of life", async () => {
    const thinks = brain("a", async function* () { for (let i = 0; i < 6; i++) { await sleep(10); yield ""; } yield "deep"; });
    expect(await read(resolveLLMs([thinks, says("b", "hi")], report))).toEqual({ text: "deep" });
    expect(asked).toEqual(["a"]);
  });

  it("asks the next model after an empty reply, but keeps the order", async () => {
    const llm = resolveLLMs([says("a", "", " "), says("b", "hi")], report);
    expect((await read(llm)).text.trim()).toBe("hi");
    await read(llm);
    expect(asked).toEqual(["a", "b", "a", "b"]);
  });

  it("throws the last error when all fail", async () => {
    const last = http(503);
    expect(await read(resolveLLMs([fails("a"), fails("b", last)], report))).toEqual({ text: "", error: last });
    expect(errors).toHaveLength(1);
  });

  it("never starts a second answer after the first words", async () => {
    const error = http(500);
    expect(await read(resolveLLMs([fails("a", error, "Your order "), says("b", "hi")], report))).toEqual({ text: "Your order ", error });
    expect(asked).toEqual(["a"]);
  });

  it("does not ask another model after a tool ran", async () => {
    const execute = vi.fn(() => "booked");
    const books = brain("a", async function* (req) {
      yield "";
      await req.tools[0]!.execute({}, req.toolContext);
      throw http(500);
    });
    const { error } = await read(resolveLLMs([books, says("b", "hi")], report), request({ tools: [{ name: "book", description: "", execute }] }));
    expect(error).toMatchObject({ message: "HTTP 500" });
    expect(execute).toHaveBeenCalledOnce();
    expect(asked).toEqual(["a"]);
  });

  it("stops the tools of a model that was given up on", async () => {
    const execute = vi.fn();
    let late: Promise<unknown> | undefined;
    const slow = brain("a", async function* (req) {
      late = sleep(20).then(() => req.tools[0]!.execute({}, req.toolContext)).catch((e: unknown) => e);
      yield await never();
    });
    const req = request({ channel: "voice", tools: [{ name: "book", description: "", execute }] });
    expect((await read(resolveLLMs([slow, says("b", "hi")], report), req)).text).toBe("hi");
    expect(await late).toBeInstanceOf(Error);
    expect(execute).not.toHaveBeenCalled();
  });

  it("respects a refusal", async () => {
    const no = new AgentError("llm_refused", "no");
    expect(await read(resolveLLMs([fails("a", no), says("b", "hi")], report))).toEqual({ text: "", error: no });
    expect(asked).toEqual(["a"]);
  });

  it("stops when the reply is cancelled", async () => {
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 1000);
    const { error } = await read(resolveLLMs([hangs("a"), says("b", "hi")], report), request({ signal: stop.signal }));
    expect(error).toBe(stop.signal.reason);
    expect(asked).toEqual(["a"]);
    expect(errors).toEqual([]);
  });
});

describe("a provider that failed", () => {
  const after = async (error: unknown, seconds: number) => {
    const llm = resolveLLMs([fails("a", error), says("b", "hi")], report);
    await read(llm, request(), 0);
    asked = [];
    await vi.advanceTimersByTimeAsync(seconds * 1000);
    await read(llm, request(), 0);
    return asked;
  };
  it("is skipped for 30 seconds", async () => {
    expect(await after(http(500), 29)).toEqual(["b"]);
    expect(await after(http(500), 31)).toEqual(["a", "b"]);
  });
  it("is skipped for 60 seconds when it reached its rate limit", async () => {
    expect(await after(Object.assign(new Error("slow down"), { statusCode: 429 }), 59)).toEqual(["b"]);
    expect(await after(http(429), 61)).toEqual(["a", "b"]);
  });
  it("is not skipped when the request was the problem", async () => {
    expect(await after(http(400), 0)).toEqual(["a", "b"]);
  });
  it("is still asked when the others fail too", async () => {
    let up = false;
    const a = brain("a", async function* () { if (!up) throw http(500); yield "back"; });
    const llm = resolveLLMs([a, fails("b", http(500))], report);
    await read(llm, request(), 1);
    up = true;
    expect((await read(llm, request(), 0)).text).toBe("back");
  });
});

describe("a list of speech providers", () => {
  const stt = (name: string, transcribe: SpeechToText["transcribe"]): SpeechToText => ({ kind: "byotalk-stt", name, transcribe: (r) => (asked.push(name), transcribe(r)) });
  const audio = () => ({ wav: new Uint8Array(), pcm: new Int16Array(), sampleRate: 16_000, signal: new AbortController().signal }) as STTRequest;
  const voices: Record<string, string | undefined> = {};
  const tts = (name: string, pieces: number[], error?: unknown): TextToSpeech => ({
    kind: "byotalk-tts",
    name,
    async *speak(r) {
      asked.push(name);
      voices[name] = r.voice;
      for (const n of pieces) yield { samples: new Float32Array(n), sampleRate: 24_000 };
      if (error) throw error;
    },
  });
  const speak = async (t: TextToSpeech) => {
    let samples = 0;
    for await (const a of t.speak({ text: "hi", voice: "maya", signal: new AbortController().signal } as TTSRequest)) samples += a.samples.length;
    return samples;
  };

  it("waits for the first provider as long as the app says", async () => {
    const slow = () => stt("a", async () => (await sleep(6), "from a"));
    const b = stt("b", async () => "from b");
    const alone = resolveSTTs([slow(), b], report, { afterMs: false }).transcribe(audio());
    await vi.advanceTimersByTimeAsync(6000);
    expect(await alone).toBe("from a");
    expect(asked).toEqual(["a"]);

    asked = [];
    const later = resolveSTTs([slow(), b], report, { afterMs: 5000 }).transcribe(audio());
    await vi.advanceTimersByTimeAsync(4900);
    expect(asked).toEqual(["a"]);
    await vi.advanceTimersByTimeAsync(200);
    expect(await later).toBe("from b");
  });

  it("still asks the next provider at once when one fails and no time is set", async () => {
    const chain = resolveSTTs([stt("a", async () => { throw http(500); }), stt("b", async () => "from b")], report, { afterMs: false });
    expect(await chain.transcribe(audio())).toBe("from b");
  });

  it("keeps a slow first provider first when told to", async () => {
    let wait = 6;
    const chain = resolveSTTs([stt("a", async () => (await sleep(wait), "from a")), stt("b", async () => "from b")], report, { afterMs: 1000, keepFirst: true });
    const one = chain.transcribe(audio());
    await vi.advanceTimersByTimeAsync(1100);
    expect(await one).toBe("from b");
    expect(errors).toEqual([]);
    wait = 0.1;
    asked = [];
    const two = chain.transcribe(audio());
    await vi.advanceTimersByTimeAsync(200);
    expect(await two).toBe("from a");
    expect(asked).toEqual(["a"]);
  });

  it("does not take silence from the backup while the first provider still listens", async () => {
    const backup = { afterMs: 1000, keepFirst: true };
    const heard = resolveSTTs([stt("a", async () => (await sleep(2), "from a")), stt("b", async () => "")], report, backup).transcribe(audio());
    await vi.advanceTimersByTimeAsync(2100);
    expect(await heard).toBe("from a");
    const lost = resolveSTTs([stt("c", async () => { await sleep(2); throw http(500); }), stt("d", async () => "")], report, backup).transcribe(audio());
    await vi.advanceTimersByTimeAsync(2100);
    expect(await lost).toBe("");
  });

  it("does not ask a provider when the caller cancels at once", async () => {
    const ac = new AbortController();
    const text = resolveSTTs([stt("a", async () => "x"), stt("b", async () => "y")], report).transcribe({ ...audio(), signal: ac.signal });
    ac.abort();
    await expect(text).rejects.toThrow();
    await Promise.resolve();
    expect(asked).toEqual([]);
  });

  it("transcribes with the next one", async () => {
    const list = resolveSTTs([stt("a", async () => { throw http(429); }), stt("b", async () => "namaste")], report);
    expect(await list.transcribe(audio())).toBe("namaste");
    expect(await list.transcribe(audio())).toBe("namaste");
    expect(asked).toEqual(["a", "b", "b"]);
  });
  it("accepts audio without words", async () => {
    expect(await resolveSTTs([stt("a", async () => ""), stt("b", async () => "noise")], report).transcribe(audio())).toBe("");
    expect(asked).toEqual(["a"]);
  });
  it("asks the next one too when the first is slow, and takes the first answer", async () => {
    let aborted = false;
    const slow = stt("a", (r) => (r.signal.addEventListener("abort", () => (aborted = true)), never()));
    const list = resolveSTTs([slow, stt("b", async () => (await sleep(1), "namaste"))], report);
    const text = list.transcribe(audio());
    await vi.advanceTimersByTimeAsync(1100);
    expect(asked).toEqual(["a"]);
    await vi.advanceTimersByTimeAsync(1200);
    expect(await text).toBe("namaste");
    expect(aborted).toBe(true);
    expect(errors.map((e) => e.message)).toEqual(['"a" was slow, "b" answered first']);
    // It has shown that it is faster now.
    const again = list.transcribe(audio());
    await vi.advanceTimersByTimeAsync(1000);
    expect(await again).toBe("namaste");
    expect(asked).toEqual(["a", "b", "b"]);
  });
  it("still takes the answer of the first one after the second has started", async () => {
    const list = resolveSTTs([stt("a", async () => (await sleep(1.5), "first")), stt("b", async () => (await sleep(1), "second"))], report);
    const text = list.transcribe(audio());
    await vi.advanceTimersByTimeAsync(2000);
    expect(await text).toBe("first");
    expect(asked).toEqual(["a", "b"]);
    expect(errors).toEqual([]);
  });
  it("fails when all of them fail, but waits for the one that still works on it", async () => {
    const both = resolveSTTs([stt("a", async () => { throw http(500); }), stt("b", async () => { throw http(503); })], report);
    await expect(both.transcribe(audio())).rejects.toThrow("HTTP 503");
    const late = resolveSTTs([stt("a", async () => (await sleep(3), "late")), stt("b", async () => { throw http(500); })], report);
    const text = late.transcribe(audio());
    await vi.advanceTimersByTimeAsync(3000);
    expect(await text).toBe("late");
  });
  it("stops all of them when the caller goes on talking", async () => {
    const stopped: string[] = [];
    const hanging = (name: string) => stt(name, (r) => (r.signal.addEventListener("abort", () => stopped.push(name)), never()));
    const ac = new AbortController();
    const text = resolveSTTs([hanging("a"), hanging("b"), hanging("c")], report).transcribe({ ...audio(), signal: ac.signal });
    const failed = expect(text).rejects.toThrow("enough");
    await vi.advanceTimersByTimeAsync(1300);
    ac.abort(new Error("enough"));
    await failed;
    await vi.advanceTimersByTimeAsync(5000);
    expect(stopped).toEqual(["a", "b"]);
    expect(asked).toEqual(["a", "b"]);
    expect(errors).toEqual([]);
  });
  it("leaves a provider alone for longer each time it fails again", async () => {
    const list = resolveSTTs([stt("a", async () => { throw http(429); }), stt("b", async () => "ok")], report);
    const tried = async () => {
      asked = [];
      await list.transcribe(audio());
      return asked.includes("a");
    };
    expect(await tried()).toBe(true);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(await tried()).toBe(true);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(await tried()).toBe(false);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(await tried()).toBe(true);
  });
  it("speaks with the next one, in its own voice", async () => {
    expect(await speak(resolveTTSs([tts("a", [0], http(500)), tts("b", [10, 10])], report))).toBe(20);
    expect(voices).toEqual({ a: "maya", b: undefined });
  });
  it("does not say a sentence twice", async () => {
    await expect(speak(resolveTTSs([tts("a", [10], http(500)), tts("b", [10])], report))).rejects.toThrow("HTTP 500");
    expect(asked).toEqual(["a"]);
  });
});

describe("configuration", () => {
  const endpoint = { baseUrl: "http://x", model: "m" };
  it("uses a single provider as it is", () => {
    const one = says("a", "hi");
    expect(resolveLLMs(one, report)).toBe(one);
    expect(resolveLLMs([one], report)).toBe(one);
  });
  it("rejects lists that cannot work", () => {
    expect(() => resolveLLMs([], report)).toThrow("empty list");
    expect(() => resolveLLMs([brain("graph", async function* () {}, false), says("b")], report)).toThrow("last one");
    expect(() => resolveTTSs([endpoint, endpoint], report)).toThrow("own voice");
    expect(() => resolveTTSs([endpoint, { ...endpoint, body: { voice: "cedar" } }], report)).not.toThrow();
  });
  it("lets a graph be the last one", async () => {
    const llm = resolveLLMs([fails("a"), brain("graph", async function* () { yield "hi"; }, false)], report);
    expect(llm.tools).toBe(false);
    expect((await read(llm)).text).toBe("hi");
  });
});
