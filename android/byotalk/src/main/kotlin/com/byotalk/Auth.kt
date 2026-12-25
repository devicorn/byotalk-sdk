// Token cache + token provider calls (docs/09-SDK-DESIGN.md §4 AuthManager).
package com.byotalk

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeout
import okio.ByteString.Companion.decodeBase64

/** A provider that never answers must not block every request and reconnect. */
private const val PROVIDER_MS = 30_000L

/** A fixed token, or a suspend function called before expiry and after token_expired. It must create a new token on every call. */
sealed class TokenSource {
    class Static(val token: String) : TokenSource()
    class Provider(val fetch: suspend () -> String) : TokenSource()
}

internal class AuthManager(private val source: TokenSource, private val timeoutMs: Long = PROVIDER_MS) {
    @Volatile private var token: String? = (source as? TokenSource.Static)?.token
    @Volatile private var expiresAt: Long? = token?.let(::tokenExpiry)
    /** The last token the server refused. */
    @Volatile private var refused: String? = null
    private val mutex = Mutex()

    val canRefresh get() = source is TokenSource.Provider

    /** A token valid for at least 60 s more (refreshing through the provider when needed). */
    suspend fun get(): String {
        val t = token
        val exp = expiresAt
        if (t != null && (exp == null || exp - System.currentTimeMillis() > 60_000)) return t
        if (!canRefresh) return t ?: throw ChatException("token_invalid", "No token", "authentication") // static: let the server answer token_expired
        return refresh()
    }

    /** The server refused this token: never send it again. A newer token that is already here stays. */
    fun invalidate(t: String) {
        if (!canRefresh) return
        refused = t
        if (token == t) {
            token = null
            expiresAt = null
        }
    }

    /** Calls the provider once even if many callers ask at the same time. */
    suspend fun refresh(): String {
        val p = source as? TokenSource.Provider
            ?: throw ChatException("token_expired", "Token expired and no token provider was given", "authentication")
        val before = token
        return mutex.withLock {
            token?.takeIf { it != before } ?: fetch(p).also {
                if (it.isEmpty()) throw ChatException("token_invalid", "token provider returned no token", "authentication")
                if (it == refused) throw ChatException("token_invalid", "Token provider returned the token that the server just refused. Create a new token on every call: do not cache it", "authentication")
                token = it
                // Looks expired although it is new: the clock of this device is wrong. Use the token until the server refuses it.
                expiresAt = tokenExpiry(it)?.takeIf { exp -> exp - System.currentTimeMillis() > 60_000 }
            }
        }
    }

    /** Any provider failure that is not a ChatException is temporary (usually no network): callers may try again. */
    private suspend fun fetch(p: TokenSource.Provider): String = try {
        withTimeout(timeoutMs) { p.fetch() }
    } catch (e: ChatException) {
        throw e
    } catch (e: TimeoutCancellationException) {
        throw ChatException("token_provider", "token provider did not answer in time", "network")
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) {
        throw ChatException("token_provider", e.message ?: "Token provider failed", "network")
    }
}

/** Reads `exp` from a JWT without verifying (the server verifies). Dev tokens have no expiry. */
internal fun tokenExpiry(token: String): Long? {
    val part = token.split(".").getOrNull(1) ?: return null
    return try {
        val payload = part.decodeBase64()?.utf8() ?: return null
        json.parseToJsonElement(payload).objOrNull.long("exp")?.times(1000)
    } catch (_: Exception) {
        null
    }
}
