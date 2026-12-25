import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CALL_RATE, FRAME_SAMPLES } from "../../src/ai/audio.js";
import { guard, TimeoutError, within } from "../../src/ai/flow.js";
import { AgentError, type AgentSettings, type AgentUser } from "../../src/ai/types.js";
import { type ThinkRequest, VoiceSession } from "../../src/ai/voice.js";

const none: AgentSettings = {
  chatEnabled: null, callsEnabled: null, rules: null, greeting: null, fallback: null, language: null, voice: null,
  speed: null, replyLength: null, interruptions: null, pauseMs: null,
} as unknown as AgentSettings;
const ana: AgentUser = { id: "ana", name: "Ana", metadata: {} };
const tom: AgentUser = { id: "tom", name: "Tom", metadata: {} };

/** A call: 20 ms steps, a line that plays what it gets, a microphone, scripted providers. */
class Call {
  queue: Int16Array[] = [];
  playedFrames = 0;
  hungUp = false;
  errors: AgentError[] = [];
  thinks: ThinkRequest[] = [];
  spoken: string[] = [];
  heardNow: string | Error = "";
  /** Requests to speech to text. */
  asked = 0;
  answer: (r: ThinkRequest) => AsyncIterable<string> = async function* () { yield "Sure, I can do that."; };
  ttsFails = false;
  settings = { ...none, greeting: "Hello there." } as AgentSettings;
  /** Every microphone in the call. All but the one that `run` is called with are quiet. */
  private readonly others = new Map<string, AgentUser>();
  private ts = 0;
  readonly session: VoiceSession;

  constructor(o: { group?: boolean; settings?: Partial<AgentSettings> } = {}) {
    Object.assign(this.settings, o.settings);
    this.session = new VoiceSession({
      line: {
        send: (f) => void this.queue.push(f),
        clear: async () => this.queue.splice(0).length,
        hangUp: () => { this.hungUp = true; this.session.stop(); },
      },
      stt: { kind: "byotalk-stt", name: "fake", transcribe: async () => { this.asked++; if (this.heardNow instanceof Error) throw this.heardNow; return this.heardNow; } } as never,
      tts: {
        kind: "byotalk-tts", name: "fake",
        speak: (r: { text: string }) => sing(this, r.text),
      } as never,
      think: (r) => { this.thinks.push(r); return this.answer(r); },
      settings: async () => this.settings,
      agentId: "agent", name: "Maya", group: o.group ?? false, history: [],
      onError: (e) => void this.errors.push(e),
    });
  }

  /** `loud` is what the microphone picks up. */
  async run(ms: number, loud = false, stream = "s1", user = ana): Promise<void> {
    this.others.set(stream, user);
    for (let t = 0; t < ms; t += 20) {
      const f = new Int16Array(FRAME_SAMPLES);
      for (let i = 0; i < f.length; i++) f[i] = loud ? 6000 * Math.sin((2 * Math.PI * 200 * (this.ts + i)) / CALL_RATE) : (i % 7) - 3;
      this.session.hear(stream, user, f, this.ts);
      for (const [id, u] of this.others) if (id !== stream) this.session.hear(id, u, f.map((_, i) => (i % 7) - 3), this.ts);
      this.ts += FRAME_SAMPLES;
      await vi.advanceTimersByTimeAsync(20);
      if (this.queue.shift()) this.playedFrames++;
    }
  }

  async say(text: string, ms = 800, user = ana): Promise<void> {
    this.heardNow = text;
    await this.run(ms, true, user === ana ? "s1" : user.id, user);
  }

  async begin(): Promise<void> {
    await this.session.open();
    await this.run(400);
    this.session.start(ana);
  }

  get lines(): string[] {
    return this.session.transcript.map((t) => `${t.role}: ${t.text}${t.interrupted ? " --" : ""}`);
  }
}

async function* sing(call: Call, text: string) {
  if (call.ttsFails) throw new Error("tts down");
  call.spoken.push(text);
  // 60 ms per character, like speech.
  const samples = new Float32Array(Math.round(text.length * 0.06 * 24000));
  for (let i = 0; i < samples.length; i++) samples[i] = 0.2 * Math.sin((2 * Math.PI * 220 * i) / 24000);
  yield { samples, sampleRate: 24000 };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("voice session", () => {
  it("greets, listens, answers", async () => {
    const c = new Call();
    await c.begin();
    await c.run(1500);
    expect(c.lines).toEqual(["assistant: Hello there."]);
    await c.say("Book a table.");
    await c.run(3000);
    expect(c.lines).toEqual(["assistant: Hello there.", "user: Book a table.", "assistant: Sure, I can do that."]);
    expect(c.thinks).toHaveLength(1);
    expect(c.thinks[0]!.messages.at(-1)).toMatchObject({ role: "user", content: "Book a table." });
    expect(c.errors).toEqual([]);
    c.session.stop();
  });

  it("waits longer when the sentence is not finished", async () => {
    const c = new Call();
    await c.begin();
    await c.run(1500);
    await c.say("I would like to and");
    await c.run(1000);
    expect(c.thinks).toHaveLength(0);
    await c.run(700);
    expect(c.thinks).toHaveLength(1);
    c.session.stop();
  });

  it("joins speech with a short pause into one turn", async () => {
    const c = new Call();
    await c.begin();
    await c.run(1500);
    await c.say("Book a");
    await c.run(400);
    await c.say("Book a table for two.");
    await c.run(1000);
    expect(c.lines.filter((l) => l.startsWith("user"))).toEqual(["user: Book a table for two."]);
    c.session.stop();
  });

  it("stops when interrupted and remembers only what was heard", async () => {
    const c = new Call();
    c.answer = async function* () { yield "One two three four five six seven eight nine ten eleven twelve. And another long sentence follows here."; };
    await c.begin();
    await c.run(1500);
    await c.say("Count, please.");
    await c.run(2200);
    c.answer = async function* () { yield "Okay."; };
    await c.say("No, stop.");
    await c.run(2500);
    const cut = c.session.transcript.find((t) => t.interrupted)!;
    expect(cut.text).toMatch(/^One two/);
    expect(cut.text).not.toMatch(/twelve/);
    expect(c.lines.slice(-2)).toEqual(["user: No, stop.", "assistant: Okay."]);
    expect(c.thinks.at(-1)!.messages.find((m) => m.interrupted)?.content).toBe(cut.text);
    c.session.stop();
  });

  it.each([["mhm", "a backchannel"], ["", "noise"]])("goes on after %j (%s) without losing sound", async (sound) => {
    const c = new Call();
    const text = "This is a rather long sentence that takes some seconds to say.";
    c.answer = async function* () { yield text; };
    await c.begin();
    await c.run(1500);
    await c.say("Tell me.");
    await c.run(2000);
    const before = c.playedFrames;
    await c.say(sound, 400);
    await c.run(6000);
    expect(c.lines.at(-1)).toBe(`assistant: ${text}`);
    expect(c.thinks).toHaveLength(1);
    // 60 ms per character: all of it was played once.
    expect(before).toBeGreaterThan(30);
    expect(c.playedFrames).toBeGreaterThanOrEqual(Math.floor(((text.length + "Hello there.".length) * 60) / 20));
    expect(c.playedFrames).toBeLessThan(((text.length + "Hello there.".length) * 60) / 20 + 25);
    c.session.stop();
  });

  it("does not stop when interruptions are off, and answers afterwards", async () => {
    const c = new Call({ settings: { interruptions: "off" } });
    const text = "This is a rather long sentence that takes some seconds to say.";
    c.answer = async function* () { yield text; };
    await c.begin();
    await c.run(1500);
    await c.say("Tell me.");
    await c.run(1200);
    c.answer = async function* () { yield "Done."; };
    await c.say("And the price?");
    await c.run(6000);
    expect(c.lines).toContain(`assistant: ${text}`);
    expect(c.lines.at(-1)).toBe("assistant: Done.");
    c.session.stop();
  });

  it("speaks the fallback when the model fails, and hangs up after three failures", async () => {
    const c = new Call({ settings: { fallback: "Please try again." } });
    // eslint-disable-next-line require-yield
    c.answer = async function* () { throw new Error("401 key sk-secret"); };
    await c.begin();
    await c.run(1500);
    for (let i = 0; i < 3; i++) {
      expect(c.hungUp).toBe(false);
      await c.say("Hello?");
      await c.run(2500);
    }
    expect(c.lines.filter((l) => l === "assistant: Please try again.")).toHaveLength(3);
    expect(c.errors.map((e) => e.code)).toEqual(["llm_failed", "llm_failed", "llm_failed"]);
    expect(c.hungUp).toBe(true);
  });

  it("plays the prepared fallback when text to speech breaks during the call", async () => {
    const c = new Call({ settings: { fallback: "Please try again." } });
    await c.begin();
    await c.run(1500);
    c.ttsFails = true;
    await c.say("Hello?");
    const before = c.playedFrames;
    await c.run(2500);
    expect(c.playedFrames - before).toBeGreaterThan(40);
    expect(c.lines.at(-1)).toBe("assistant: Please try again.");
    expect(c.errors[0]!.code).toBe("tts_failed");
    c.session.stop();
  });

  it("asks again when speech to text fails", async () => {
    const c = new Call({ settings: { fallback: "Please repeat." } });
    await c.begin();
    await c.run(1500);
    c.heardNow = new Error("down");
    await c.run(800, true);
    await c.run(3000);
    expect(c.lines.at(-1)).toBe("assistant: Please repeat.");
    expect(c.errors[0]!.code).toBe("stt_failed");
    c.session.stop();
  });

  it.each([
    ["the error", Object.assign(new Error("slow down"), { statusCode: 429 })],
    ["its cause", new AgentError("stt_failed", "slow down", { cause: { status: 429 } })],
  ])("asks speech to text once per turn after a rate limit on %s", async (_where, limited) => {
    const c = new Call();
    await c.begin();
    await c.run(1500);
    c.heardNow = limited;
    await c.run(800, true);
    await c.run(3000);
    const before = c.asked;
    c.heardNow = limited;
    await c.run(800, true);
    await c.run(3000);
    expect(c.asked - before).toBe(1);
    // Still without early requests, a turn that is understood gets its answer.
    await c.say("Can you help me?");
    await c.run(3000);
    expect(c.lines).toContain("user: Can you help me?");
    c.session.stop();
  });

  it("checks in twice on a silent caller, then says goodbye and hangs up", async () => {
    const c = new Call();
    await c.begin();
    await c.run(50_000);
    expect(c.thinks).toHaveLength(3);
    expect(c.hungUp).toBe(true);
  });

  it("ends the call after the last words when the model asks for it", async () => {
    const c = new Call();
    c.answer = async function* (r) { r.endCall(); yield "Goodbye then."; };
    await c.begin();
    await c.run(1500);
    await c.say("That was all.");
    await c.run(2500);
    expect(c.lines.at(-1)).toBe("assistant: Goodbye then.");
    expect(c.hungUp).toBe(true);
  });

  it("speaks in a group only when it is addressed", async () => {
    const c = new Call({ group: true });
    await c.begin();
    await c.run(500);
    await c.say("What do you think, Tom?");
    await c.run(1500);
    expect(c.thinks).toHaveLength(0);
    await c.say("Maya, what is the price?");
    await c.run(1500);
    expect(c.thinks).toHaveLength(1);
    expect(c.thinks[0]!.messages.map((m) => m.content)).toEqual(["Ana: What do you think, Tom?", "Ana: Maya, what is the price?"]);
    c.session.stop();
  });

  it("answers every person in a group as that person", async () => {
    const c = new Call({ group: true, settings: { interruptions: "off" } as never });
    await c.begin();
    await c.run(1500);
    await c.say("Maya, what is the price?");
    await c.run(1000);
    expect(c.thinks).toHaveLength(1);
    await c.say("Maya, cancel my order.", 800, tom);
    await c.run(6000);
    expect(c.thinks.map((t) => [t.user.id, t.asker])).toEqual([["ana", "Ana"], ["tom", "Tom"]]);
    expect(c.thinks[1]!.messages.at(-1)!.content).toBe("Tom: Maya, cancel my order.");
    expect(c.thinks[1]!.messages.at(-2)!.role).toBe("assistant");
    c.session.stop();
  });

  it("does not change whom it answers when somebody else talks", async () => {
    const c = new Call({ group: true });
    c.answer = async function* () { await new Promise((r) => setTimeout(r, 4000)); yield "It is ten."; };
    await c.begin();
    await c.run(1500);
    await c.say("Maya, what is the price?");
    await c.run(1000);
    await c.say("I think it is too much.", 800, tom);
    await c.run(6000);
    expect(c.thinks.map((t) => t.user.id)).toEqual(["ana"]);
    expect(c.lines.at(-1)).toBe("assistant: It is ten.");
    c.session.stop();
  });

  it("starts sentences one by one and synthesises each once", async () => {
    const c = new Call();
    c.answer = async function* () { yield "First sentence here. Second sentence here. Third "; yield "sentence here. Fourth sentence here."; };
    await c.begin();
    await c.run(1500);
    c.spoken = [];
    await c.say("Go on.");
    await c.run(9000);
    expect(c.spoken.join(" ")).toBe("First sentence here. Second sentence here. Third sentence here. Fourth sentence here.");
    c.session.stop();
  });
});

describe("flow", () => {
  it("times out, unless busy", async () => {
    const never = new Promise<void>(() => {});
    const a = expect(within(never, { ms: 1000 })).rejects.toBeInstanceOf(TimeoutError);
    await vi.advanceTimersByTimeAsync(1000);
    await a;
    let busy = true;
    const late = vi.fn();
    within(never, { ms: 1000, busy: () => busy }).catch(late);
    await vi.advanceTimersByTimeAsync(2500);
    expect(late).not.toHaveBeenCalled();
    busy = false;
    await vi.advanceTimersByTimeAsync(1000);
    expect(late).toHaveBeenCalled();
  });

  it("aborts the source when the reader stops", async () => {
    let signal!: AbortSignal;
    const it = guard(async function* (s) { signal = s; yield 1; yield 2; }, { signal: new AbortController().signal, ms: 1000 });
    for await (const x of it) { expect(x).toBe(1); break; }
    expect(signal.aborted).toBe(true);
  });
});
