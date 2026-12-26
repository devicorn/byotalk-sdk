import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { AudioDecoder, dbfs, encodeWav, Framer, Leveller, Resampler, rms, toFloat, toInt16 } from "../../src/ai/audio.js";
import { loadOpus } from "../../src/ai/opus.js";
import { resolveSTT, resolveTTS, speech, transcription } from "../../src/ai/speech.js";
import type { TTS } from "../../src/ai/types.js";

const tone = (hz: number, rate: number, seconds: number, amp = 0.5) => Float32Array.from({ length: Math.round(rate * seconds) }, (_, i) => amp * Math.sin((2 * Math.PI * hz * i) / rate));
/** Frequency from the time between the first and the last upward zero crossing. */
const pitch = (x: Float32Array, rate: number) => {
  const at: number[] = [];
  for (let i = 1; i < x.length; i++) if (x[i - 1]! < 0 && x[i]! >= 0) at.push(i);
  return ((at.length - 1) * rate) / (at.at(-1)! - at[0]!);
};
const concat = (parts: Float32Array[]) => {
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
const signal = new AbortController().signal;
async function speak(tts: TTS, req = {}) {
  const parts: Float32Array[] = [];
  let sampleRate = 0;
  for await (const a of resolveTTS(tts).speak({ text: "hi", signal, ...req })) {
    parts.push(a.samples);
    sampleRate = a.sampleRate;
  }
  return { samples: concat(parts), sampleRate };
}

describe("decoding", () => {
  it("reads a WAV file cut at any point, with extra chunks and unknown length", () => {
    const wav = encodeWav(toInt16(tone(440, 22_050, 0.2)), 22_050);
    const list = new Uint8Array([...Buffer.from("LIST"), 3, 0, 0, 0, 1, 2, 3, 0]);
    const file = new Uint8Array([...wav.slice(0, 36), ...list, ...wav.slice(36)]);
    new DataView(file.buffer).setUint32(36 + 12 + 4, 0xffffffff, true);
    for (const step of [1, 7, 5000]) {
      const d = new AudioDecoder(24_000);
      const parts: Float32Array[] = [];
      for (let i = 0; i < file.length; i += step) parts.push(d.push(file.slice(i, i + step)));
      expect(d.sampleRate).toBe(22_050);
      expect(concat(parts).length).toBe(4410);
      expect(pitch(concat(parts), 22_050)).toBeCloseTo(440, -1);
    }
  });
  it("reads float, 24-bit and stereo", () => {
    const make = (tag: number, bits: number, channels: number, write: (v: DataView, at: number, x: number) => void) => {
      const n = 100;
      const b = new Uint8Array(44 + (n * channels * bits) / 8);
      b.set(encodeWav(new Int16Array(0), 48_000));
      const v = new DataView(b.buffer);
      v.setUint16(20, tag, true);
      v.setUint16(22, channels, true);
      v.setUint16(34, bits, true);
      v.setUint32(40, b.length - 44, true);
      for (let i = 0; i < n * channels; i++) write(v, 44 + (i * bits) / 8, i % channels ? 0 : -0.5);
      return new AudioDecoder(1).push(b);
    };
    expect(make(3, 32, 1, (v, at, x) => v.setFloat32(at, x, true))[50]).toBeCloseTo(-0.5);
    expect(make(1, 24, 1, (v, at, x) => (v.setInt16(at + 1, (x * 8388608) >> 8, true)))[50]).toBeCloseTo(-0.5);
    expect(make(1, 16, 2, (v, at, x) => v.setInt16(at, x * 32768, true))[50]).toBeCloseTo(-0.25);
  });
  it("names formats it cannot stream", () => {
    for (const [head, name] of [["ID3\x04", "MP3"], ["OggS", "Ogg"], ['{"error":', "text"]] as const)
      expect(() => new AudioDecoder(24_000).push(Uint8Array.from(Buffer.from(head.padEnd(20))))).toThrow(name);
  });
});

describe("resampling", () => {
  it.each([[24_000, 48_000], [22_050, 48_000], [44_100, 48_000], [8_000, 48_000], [48_000, 16_000]])("keeps pitch, level and length from %i to %i", (from, to) => {
    const x = tone(1000, from, 1);
    const r = new Resampler(from, to);
    const parts: Float32Array[] = [];
    for (let i = 0; i < x.length; i += 333) parts.push(r.push(x.slice(i, i + 333)));
    parts.push(r.flush());
    const y = concat(parts);
    expect(Math.abs(y.length - to)).toBeLessThan(to / 100);
    expect(pitch(y, to)).toBeCloseTo(1000, -1);
    const middle = y.slice(to / 4, (to * 3) / 4);
    expect(dbfs(rms(middle))).toBeCloseTo(dbfs(rms(x)), 1);
    // Compared with the ideal sine: no clicks at the joints.
    const phase = Math.atan2(middle.reduce((s, v, i) => s + v * Math.cos((2 * Math.PI * 1000 * i) / to), 0), middle.reduce((s, v, i) => s + v * Math.sin((2 * Math.PI * 1000 * i) / to), 0));
    expect(Math.max(...middle.map((v, i) => Math.abs(v - 0.5 * Math.sin((2 * Math.PI * 1000 * i) / to + phase))))).toBeLessThan(0.01);
  });
  it("removes what the lower rate cannot carry", () => {
    const y = new Resampler(48_000, 16_000).push(tone(11_000, 48_000, 0.5));
    expect(dbfs(rms(y.slice(200)))).toBeLessThan(-50);
  });
});

describe("loudness", () => {
  it("makes quiet and loud voices equal, without clipping", () => {
    for (const amp of [0.02, 0.1, 0.9]) {
      const l = new Leveller();
      const y = l.process(tone(300, 48_000, 1, amp));
      expect(dbfs(rms(y.slice(24_000)))).toBeCloseTo(-20, 0);
      expect(dbfs(rms(y.slice(0, 4800)))).toBeCloseTo(-20, 0);
      expect(Math.max(...y)).toBeLessThan(1);
    }
  });
  it("does not raise silence", () => {
    const l = new Leveller();
    l.process(tone(300, 48_000, 1, 0.05));
    expect(rms(l.process(new Float32Array(4800)))).toBe(0);
  });
});

it("cuts frames and pads the last", () => {
  const f = new Framer();
  expect(f.push(new Int16Array(1000)).length).toBe(1);
  expect(f.push(new Int16Array(920)).length).toBe(1);
  expect(f.push(new Int16Array(5)).length).toBe(0);
  expect(f.flush()[0]!.length).toBe(960);
  expect(f.flush()).toEqual([]);
});

it("encodes and decodes Opus", async () => {
  const o = await loadOpus();
  const e = o.encoder();
  const d = o.decoder();
  const x = toInt16(tone(440, 48_000, 1));
  const parts: Float32Array[] = [];
  let bytes = 0;
  for (const f of new Framer().push(x)) {
    const p = e.encode(f);
    bytes += p.length;
    parts.push(toFloat(d.decode(p)));
  }
  expect(bytes).toBeLessThan(6000); // about 32 kbit/s
  expect(pitch(concat(parts).subarray(9600, 38_400), 48_000)).toBeCloseTo(440, -1); // the codec needs a moment to settle
  e.close();
  d.close();
});

describe("providers", () => {
  // Node ends the process when a form upload starts with a cancelled signal. Vitest fails on that error too.
  it("cancels speech to text without an error that nobody can catch", async () => {
    const stt = resolveSTT({ baseUrl: "http://127.0.0.1:9", model: "whisper" });
    const wav = encodeWav(new Int16Array(16_000), 16_000);
    const ask = (signal: AbortSignal) => stt.transcribe({ wav, pcm: new Int16Array(0), sampleRate: 16_000, signal });
    const wait = () => new Promise((r) => setImmediate(r));
    await expect(ask(AbortSignal.abort())).rejects.toThrow();
    for (let steps = 0; steps < 12; steps++) {
      const ac = new AbortController();
      const text = expect(ask(ac.signal)).rejects.toThrow();
      for (let i = 0; i < steps; i++) await Promise.resolve();
      ac.abort();
      await text;
    }
    for (let i = 0; i < 20; i++) await wait();
  });

  const wav = encodeWav(toInt16(tone(440, 24_000, 0.1)), 24_000);
  it("accepts every kind of audio from a function", async () => {
    const stream = () => new Response(wav.slice()).body!;
    for (const audio of [() => wav, () => wav.slice().buffer, () => new Response(wav.slice()), stream, async function* () { yield wav.slice(0, 50); yield wav.slice(50); }] as TTS[])
      expect((await speak(audio)).samples.length).toBe(2400);
    expect(await speak(() => ({ audio: wav.slice(44), sampleRate: 8000 }))).toMatchObject({ sampleRate: 8000, samples: { length: 2400 } });
    await expect(speak(() => new Response("quota", { status: 429 }))).rejects.toThrow("429: quota");
    await expect(speak((() => 5) as never)).rejects.toThrow(/audio bytes/);
  });
  it("accepts AI SDK models and finds the format", async () => {
    const calls: { outputFormat: string }[] = [];
    const model = {
      specificationVersion: "v4", modelId: "voice-1", provider: "x",
      async doGenerate(o: { outputFormat: string }) {
        calls.push(o);
        if (o.outputFormat === "wav") throw Object.assign(new Error("bad format"), { statusCode: 422 });
        return { audio: Buffer.from(wav.slice(44)).toString("base64") };
      },
    };
    const tts = resolveTTS(model);
    for (let i = 0; i < 2; i++) for await (const a of tts.speak({ text: "x", voice: "v", speed: 1.2, language: "hi-IN", signal })) expect(a.sampleRate).toBe(24_000);
    expect(calls.map((c) => c.outputFormat)).toEqual(["wav", "pcm_24000", "pcm_24000"]);
    expect(calls[2]).toMatchObject({ voice: "v", speed: 1.2, language: "hi" });
    for await (const a of speech(model, { outputFormat: "pcm_44100" }).speak({ text: "x", signal })) expect(a.sampleRate).toBe(44_100);

    const heard: unknown[] = [];
    const t = { specificationVersion: "v4", modelId: "t", doGenerate: async (o: unknown) => (heard.push(o), { text: " hello " }) };
    const stt = transcription(t, { providerOptions: (language) => ({ x: { language } }) });
    expect(await stt.transcribe({ wav, pcm: new Int16Array(0), sampleRate: 16_000, language: "hi-IN", signal })).toBe("hello");
    expect(heard[0]).toMatchObject({ mediaType: "audio/wav", providerOptions: { x: { language: "hi-IN" } } });
  });
  it("asks Whisper models how sure they are, only when strict", async () => {
    let answer: unknown = {};
    let form = "";
    const server = createServer((req, res) => {
      const parts: Buffer[] = [];
      req.on("data", (c: Buffer) => parts.push(c));
      req.on("end", () => {
        form = Buffer.concat(parts).toString("latin1");
        res.end(JSON.stringify(answer));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const ask = (model: string, strict?: boolean) => resolveSTT({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, model })
        .transcribe({ wav, pcm: new Int16Array(0), sampleRate: 16_000, signal, ...(strict ? { strict } : {}) });
      answer = { text: "Please send it.", segments: [{ start: 0, end: 1, avg_logprob: -1.2 }] };
      expect(await ask("whisper-large-v3")).toBe("Please send it.");
      expect(form).toMatch(/name="response_format"\r\n\r\njson\r\n/);
      expect(form).not.toContain('name="temperature"');
      expect(await ask("other", true)).toBe("Please send it.");
      expect(form).toMatch(/name="response_format"\r\n\r\njson\r\n/);
      expect(await ask("whisper-large-v3", true)).toBe("");
      expect(form).toMatch(/name="response_format"\r\n\r\nverbose_json\r\n/);
      // The long, certain part counts more. A server that does not say how sure it is, is believed.
      answer = { text: "Please send it.", segments: [{ start: 0, end: 5, avg_logprob: -0.2 }, { start: 5, end: 5.5, avg_logprob: -1.5 }] };
      expect(await ask("whisper-large-v3", true)).toBe("Please send it.");
      answer = { text: "Please send it." };
      expect(await ask("whisper-large-v3", true)).toBe("Please send it.");
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
  it("speaks to OpenAI-compatible endpoints", async () => {
    const seen: string[] = [];
    const server = createServer((req, res) => {
      const parts: Buffer[] = [];
      req.on("data", (c: Buffer) => parts.push(c));
      req.on("end", () => {
        seen.push(`${req.url} ${Buffer.concat(parts).toString("latin1")}`);
        if (req.url!.endsWith("speech")) res.end(wav);
        else res.end('{"text":"namaste"}');
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const e = { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, model: "m" };
      expect((await speak(e, { voice: "nova" })).samples.length).toBe(2400);
      expect(seen[0]).toBe('/v1/audio/speech {"response_format":"wav","model":"m","input":"hi","voice":"nova"}');
      await expect(speak(e)).rejects.toThrow(/needs a voice/);
      expect(await resolveSTT(e).transcribe({ wav, pcm: new Int16Array(0), sampleRate: 16_000, language: "hi-IN", signal })).toBe("namaste");
      expect(seen[1]).toMatch(/audio\/transcriptions [\s\S]*name="language"\r\n\r\nhi\r\n/);
      await resolveSTT({ ...e, body: { languages: ["hi", "en"], keywords: ["ByoTalk"], temperature: 0 } }).transcribe({ wav, pcm: new Int16Array(0), sampleRate: 16_000, language: "hi-IN", signal });
      expect(seen[2]!.match(/name="languages\[\]"\r\n\r\n(hi|en)\r\n/g)).toHaveLength(2);
      expect(seen[2]).toMatch(/name="keywords\[\]"\r\n\r\nByoTalk\r\n/);
      expect(seen[2]).toMatch(/name="temperature"\r\n\r\n0\r\n/);
      expect(seen[2]).not.toContain('name="language"');
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
