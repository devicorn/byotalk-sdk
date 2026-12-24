package com.byotalk

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.int
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.longOrNull
import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue

class UnreadTest {
    private fun vectorFile(): File {
        var dir: File? = File("").absoluteFile
        while (dir != null) {
            val f = File(dir, "test/vectors/unread.json")
            if (f.exists()) return f
            dir = dir.parentFile
        }
        error("unread.json not found")
    }

    private fun JsonObject.s(k: String) = this[k]?.jsonPrimitive?.contentOrNull
    private fun JsonObject.l(k: String) = this[k]?.jsonPrimitive?.longOrNull

    private fun row(o: JsonObject) = UnreadSyncRow(
        id = o.s("id")!!,
        lastSeq = o.l("lastSeq") ?: 0,
        unreadCount = o["unreadCount"]?.jsonPrimitive?.intOrNull ?: 0,
        lastReadSeq = o.l("lastReadSeq"),
        muted = o["muted"]?.jsonPrimitive?.contentOrNull?.toBooleanStrictOrNull(),
    )

    @Test fun vectors() {
        val root = Json.parseToJsonElement(vectorFile().readText()).jsonObject
        val mode = when (root.s("preview")) { "full" -> UnreadPreviewMode.FULL; "none" -> UnreadPreviewMode.NONE; else -> UnreadPreviewMode.SENDER }
        val cases = root["cases"]!!.jsonArray
        assertTrue(cases.size >= 19)
        for (ce in cases) {
            val c = ce.jsonObject
            val name = c.s("name")!!
            val me = c.s("me")!!
            var syncRequests = 0
            val t = UnreadTracker(me = { me }, requestSync = { syncRequests++ }, schedule = { it() }, mode = mode)
            val steps = ArrayList<JsonObject>(c["steps"]!!.jsonArray.map { it.jsonObject })
            c["repeat"]?.jsonObject?.let { r ->
                for (s in r.l("from")!!..r.l("to")!!) {
                    steps.add(Json.parseToJsonElement("""{"op":"message","cid":"${r.s("cid")}","id":"m$s","seq":$s,"sender":"${r.s("sender")}"}""").jsonObject)
                }
            }
            for (s in steps) {
                when (val op = s.s("op")) {
                    "message" -> {
                        val tr = s["textRepeat"]?.jsonObject
                        val text = if (tr != null) tr.s("unit")!!.repeat(tr["times"]!!.jsonPrimitive.int) else s.s("text")
                        t.message(UnreadMessageInput(s.s("cid")!!, s.s("id")!!, s.l("seq")!!, s.s("sender")!!, null, text))
                    }
                    "syncRow" -> t.syncRow(row(s))
                    "fullReload" -> t.fullReload(s["rows"]!!.jsonArray.map { row(it.jsonObject) })
                    "ownRead" -> t.ownRead(s.s("cid")!!, s.l("seq")!!)
                    "deleted" -> t.deleted(s.s("cid")!!, s.l("seq")!!)
                    "removed" -> t.removed(s.s("cid")!!)
                    "muted" -> t.muted(s.s("cid")!!, s["muted"]!!.jsonPrimitive.boolean)
                    else -> error("unknown op $op")
                }
            }
            val st = t.get()
            val e = c["expect"]!!.jsonObject
            assertEquals(e["total"]!!.jsonPrimitive.int, st.total, "$name total")
            assertEquals(e["totalUnmuted"]!!.jsonPrimitive.int, st.totalUnmuted, "$name unmuted")
            assertEquals(e["capped"]!!.jsonPrimitive.boolean, st.capped, "$name capped")
            assertEquals(e["syncRequests"]!!.jsonPrimitive.int, syncRequests, "$name syncRequests")
            assertEquals(e.l("latestSeq"), st.latest?.seq, "$name latestSeq")
            e.s("latestConversation")?.let { assertEquals(it, st.latest?.conversationId, "$name latestConversation") }
            e.s("latestText")?.let { assertEquals(it, st.latest?.text, "$name latestText") }
            e["latestTextCodePoints"]?.jsonPrimitive?.int?.let {
                val txt = st.latest?.text ?: ""
                assertEquals(it, txt.codePointCount(0, txt.length), "$name codepoints")
            }
            for ((cid, w) in e["byConversation"]!!.jsonObject) {
                val got = st.byConversation[cid] ?: error("$name missing $cid")
                val wo = w.jsonObject
                assertEquals(wo["count"]!!.jsonPrimitive.int, got.count, "$name $cid count")
                assertEquals(wo.l("lastSeq"), got.lastSeq, "$name $cid lastSeq")
                assertEquals(wo.l("lastReadSeq"), got.lastReadSeq, "$name $cid lastReadSeq")
            }
        }
    }

    @Test fun formatBadgeCases() {
        assertEquals("", formatBadge(0))
        assertEquals("", formatBadge(-3))
        assertEquals("3", formatBadge(3))
        assertEquals("9", formatBadge(9))
        assertEquals("9+", formatBadge(10))
        assertEquals("99", formatBadge(99, 99))
        assertEquals("99+", formatBadge(100, 99))
    }

    @Test fun sanitizeStripsControlAndBidi() {
        assertEquals("ab c", sanitizePreview("a‮b\n\nc\u0007"))
    }

    @Test fun previewModes() {
        fun mk(m: UnreadPreviewMode) = UnreadTracker(me = { "me" }, schedule = { it() }, mode = m)
        val m = UnreadMessageInput("c", "m", 1, "bob", null, "secret")
        val a = mk(UnreadPreviewMode.SENDER); a.message(m)
        assertEquals("bob", a.get().latest?.senderId)
        assertNull(a.get().latest?.text)
        val b = mk(UnreadPreviewMode.NONE); b.message(m)
        assertNull(b.get().latest?.senderId)
        assertNull(b.get().latest?.text)
    }

    @Test fun getIsStableUntilChange() {
        val t = UnreadTracker(me = { "me" }, schedule = { it() })
        assertSame(t.get(), t.get())
    }
}
