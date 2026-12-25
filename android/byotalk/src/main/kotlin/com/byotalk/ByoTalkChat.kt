// The client: connection machine, sync engine, outbox, receipts, presence (docs/09-SDK-DESIGN.md §3–4).
// All SDK state lives on one single-threaded coroutine "loop" (like the JS event loop), so there are no locks;
// public suspend functions hop onto it and callers may use any dispatcher.
package com.byotalk

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineExceptionHandler
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.channels.BufferOverflow
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import okhttp3.OkHttpClient

/** Delivered acks batched to at most one frame per second (docs/08 §10). */
internal class ReceiptBatcher(private val chat: ByoTalkChat) {
    private val pending = LinkedHashMap<String, Long>()
    private var timer: Job? = null

    fun delivered(cid: String, seq: Long) {
        pending[cid] = maxOf(pending[cid] ?: 0, seq)
        if (timer == null) timer = chat.scope.launch {
            delay(1_000)
            flush()
        }
    }

    fun flush() {
        timer = null
        if (pending.isEmpty() || !chat.transport.isOpen) return
        val items = JsonArray(pending.map { (cid, seq) -> buildJsonObject { put("cid", cid); put("seq", seq) } })
        pending.clear()
        chat.transport.send("delivered", buildJsonObject { put("items", items) })
    }
}

/**
 * ByoTalk chat client for Android and the JVM.
 *
 * @param token a user token, or `TokenSource.Provider { fetchFromYourBackend() }`; `devToken("alice")` in development.
 */
class ByoTalkChat(
    val env: String,
    token: TokenSource,
    baseUrl: String = "https://api.byotalk.com",
    realtimeUrl: String = "wss://rt.byotalk.com",
    val persistence: PersistenceAdapter = MemoryPersistence(),
    httpClient: OkHttpClient = OkHttpClient(),
    sdkName: String = "kotlin",
    /** How much of the newest unread message [unread] exposes. */
    unreadPreview: UnreadPreviewMode = UnreadPreviewMode.SENDER,
) {
    constructor(
        env: String,
        token: String,
        baseUrl: String = "https://api.byotalk.com",
        realtimeUrl: String = "wss://rt.byotalk.com",
        persistence: PersistenceAdapter = MemoryPersistence(),
    ) : this(env, TokenSource.Static(token), baseUrl, realtimeUrl, persistence)

    constructor(
        env: String,
        tokenProvider: suspend () -> String,
        baseUrl: String = "https://api.byotalk.com",
        realtimeUrl: String = "wss://rt.byotalk.com",
        persistence: PersistenceAdapter = MemoryPersistence(),
    ) : this(env, TokenSource.Provider(tokenProvider), baseUrl, realtimeUrl, persistence)

    companion object {
        const val SDK_VERSION = "0.2.0"

        /** `dev:<userId>`; accepted only by development environments with dev tokens enabled. */
        @JvmStatic
        fun devToken(userId: String) = "dev:$userId"
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    internal val loop = Dispatchers.Default.limitedParallelism(1)
    private val _errors = MutableSharedFlow<ChatException>(extraBufferCapacity = 64, onBufferOverflow = BufferOverflow.DROP_OLDEST)
    internal val scope = CoroutineScope(SupervisorJob() + loop + CoroutineExceptionHandler { _, e ->
        _errors.tryEmit(e as? ChatException ?: ChatException("internal", e.toString()))
    })
    internal val rest: RestClient
    internal val transport: Transport
    internal val outbox = Outbox(this)
    internal val receipts = ReceiptBatcher(this)

    private val convs = HashMap<String, Conversation>()
    private val loading = HashMap<String, Deferred<Conversation>>()
    private val summaryMap = LinkedHashMap<String, ConversationSummary>()
    private val _summaries = MutableStateFlow<List<ConversationSummary>>(emptyList())
    private var watchingSummaries = false
    private class PresenceWatcher(val userIds: List<String>, val cb: (Presence) -> Unit)
    private val presenceWatchers = LinkedHashMap<Int, PresenceWatcher>()
    private var presenceSeq = 0
    private var syncCursor: String? = null
    private var unreadWanted = false
    /** Counts may be missing events: the next sync is a full one (set again when a full sync fails). */
    @Volatile private var wantBaseline = false
    private val _unread = MutableStateFlow(UnreadState.EMPTY)
    private var unreadUnsub: (() -> Unit)? = null
    internal val tracker = UnreadTracker(
        me = { userId },
        requestSync = { scope.launch { scheduleBaseline() } },
        schedule = { fn -> scope.launch { fn() } },
        mode = unreadPreview,
    )
    private var lastError: ChatException? = null
    private val connectWaiters = ArrayList<CompletableDeferred<Unit>>()
    /** Work to try again on this connection, by name; dropped when it closes (the next hello does all of it). */
    private val retries = HashMap<String, Job>()
    private var refreshing: Deferred<Unit>? = null
    private var refreshAgain = false

    /** The last load of the list did not finish: the next sync loads it, even when no conversation changed. */
    private var listStale = false

    @Volatile var userId: String? = null
        private set

    init {
        if (env.isEmpty()) throw ChatException("invalid_request", "env is required", "invalid_request")
        if (token is TokenSource.Static) {
            if (token.token.isEmpty()) throw ChatException("invalid_request", "token is required", "invalid_request")
            if (token.token.startsWith("sk_")) throw ChatException(
                "invalid_request", "That is a secret key: it belongs on your server. Pass a user token instead", "invalid_request",
            )
            if (token.token.startsWith("dev:")) userId = token.token.removePrefix("dev:")
        }
        val auth = AuthManager(token)
        rest = RestClient(baseUrl, env, auth, httpClient)
        transport = Transport(realtimeUrl, env, "$sdkName/$SDK_VERSION", auth, httpClient, scope)
        transport.onError = { e ->
            lastError = e
            _errors.tryEmit(e)
        }
        transport.onState = ::onState
        transport.onHello = { scope.launch { afterHello() } }
        transport.onFrame = ::onFrame
    }

    /** disconnected → connecting → syncing → connected; reconnecting after drops; failed on auth/permission errors. */
    val connection: StateFlow<ConnectionState> get() = transport.state
    val connectionState: ConnectionState get() = transport.state.value
    val errors: SharedFlow<ChatException> = _errors

    /**
     * Unread counts for every conversation. Use `unread.value.totalUnmuted` for a badge and [formatBadge] for its text.
     * First use asks the server for a full sync, so counts are exact after a restart.
     */
    val unread: StateFlow<UnreadState>
        get() {
            if (!unreadWanted) {
                unreadWanted = true
                unreadUnsub = tracker.subscribe { _unread.value = it }
                _unread.value = tracker.get()
                if (transport.isOpen) scope.launch { syncOrRetry(full = true) }
            }
            return _unread
        }

    internal suspend fun <T> onLoop(block: suspend () -> T): T = withContext(loop) { block() }

    /** Namespaced persistence key for this environment and user. */
    internal fun key(name: String) = "byotalk:$env:${userId ?: "anon"}:$name"

    /** Returns once connected (hello received and sync finished); throws ChatException if the connection failed or was stopped. */
    suspend fun connect() {
        val w = CompletableDeferred<Unit>()
        onLoop {
            if (transport.state.value == ConnectionState.FAILED) transport.setState(ConnectionState.DISCONNECTED)
            lastError = null
            transport.start()
            if (transport.state.value == ConnectionState.CONNECTED && transport.isOpen) w.complete(Unit) else connectWaiters.add(w)
        }
        try {
            w.await()
        } finally {
            if (!w.isCompleted) scope.launch { connectWaiters.remove(w) } // the caller was cancelled
        }
    }

    private fun onState(s: ConnectionState) {
        val err = when (s) {
            ConnectionState.CONNECTED -> null
            ConnectionState.FAILED -> lastError ?: ChatException("failed", "Connection failed", "authentication")
            ConnectionState.DISCONNECTED -> ChatException("disconnected", "disconnect() was called before the connection was ready", "network")
            else -> return
        }
        val waiting = connectWaiters.toList()
        connectWaiters.clear()
        for (w in waiting) if (err == null) w.complete(Unit) else w.completeExceptionally(err)
    }

    suspend fun disconnect() = onLoop {
        receipts.flush()
        tracker.markStale()
        cancelRetries()
        transport.stop()
    }

    /** Reconnect now, resetting backoff (app came to the foreground, network came back). */
    fun reconnectNow() {
        scope.launch { transport.reconnectNow() }
    }

    /** Deletes what this user left behind (unsent messages, sync cursor). Call on sign-out, before disconnect. */
    suspend fun clearLocalData() = onLoop {
        tracker.clear()
        outbox.clear()
        syncCursor = null
        outbox.persist()
        for (k in listOf("outbox", "cursor")) persistence.delete(key(k))
    }

    // ------------------------------------------------------------------ sync after hello (docs/08 §7.2)

    private suspend fun afterHello() {
        val hello = transport.hello ?: return
        fun current() = sameConnection(hello)
        cancelRetries()
        val firstUser = userId != hello.userId
        if (userId != null && firstUser) {
            // Another user on the same client: nothing of the previous user may be shown, counted or sent.
            tracker.clear()
            wantBaseline = true
            syncCursor = null
            outbox.clear()
            for (c in convs.values) c.close()
            convs.clear()
            loading.clear()
            summaryMap.clear()
            notifySummaries()
        }
        userId = hello.userId
        if (firstUser || syncCursor == null) {
            val saved = persistence.get(key("cursor"))
            if (!current()) return
            syncCursor = saved
            outbox.load()
            if (!current()) return
            outbox.persist() // messages written before the user was known
            if (!current()) return
            for (c in convs.values) outbox.restore(c)
        }
        transport.setState(ConnectionState.SYNCING)
        outbox.flush()
        coroutineScope {
            launch { syncOrRetry(full = unreadWanted) }
            if (presenceWatchers.isNotEmpty()) launch { rewatchPresence(null) }
        }
        if (current()) transport.setState(ConnectionState.CONNECTED)
    }

    private fun sameConnection(hello: Hello?) = hello != null && transport.isOpen && transport.hello === hello

    private fun cancelRetries() {
        for (t in retries.values) t.cancel()
        retries.clear()
    }

    /** Tries again on the same connection. A refusal is final, and a closed connection starts over with its next hello. */
    private fun retryLater(name: String, attempt: Int, hello: Hello?, err: Exception, fn: suspend () -> Unit) {
        if (err is ChatException && !err.temporary) return
        if (!sameConnection(hello)) return
        retries.remove(name)?.cancel()
        retries[name] = scope.launch {
            delay(backoffDelay(attempt, 2_000, 60_000))
            retries.remove(name)
            if (sameConnection(hello)) fn()
        }
    }

    /** The socket is up, so live events keep coming; a failed sync is tried again until one succeeds. */
    private suspend fun syncOrRetry(full: Boolean = false, attempt: Int = 0) {
        val hello = transport.hello
        try {
            runSync(full)
            retries.remove("sync")?.cancel()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (attempt == 0) _errors.tryEmit(e as? ChatException ?: ChatException("internal", e.toString()))
            retryLater("sync", attempt, hello, e) { syncOrRetry(full, attempt + 1) }
        }
    }

    private suspend fun refreshOrRetry(attempt: Int = 0) {
        val hello = transport.hello
        try {
            refreshSummaries()
            retries.remove("summaries")?.cancel()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            retryLater("summaries", attempt, hello, e) { refreshOrRetry(attempt + 1) }
        }
    }

    private suspend fun resyncOrRetry(c: Conversation, attempt: Int = 0) {
        val hello = transport.hello
        try {
            c.resync()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            retryLater("live:${c.id}", attempt, hello, e) { if (convs[c.id] === c) resyncOrRetry(c, attempt + 1) }
        }
    }

    /** Internal: counts may be missing events (a conversation resync jumped ahead): ask for a full sync. */
    internal fun scheduleBaseline() {
        wantBaseline = true
        if (!transport.isOpen) return // the next hello's sync is the full one
        scope.launch { syncOrRetry() }
    }

    private val syncMutex = kotlinx.coroutines.sync.Mutex()

    /** Syncs run one at a time so an older reply never lands after a newer one. */
    private suspend fun runSync(full: Boolean = false) = syncMutex.withLock { doSync(full) }

    private suspend fun doSync(full: Boolean) {
        val user = userId
        val known = convs.keys + summaryMap.keys
        val isFull = full || wantBaseline
        wantBaseline = false
        val cursor0 = if (isFull) null else syncCursor
        val r = try {
            transport.request("sync", buildJsonObject { put("cursor", cursor0?.let(::JsonPrimitive) ?: JsonNull) }, 10_000).o()
        } catch (e: Exception) {
            if (isFull) wantBaseline = true
            throw e
        }
        if (userId != user) return // another user signed in meanwhile: this answer is not theirs
        val list = r.list("conversations").map { it.o() }
        val rows = ArrayList<UnreadSyncRow>()
        val fullReload = r.bool("fullReload")
        var stale = fullReload || listStale
        for (c in list) {
            val id = c.str("id") ?: continue
            val lastSeq = c.long("lastSeq") ?: 0
            val unread = c.long("unreadCount")?.toInt() ?: 0
            rows.add(UnreadSyncRow(id, lastSeq, unread, c.long("lastReadSeq"), (c["muted"] as? JsonPrimitive)?.contentOrNull?.toBooleanStrictOrNull()))
            val s = summaryMap[id]
            if (s == null || lastSeq > s.lastSeq) stale = true
            // While the list is watched, lastSeq moves only together with lastMessage (the refresh below).
            if (s != null) summaryMap[id] = s.copy(lastSeq = if (watchingSummaries) s.lastSeq else maxOf(s.lastSeq, lastSeq), unreadCount = unread)
        }
        // Counts first, catch-up after: the replayed message.new events are then at or below the row's lastSeq and are not counted again.
        if (fullReload) tracker.fullReload(rows) else for (row in rows) tracker.syncRow(row)
        // Gone first: a slow catch-up must not keep a removed conversation on screen.
        val gone = r.list("removed").mapTo(LinkedHashSet()) { (it as JsonPrimitive).content }
        // Livestreams can be watched without membership, so a missing one proves nothing.
        if (fullReload) gone += (known - rows.map { it.id }.toSet()).filter { (convs[it]?.type ?: summaryMap[it]?.type) != "livestream" }
        for (id in gone) {
            summaryMap.remove(id)
            tracker.removed(id)
            convs[id]?.markRemoved()
        }
        for (row in rows) {
            val conv = convs[row.id] ?: continue
            if (row.lastSeq > conv.lastSeq) runCatching { conv.catchUp() }
        }
        for (conv in convs.values.toList()) if (conv.behind) runCatching { conv.catchUp() }
        if (userId != user) return
        if (stale && watchingSummaries) refreshOrRetry() else notifySummaries()
        if (userId != user) return
        val cursor = r.str("cursor")
        syncCursor = cursor
        if (cursor != null) persistence.set(key("cursor"), cursor)
    }

    // ------------------------------------------------------------------ incoming frames

    private fun onFrame(f: JsonObject) {
        val d = f.obj("d") ?: EMPTY_JSON
        when (f.str("t")) {
            "event" -> {
                val cid = f.str("cid") ?: return
                val seq = f.long("seq") ?: return
                val e = f.str("e") ?: return
                val conv = convs[cid]
                // An opened conversation feeds the tracker itself, in seq order after any catch-up.
                conv?.applyEvent(seq, e, d)
                feedTracker(cid, seq, e, d, opened = conv != null)
                updateSummary(e, cid, seq, d)
                if (e == "conversation.created" && conv == null) notifySummaries()
            }
            "receipt" -> {
                val cid = d.str("cid")
                if (cid != null && d.str("userId") == userId) d.long("lastReadSeq")?.let { tracker.ownRead(cid, it) }
                convs[cid]?.onReceipt(d)
            }
            "typing" -> convs[d.str("cid")]?.onTyping(d.str("userId") ?: return, d.str("state") ?: return)
            "presence" -> {
                val p = json.decodeFromJsonElement(Presence.serializer(), d)
                for (w in presenceWatchers.values.toList()) if (p.userId in w.userIds) w.cb(p)
            }
            "resync_required" -> convs[d.str("cid")]?.let { c -> scope.launch { resyncOrRetry(c) } }
            "resync_hint" -> scope.launch { syncOrRetry() }
        }
    }

    private fun feedTracker(cid: String, seq: Long, e: String, d: JsonObject, opened: Boolean) {
        when (e) {
            "message.new" -> if (!opened) d["message"]?.let { trackMessage(cid, seq, toMessage(it)) }
            "message.deleted" -> if (!opened) d.long("seq")?.let { tracker.deleted(cid, it) }
            "member.removed" -> if (d.str("userId") == userId) tracker.removed(cid)
        }
    }

    /** Internal: feeds one `message.new` to the tracker (it skips own messages and seqs it already counted). */
    internal fun trackMessage(cid: String, seq: Long, m: Message) {
        val id = m.id ?: return
        tracker.message(
            UnreadMessageInput(cid, id, m.seq ?: seq, m.senderId, if (m.text == null && m.attachments.isNotEmpty()) "attachment" else "text", m.text, m.createdAt),
        )
    }

    private fun updateSummary(e: String, cid: String, seq: Long, d: JsonObject) {
        if (e == "member.removed" && d.str("userId") == userId) {
            summaryMap.remove(cid)
            if (refreshing != null) refreshAgain = true // the running refresh may still list it
            return notifySummaries()
        }
        val s = summaryMap[cid]
        if (s == null) {
            if (e == "conversation.created" || e == "message.new") scope.launch { refreshOrRetry() }
            return
        }
        // Events can be repeated or arrive after a refresh that already includes them: count each message once.
        val newer = seq > s.lastSeq
        var next = s.copy(lastSeq = maxOf(s.lastSeq, seq))
        val m = d["message"]?.let { toMessage(it) }
        if (e == "message.new" && newer && m != null) {
            next = next.copy(
                lastMessage = m, lastActivityAt = m.createdAt,
                unreadCount = if (m.senderId != userId) minOf(99, s.unreadCount + 1) else s.unreadCount,
            )
        }
        val last = s.lastMessage
        if (e == "message.updated" && m != null && last != null && m.id == last.id) next = next.copy(lastMessage = m)
        if (e == "message.deleted" && last?.id != null && d.str("id") == last.id) {
            next = next.copy(lastMessage = last.copy(text = null, attachments = emptyList(), metadata = EMPTY_JSON, deletedAt = d.str("deletedAt") ?: nowIso()))
        }
        if (e == "conversation.updated") {
            val ch = d.obj("changes")
            if (ch?.containsKey("name") == true) next = next.copy(name = ch.str("name"))
            if (ch?.containsKey("metadata") == true) next = next.copy(metadata = ch.obj("metadata") ?: EMPTY_JSON)
        }
        summaryMap[cid] = next
        notifySummaries()
    }

    /** The user read a conversation up to `seq`: clear its badge in the summaries. */
    internal fun noteRead(cid: String, seq: Long) {
        val s = summaryMap[cid] ?: return
        summaryMap[cid] = s.copy(unreadCount = if (seq >= s.lastSeq) 0 else s.unreadCount, lastReadSeq = maxOf(s.lastReadSeq, seq))
        notifySummaries()
    }

    private fun notifySummaries() {
        _summaries.value = summaryMap.values.sortedByDescending { it.lastActivityAt }
    }

    /** One refresh at a time; a request made while one runs makes it run once more. */
    private suspend fun refreshSummaries() {
        if (!watchingSummaries) return
        refreshing?.let {
            refreshAgain = true
            return it.await()
        }
        val run = scope.async(start = CoroutineStart.LAZY) {
            try {
                do {
                    refreshAgain = false
                    listStale = true
                    val user = userId
                    val page = rest.call<Page<ConversationSummary>>("GET", listOf("v1", "conversations"), mapOf("limit" to 100))
                    if (userId != user) {
                        refreshAgain = true
                        continue
                    }
                    val old = HashMap(summaryMap)
                    summaryMap.clear()
                    for (s in page.data) putSummary(s, old[s.id])
                    listStale = false
                    notifySummaries()
                } while (refreshAgain)
            } finally {
                refreshing = null
            }
        }
        refreshing = run
        run.await()
    }

    /** Keeps what live events already added when the page was read before them. */
    private fun putSummary(s: ConversationSummary, old: ConversationSummary?) {
        summaryMap[s.id] = if (old == null || old.lastSeq <= s.lastSeq) s else s.copy(
            lastSeq = old.lastSeq, lastMessage = old.lastMessage, lastActivityAt = old.lastActivityAt, unreadCount = old.unreadCount,
        )
    }

    // ------------------------------------------------------------------ conversations

    internal fun cached(id: String) = convs[id]

    internal fun dropConversation(id: String) {
        convs.remove(id)
        summaryMap.remove(id)
        tracker.removed(id)
        notifySummaries()
    }

    private suspend fun materialize(c: ServerConversation): Conversation {
        loading[c.id]?.let { return it.await() } // first: a conversation in `convs` may still be loading
        convs[c.id]?.let { return it }
        lateinit var p: Deferred<Conversation>
        p = scope.async(start = CoroutineStart.LAZY) {
            val conv = Conversation(this@ByoTalkChat, c)
            convs[c.id] = conv
            try {
                conv.loadLatest()
                outbox.restore(conv)
                val members = rest.request("GET", listOf("v1", "conversations", c.id, "members")).o()
                conv.members = json.decodeFromJsonElement(ListSerializer(Member.serializer()), members["data"] ?: JsonArray(emptyList()))
                if (transport.isOpen) runCatching { conv.catchUp() }
                conv
            } catch (e: Exception) {
                conv.close()
                convs.remove(c.id, conv)
                throw e
            } finally {
                loading.remove(c.id, p)
            }
        }
        loading[c.id] = p
        return p.await()
    }

    /** `chat.conversations.direct(...)`, `.create(...)`, `.get(...)`, `.list()`, `.watch()`. */
    val conversations = Conversations()

    inner class Conversations internal constructor() {
        /** The one-to-one conversation with `userId` (created on first use). */
        suspend fun direct(userId: String): Conversation = onLoop {
            val body = buildJsonObject {
                put("type", "direct")
                put("members", JsonArray(listOf(JsonPrimitive(userId))))
            }
            materialize(rest.call("POST", listOf("v1", "conversations"), body = body, idempotent = true))
        }

        suspend fun create(members: List<String>, name: String? = null, metadata: JsonObject? = null): Conversation = onLoop {
            val body = buildJsonObject {
                put("type", "group")
                put("members", JsonArray(members.map(::JsonPrimitive)))
                if (name != null) put("name", name)
                if (metadata != null) put("metadata", metadata)
            }
            materialize(rest.call("POST", listOf("v1", "conversations"), body = body, idempotent = true))
        }

        suspend fun get(id: String): Conversation = onLoop {
            loading[id]?.await() ?: convs[id] ?: materialize(rest.call("GET", listOf("v1", "conversations", id)))
        }

        /** One page of summaries (unreadCount, lastMessage, metadata), most recent activity first. */
        suspend fun list(limit: Int? = null, cursor: String? = null): Page<ConversationSummary> = onLoop {
            val page = rest.call<Page<ConversationSummary>>("GET", listOf("v1", "conversations"), mapOf("limit" to limit, "cursor" to cursor))
            for (s in page.data) putSummary(s, summaryMap[s.id])
            notifySummaries()
            page
        }

        /** Live list sorted by activity; kept up to date by events and sync. */
        fun watch(): StateFlow<List<ConversationSummary>> {
            scope.launch {
                watchingSummaries = true
                refreshOrRetry()
            }
            return _summaries
        }
    }

    // ------------------------------------------------------------------ presence

    val presence = PresenceApi()

    inner class PresenceApi internal constructor() {
        /** Online/offline for these users (union of all watches ≤ 200 per connection); the snapshot comes first. */
        fun watch(userIds: List<String>): Flow<Presence> = callbackFlow {
            var id = 0
            try {
                onLoop {
                    id = ++presenceSeq
                    presenceWatchers[id] = PresenceWatcher(userIds.distinct()) { trySend(it) }
                    rewatchPresence(id)
                }
                awaitClose()
            } finally {
                scope.launch {
                    presenceWatchers.remove(id)
                    rewatchPresence(null)
                }
            }
        }
    }

    private suspend fun rewatchPresence(snapshotFor: Int?, attempt: Int = 0) {
        if (!transport.isOpen) return
        val hello = transport.hello
        val union = presenceWatchers.values.flatMap { it.userIds }.distinct().take(200)
        val r = try {
            transport.request("presence.watch", buildJsonObject { put("userIds", JsonArray(union.map(::JsonPrimitive))) }).o()
        } catch (e: ChatException) {
            if (presenceWatchers.isNotEmpty()) retryLater("presence", attempt, hello, e) { rewatchPresence(null, attempt + 1) }
            return
        }
        val snapshot = json.decodeFromJsonElement(ListSerializer(Presence.serializer()), r["presence"] ?: JsonArray(emptyList()))
        for ((id, w) in presenceWatchers) {
            if (snapshotFor != null && id != snapshotFor) continue
            for (p in snapshot) if (p.userId in w.userIds) w.cb(p)
        }
    }
}
