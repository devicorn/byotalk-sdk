// Pending sends: kept until the server has them, in order, and across restarts (docs/09-SDK-DESIGN.md §4).
package com.byotalk

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.JsonObject

@Serializable
internal data class OutboxEntry(val clientMsgId: String, val cid: String, val payload: JsonObject, val createdAt: Long)

private const val OUTBOX_TTL_MS = 24 * 3600_000L

/** After this many failed tries a message no longer holds back the ones behind it in its conversation. */
private const val HOLD_ATTEMPTS = 5

/**
 * Pending sends keyed by clientMsgId, sent one at a time per conversation so they arrive in the order they were written.
 * Every method runs on the client's loop.
 */
internal class Outbox(private val chat: ByoTalkChat) {
    private val entries = LinkedHashMap<String, OutboxEntry>()
    private val waiters = HashMap<String, CompletableDeferred<Message>>()
    private val failedEntries = HashMap<String, OutboxEntry>()
    private val pumps = HashMap<String, Any>()
    private val attempts = HashMap<String, Int>()
    private val resendTimers = HashMap<String, Job>()
    private val persistLock = Mutex()

    val size get() = entries.size

    suspend fun enqueue(e: OutboxEntry): Deferred<Message> {
        entries[e.clientMsgId] = e
        val w = waiters.getOrPut(e.clientMsgId) { CompletableDeferred() }
        persist()
        pump(e.cid)
        return w
    }

    suspend fun retry(clientMsgId: String): Deferred<Message> {
        failedEntries.remove(clientMsgId)?.let { entries[clientMsgId] = it.copy(createdAt = System.currentTimeMillis()) }
        val e = entries[clientMsgId] ?: throw ChatException("not_found", "Message is not in the outbox", "not_found")
        val w = waiters.getOrPut(clientMsgId) { CompletableDeferred() }
        cancelResend(clientMsgId)
        persist()
        pump(e.cid)
        return w
    }

    /** A new connection: send everything now, including what was waiting for its next try. */
    fun flush() {
        for (t in resendTimers.values) t.cancel()
        resendTimers.clear()
        for (cid in entries.values.map { it.cid }.distinct()) pump(cid)
    }

    /** The next message to send in this conversation; null while an earlier one is still being retried. */
    private fun next(cid: String): OutboxEntry? {
        for (e in entries.values.filter { it.cid == cid }.sortedBy { it.createdAt }) {
            if (!resendTimers.containsKey(e.clientMsgId)) return e
            if ((attempts[e.clientMsgId] ?: 0) < HOLD_ATTEMPTS) return null
        }
        return null
    }

    private fun pump(cid: String) {
        if (pumps.containsKey(cid) || !chat.transport.isOpen || next(cid) == null) return
        val token = Any()
        pumps[cid] = token
        chat.scope.launch {
            try {
                while (pumps[cid] === token && chat.transport.isOpen) {
                    val e = next(cid) ?: break
                    if (!sendOne(e)) break
                }
            } finally {
                pumps.remove(cid, token)
            }
        }
    }

    /** False when the connection is gone (or the outbox was cleared): stop until the next hello. */
    private suspend fun sendOne(e: OutboxEntry): Boolean {
        if (System.currentTimeMillis() - e.createdAt > OUTBOX_TTL_MS) {
            failed(e, ChatException("expired", "Message was not sent within 24 hours", "invalid_request"))
            return true
        }
        val ack = try {
            chat.transport.request("message.send", e.payload).o()
        } catch (err: ChatException) {
            if (entries[e.clientMsgId] !== e) return false
            when {
                err.code == "network" -> return false
                err.retryable || err.code == "timeout" -> scheduleResend(e, if (err.code == "rate_limited") err.retryAfterMs else null)
                else -> failed(e, err)
            }
            return true
        }
        if (entries[e.clientMsgId] !== e) return false
        val id = ack.str("id")!!
        val seq = ack.long("seq")!!
        val createdAt = ack.str("createdAt") ?: nowIso()
        forget(e.clientMsgId)
        val conv = chat.cached(e.cid)
        conv?.messages?.reconcile(e.clientMsgId, id, seq, createdAt)
        val msg = conv?.messages?.get(id) ?: Message(
            id = id, clientMsgId = e.clientMsgId, conversationId = e.cid, seq = seq, senderId = chat.userId ?: "",
            text = e.payload.str("text"), replyTo = e.payload.str("replyTo"), metadata = e.payload.obj("metadata") ?: EMPTY_JSON,
            createdAt = createdAt,
        )
        val w = waiters.remove(e.clientMsgId)
        persist()
        w?.complete(msg)
        return true
    }

    private fun scheduleResend(e: OutboxEntry, afterMs: Long?) {
        val wait = afterMs ?: run {
            val n = (attempts[e.clientMsgId] ?: 0) + 1
            attempts[e.clientMsgId] = n
            backoffDelay(n, 1_000, 30_000)
        }
        cancelResend(e.clientMsgId)
        resendTimers[e.clientMsgId] = chat.scope.launch {
            delay(wait)
            resendTimers.remove(e.clientMsgId)
            pump(e.cid)
        }
    }

    private fun cancelResend(clientMsgId: String) {
        resendTimers.remove(clientMsgId)?.cancel()
    }

    private fun forget(clientMsgId: String) {
        entries.remove(clientMsgId)
        attempts.remove(clientMsgId)
        cancelResend(clientMsgId)
    }

    private suspend fun failed(e: OutboxEntry, err: ChatException) {
        forget(e.clientMsgId)
        failedEntries[e.clientMsgId] = e // retry() can resend it with the same clientMsgId
        val conv = chat.cached(e.cid)
        conv?.messages?.markFailed(e.clientMsgId, err)
        conv?.messages?.getByClientId(e.clientMsgId)?.let { conv.emitFailed(it) }
        val w = waiters.remove(e.clientMsgId)
        persist()
        w?.completeExceptionally(err)
    }

    /** Shows unsent messages again in a conversation opened after a restart. */
    fun restore(conv: Conversation) {
        for (e in entries.values.filter { it.cid == conv.id }.sortedBy { it.createdAt }) {
            if (conv.messages.getByClientId(e.clientMsgId) != null) continue
            conv.messages.addPending(
                Message(
                    clientMsgId = e.clientMsgId, conversationId = e.cid, senderId = chat.userId ?: "", text = e.payload.str("text"),
                    replyTo = e.payload.str("replyTo"), metadata = e.payload.obj("metadata") ?: EMPTY_JSON,
                    status = MessageStatus.SENDING, createdAt = java.time.Instant.ofEpochMilli(e.createdAt).toString(),
                ),
            )
        }
    }

    /** Sign-out or another user: nothing of this user may be sent later. */
    fun clear() {
        for (t in resendTimers.values) t.cancel()
        val waiting = waiters.values.toList()
        for (m in listOf(entries, waiters, failedEntries, pumps, attempts, resendTimers)) m.clear()
        for (w in waiting) {
            w.completeExceptionally(ChatException("signed_out", "Signed out before the message was sent", "authentication"))
        }
    }

    suspend fun load() {
        val raw = chat.persistence.get(chat.key("outbox")) ?: return
        try {
            for (e in json.decodeFromString(ListSerializer(OutboxEntry.serializer()), raw)) entries.putIfAbsent(e.clientMsgId, e)
        } catch (_: Exception) {
            // corrupt entry: ignore
        }
    }

    /** Writes run one at a time, so an older list never lands after a newer one. */
    suspend fun persist() = persistLock.withLock {
        if (chat.userId == null) return@withLock
        val key = chat.key("outbox")
        if (entries.isEmpty()) chat.persistence.delete(key)
        else chat.persistence.set(key, json.encodeToString(ListSerializer(OutboxEntry.serializer()), entries.values.toList()))
    }
}
