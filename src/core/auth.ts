// Token cache + tokenProvider calls (docs/09-SDK-DESIGN.md §4 AuthManager).
import { ChatError } from "./errors.js";
import { tokenExpiry, withTimeout } from "./util.js";

export const SECRET_KEY_MESSAGE = "That is a secret key: it belongs on your server. Pass a user token (ChatServer.createToken) instead";

const SAME_TOKEN_MESSAGE = "tokenProvider returned the token that the server just refused. Create a new token on every call: do not cache it";

/** A provider that never answers must not block every request and reconnect. */
const PROVIDER_MS = 30_000;

export type TokenSource = string | (() => Promise<string>);

export class AuthManager {
  private token: string | null = null;
  private expiresAt: number | null = null;
  /** The last token the server refused. */
  private refused: string | null = null;
  private inflight: Promise<string> | null = null;

  constructor(private readonly source: TokenSource) {
    if (typeof source === "string") this.set(source);
  }

  get canRefresh() {
    return typeof this.source === "function";
  }

  private set(token: string) {
    this.token = token;
    this.expiresAt = tokenExpiry(token);
  }

  /** A token valid for at least 60 s more (refreshing through the provider when needed). */
  async get(): Promise<string> {
    if (this.token && (this.expiresAt === null || this.expiresAt - Date.now() > 60_000)) return this.token;
    if (!this.canRefresh) {
      if (this.token) return this.token; // static token: let the server answer token_expired
      throw new ChatError({ code: "token_invalid", type: "authentication", message: "No token" });
    }
    return this.refresh();
  }

  /** The server refused this token: never send it again. A newer token that is already here stays. */
  invalidate(token: string) {
    if (!this.canRefresh) return;
    this.refused = token;
    if (this.token === token) {
      this.token = null;
      this.expiresAt = null;
    }
  }

  /** Calls the provider once even if many callers ask at the same time. */
  refresh(): Promise<string> {
    if (!this.canRefresh) return Promise.reject(new ChatError({ code: "token_expired", type: "authentication", message: "Token expired and no token provider was given" }));
    // The async wrapper also covers a provider that throws or returns a plain string.
    const call = async () => (this.source as () => Promise<string>)();
    this.inflight ??= withTimeout(call(), PROVIDER_MS, () => new ChatError({ code: "token_provider", type: "network", message: "tokenProvider did not answer in 30 seconds" }))
      .then((t) => {
        if (typeof t !== "string" || !t) throw new ChatError({ code: "token_invalid", type: "authentication", message: "tokenProvider returned no token" });
        // A tokenProvider that hands out a secret key would ship it to the browser or the app.
        if (t.startsWith("sk_")) throw new ChatError({ code: "invalid_request", type: "authentication", message: SECRET_KEY_MESSAGE });
        if (t === this.refused) throw new ChatError({ code: "token_invalid", type: "authentication", message: SAME_TOKEN_MESSAGE });
        this.set(t);
        // Looks expired although it is new: the clock of this device is wrong. Use the token until the server refuses it,
        // or every request would call the provider.
        if (this.expiresAt !== null && this.expiresAt - Date.now() <= 60_000) this.expiresAt = null;
        return t;
      })
      .finally(() => {
        this.inflight = null;
      });
    return this.inflight;
  }

  get expiry() {
    return this.expiresAt;
  }
}
