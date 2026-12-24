package com.byotalk

/** How much of the newest unread message the SDK exposes in [UnreadState.latest]. */
enum class UnreadPreviewMode {
    /** Sanitized one-line text. */
    FULL,

    /** Sender id and message type only (default). */
    SENDER,

    /** Nothing. */
    NONE,
}

const val UNREAD_CAP = 99

/** Badge text: 0 gives "", above [max] gives "max+". */
fun formatBadge(n: Int, max: Int = 9): String {
    if (n <= 0) return ""
    return if (n > max) "$max+" else n.toString()
}

/** The whitespace set of JavaScript's `\s` (the TS reference), so every port collapses the same characters. */
private fun isPreviewSpace(cp: Int): Boolean =
    cp == 0x20 || cp in 0x09..0x0d || cp == 0xa0 || cp == 0x1680 || cp in 0x2000..0x200a ||
        cp == 0x2028 || cp == 0x2029 || cp == 0x202f || cp == 0x205f || cp == 0x3000 || cp == 0xfeff

/** C0/C1 controls and the bidi controls (ALM, LRM, RLM, embeddings/overrides, isolates). */
private fun isPreviewStripped(cp: Int): Boolean =
    cp <= 0x1f || cp in 0x7f..0x9f || cp == 0x061c || cp == 0x200e || cp == 0x200f ||
        cp in 0x202a..0x202e || cp in 0x2066..0x2069

/** One line, control and bidi characters removed, at most [max] code points. */
fun sanitizePreview(text: String, max: Int = 120): String {
    val out = StringBuilder()
    var lastSpace = false
    var i = 0
    while (i < text.length) {
        val cp = text.codePointAt(i)
        i += Character.charCount(cp)
        if (isPreviewSpace(cp)) {
            if (!lastSpace) out.append(' ')
            lastSpace = true
            continue
        }
        lastSpace = false
        if (isPreviewStripped(cp)) continue
        out.appendCodePoint(cp)
    }
    val flat = out.toString().trim(' ')
    val count = flat.codePointCount(0, flat.length)
    if (count > max) return flat.substring(0, flat.offsetByCodePoints(0, max)) + "…"
    return flat
}

data class UnreadPreview(
    val conversationId: String,
    val messageId: String,
    val seq: Long,
    /** null in [UnreadPreviewMode.NONE]. */
    val senderId: String?,
    val type: String,
    /** Only in [UnreadPreviewMode.FULL], and only for text messages. */
    val text: String?,
    val createdAt: String?,
)

data class ConversationUnread(
    val id: String,
    val count: Int,
    val lastSeq: Long,
    val lastReadSeq: Long,
    val muted: Boolean?,
    val preview: UnreadPreview?,
)

data class UnreadState(
    /** Sum over all conversations. */
    val total: Int,
    /** Sum over conversations that are not muted. Use this for badges. */
    val totalUnmuted: Int,
    /** True when any conversation is at the cap (99). */
    val capped: Boolean,
    val stale: Boolean,
    /** Newest unread preview among unmuted conversations. */
    val latest: UnreadPreview?,
    /** Conversations with count > 0. */
    val conversations: List<ConversationUnread>,
    val byConversation: Map<String, ConversationUnread>,
) {
    companion object {
        val EMPTY = UnreadState(0, 0, false, false, null, emptyList(), emptyMap())
    }
}

internal data class UnreadMessageInput(
    val conversationId: String,
    val id: String,
    val seq: Long,
    val senderId: String,
    val type: String? = null,
    val text: String? = null,
    val createdAt: String? = null,
)

internal data class UnreadSyncRow(
    val id: String,
    val lastSeq: Long,
    val unreadCount: Int,
    val lastReadSeq: Long? = null,
    val muted: Boolean? = null,
    val lastMessage: UnreadMessageInput? = null,
)

/**
 * Single source of truth for unread counts. Pure state machine.
 * Same rules and shared vectors as the TypeScript core (`test/vectors/unread.json`).
 * Inputs come from the chat loop; [get] may be read from any thread, so every method is synchronized.
 */
internal class UnreadTracker(
    private val me: () -> String?,
    private val requestSync: () -> Unit = {},
    private val schedule: ((() -> Unit)) -> Unit,
    private val mode: UnreadPreviewMode = UnreadPreviewMode.SENDER,
) {
    private class Entry(val id: String) {
        var count = 0
        var lastSeq = 0L
        var lastReadSeq = 0L
        var muted: Boolean? = null
        var baseSeq: Long? = null
        var recent: MutableList<Long> = mutableListOf()
        var preview: UnreadPreview? = null
        var previewOrder = 0
    }

    private val entries = HashMap<String, Entry>()
    private val listeners = LinkedHashMap<Int, (UnreadState) -> Unit>()
    private var nextListener = 0
    private var scheduled = false
    private var cache: UnreadState? = null
    private var stale = false
    private var syncPending = false
    private var order = 0

    @Synchronized
    fun subscribe(cb: (UnreadState) -> Unit): () -> Unit {
        val key = nextListener++
        listeners[key] = cb
        return { synchronized(this) { listeners.remove(key) } }
    }

    @Synchronized
    fun get(): UnreadState {
        cache?.let { return it }
        var total = 0
        var unmuted = 0
        var capped = false
        var latest: UnreadPreview? = null
        var latestOrder = -1
        val list = ArrayList<ConversationUnread>()
        val by = HashMap<String, ConversationUnread>()
        for (e in entries.values) {
            val c = ConversationUnread(e.id, e.count, e.lastSeq, e.lastReadSeq, e.muted, e.preview)
            by[e.id] = c
            if (e.count <= 0) continue
            list.add(c)
            total += e.count
            if (e.muted != true) {
                unmuted += e.count
                val p = e.preview
                if (p != null && e.previewOrder > latestOrder) {
                    latest = p
                    latestOrder = e.previewOrder
                }
            }
            if (e.count >= UNREAD_CAP) capped = true
        }
        list.sortBy { it.id }
        val s = UnreadState(total, unmuted, capped, stale, latest, list, by)
        cache = s
        return s
    }

    // inputs

    @Synchronized
    fun message(m: UnreadMessageInput) {
        val e = entry(m.conversationId)
        if (m.seq <= e.lastSeq) return
        e.lastSeq = m.seq
        val mine = me()
        if (mine != null && m.senderId == mine) {
            // own message: never unread
        } else {
            e.count = minOf(UNREAD_CAP, e.count + 1)
            e.recent.add(m.seq)
            while (e.recent.size > UNREAD_CAP) e.recent.removeAt(0)
            setPreview(e, m, fromSync = false)
        }
        entries[e.id] = e
        touch()
    }

    @Synchronized
    fun syncRow(row: UnreadSyncRow) {
        apply(row)
        syncPending = false
        touch()
    }

    @Synchronized
    fun fullReload(rows: List<UnreadSyncRow>) {
        val seen = HashSet<String>()
        for (r in rows) {
            apply(r)
            seen.add(r.id)
        }
        entries.keys.retainAll(seen)
        stale = false
        syncPending = false
        touch()
    }

    @Synchronized
    fun ownRead(cid: String, seq: Long) {
        val e = entry(cid)
        if (seq <= e.lastReadSeq) return
        e.lastReadSeq = seq
        e.recent = e.recent.filter { it > seq }.toMutableList()
        e.preview?.let { if (it.seq <= seq) e.preview = null }
        var wantSync = false
        val base = e.baseSeq
        if (seq >= e.lastSeq) {
            e.count = 0
            e.recent = mutableListOf()
            e.preview = null
        } else if (base != null && seq >= base) {
            e.count = e.recent.size
        } else {
            wantSync = true
        }
        entries[cid] = e
        touch()
        if (wantSync && !syncPending) {
            syncPending = true
            requestSync()
        }
    }

    @Synchronized
    fun deleted(cid: String, seq: Long) {
        val e = entries[cid] ?: return
        val i = e.recent.indexOf(seq)
        if (i < 0) return
        e.recent.removeAt(i)
        e.count = maxOf(0, e.count - 1)
        if (e.preview?.seq == seq || e.count == 0) e.preview = null
        touch()
    }

    @Synchronized
    fun removed(cid: String) {
        if (entries.remove(cid) != null) touch()
    }

    @Synchronized
    fun muted(cid: String, value: Boolean) {
        val e = entry(cid)
        if (e.muted == value) return
        e.muted = value
        entries[cid] = e
        touch()
    }

    @Synchronized
    fun markStale() {
        if (stale) return
        stale = true
        touch()
    }

    @Synchronized
    fun clear() {
        entries.clear()
        stale = false
        syncPending = false
        touch()
    }

    // internals

    private fun entry(id: String): Entry = entries[id] ?: Entry(id)

    private fun apply(row: UnreadSyncRow) {
        val e = entry(row.id)
        row.lastReadSeq?.let { e.lastReadSeq = maxOf(e.lastReadSeq, it) }
        val base = e.baseSeq
        if (base == null || row.lastSeq >= base) {
            val live = e.recent.filter { it > row.lastSeq }.toMutableList()
            e.recent = live
            val server = minOf(maxOf(0, row.unreadCount).toLong(), maxOf(0L, row.lastSeq - e.lastReadSeq)).toInt()
            e.count = minOf(UNREAD_CAP, server + live.size)
            e.lastSeq = maxOf(e.lastSeq, row.lastSeq)
            e.baseSeq = row.lastSeq
        }
        row.muted?.let { e.muted = it }
        val lm = row.lastMessage
        if (lm != null) {
            val p = e.preview
            if (p == null || lm.seq > p.seq) setPreview(e, lm, fromSync = true)
        }
        if (e.count == 0) e.preview = null
        entries[e.id] = e
    }

    private fun setPreview(e: Entry, m: UnreadMessageInput, fromSync: Boolean) {
        val type = m.type ?: "text"
        var text: String? = null
        val raw = m.text
        if (mode == UnreadPreviewMode.FULL && type == "text" && raw != null) text = sanitizePreview(raw)
        e.preview = UnreadPreview(
            e.id, m.id, m.seq,
            if (mode == UnreadPreviewMode.NONE) null else m.senderId,
            type, text, m.createdAt,
        )
        if (fromSync) {
            if (e.previewOrder == 0) {
                order += 1
                e.previewOrder = order
            }
        } else {
            order += 1
            e.previewOrder = order
        }
    }

    private fun touch() {
        cache = null
        if (scheduled) return
        scheduled = true
        schedule { flush() }
    }

    private fun flush() {
        val (s, cbs) = synchronized(this) {
            scheduled = false
            get() to listeners.values.toList()
        }
        for (cb in cbs) runCatching { cb(s) }
    }
}
