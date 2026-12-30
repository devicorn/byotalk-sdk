import { describe, expect, it } from "vitest";
import { CALL_RATE, FRAME_SAMPLES, STT_RATE } from "../../src/ai/audio.js";
import { Ear } from "../../src/ai/turns.js";

type Answer = string | null | Promise<string>;

/** One caller. Speech to text answers with the next line; null is a failure. */
function caller(answers: Answer[]) {
  const sent: number[] = [];
  const aborted: boolean[] = [];
  const ends: (string | null)[] = [];
  let loud = false;
  let ts = 0;
  let now = 0;
  const ear = new Ear({
    detector: () => loud,
    transcribe: async (pcm, signal) => {
      const at = sent.push(Math.round((pcm.length / STT_RATE) * 1000)) - 1;
      aborted[at] = false;
      signal.addEventListener("abort", () => (aborted[at] = true));
      const answer = answers[at] ?? "";
      if (answers[at] === null) throw new Error("down");
      return answer;
    },
    pauseMs: () => 600,
    onStart: () => {},
    onVoice: () => {},
    onEnd: (text) => void ends.push(text),
  });
  const run = async (ms: number, talks: boolean) => {
    loud = talks;
    for (let t = 0; t < ms; t += 20) {
      ear.push(new Int16Array(FRAME_SAMPLES), ts, (now += 20));
      ts += (FRAME_SAMPLES * 48_000) / CALL_RATE;
      await new Promise((r) => setImmediate(r));
    }
  };
  return { ear, sent, aborted, ends, talk: (ms: number) => run(ms, true), pause: (ms: number) => run(ms, false) };
}

describe("ear", () => {
  it("sends only what is new after a pause", async () => {
    const c = caller(["I sell shoes", "to children."]);
    await c.talk(2000);
    await c.pause(300);
    await c.talk(1500);
    await c.pause(700);
    expect(c.ends).toEqual(["I sell shoes to children."]);
    expect(c.sent).toHaveLength(2);
    expect(c.sent[1]).toBeLessThan(2000);
    expect(c.sent[0]! + c.sent[1]!).toBeLessThan(4200);
  });

  it("keeps a request that is still running when talking goes on", async () => {
    let done = (_: string) => {};
    const c = caller([new Promise<string>((r) => (done = r)), "to children."]);
    await c.talk(2000);
    await c.pause(300);
    await c.talk(1500);
    expect(c.ear.heard).toBe(false);
    done("I sell shoes");
    await c.pause(700);
    expect(c.aborted[0]).toBe(false);
    expect(c.ends).toEqual(["I sell shoes to children."]);
  });

  it("asks again for a kept piece that failed", async () => {
    let fail = (_: Error) => {};
    const c = caller([new Promise<string>((_, r) => (fail = r)), "to children.", "I sell shoes"]);
    await c.talk(2000);
    await c.pause(300);
    await c.talk(1500);
    fail(new Error("down"));
    await c.pause(700);
    expect(c.ends).toEqual(["I sell shoes to children."]);
    // The second request for it carries the same sound.
    expect(c.sent.filter((ms) => ms === c.sent[0])).toHaveLength(2);
  });

  it("sends a short piece again together with what follows", async () => {
    const c = caller(["I", "I sell shoes."]);
    await c.talk(400);
    await c.pause(300);
    await c.talk(1500);
    await c.pause(700);
    expect(c.aborted[0]).toBe(true);
    expect(c.ends).toEqual(["I sell shoes."]);
    expect(c.sent[1]).toBeGreaterThan(2000);
  });

  it("asks nothing more for a click after a sentence", async () => {
    const c = caller(["I sell shoes."]);
    await c.talk(2000);
    await c.pause(300);
    await c.talk(60);
    await c.pause(700);
    expect(c.ends).toEqual(["I sell shoes."]);
    expect(c.sent).toHaveLength(1);
  });

  it("forgets a kept piece without words", async () => {
    let done = (_: string) => {};
    const c = caller([new Promise<string>((r) => (done = r)), ""]);
    await c.talk(2000);
    await c.pause(300);
    await c.talk(500);
    done("");
    await c.pause(700);
    expect(c.ends).toEqual([""]);
  });

  it("starts the next turn without the text of the last one", async () => {
    const c = caller(["I sell shoes", "to children.", "And socks."]);
    await c.talk(2000);
    await c.pause(300);
    await c.talk(1500);
    await c.pause(1500);
    await c.talk(1200);
    await c.pause(700);
    expect(c.ends).toEqual(["I sell shoes to children.", "And socks."]);
  });

  it("stops kept requests when the call ends", async () => {
    const c = caller([new Promise<string>(() => {})]);
    await c.talk(2000);
    await c.pause(300);
    await c.talk(500);
    c.ear.close();
    expect(c.aborted[0]).toBe(true);
  });
});
