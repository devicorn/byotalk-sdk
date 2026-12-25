// A token the server refused must never be sent again, and connect() must report the real reason.
package com.byotalk

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.encodeUtf8
import java.io.IOException
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertContains
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotEquals

@OptIn(ExperimentalCoroutinesApi::class)
class TokenTest {
    /** A server socket under test control. */
    private class FakeSocket(private val req: Request, val listener: WebSocketListener) : WebSocket {
        val sent = CopyOnWriteArrayList<String>()
        val token get() = json.parseToJsonElement(sent.first()).objOrNull.obj("d").str("token")
        override fun request() = req
        override fun queueSize() = 0L
        override fun send(text: String) = sent.add(text)
        override fun send(bytes: ByteString) = true
        override fun close(code: Int, reason: String?) = true
        override fun cancel() = Unit
    }

    private class FakeHttp : OkHttpClient() {
        val sockets = CopyOnWriteArrayList<FakeSocket>()
        override fun newWebSocket(request: Request, listener: WebSocketListener): WebSocket {
            val s = FakeSocket(request, listener)
            sockets.add(s)
            listener.onOpen(s, Response.Builder().request(request).protocol(Protocol.HTTP_1_1).code(101).message("").build())
            return s
        }
    }

    private val http = FakeHttp()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default.limitedParallelism(1))
    private val errors = CopyOnWriteArrayList<ChatException>()

    @AfterTest fun stop() = scope.cancel()

    private fun transport(fetch: suspend () -> String) =
        Transport("ws://rt.test", "env_1", "test", AuthManager(TokenSource.Provider(fetch)), http, scope).also { t -> t.onError = { errors.add(it) } }

    private suspend fun until(ok: () -> Boolean) = withTimeout(5_000) { while (!ok()) delay(5) }

    private suspend fun socket(n: Int): FakeSocket {
        until { http.sockets.size > n && http.sockets[n].sent.isNotEmpty() }
        return http.sockets[n]
    }

    private fun FakeSocket.serverClose(code: Int) = listener.onClosing(this, code, "")

    @Test fun refusedTokenIsNotSentAgainWhileTheProviderIsDown() = runBlocking {
        var calls = 0
        val t = transport { when (++calls) { 1 -> "old"; 2 -> throw IOException("offline"); else -> "new" } }
        t.start()
        val first = socket(0)
        assertEquals("old", first.token)
        first.serverClose(4001)
        assertEquals("new", socket(1).token)
        assertEquals(2, http.sockets.size)
        assertEquals(listOf("token_provider" to "network"), errors.map { it.code to it.type })
    }

    @Test fun sameTokenAgainFailsWithAClearReason() = runBlocking {
        val t = transport { "cached" }
        t.start()
        socket(0).serverClose(4001)
        until { t.state.value == ConnectionState.FAILED }
        assertEquals("token_invalid", errors.single().code)
        assertContains(errors.single().message ?: "", "do not cache")
        assertEquals(1, http.sockets.size)
    }

    @Test fun secondRefusalInARowIsFinal() = runBlocking {
        var n = 0
        val t = transport { "tok${++n}" }
        t.start()
        socket(0).serverClose(4001)
        socket(1).serverClose(4001)
        until { t.state.value == ConnectionState.FAILED }
        assertEquals("authentication", errors.single().type)
        assertEquals(2, http.sockets.size)
    }

    @Test fun shortTokenWarningsDoNotRefreshInCircles() = runBlocking {
        var n = 0
        val t = transport { "tok${++n}" }
        t.start()
        val s = socket(0)
        s.listener.onMessage(s, """{"t":"hello","d":{"sessionId":"s","userId":"u"}}""")
        repeat(5) { s.listener.onMessage(s, """{"t":"token_expiring","d":{}}""") }
        until { s.sent.any { "token.refresh" in it } }
        delay(100)
        assertEquals(2, n)
    }

    @Test fun restGetsANewTokenOnceAfterTokenExpired() = runBlocking {
        val seen = CopyOnWriteArrayList<String?>()
        val client = OkHttpClient.Builder().addInterceptor { chain ->
            seen.add(chain.request().header("authorization"))
            val first = seen.size == 1
            val body = if (first) """{"error":{"code":"token_expired","type":"authentication","message":"x"}}""" else "{}"
            Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1).code(if (first) 401 else 200).message("")
                .body(body.toResponseBody("application/json".toMediaType())).build()
        }.build()
        var n = 0
        RestClient("https://api.test", "env_1", AuthManager(TokenSource.Provider { "tok${++n}" }), client).request("GET", listOf("a"))
        assertEquals(listOf<String?>("Bearer tok1", "Bearer tok2"), seen.toList())
    }

    @Test fun invalidateKeepsANewerToken() = runBlocking {
        var n = 0
        val auth = AuthManager(TokenSource.Provider { "tok${++n}" })
        assertEquals("tok1", auth.get())
        auth.invalidate("tok1")
        assertEquals("tok2", auth.get())
        auth.invalidate("tok1") // late answer to an old request
        assertEquals("tok2", auth.get())
        assertEquals(2, n)
    }

    @Test fun clockAheadDoesNotCallTheProviderEveryTime() = runBlocking {
        var n = 0
        val exp = System.currentTimeMillis() / 1000 - 3600
        val auth = AuthManager(TokenSource.Provider { "h.${"""{"exp":$exp,"n":${++n}}""".encodeUtf8().base64Url().trimEnd('=')}.s" })
        val first = auth.get()
        assertEquals(first, auth.get())
        assertEquals(1, n)
        auth.invalidate(first)
        assertNotEquals(first, auth.get())
    }

    @Test fun connectThrowsTheRealReason() = runBlocking {
        val chat = ByoTalkChat(env = "env_1", token = TokenSource.Static("t"), httpClient = http)
        Thread { runBlocking { socket(0).serverClose(4003) } }.start()
        val e = assertFailsWith<ChatException> { withTimeout(5_000) { chat.connect() } }
        assertEquals("forbidden", e.code)
        chat.disconnect()
        Unit
    }
}
