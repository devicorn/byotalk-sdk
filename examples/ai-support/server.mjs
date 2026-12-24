// Example customer backend with an AI agent: serves the page, signs people in and runs the agent.
// Run: node --env-file=.env server.mjs   (see README.md)
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { ChatServer } from "../../dist/server.js";
import { AGENT_ID, createShopAgent } from "./agent.mjs";
import { customer } from "./shop.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const { BYOTALK_SECRET_KEY, BYOTALK_ENV } = process.env;
const API_URL = process.env.BYOTALK_API_URL || "http://localhost:3000";
const RT_URL = process.env.BYOTALK_RT_URL || "ws://localhost:3001";
const PORT = Number(process.env.PORT || 5174);
// Localhost only: the sign-in below lets anyone in who can reach it.
const HOST = process.env.HOST || "127.0.0.1";

const fail = (message) => {
  console.error(message);
  process.exit(1);
};
if (!BYOTALK_SECRET_KEY || !BYOTALK_ENV) fail("Set BYOTALK_SECRET_KEY and BYOTALK_ENV in examples/ai-support/.env (copy .env.example)");
if (BYOTALK_SECRET_KEY.startsWith("sk_live_")) fail("This demo signs in anyone who asks; use a development (sk_test_) key, never a production one.");

const chatServer = new ChatServer({ secretKey: BYOTALK_SECRET_KEY, baseUrl: API_URL });
const { agent, calls } = (() => {
  try {
    return createShopAgent({ server: chatServer, realtimeUrl: RT_URL, env: process.env });
  } catch (err) {
    return fail(err.message);
  }
})();

const sessions = new Map(); // session id → customer id
const transcripts = new Map(); // call id → { userId, lines }
agent.on("call_ended", ({ callId, user, transcript }) => {
  transcripts.set(callId, { userId: user.id, lines: transcript.map(({ role, text, interrupted }) => ({ role, text, interrupted: !!interrupted })) });
  if (transcripts.size > 200) transcripts.delete(transcripts.keys().next().value);
});

// byotalk/calls imports mediasoup-client; real apps get it from their bundler, this demo bundles it once.
const mediasoupClient = (
  await build({ stdin: { contents: 'export { Device } from "mediasoup-client";', resolveDir: here }, bundle: true, format: "esm", write: false, platform: "browser" })
).outputFiles[0].text;
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".map": "application/json" };

async function serveFile(res, root, rel) {
  const path = normalize(join(root, rel));
  if (!path.startsWith(normalize(root + sep))) return res.writeHead(403).end();
  try {
    const body = await readFile(path);
    res.writeHead(200, { "content-type": TYPES[extname(path)] ?? "application/octet-stream" }).end(body);
  } catch {
    res.writeHead(404).end("Not found");
  }
}

const json = (res, status, body, headers = {}) => res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers }).end(JSON.stringify(body));
const signedIn = (req) => sessions.get(/(?:^|;\s*)shop_session=([a-f0-9]{32})/.exec(req.headers.cookie ?? "")?.[1]);

async function api(req, res, path) {
  // DEMO ONLY: signs in as whichever customer is asked for. Use your own login here.
  // The JSON content type keeps other websites from triggering it (their request would need a CORS preflight).
  if (path === "/api/sign-in" && req.method === "POST" && req.headers["content-type"] === "application/json") {
    let body = "";
    for await (const chunk of req) if ((body += chunk).length > 1024) return json(res, 413, { error: "too large" });
    let id;
    try {
      id = String(JSON.parse(body).customer);
    } catch {
      return json(res, 400, { error: "bad JSON" });
    }
    if (!customer(id)) return json(res, 404, { error: "unknown customer" });
    await chatServer.users.upsert({ id, name: customer(id).name });
    const sid = randomBytes(16).toString("hex");
    sessions.set(sid, id);
    return json(res, 200, { ok: true }, { "set-cookie": `shop_session=${sid}; HttpOnly; SameSite=Strict; Path=/` });
  }

  const userId = signedIn(req);
  if (!userId) return json(res, 401, { error: "not signed in" });
  if (path === "/api/session") {
    const token = chatServer.createToken(userId, { expiresIn: "1h" });
    return json(res, 200, { token, userId, agentId: AGENT_ID, calls, env: BYOTALK_ENV, apiUrl: API_URL, rtUrl: RT_URL });
  }
  if (path === "/api/account") return json(res, 200, customer(userId));
  if (path.startsWith("/api/transcripts/")) {
    const t = transcripts.get(path.slice("/api/transcripts/".length));
    return t?.userId === userId ? json(res, 200, t.lines) : json(res, 404, { error: "no transcript" });
  }
  return json(res, 404, { error: "not found" });
}

const web = createServer((req, res) => {
  const { pathname } = new URL(req.url, "http://localhost");
  if (pathname.startsWith("/api/")) {
    return void api(req, res, pathname).catch((err) => {
      console.error("request failed:", err.code ?? err.message, err.requestId ?? "");
      if (!res.headersSent) json(res, 502, { error: "ByoTalk API error" });
    });
  }
  if (pathname === "/sdk/mediasoup-client.js") return void res.writeHead(200, { "content-type": "text/javascript" }).end(mediasoupClient);
  if (pathname.startsWith("/sdk/")) return void serveFile(res, join(here, "../../dist"), pathname.slice(5));
  void serveFile(res, join(here, "public"), pathname === "/" ? "index.html" : pathname.slice(1));
});

await agent.start().catch((err) => fail(`The agent could not start: ${err.message}`));
web.listen(PORT, HOST, () => console.log(`Pedal Shop: http://localhost:${PORT} (${calls ? "chat and calls" : "chat only: set STT_* and TTS_* for calls"})`));

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, async () => {
    web.close();
    web.closeAllConnections();
    await agent.stop(); // finishes running replies and calls first
    process.exit(0);
  });
}
