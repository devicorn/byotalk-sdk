// REST client: Request-Id capture, idempotency keys, bounded retries for 5xx/429/network (docs/09 §4).
import type { AuthManager } from "./auth.js";
import { ChatError, errorFromBody, networkError } from "./errors.js";
import { abortError, backoffDelay, sleep, uuidv7 } from "./util.js";

/** One attempt, body included. fetch has no timeout of its own: a dead mobile network would hang the call. */
const ATTEMPT_MS = 30_000;

export interface RequestOptions {
  body?: unknown;
  query?: Record<string, string | number | boolean | undefined>;
  /** Retry POST/PATCH/DELETE safely by sending an Idempotency-Key. */
  idempotent?: boolean;
  signal?: AbortSignal;
}

export class RestClient {
  constructor(
    private readonly baseUrl: string,
    private readonly env: string,
    private readonly auth: AuthManager,
    private readonly fetchImpl: typeof fetch = (...a) => fetch(...a),
  ) {}

  async request<T>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
    // Built by hand: React Native's own URLSearchParams.set throws before 0.80.
    const query = { env: this.env, ...opts.query };
    const pairs = Object.entries(query).flatMap(([k, v]) => (v === undefined ? [] : `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`));
    const url = `${this.baseUrl.replace(/\/$/, "")}${path}${path.includes("?") ? "&" : "?"}${pairs.join("&")}`;
    const retrySafe = method === "GET" || opts.idempotent === true;
    const idemKey = opts.idempotent && method !== "GET" ? uuidv7() : undefined;
    let refreshed = false;

    for (let attempt = 0; ; attempt++) {
      const token = await this.auth.get();
      if (opts.signal?.aborted) throw abortError();
      const ctl = new AbortController();
      const abort = () => ctl.abort();
      const timer = setTimeout(abort, ATTEMPT_MS);
      opts.signal?.addEventListener("abort", abort);
      let res: Response;
      let text: string;
      try {
        res = await this.fetchImpl(url, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            "byotalk-env": this.env,
            ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
            ...(idemKey ? { "idempotency-key": idemKey } : {}),
          },
          body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
          signal: ctl.signal,
        });
        text = await res.text();
      } catch (err) {
        if (opts.signal?.aborted) throw err;
        if (retrySafe && attempt < 3) {
          await sleep(backoffDelay(attempt, 300, 5_000), opts.signal);
          continue;
        }
        throw networkError();
      } finally {
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", abort);
      }
      const body = text ? parseJson(text) : null;
      if (res.ok && body !== undefined) return body as T;
      const err = errorFromBody(res.status, body ?? notJson(text));
      if (err.code === "token_expired" && !refreshed && this.auth.canRefresh) {
        refreshed = true;
        this.auth.invalidate(token); // the next get() asks the provider, unless another request already did
        attempt--;
        continue;
      }
      if (retrySafe && attempt < 3 && (res.status >= 500 || res.status === 429)) {
        await sleep(err.retryAfterMs ?? backoffDelay(attempt, 300, 5_000), opts.signal);
        continue;
      }
      throw err;
    }
  }
}

const notJson = (text: string) => ({ error: { code: "internal", message: text.slice(0, 200) } });

/** Undefined: not JSON, for example the page of a proxy or a hotel login. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export { ChatError };
