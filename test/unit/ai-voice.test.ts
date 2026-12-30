import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CALL_RATE, FRAME_SAMPLES } from "../../src/ai/audio.js";
import { guard, TimeoutError, within } from "../../src/ai/flow.js";
import { isInvented, isMadeUp, isUnsure } from "../../src/ai/text.js";
import { strictDetector } from "../../src/ai/turns.js";
import { AgentError, type AgentSettings, type AgentUser, type STTRequest } from "../../src/ai/types.js";
import { type Filler, type SilenceOptions, type ThinkRequest, type TurnTiming, SoundCache, VoiceSession } from "../../src/ai/voice.js";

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
  strict: boolean | undefined;
  /** How long speech to text takes. */
  sttMs = 0;
  answer: (r: ThinkRequest) => AsyncIterable<string> = async function* () { yield "Sure, I can do that."; };
  ttsFails = false;
  /** How many times the voice returns silence before it speaks, and how long it is silent before each first word. */
  mute = 0;
  leadMs = 0;
  settings = { ...none, greeting: "Hello there." } as AgentSettings;
  /** Every microphone in the call. All but the one that `run` is called with are quiet. */
  private readonly others = new Map<string, AgentUser>();
  private ts = 0;
  /** What the microphone picks up while nobody talks. Default: almost nothing. */
  background: ((i: number) => number) | null = null;
  readonly session: VoiceSession;

  readonly timings: TurnTiming[] = [];

  constructor(o: { group?: boolean; settings?: Partial<AgentSettings>; filler?: Filler; silence?: SilenceOptions; sounds?: SoundCache; strict?: boolean } = {}) {
    Object.assign(this.settings, o.settings);
    this.session = new VoiceSession({
      line: {
        send: (f) => void this.queue.push(f),
        clear: async () => this.queue.splice(0).length,
        hangUp: () => { this.hungUp = true; this.session.stop(); },
      },
      stt: { kind: "byotalk-stt", name: "fake", transcribe: async (r: STTRequest) => { this.asked++; this.strict = r.strict; const heard = this.heardNow; if (this.sttMs) await new Promise((r) => setTimeout(r, this.sttMs)); if (heard instanceof Error) throw heard; return heard; } } as never,
      tts: {
        kind: "byotalk-tts", name: "fake",
        speak: (r: { text: string }) => sing(this, r.text),
      } as never,
      think: (r) => { this.thinks.push(r); return this.answer(r); },
      settings: async () => this.settings,
      agentId: "agent", name: "Maya", group: o.group ?? false, history: [],
      onError: (e) => void this.errors.push(e),
      onTurn: (t) => void this.timings.push(t),
      ...(o.filler ? { filler: o.filler } : {}),
      ...(o.silence ? { silence: o.silence } : {}),
      ...(o.sounds ? { sounds: o.sounds } : {}),
      ...(o.strict ? { strict: true } : {}),
    });
  }

  /** `loud` is what the microphone picks up. */
  async run(ms: number, loud = false, stream = "s1", user = ana): Promise<void> {
    this.others.set(stream, user);
    for (let t = 0; t < ms; t += 20) {
      const f = new Int16Array(FRAME_SAMPLES);
      for (let i = 0; i < f.length; i++) f[i] = loud ? 6000 * Math.sin((2 * Math.PI * 200 * (this.ts + i)) / CALL_RATE) : this.background ? this.background(this.ts + i) : (i % 7) - 3;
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
  if (call.leadMs) yield { samples: new Float32Array(call.leadMs * 24).fill(0.001), sampleRate: 24000 };
  yield { samples: call.mute > 0 && text === "Hello there." ? samples.map((v) => v / 100) : samples, sampleRate: 24000 };
  if (text === "Hello there.") call.mute--;
}

/** Repeatable noise between -1 and 1. */
function random(): () => number {
  let x = 1;
  return () => (x = (x * 48271) % 2147483647) / 1073741823.5 - 1;
}

/** A room at about -42 dB. The noise suppression of the phone lets it drop to nothing for 40 ms every 600 ms. */
function room(): (i: number) => number {
  const r = random();
  return (i) => ((i / FRAME_SAMPLES) % 30 < 2 ? 3 : 450) * r();
}

/** A sound that every loudness detector takes for a voice, for example a television next to the phone. */
const television = (i: number) => 6000 * (0.6 + 0.4 * Math.sin((2 * Math.PI * 4 * i) / CALL_RATE)) * Math.sin((2 * Math.PI * 180 * i) / CALL_RATE);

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

  it.each([2200, 3500, 5000])("is interrupted when speech to text takes %i ms", async (sttMs) => {
    const c = new Call();
    await c.begin();
    await c.run(1500);
    const long = "This is a very long answer that goes on and on. ".repeat(6).trim();
    c.answer = async function* () { yield long; };
    await c.say("Tell me everything.");
    await c.run(2500);
    c.sttMs = sttMs;
    c.answer = async function* () { yield "Yes, on Sunday."; };
    await c.say("Stop, are you open on Sunday?", 2000);
    const before = c.playedFrames;
    await c.run(sttMs);
    expect(c.playedFrames - before).toBeLessThan(5);
    await c.run(2500);
    expect(c.lines.slice(-3)).toEqual([expect.stringMatching(/^assistant: This is .* --$/), "user: Stop, are you open on Sunday?", "assistant: Yes, on Sunday."]);
  });
  it("is interrupted by a caller who pauses while speech to text is slow", async () => {
    const c = new Call();
    await c.begin();
    await c.run(1500);
    const long = "This is a very long answer that goes on and on. ".repeat(6).trim();
    c.answer = async function* () { yield long; };
    await c.say("Tell me everything.");
    await c.run(2500);
    c.sttMs = 4800;
    c.answer = async function* () { yield "It is forty nine euros."; };
    await c.say("Wait, stop please.", 1300);
    const before = c.playedFrames;
    await c.run(500);
    // Only what is new is sent: the first piece is still on its way.
    await c.say("What is the price?", 2000);
    await c.run(4800);
    expect(c.playedFrames - before).toBeLessThan(5);
    await c.run(2500);
    expect(c.lines.slice(-3)).toEqual([expect.stringMatching(/^assistant: This is .* --$/), "user: Wait, stop please. What is the price?", "assistant: It is forty nine euros."]);
  });
  it("does not wait forever for speech to text while there is a sound", async () => {
    const c = new Call();
    await c.begin();
    await c.run(1500);
    c.answer = async function* () { yield "This is a very long answer that goes on and on. ".repeat(6).trim(); };
    await c.say("Tell me everything.");
    await c.run(2500);
    c.sttMs = 9_900;
    c.heardNow = "";
    await c.run(3_000, true);
    const before = c.playedFrames;
    await c.run(4_500, true);
    expect(c.playedFrames).toBe(before);
    await c.run(2_000, true);
    expect(c.playedFrames).toBeGreaterThan(before + 40);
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

describe("the time of a call is over", () => {
  it("lets the agent finish, then says goodbye and hangs up", async () => {
    const c = new Call();
    await c.begin();
    await c.run(1500);
    await c.say("Can you help me?");
    await c.run(1200);
    c.session.wrapUp();
    c.answer = async function* () { yield "Our time is over, goodbye."; };
    expect(c.hungUp).toBe(false);
    await c.run(6000);
    expect(c.lines.slice(-2)).toEqual(["assistant: Sure, I can do that.", "assistant: Our time is over, goodbye."]);
    expect(c.hungUp).toBe(true);
  });

  it("does not talk over the caller", async () => {
    const c = new Call();
    await c.begin();
    await c.run(1500);
    await c.say("Can you", 400);
    c.session.wrapUp();
    await c.say("Can you help me?", 1500);
    expect(c.thinks).toEqual([]);
    await c.run(8000);
    expect(c.hungUp).toBe(true);
  });

  it("hangs up without a word when nobody ever spoke", async () => {
    const c = new Call();
    await c.session.open();
    c.session.wrapUp();
    await c.run(100);
    expect(c.hungUp).toBe(true);
    expect(c.thinks).toEqual([]);
  });

  it("notes what was said without the waiting phrase", async () => {
    const c = new Call({ filler: { thinking: "One moment.", afterMs: 300 } });
    await c.begin();
    await c.run(1500);
    c.answer = async function* () { await new Promise((r) => setTimeout(r, 2000)); yield "Yes."; };
    await c.say("Is it open?");
    await c.run(6000);
    const last = c.session.transcript.at(-1)!;
    expect([last.text, last.answer]).toEqual(["One moment. Yes.", "Yes."]);
    expect(c.session.transcript[0]).not.toHaveProperty("answer");
  });
});

describe("voice session in a noisy room", () => {
  it("greets and answers although the room is never quiet", async () => {
    const c = new Call();
    c.background = room();
    await c.begin();
    await c.run(2000);
    expect(c.lines).toEqual(["assistant: Hello there."]);
    await c.say("Book a table.");
    await c.run(3500);
    expect(c.lines).toEqual(["assistant: Hello there.", "user: Book a table.", "assistant: Sure, I can do that."]);
    c.session.stop();
  });

  it("does not wait for a sound that never ends", async () => {
    const c = new Call();
    c.background = television;
    await c.begin();
    await c.run(2000);
    expect(c.lines).toEqual(["assistant: Hello there."]);
    c.heardNow = "The weather for tomorrow is sunny";
    await c.run(35_000);
    expect(c.lines).toContain("assistant: Sure, I can do that.");
    c.session.stop();
  });

  it("asks less and less often whether a constant noise contains words", async () => {
    const c = new Call();
    c.background = television;
    await c.begin();
    await c.run(60_000);
    expect(c.thinks.length).toBeLessThanOrEqual(3);
    expect(c.asked).toBeLessThanOrEqual(6);
    c.session.stop();
  });

  it("finishes the greeting when the caller says hello at the same time", async () => {
    const c = new Call();
    await c.session.open();
    await c.run(200);
    c.session.start(ana);
    await c.say("Hello?", 500);
    await c.run(2500);
    expect(c.lines.filter((l) => l.startsWith("assistant"))).toEqual(["assistant: Hello there."]);
    expect(c.thinks).toHaveLength(0);
    c.session.stop();
  });

  it("answers after the greeting what the caller asked during it", async () => {
    const c = new Call();
    await c.session.open();
    await c.run(200);
    c.session.start(ana);
    await c.say("I need a table for two.", 500);
    await c.run(4000);
    expect(c.lines.at(-1)).toBe("assistant: Sure, I can do that.");
    expect(c.lines).toContain("assistant: Hello there.");
    c.session.stop();
  });

  it("lets a caller who goes on talking finish before it answers", async () => {
    const c = new Call();
    await c.begin();
    await c.run(1500);
    await c.say("I need a table.");
    await c.run(700);
    await c.say("For two people.", 1700);
    expect(c.spoken.filter((s) => s.startsWith("Sure")).length).toBeLessThanOrEqual(1);
    await c.run(3500);
    expect(c.lines.filter((l) => l === "assistant: Sure, I can do that.")).toHaveLength(1);
    c.session.stop();
  });
});

describe("voice session with a slow answer", () => {
  const heard = (c: Call) => c.session.transcript.filter((t) => t.role === "assistant").map((t) => t.text);
  const later = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

  it("says the filler once, and then the answer", async () => {
    const c = new Call({ filler: "One moment, please." });
    c.answer = async function* () { await later(5000); yield "Here it is, all done."; };
    await c.begin();
    await c.run(1500);
    await c.say("Find me a table.");
    await c.run(10_000);
    expect(heard(c)).toEqual(["Hello there.", "One moment, please. Here it is, all done."]);
    c.session.stop();
  });

  it("does not say the filler when it checks in on a silent caller", async () => {
    const c = new Call({ filler: "One moment, please." });
    c.answer = async function* (r) { await later(2000); await r.onTool?.(); yield "Are you still there?"; };
    await c.begin();
    await c.run(50_000);
    expect(c.thinks).toHaveLength(3);
    expect(heard(c).join()).toContain("Are you still there?");
    expect(heard(c).join()).not.toContain("One moment");
    c.session.stop();
  });

  it("gives a silent caller the time that is set, and hangs up only after it", async () => {
    const c = new Call({ silence: { checkInAfterMs: [15_000, 40_000], hangUpAfterMs: 60_000, instructions: "Carry on with your idea." } });
    c.answer = async function* () { yield "Here is one more idea."; };
    await c.begin();
    await c.run(14_000);
    expect(c.thinks).toHaveLength(0);
    await c.run(8_000);
    expect(c.thinks).toHaveLength(1);
    expect(c.thinks[0]!.messages.at(-1)!.content).toBe("[The caller has been silent for a while. Carry on with your idea.]");
    await c.run(30_000);
    expect(c.thinks).toHaveLength(1);
    await c.run(15_000);
    expect(c.thinks).toHaveLength(2);
    await c.run(50_000);
    expect(c.thinks).toHaveLength(2);
    expect(c.hungUp).toBe(false);
    await c.run(20_000);
    expect(c.thinks).toHaveLength(3);
    expect(c.hungUp).toBe(true);
    c.session.stop();
  });

  it("stays in a silent call for good when it is told to", async () => {
    const c = new Call({ silence: { checkInAfterMs: [], hangUpAfterMs: false } });
    await c.begin();
    await c.run(300_000);
    expect(c.thinks).toHaveLength(0);
    expect(c.hungUp).toBe(false);
    c.session.stop();
  });

  it("does not say the filler before a quick answer", async () => {
    const c = new Call({ filler: "One moment, please." });
    await c.begin();
    await c.run(1500);
    await c.say("Find me a table.");
    await c.run(5000);
    expect(heard(c).join()).not.toContain("One moment");
    c.session.stop();
  });

  it("speaks what was written before a tool while the tool runs", async () => {
    const c = new Call({ filler: "One moment, please." });
    c.answer = async function* (r) { yield "Let me check that."; await r.onTool?.(); await later(4000); yield "It is free for you."; };
    await c.begin();
    await c.run(1500);
    await c.say("Is it free?");
    await c.run(3000);
    await c.run(6000);
    expect(heard(c)).toEqual(["Hello there.", "Let me check that. It is free for you."]);
    c.session.stop();
  });

  it("does not say the same filler twice in a row, and makes each of them once", async () => {
    const c = new Call({ filler: ["Okay.", "Let me see."] });
    c.answer = async function* () { await later(3000); yield "Here it is, all done."; };
    await c.begin();
    await c.run(1500);
    for (let i = 0; i < 3; i++) {
      await c.say("Find me a table.");
      await c.run(9000);
    }
    const [a, b, d] = heard(c).slice(1);
    expect([a, b].sort()).toEqual(["Let me see. Here it is, all done.", "Okay. Here it is, all done."]);
    expect(d).toBe(a);
    expect(c.spoken.filter((t) => t === "Okay.")).toHaveLength(1);
    c.session.stop();
  });

  it("separates thinking from looking something up", async () => {
    const c = new Call({ filler: { thinking: "Hmm.", tool: ["Let me check that.", "I am looking it up."], afterMs: 1500 } });
    c.answer = async function* () { await later(1000); yield "Here it is, all done."; };
    await c.begin();
    await c.run(1500);
    await c.say("Find me a table.");
    await c.run(6000);
    expect(heard(c).at(-1)).toBe("Here it is, all done.");
    c.answer = async function* () { await later(3000); yield "Here it is, all done."; };
    await c.say("Find me a table.");
    await c.run(9000);
    expect(heard(c).at(-1)).toBe("Hmm. Here it is, all done.");
    // Two tools in one answer: only the first one is announced.
    c.answer = async function* (r) { await later(2500); await r.onTool?.(); await later(2500); await r.onTool?.(); await later(2500); yield "It is free for you."; };
    await c.say("Is it free?");
    await c.run(14_000);
    expect(heard(c).at(-1)).toMatch(/^Hmm\. (Let me check that|I am looking it up)\. It is free for you\.$/);
    c.session.stop();
  });

  it("keeps fillers in the transcript, but not in what the model remembers", async () => {
    const c = new Call({ filler: "One moment, please." });
    c.answer = async function* () { await later(3000); yield "Here it is, all done."; };
    await c.begin();
    await c.run(1500);
    await c.say("Find me a table.");
    await c.run(9000);
    // Cut in while only the filler was heard.
    await c.say("And a second one.");
    await c.run(2600);
    await c.say("No, wait, stop that.");
    await c.run(9000);
    expect(heard(c).filter((t) => t.startsWith("One moment")).length).toBeGreaterThanOrEqual(3);
    const told = c.thinks.at(-1)!.messages;
    expect(told.map((m) => m.content).join("|")).not.toContain("One moment");
    expect(told.filter((m) => m.role === "assistant").map((m) => m.content)).toEqual(["Hello there.", "Here it is, all done."]);
    expect(told.every((m) => m.content)).toBe(true);
    expect(c.timings.map((t) => t.answerMs === null)).toEqual([false, true, false]);
    c.session.stop();
  });

  it.each([0, 2200, 5000])("is interrupted during a filler when speech to text takes %i ms", async (sttMs) => {
    const filler = "One moment please, I am looking that up for you in our calendar right now.";
    const c = new Call({ filler: { tool: filler } });
    await c.begin();
    await c.run(1500);
    c.answer = async function* (r) {
      await r.onTool?.();
      await new Promise((done) => setTimeout(done, 20_000));
      yield "You are booked for Friday.";
    };
    await c.say("Book Friday for me.");
    await c.run(1500);
    c.sttMs = sttMs;
    c.answer = async function* () { yield "Okay, Monday then."; };
    await c.say("No, make it Monday.", 1000);
    const before = c.playedFrames;
    await c.run(sttMs);
    expect(c.playedFrames - before).toBeLessThan(5);
    await c.run(3000);
    expect(c.lines.slice(-3)).toEqual([expect.stringMatching(/^assistant: One moment .* --$/), "user: No, make it Monday.", "assistant: Okay, Monday then."]);
    expect(c.thinks.at(-1)!.messages.some((x) => x.content.includes("One moment"))).toBe(false);
    c.session.stop();
  });
  it("goes on with the filler and the answer after a noise", async () => {
    const filler = "One moment please, I am looking that up for you in our calendar right now.";
    const c = new Call({ filler: { tool: filler } });
    await c.begin();
    await c.run(1500);
    c.answer = async function* (r) {
      await r.onTool?.();
      await new Promise((done) => setTimeout(done, 5_000));
      yield "You are booked for Friday.";
    };
    await c.say("Book Friday for me.");
    await c.run(1500);
    c.sttMs = 2200;
    c.heardNow = "";
    await c.run(1000, true);
    await c.run(12_000);
    expect(c.lines.at(-1)).toBe(`assistant: ${filler} You are booked for Friday.`);
    c.session.stop();
  });
  it("tells a filler from the answer in the timing", async () => {
    const c = new Call({ filler: "One moment, please." });
    c.answer = async function* () { await later(4000); yield "Here it is, all done."; };
    await c.begin();
    await c.run(1500);
    await c.say("Find me a table.");
    await c.run(9000);
    expect(c.timings).toHaveLength(1);
    const t = c.timings[0]!;
    expect(t.filler).toBe(true);
    expect(t.totalMs).toBeLessThan(2500);
    expect(t.answerMs).toBeGreaterThan(4000);
    expect(Math.abs(t.listenMs + t.thinkMs + t.speakMs - t.answerMs!)).toBeLessThanOrEqual(3);
    c.session.stop();
  });

  it("does not make the greeting again for the next call", async () => {
    const sounds = new SoundCache();
    const first = new Call({ sounds });
    await first.begin();
    await first.run(2000);
    first.session.stop();
    const second = new Call({ sounds });
    await second.begin();
    await second.run(2000);
    expect(first.spoken).toContain("Hello there.");
    expect(second.spoken).toEqual([]);
    expect(heard(second)).toEqual(["Hello there."]);
    second.session.stop();
  });

  it("reports where the time went", async () => {
    const c = new Call();
    c.answer = async function* () { await later(1000); yield "Here it is, all done."; };
    await c.begin();
    await c.run(1500);
    await c.say("Find me a table.");
    await c.run(5000);
    expect(c.timings).toHaveLength(1);
    const t = c.timings[0]!;
    expect(t.totalMs).toBeGreaterThan(1000);
    expect(t).toMatchObject({ filler: false, answerMs: t.totalMs });
    expect(Math.abs(t.listenMs + t.thinkMs + t.speakMs - t.totalMs)).toBeLessThanOrEqual(3);
    c.session.stop();
  });

  it("ignores what speech recognition invents for noise", async () => {
    const c = new Call();
    await c.begin();
    await c.run(1500);
    await c.say("Thanks for watching!");
    await c.run(3000);
    expect(c.thinks).toHaveLength(0);
    c.session.stop();
  });
});

describe("voice session with a voice that returns silence", () => {
  it("asks for the sound again, and keeps only what can be heard", async () => {
    const sounds = new SoundCache();
    const c = new Call({ sounds });
    c.mute = 2;
    await c.begin();
    await c.run(2000);
    expect(c.spoken.filter((t) => t === "Hello there.")).toHaveLength(3);
    expect(c.lines).toEqual(["assistant: Hello there."]);
    expect(c.playedFrames).toBeGreaterThan(30);
    expect(c.errors).toEqual([]);
    c.session.stop();
    const next = new Call({ sounds });
    await next.begin();
    await next.run(2000);
    expect(next.spoken).toEqual([]);
    expect(next.playedFrames).toBeGreaterThan(30);
    next.session.stop();
  });

  it("reports a sentence that stays silent, says the rest, and does not keep the silence", async () => {
    const sounds = new SoundCache();
    const c = new Call({ sounds });
    c.mute = 3;
    await c.begin();
    await c.run(2000);
    expect(c.errors.map((e) => e.code)).toEqual(["tts_failed"]);
    await c.say("Book a table.");
    await c.run(3000);
    expect(c.lines.at(-1)).toBe("assistant: Sure, I can do that.");
    c.session.stop();
    const next = new Call({ sounds });
    await next.begin();
    await next.run(500);
    expect(next.playedFrames).toBeGreaterThan(0);
    next.session.stop();
  });

  it("makes the greeting while the call connects, and plays it at once", async () => {
    const c = new Call();
    await c.session.open(ana);
    await c.run(400);
    expect(c.spoken).toContain("Hello there.");
    expect(c.playedFrames).toBe(0);
    c.session.start(ana);
    await c.run(40);
    expect(c.playedFrames).toBeGreaterThan(0);
    await c.run(1500);
    expect(c.lines).toEqual(["assistant: Hello there."]);
    expect(c.spoken.filter((t) => t === "Hello there.")).toHaveLength(1);
    c.session.stop();
  });

  it("makes the fixed sentences before the first call", async () => {
    const sounds = new SoundCache();
    const warm = new Call({ sounds });
    await warm.session.warm();
    expect(warm.spoken).toContain("Hello there.");
    expect(warm.lines).toEqual([]);
    const c = new Call({ sounds });
    await c.begin();
    await c.run(500);
    expect(c.playedFrames).toBeGreaterThan(0);
    expect(c.spoken).toEqual([]);
    c.session.stop();
  });

  it("answers a finished sentence sooner than one that may go on", async () => {
    const after = async (text: string) => {
      const c = new Call();
      await c.begin();
      await c.run(1500);
      await c.say(text);
      let ms = 0;
      while (!c.thinks.length && ms < 3000) {
        await c.run(20);
        ms += 20;
      }
      c.session.stop();
      return ms;
    };
    const finished = await after("Book a table.");
    expect(finished).toBeLessThan(await after("book a table"));
    // More digits may follow.
    expect(finished).toBeLessThan(await after("My number is 98 76."));
  });

  it("is stopped less easily where noise stopped it before", async () => {
    const pauses = async (noises: number) => {
      const c = new Call();
      c.answer = async function* () { yield "This is a rather long sentence that takes some seconds to say, and then it goes on for quite a while longer."; };
      await c.begin();
      await c.run(1500);
      await c.say("Tell me.");
      await c.run(1500);
      c.heardNow = "";
      let held = 0;
      for (let i = 0; i < noises; i++) {
        const before = c.playedFrames;
        await c.run(500, true);
        await c.run(500);
        if (c.playedFrames - before < 45) held++;
      }
      c.session.stop();
      return held;
    };
    expect(await pauses(1)).toBe(1);
    expect(await pauses(4)).toBe(1);
  });

  it("leaves out the silence before the first word", async () => {
    const played = async (leadMs: number) => {
      const c = new Call();
      c.leadMs = leadMs;
      await c.begin();
      await c.run(3000);
      c.session.stop();
      return c.playedFrames;
    };
    expect((await played(800)) - (await played(0))).toBeLessThanOrEqual(3);
  });
});

describe("invented transcripts", () => {
  it("are told from speech", () => {
    for (const t of ["Thank you for watching.", "[Music]", "(coughs)", "Subtitles by the Amara.org community", "♪ ♪", "..."]) expect(isInvented(t), t).toBe(true);
    for (const t of ["Thank you.", "Hello?", "हाँ", "I watch (a lot of) films", "42", "", "How do I subscribe?"]) expect(isInvented(t), t).toBe(false);
  });
});

describe("strict about noise", () => {
  it("tells text that does not fit the sound", () => {
    expect(isMadeUp("I want to book a table for two people tomorrow evening at seven", 1)).toBe(true);
    expect(isMadeUp("I want to book a table for two people tomorrow evening at seven", 4)).toBe(false);
    expect(isMadeUp("a b c ".repeat(8), 30)).toBe(true);
    expect(isMadeUp("no no no no", 2)).toBe(false);
    expect(isMadeUp("", 0)).toBe(false);
  });

  it("wants more certainty for what recognizers write when nobody speaks", () => {
    expect(isUnsure("Thank you.", -0.6)).toBe(true);
    expect(isUnsure("Thank you.", -0.3)).toBe(false);
    expect(isUnsure("Book a table.", -0.6)).toBe(false);
    expect(isUnsure("Book a table.", -0.9)).toBe(true);
  });

  it("hears a voice, but not a knock or a loud hiss", () => {
    const listen = (sound: (i: number) => number, ms = 1000) => {
      const hear = strictDetector();
      const quiet = (i: number) => (i % 7) - 3;
      let voiced = 0;
      for (let f = 0; f < 50 + ms / 20; f++) {
        const frame = Int16Array.from({ length: FRAME_SAMPLES }, (_, i) => (f < 50 ? quiet : sound)((f - 50) * FRAME_SAMPLES + i));
        if (hear(frame)) voiced++;
      }
      return voiced * 20;
    };
    expect(listen((i) => 6000 * Math.sin((2 * Math.PI * 200 * i) / CALL_RATE))).toBeGreaterThan(800);
    const r = random();
    expect(listen(() => 6000 * r())).toBe(0);
    const k = random();
    expect(listen((i) => 20000 * Math.exp(-i / (CALL_RATE * 0.02)) * k())).toBe(0);
  });

  it("drops made-up text in a call and tells the recognizer", async () => {
    const madeUp = "please call me back and please call me back and please call me back and please call me back";
    for (const strict of [true, false]) {
      const c = new Call({ strict });
      await c.begin();
      await c.run(1500);
      await c.say(madeUp);
      await c.run(3000);
      expect(c.strict).toBe(strict ? true : undefined);
      expect(c.thinks).toHaveLength(strict ? 0 : 1);
      await c.say("Book a table for two.", 1500);
      await c.run(3000);
      expect(c.thinks).toHaveLength(strict ? 1 : 2);
      c.session.stop();
    }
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
