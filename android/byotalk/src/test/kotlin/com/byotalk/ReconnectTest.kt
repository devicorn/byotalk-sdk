// What a dropped connection, a failed request or another sign-in must never do: lose, repeat, reorder or leak messages.
package com.byotalk

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import okhttp3.Call
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull

private const val DAY = "2026-01-01T00:00:00.000Z"

class ReconnectTest {
    /** A realtime server and a REST API in one client. */
    private class FakeServer : OkHttpClient() {
        @Volatile var user = "u1"
        /** The answer to message.send: "ack", an error code, or null for silence. */
        @Volatile var answer: (String) -> String? = { "ack" }
        /** The sync answer; null is a server error. */
        @Volatile var sync: () -> String? = { synced("k") }
        val routes = ConcurrentHashMap<String, () -> Pair<Int, String>>()
        val sent = CopyOnWriteArrayList<String>()
        private val sockets = CopyOnWriteArrayList<FakeSocket>()
        private val thread = Executors.newSingleThreadExecutor()
        private val rest = Builder().addInterceptor { chain ->
            val (status, body) = routes[chain.request().url.encodedPath]?.invoke() ?: (200 to """{"data":[],"hasMore":false,"nextCursor":null}""")
            Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1).code(status).message("")
                .body(body.toResponseBody("application/json".toMediaType())).build()
        }.build()

        override fun newCall(request: Request): Call = rest.newCall(request)

        override fun newWebSocket(request: Request, listener: WebSocketListener): WebSocket {
            val s = FakeSocket(request, listener)
            sockets.add(s)
            thread.execute { listener.onOpen(s, Response.Builder().request(request).protocol(Protocol.HTTP_1_1).code(101).message("").build()) }
            return s
        }

        fun push(frame: String) {
            val s = sockets.last()
            thread.execute { s.listener.onMessage(s, frame) }
        }

        fun stop() {
            thread.shutdownNow()
            rest.dispatcher.executorService.shutdown()
        }

        private fun reply(s: FakeSocket, f: JsonObject): String? {
            if (f.str("t") == "auth") return """{"t":"hello","d":{"sessionId":"s","userId":"$user","heartbeatMs":25000}}"""
            val id = f.str("id") ?: return null
            if (f.str("t") == "sync") {
                val d = sync() ?: return """{"t":"error","re":"$id","code":"internal","message":"no"}"""
                return """{"t":"ack","re":"$id","d":$d}"""
            }
            val text = f.obj("d").str("text")
            if (f.str("t") != "message.send" || text == null) return """{"t":"ack","re":"$id","d":{}}"""
            sent.add(text)
            return when (val a = answer(text)) {
                null -> null
                "ack" -> """{"t":"ack","re":"$id","d":{"id":"m_${sent.size}","seq":${sent.size},"createdAt":"$DAY"}}"""
                else -> """{"t":"error","re":"$id","code":"$a","message":"no"}"""
            }
        }

        private inner class FakeSocket(private val req: Request, val listener: WebSocketListener) : WebSocket {
            override fun request() = req
            override fun queueSize() = 0L
            override fun send(text: String): Boolean {
                thread.execute { reply(this, json.parseToJsonElement(text).objOrNull!!)?.let { listener.onMessage(this, it) } }
                return true
            }
            override fun send(bytes: ByteString) = true
            override fun close(code: Int, reason: String?) = true
            override fun cancel() = Unit
        }

        companion object {
            fun synced(cursor: String, rows: String = "", full: Boolean = false) =
                """{"conversations":[$rows],"removed":[],"cursor":"$cursor","fullReload":$full}"""
        }
    }

    private val server = FakeServer().apply {
        routes["/v1/conversations/c1"] = { 200 to """{"id":"c1","type":"group","name":"c1","metadata":{},"lastSeq":0,"createdAt":"$DAY"}""" }
    }
    private val scope = CoroutineScope(Dispatchers.Default)

    @AfterTest fun stop() {
        scope.cancel()
        server.stop()
    }

    private fun newChat(store: PersistenceAdapter = MemoryPersistence(), token: suspend () -> String = { "t" }) =
        ByoTalkChat("env_1", TokenSource.Provider(token), "https://fake.test", "ws://fake.test", store, server)

    private suspend fun code(block: suspend () -> Unit) = try {
        block()
        "ok"
    } catch (e: ChatException) {
        e.code
    }

    /** Queues a message now; the result is "ok" or the error code. */
    private suspend fun send(chat: ByoTalkChat, text: String, at: Long = System.currentTimeMillis()): Deferred<String> {
        val payload = buildJsonObject {
            put("cid", JsonPrimitive("c1"))
            put("clientMsgId", JsonPrimitive(text))
            put("text", JsonPrimitive(text))
        }
        val result = chat.onLoop { chat.outbox.enqueue(OutboxEntry(text, "c1", payload, at)) }
        return scope.async { code { result.await() } }
    }

    private suspend fun until(ok: suspend () -> Boolean) = withTimeout(8_000) { while (!ok()) delay(10) }

    private fun once(): () -> Boolean {
        val used = AtomicBoolean()
        return { used.compareAndSet(false, true) }
    }

    @Test fun aFailedMessageIsSentAgainBeforeTheOnesBehindIt() = runBlocking<Unit> {
        val first = once()
        server.answer = { if (it == "a" && first()) "internal" else "ack" }
        val chat = newChat()
        chat.connect()
        val now = System.currentTimeMillis()
        val a = send(chat, "a", now)
        val b = send(chat, "b", now + 1)
        withTimeout(8_000) { assertEquals(listOf("ok", "ok"), listOf(a.await(), b.await())) }
        assertEquals(listOf("a", "a", "b"), server.sent.toList())
        chat.disconnect()
    }

    @Test fun aRefusedMessageDoesNotHoldBackTheNext() = runBlocking<Unit> {
        server.answer = { if (it == "a") "forbidden" else "ack" }
        val chat = newChat()
        chat.connect()
        val now = System.currentTimeMillis()
        val a = send(chat, "a", now)
        val b = send(chat, "b", now + 1)
        withTimeout(8_000) { assertEquals(listOf("forbidden", "ok"), listOf(a.await(), b.await())) }
        chat.disconnect()
    }

    @Test fun anotherUserNeverSendsTheMessagesOfThePreviousOne() = runBlocking<Unit> {
        server.answer = { null }
        val chat = newChat()
        chat.connect()
        val secret = send(chat, "secret")
        until { server.sent.toList() == listOf("secret") }
        chat.disconnect()
        server.user = "u2"
        server.answer = { "ack" }
        chat.connect()
        assertEquals("signed_out", withTimeout(8_000) { secret.await() })
        delay(100)
        assertEquals(listOf("secret"), server.sent.toList())
        chat.disconnect()
    }

    @Test fun unsentMessagesShowAgainAfterARestart() = runBlocking<Unit> {
        val store = MemoryPersistence()
        server.answer = { null }
        val first = newChat(store)
        first.connect()
        send(first, "later")
        until { server.sent.isNotEmpty() && store.get(first.key("outbox")) != null }
        first.disconnect()

        val second = newChat(store)
        second.connect()
        val m = second.conversations.get("c1").messages.getByClientId("later")
        assertEquals(MessageStatus.SENDING, m?.status)
        assertEquals("later", m?.text)
        second.disconnect()
    }

    @Test fun clearLocalDataForgetsUnsentMessages() = runBlocking<Unit> {
        val store = MemoryPersistence()
        server.answer = { null }
        val chat = newChat(store)
        chat.connect()
        val key = chat.key("outbox")
        val gone = send(chat, "gone")
        until { server.sent.isNotEmpty() && store.get(key) != null }
        chat.clearLocalData()
        assertEquals("signed_out", withTimeout(8_000) { gone.await() })
        chat.disconnect()
        assertNull(store.get(key))
    }

    @Test fun disconnectEndsAWaitingConnect() = runBlocking<Unit> {
        val chat = newChat { awaitCancellation() }
        val waiting = scope.async { code { chat.connect() } }
        until { chat.connectionState == ConnectionState.CONNECTING }
        chat.disconnect()
        assertEquals("disconnected", withTimeout(8_000) { waiting.await() })
    }

    @Test fun aFailedSyncIsTriedAgainOnTheSameConnection() = runBlocking<Unit> {
        val first = once()
        server.sync = { if (first()) null else FakeServer.synced("k2") }
        val store = MemoryPersistence()
        val chat = newChat(store)
        chat.connect()
        until { store.get(chat.key("cursor")) == "k2" }
        chat.disconnect()
    }

    @Test fun conversationsLeftWhileOfflineDisappearAfterAFullReload() = runBlocking<Unit> {
        fun row(id: String, type: String = "group") =
            """{"id":"$id","type":"$type","name":"$id","metadata":{},"lastSeq":1,"unreadCount":0,"lastReadSeq":1,"muted":false,"lastActivityAt":"$DAY","lastMessage":null}"""
        server.routes["/v1/conversations"] = { 200 to """{"data":[${row("c1")},${row("c2")}],"nextCursor":null}""" }
        server.routes["/v1/conversations/show"] = { 200 to """{"id":"show","type":"livestream","name":"show","metadata":{},"lastSeq":0,"createdAt":"$DAY"}""" }
        val chat = newChat()
        chat.connect()
        val list = chat.conversations.watch()
        until { list.value.map { it.id }.sorted() == listOf("c1", "c2") }
        chat.conversations.get("c1")
        val show = chat.conversations.get("show")
        server.routes["/v1/conversations"] = { 200 to """{"data":[${row("c2")}],"nextCursor":null}""" }
        server.sync = { FakeServer.synced("k3", """{"id":"c2","lastSeq":1,"unreadCount":0}""", full = true) }
        server.push("""{"t":"resync_hint"}""")
        until { list.value.map { it.id } == listOf("c2") && chat.cached("c1") == null }
        assertEquals(show, chat.cached("show")) // a livestream can be watched without being a member
        chat.disconnect()
    }

    @Test fun aListThatDidNotLoadIsLoadedAfterAReconnect() = runBlocking<Unit> {
        val broken = AtomicBoolean(true)
        val asked = AtomicBoolean()
        server.routes["/v1/conversations"] = {
            asked.set(true)
            if (broken.get()) 400 to """{"error":{"code":"internal","type":"internal","message":"no"}}"""
            else 200 to """{"data":[{"id":"c1","type":"group","name":"c1","metadata":{},"lastSeq":1,"unreadCount":0,"lastReadSeq":1,"muted":false,"lastActivityAt":"$DAY","lastMessage":null}],"nextCursor":null}"""
        }
        val chat = newChat()
        chat.connect()
        val list = chat.conversations.watch()
        until { asked.get() }
        delay(100)
        chat.disconnect()
        broken.set(false)
        chat.connect() // the sync reports no changed conversation
        until { list.value.map { it.id } == listOf("c1") }
        chat.disconnect()
    }

    @Test fun aGapIsClosedAfterAFailedCatchUp() = runBlocking<Unit> {
        fun message(seq: Int) =
            """{"id":"m$seq","conversationId":"c1","seq":$seq,"senderId":"u9","text":"t$seq","attachments":[],"metadata":{},"version":1,"createdAt":"$DAY"}"""
        fun event(seq: Int) = """{"seq":$seq,"type":"message.new","message":${message(seq)}}"""
        val broken = AtomicBoolean(true)
        server.routes["/v1/conversations/c1/events"] = {
            if (broken.get()) 400 to """{"error":{"code":"internal","type":"internal","message":"no"}}"""
            else 200 to """{"data":[${event(1)},${event(2)}],"hasMore":false}"""
        }
        val chat = newChat()
        chat.connect()
        val conv = chat.conversations.get("c1")
        assertFailsWith<ChatException> { conv.catchUp() }
        server.push("""{"t":"event","cid":"c1","seq":3,"e":"message.new","d":{"message":${message(3)}}}""")
        delay(100)
        broken.set(false)
        until { conv.messages.items.value.map { it.seq } == listOf(1L, 2L, 3L) }
        chat.disconnect()
    }

    @Test fun aHangingTokenProviderTimesOut() = runBlocking<Unit> {
        val never = CompletableDeferred<String>()
        val auth = AuthManager(TokenSource.Provider { never.await() }, timeoutMs = 50)
        assertEquals("token_provider", assertFailsWith<ChatException> { auth.get() }.code)
    }
}
