// Server SDK (`byotalk/server`): local token signing, REST client, webhook verification. Node 22+ only.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { CallInfo } from "../calls/types.js";
import type { ServerMessage } from "../core/conversation.js";
import { path } from "../core/util.js";

const REQUEST_MS = 30_000;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function parseJson(text: string): any {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return undefined; // the page of a proxy, for example
  }
}

export interface ChatServerOptions {
  /** sk_live_… or sk_test_… — keep it on your server. */
  secretKey: string;
  /** whsec_… — needed for webhooks.verify (or pass it to verify()). */
  webhookSecret?: string;
  baseUrl?: string;
}

/** A language of the built-in speech-to-text. */
export interface SpeechLanguage {
  /** Pass it as `language`, e.g. `hi`, `en`, `zh-Hans`. */
  code: string;
  name: string;
  /** Works, with more mistakes than the others. */
  beta: boolean;
}
export interface Transcription {
  text: string;
  /** The language that was used, e.g. `hi` for `hi-IN`. */
  language: string;
  durationMs: number;
}

export class ByotalkApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly requestId?: string,
  ) {
    super(message);
    this.name = "ByotalkApiError";
  }
}

export class WebhookVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebhookVerificationError";
  }
}

const b64url = (v: string | Buffer) => Buffer.from(v).toString("base64url");

function parseDuration(v: string | number | undefined): number {
  if (v === undefined) return 3600;
  if (typeof v === "number") return v;
  const m = /^(\d+)\s*(s|m|h|d)$/.exec(v.trim());
  if (!m) throw new Error(`Invalid expiresIn: ${v}`);
  return Number(m[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[m[2] as "s" | "m" | "h" | "d"];
}

export interface WebhookEvent<T = Record<string, unknown>> {
  id: string;
  type: string;
  createdAt: string;
  env: string;
  data: T;
}

export class ChatServer {
  private readonly secret: string;
  readonly baseUrl: string;
  private readonly webhookSecret?: string;
  /** Key id: "key_" + first 16 chars of base64url(sha256(secret)) — the JWT kid. */
  readonly keyId: string;

  constructor(opts: ChatServerOptions) {
    if (!opts?.secretKey || !/^sk_(live|test)_/.test(opts.secretKey)) throw new Error("secretKey must be an sk_live_ or sk_test_ key");
    this.secret = opts.secretKey;
    this.baseUrl = (opts.baseUrl ?? "https://api.byotalk.com").replace(/\/$/, "");
    this.webhookSecret = opts.webhookSecret;
    this.keyId = `key_${createHash("sha256").update(this.secret).digest("base64url").slice(0, 16)}`;
  }

  /** Signs a user token locally (HS256). No network call. */
  createToken(userId: string, opts: { expiresIn?: string | number } = {}): string {
    if (!/^[A-Za-z0-9_\-@.:]{1,128}$/.test(userId)) throw new Error("Invalid userId");
    const iat = Math.floor(Date.now() / 1000);
    const head = b64url(JSON.stringify({ alg: "HS256", typ: "JWT", kid: this.keyId }));
    const body = b64url(JSON.stringify({ sub: userId, iat, exp: iat + parseDuration(opts.expiresIn) }));
    const sig = createHmac("sha256", this.secret).update(`${head}.${body}`).digest("base64url");
    return `${head}.${body}.${sig}`;
  }

  // Responses follow docs/07; callers may narrow T.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async request<T = any>(method: string, path: string, body?: unknown, opts: { idempotencyKey?: string; /** The call is safe to repeat (it carries its own id). */ retry?: boolean; query?: Record<string, string | number | undefined> } = {}): Promise<T> {
    const url = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));
    const canRetry = method === "GET" || opts.idempotencyKey || opts.retry;
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      let text: string;
      try {
        res = await fetch(url, {
          method,
          headers: {
            authorization: `Bearer ${this.secret}`,
            ...(body !== undefined ? { "content-type": "application/json" } : {}),
            ...(opts.idempotencyKey ? { "idempotency-key": opts.idempotencyKey } : {}),
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(REQUEST_MS),
        });
        text = await res.text();
      } catch (err) {
        if (!canRetry || attempt >= 2) throw err;
        await new Promise((r) => setTimeout(r, 300 * 2 ** attempt));
        continue;
      }
      // A proxy can answer with an HTML error page.
      const json = parseJson(text);
      if (res.ok && json !== undefined) return json as T;
      const retry = canRetry && attempt < 2 && (res.status >= 500 || res.status === 429);
      if (retry) {
        await new Promise((r) => setTimeout(r, json?.error?.retryAfterMs ?? 300 * 2 ** attempt));
        continue;
      }
      throw new ByotalkApiError(res.status, json?.error?.code ?? "internal", json?.error?.message ?? res.statusText, json?.error?.requestId);
    }
  }

  readonly users = {
    upsert: (u: { id: string; name?: string | null; imageUrl?: string | null; metadata?: Record<string, unknown> }) => {
      const { id, ...rest } = u;
      return this.request("PUT", `/v1/users/${encodeURIComponent(id)}`, rest);
    },
    get: (id: string) => this.request("GET", `/v1/users/${encodeURIComponent(id)}`),
    list: (opts: { limit?: number; cursor?: string } = {}) => this.request("GET", "/v1/users", undefined, { query: opts }),
    deactivate: (id: string) => this.request("POST", `/v1/users/${encodeURIComponent(id)}/deactivate`),
    reactivate: (id: string) => this.request("POST", `/v1/users/${encodeURIComponent(id)}/reactivate`),
    revokeTokens: (id: string) => this.request("POST", `/v1/users/${encodeURIComponent(id)}/revoke-tokens`),
    delete: (id: string, messages: "anonymize" | "delete" = "anonymize") =>
      this.request("DELETE", `/v1/users/${encodeURIComponent(id)}`, undefined, { query: { messages } }),
  };

  readonly conversations = {
    /** `livestream`: `members` are the hosts; viewers join from the client with `chat.livestreams.join()`. */
    create: (input: { type: "direct" | "group" | "livestream"; members: string[]; name?: string; metadata?: Record<string, unknown>; ownerId?: string; viewersCanSend?: boolean }) =>
      this.request("POST", "/v1/conversations", input, { idempotencyKey: crypto.randomUUID() }),
    get: (id: string) => this.request("GET", path`/v1/conversations/${id}`),
    list: (userId: string, opts: { limit?: number; cursor?: string } = {}) => this.request("GET", "/v1/conversations", undefined, { query: { userId, ...opts } }),
    update: (id: string, input: { name?: string; metadata?: Record<string, unknown>; viewersCanSend?: boolean }) => this.request("PATCH", path`/v1/conversations/${id}`, input),
    delete: (id: string) => this.request("DELETE", path`/v1/conversations/${id}`),
    addMembers: (id: string, userIds: string[]) => this.request("POST", path`/v1/conversations/${id}/members`, { userIds }),
    removeMember: (id: string, userId: string) => this.request("DELETE", `/v1/conversations/${id}/members/${encodeURIComponent(userId)}`),
  };

  readonly messages = {
    /**
     * `clientMsgId` dedups retries (48 h, shared with the socket path). It must be a UUID such as
     * `crypto.randomUUID()`; anything else is refused with 400. Omit it and one is generated.
     */
    send: (
      conversationId: string,
      input: { senderId: string; text?: string; metadata?: Record<string, unknown>; replyTo?: string; clientMsgId?: `${string}-${string}-${string}-${string}-${string}` },
    ) =>
      this.request("POST", path`/v1/conversations/${conversationId}/messages`, { ...input, clientMsgId: input.clientMsgId ?? crypto.randomUUID() }, { retry: true }),
    list: (conversationId: string, opts: { before?: number; after?: number; limit?: number } = {}) =>
      this.request("GET", path`/v1/conversations/${conversationId}/messages`, undefined, { query: opts }),
    get: (id: string) => this.request("GET", path`/v1/messages/${id}`),
    update: (id: string, input: { text?: string; metadata?: Record<string, unknown>; expectedVersion: number }) => this.request("PATCH", path`/v1/messages/${id}`, input),
    delete: (id: string, opts: { hard?: boolean } = {}) => this.request("DELETE", path`/v1/messages/${id}`, undefined, { query: { hard: opts.hard ? "true" : undefined } }),
  };

  /** Built-in speech-to-text: runs on the ByoTalk server, needs no key of a speech provider. */
  readonly speech = {
    /** What the server can transcribe. `available` is false when it is switched off there. */
    languages: () => this.request<{ available: boolean; data: SpeechLanguage[] }>("GET", "/v1/ai/transcriptions/languages"),
    /**
     * The text of a recording of at most 60 seconds: WAV, 16-bit PCM, mono, 16 kHz. `language` is needed, it is not
     * detected. Text is "" when nobody speaks. Does not retry by itself.
     */
    transcribe: async (wav: Uint8Array, opts: { language: string; signal?: AbortSignal }): Promise<Transcription> => {
      const timeout = AbortSignal.timeout(REQUEST_MS);
      const res = await fetch(`${this.baseUrl}/v1/ai/transcriptions?language=${encodeURIComponent(opts.language)}`, {
        method: "POST",
        headers: { authorization: `Bearer ${this.secret}`, "content-type": "audio/wav" },
        body: wav as Uint8Array<ArrayBuffer>,
        signal: opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout,
      });
      const json = parseJson(await res.text());
      if (res.ok && typeof json?.text === "string") return { text: json.text, language: json.language, durationMs: json.durationMs };
      throw new ByotalkApiError(res.ok ? 502 : res.status, json?.error?.code ?? "internal", json?.error?.message ?? res.statusText, json?.error?.requestId);
    },
  };

  readonly calls = {
    list: (opts: { conversationId?: string; userId?: string; live?: boolean; limit?: number; cursor?: string } = {}) =>
      this.request<{ data: CallInfo[]; hasMore: boolean; nextCursor: string | null }>("GET", "/v1/calls", undefined, { query: { ...opts, live: opts.live === undefined ? undefined : String(opts.live) } }),
    get: (id: string) => this.request<CallInfo>("GET", path`/v1/calls/${id}`),
    /** Ends a call for everybody. A call that is over stays as it is. */
    end: (id: string) => this.request("POST", path`/v1/calls/${id}/end`, undefined, { retry: true }),
  };

  readonly webhooks = {
    /**
     * Verifies a Standard Webhooks signature against the RAW body and returns the parsed event.
     * Throws WebhookVerificationError on a bad signature or a timestamp more than 5 minutes off.
     */
    verify: <T = Record<string, unknown>>(rawBody: string | Uint8Array, headers: Record<string, string | string[] | undefined> | Headers, secret?: string): WebhookEvent<T> => {
      const key = secret ?? this.webhookSecret;
      if (!key) throw new WebhookVerificationError("No webhook secret configured");
      const h = (name: string) => {
        const v = headers instanceof Headers ? headers.get(name) : headers[name] ?? headers[name.toLowerCase()];
        return Array.isArray(v) ? v[0] : v ?? undefined;
      };
      const id = h("webhook-id");
      const ts = h("webhook-timestamp");
      const sigs = h("webhook-signature");
      if (!id || !ts || !sigs) throw new WebhookVerificationError("Missing webhook headers");
      // Written so that a timestamp that is not a number fails too.
      if (!(Math.abs(Date.now() / 1000 - Number(ts)) <= 300)) throw new WebhookVerificationError("Timestamp outside the 5 minute tolerance");
      if (typeof rawBody !== "string" && !(rawBody instanceof Uint8Array)) {
        throw new WebhookVerificationError("Pass the raw request body as a string or bytes, not the parsed JSON");
      }
      const body = typeof rawBody === "string" ? rawBody : Buffer.from(rawBody).toString("utf8");
      const expected = createHmac("sha256", Buffer.from(key.replace(/^whsec_/, ""), "base64")).update(`${id}.${ts}.${body}`).digest();
      const ok = sigs.split(" ").some((s) => {
        const [version, value] = s.split(",");
        if (version !== "v1" || !value) return false;
        const got = Buffer.from(value, "base64");
        return got.length === expected.length && timingSafeEqual(got, expected);
      });
      if (!ok) throw new WebhookVerificationError("Invalid signature");
      return JSON.parse(body) as WebhookEvent<T>;
    },
  };

  /**
   * Semantic search. Pass `userId` to search as that user (their current conversations, livestreams excluded),
   * `conversationId` for one conversation, or both. Returns `{ data: [{ message, score }] }`, best match first.
   */
  search(input: { query: string; userId?: string; conversationId?: string; limit?: number }): Promise<{ data: { message: ServerMessage; score: number }[] }> {
    if (!input.userId && !input.conversationId) throw new Error("search needs userId or conversationId");
    return this.request("POST", "/v1/search", input);
  }

  usage(opts: { from?: string; to?: string; granularity?: "day" | "hour" } = {}) {
    return this.request("GET", "/v1/usage", undefined, { query: opts });
  }
}
