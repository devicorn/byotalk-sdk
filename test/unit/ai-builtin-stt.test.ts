import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { encodeWav } from "../../src/ai/audio.js";
import { resolveSTTs } from "../../src/ai/fallback.js";
import { statusOf } from "../../src/ai/flow.js";
import { byotalkSTT } from "../../src/ai/speech.js";
import { ChatServer } from "../../src/server/index.js";

const pcm = new Int16Array(16_000);
const wav = encodeWav(pcm, 16_000);
const request = (language?: string) => ({ wav, pcm, sampleRate: 16_000, language, signal: new AbortController().signal });
const seen: { url?: string; type?: string; auth?: string; bytes: number }[] = [];
let http: Server;
let server: ChatServer;
let answer: { status: number; body: unknown };

beforeAll(async () => {
  http = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      seen.push({ url: req.url, type: req.headers["content-type"], auth: req.headers.authorization, bytes: Buffer.concat(chunks).length });
      res.writeHead(answer.status, { "content-type": "application/json" }).end(JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  server = new ChatServer({ secretKey: "sk_test_unit", baseUrl: `http://127.0.0.1:${(http.address() as AddressInfo).port}` });
});
afterAll(() => new Promise((r) => http.close(r)));
beforeEach(() => {
  seen.length = 0;
  answer = { status: 200, body: { object: "transcription", text: " hello ", language: "en", durationMs: 1000 } };
});
const refuse = (status: number, code: string, message: string) => (answer = { status, body: { error: { code, message } } });

describe("byotalkSTT", () => {
  it("sends the WAV to the ByoTalk server with its secret key", async () => {
    expect(await byotalkSTT(server, { language: "en" }).transcribe(request())).toBe("hello");
    expect(seen).toEqual([{ url: "/v1/ai/transcriptions?language=en", type: "audio/wav", auth: "Bearer sk_test_unit", bytes: wav.length }]);
  });

  it("prefers the language of the settings", async () => {
    await byotalkSTT(server, { language: "en" }).transcribe(request("hi-IN"));
    expect(seen[0]!.url).toBe("/v1/ai/transcriptions?language=hi-IN");
  });

  it("says what is wrong, and keeps the status", async () => {
    const stt = byotalkSTT(server, { language: "xx" });
    refuse(422, "language_not_supported", "Not supported");
    const e = await stt.transcribe(request()).catch((err: unknown) => err);
    expect(e).toMatchObject({ code: "stt_failed", message: "ByoTalk speech-to-text answered 422 language_not_supported: Not supported" });
    expect(statusOf(e)).toBe(422);
    refuse(404, "not_found", "Not found");
    await expect(stt.transcribe(request())).rejects.toThrow(/no built-in speech-to-text/);
  });

  it("leaves the turn to the next provider of a list when it is busy", async () => {
    refuse(503, "speech_unavailable", "Busy");
    const stt = resolveSTTs([byotalkSTT(server, { language: "en" }), async () => "from the backup"], () => {});
    expect(await stt.transcribe(request())).toBe("from the backup");
  });

  it("stops when the turn is over", async () => {
    await expect(byotalkSTT(server, { language: "en" }).transcribe({ ...request(), signal: AbortSignal.abort() })).rejects.toThrow();
    expect(seen).toEqual([]);
  });

  it("refuses a wrong setup at the start", () => {
    expect(() => byotalkSTT(server, {} as never)).toThrow(/language/);
    expect(() => byotalkSTT({} as never, { language: "en" })).toThrow(/ChatServer/);
  });
});
