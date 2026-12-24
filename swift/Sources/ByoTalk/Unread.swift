import Foundation

/// How much of the newest unread message the SDK exposes in `UnreadState.latest`.
public enum UnreadPreviewMode: Sendable {
    /// Sanitized one-line text.
    case full
    /// Sender id and message type only (default).
    case sender
    /// Nothing.
    case none
}

public let unreadCap = 99

/// Badge text: 0 gives "", above `max` gives "max+".
public func formatBadge(_ n: Int, max: Int = 9) -> String {
    if n <= 0 { return "" }
    return n > max ? "\(max)+" : String(n)
}

/// The whitespace set of JavaScript's `\s` (the TS reference), so every port collapses the same characters.
private func isPreviewSpace(_ v: UInt32) -> Bool {
    v == 0x20 || (0x09...0x0d).contains(v) || v == 0xa0 || v == 0x1680 || (0x2000...0x200a).contains(v)
        || v == 0x2028 || v == 0x2029 || v == 0x202f || v == 0x205f || v == 0x3000 || v == 0xfeff
}

/// C0/C1 controls and the bidi controls (ALM, LRM, RLM, embeddings/overrides, isolates).
private func isPreviewStripped(_ v: UInt32) -> Bool {
    v <= 0x1f || (0x7f...0x9f).contains(v) || v == 0x061c || v == 0x200e || v == 0x200f
        || (0x202a...0x202e).contains(v) || (0x2066...0x2069).contains(v)
}

/// One line, control and bidi characters removed, at most `max` code points.
public func sanitizePreview(_ text: String, max: Int = 120) -> String {
    var out = String.UnicodeScalarView()
    var lastSpace = false
    for u in text.unicodeScalars {
        if isPreviewSpace(u.value) {
            if !lastSpace { out.append(" ") }
            lastSpace = true
            continue
        }
        lastSpace = false
        if isPreviewStripped(u.value) { continue }
        out.append(u)
    }
    let flat = String(out).trimmingCharacters(in: CharacterSet(charactersIn: " "))
    let scalars = Array(flat.unicodeScalars)
    if scalars.count > max {
        var cut = String.UnicodeScalarView()
        cut.append(contentsOf: scalars[0..<max])
        return String(cut) + "…"
    }
    return flat
}

public struct UnreadPreview: Sendable, Equatable {
    public let conversationId: String
    public let messageId: String
    public let seq: Int
    /// nil in `.none` mode.
    public let senderId: String?
    public let type: String
    /// Only in `.full` mode, and only for text messages.
    public let text: String?
    public let createdAt: Date?
}

public struct ConversationUnread: Sendable, Equatable {
    public let id: String
    public let count: Int
    public let lastSeq: Int
    public let lastReadSeq: Int
    public let muted: Bool?
    public let preview: UnreadPreview?
}

public struct UnreadState: Sendable, Equatable {
    /// Sum over all conversations.
    public let total: Int
    /// Sum over conversations that are not muted. Use this for badges.
    public let totalUnmuted: Int
    /// True when any conversation is at the cap (99).
    public let capped: Bool
    public let stale: Bool
    /// Newest unread preview among unmuted conversations.
    public let latest: UnreadPreview?
    /// Conversations with count > 0.
    public let conversations: [ConversationUnread]
    public let byConversation: [String: ConversationUnread]

    public static let empty = UnreadState(total: 0, totalUnmuted: 0, capped: false, stale: false, latest: nil, conversations: [], byConversation: [:])
}

struct UnreadMessageInput {
    var conversationId: String
    var id: String
    var seq: Int
    var senderId: String
    var type: String?
    var text: String?
    var createdAt: Date?
}

struct UnreadSyncRow {
    var id: String
    var lastSeq: Int
    var unreadCount: Int
    var lastReadSeq: Int?
    var muted: Bool?
    var lastMessage: UnreadMessageInput?
}

/// Single source of truth for unread counts. Pure state machine; confined to one actor (the owner's).
/// Same rules and shared vectors as the TypeScript core (`test/vectors/unread.json`).
final class UnreadTracker {
    private struct Entry {
        var id: String
        var count = 0
        var lastSeq = 0
        var lastReadSeq = 0
        var muted: Bool?
        var baseSeq: Int?
        var recent: [Int] = []
        var preview: UnreadPreview?
        var previewOrder = 0
    }

    private var entries: [String: Entry] = [:]
    private var listeners: [Int: (UnreadState) -> Void] = [:]
    private var nextListener = 0
    private var changed = Set<String>()
    private var scheduled = false
    private var cache: UnreadState?
    private var stale = false
    private var syncPending = false
    private var order = 0

    private let me: () -> String?
    private let requestSync: () -> Void
    private let schedule: (@escaping () -> Void) -> Void
    private let mode: UnreadPreviewMode

    init(me: @escaping () -> String?, requestSync: @escaping () -> Void = {}, schedule: @escaping (@escaping () -> Void) -> Void = { fn in DispatchQueue.main.async(execute: fn) }, preview: UnreadPreviewMode = .sender) {
        self.me = me
        self.requestSync = requestSync
        self.schedule = schedule
        self.mode = preview
    }

    func subscribe(_ cb: @escaping (UnreadState) -> Void) -> () -> Void {
        let key = nextListener
        nextListener += 1
        listeners[key] = cb
        return { [weak self] in self?.listeners[key] = nil }
    }

    func get() -> UnreadState {
        if let cache { return cache }
        var total = 0, unmuted = 0
        var capped = false
        var latest: (UnreadPreview, Int)?
        var list: [ConversationUnread] = []
        var by: [String: ConversationUnread] = [:]
        for e in entries.values {
            let c = ConversationUnread(id: e.id, count: e.count, lastSeq: e.lastSeq, lastReadSeq: e.lastReadSeq, muted: e.muted, preview: e.preview)
            by[e.id] = c
            guard e.count > 0 else { continue }
            list.append(c)
            total += e.count
            if e.muted != true {
                unmuted += e.count
                if let p = e.preview, latest == nil || e.previewOrder > latest!.1 { latest = (p, e.previewOrder) }
            }
            if e.count >= unreadCap { capped = true }
        }
        list.sort { $0.id < $1.id }
        let s = UnreadState(total: total, totalUnmuted: unmuted, capped: capped, stale: stale, latest: latest?.0, conversations: list, byConversation: by)
        cache = s
        return s
    }

    // MARK: inputs

    func message(_ m: UnreadMessageInput) {
        var e = entry(m.conversationId)
        if m.seq <= e.lastSeq { return }
        e.lastSeq = m.seq
        if let me = me(), m.senderId == me {
            // own message: never unread
        } else {
            e.count = min(unreadCap, e.count + 1)
            e.recent.append(m.seq)
            if e.recent.count > unreadCap { e.recent.removeFirst(e.recent.count - unreadCap) }
            setPreview(&e, m, fromSync: false)
        }
        entries[e.id] = e
        touch(e.id)
    }

    func syncRow(_ row: UnreadSyncRow) {
        apply(row)
        syncPending = false
        touch(row.id)
    }

    func fullReload(_ rows: [UnreadSyncRow]) {
        var seen = Set<String>()
        for r in rows {
            apply(r)
            seen.insert(r.id)
            touch(r.id)
        }
        for id in Array(entries.keys) where !seen.contains(id) {
            entries[id] = nil
            touch(id)
        }
        stale = false
        syncPending = false
        touch("")
    }

    func ownRead(_ cid: String, _ seq: Int) {
        var e = entry(cid)
        if seq <= e.lastReadSeq { return }
        e.lastReadSeq = seq
        e.recent = e.recent.filter { $0 > seq }
        if let p = e.preview, p.seq <= seq { e.preview = nil }
        var wantSync = false
        if seq >= e.lastSeq {
            e.count = 0
            e.recent = []
            e.preview = nil
        } else if let b = e.baseSeq, seq >= b {
            e.count = e.recent.count
        } else {
            wantSync = true
        }
        entries[cid] = e
        touch(cid)
        if wantSync && !syncPending {
            syncPending = true
            requestSync()
        }
    }

    func deleted(_ cid: String, _ seq: Int) {
        guard var e = entries[cid], let i = e.recent.firstIndex(of: seq) else { return }
        e.recent.remove(at: i)
        e.count = max(0, e.count - 1)
        if e.preview?.seq == seq || e.count == 0 { e.preview = nil }
        entries[cid] = e
        touch(cid)
    }

    func removed(_ cid: String) {
        if entries.removeValue(forKey: cid) != nil { touch(cid) }
    }

    func muted(_ cid: String, _ value: Bool) {
        var e = entry(cid)
        if e.muted == value { return }
        e.muted = value
        entries[cid] = e
        touch(cid)
    }

    func markStale() {
        if stale { return }
        stale = true
        touch("")
    }

    func clear() {
        entries.removeAll()
        stale = false
        syncPending = false
        touch("")
    }

    // MARK: internals

    private func entry(_ id: String) -> Entry { entries[id] ?? Entry(id: id) }

    private func apply(_ row: UnreadSyncRow) {
        var e = entry(row.id)
        if let r = row.lastReadSeq { e.lastReadSeq = max(e.lastReadSeq, r) }
        if e.baseSeq == nil || row.lastSeq >= e.baseSeq! {
            let live = e.recent.filter { $0 > row.lastSeq }
            e.recent = live
            let server = min(max(0, row.unreadCount), max(0, row.lastSeq - e.lastReadSeq))
            e.count = min(unreadCap, server + live.count)
            e.lastSeq = max(e.lastSeq, row.lastSeq)
            e.baseSeq = row.lastSeq
        }
        if let m = row.muted { e.muted = m }
        if let lm = row.lastMessage, e.preview == nil || lm.seq > e.preview!.seq {
            setPreview(&e, lm, fromSync: true)
        }
        if e.count == 0 { e.preview = nil }
        entries[e.id] = e
    }

    private func setPreview(_ e: inout Entry, _ m: UnreadMessageInput, fromSync: Bool) {
        let type = m.type ?? "text"
        var text: String?
        if mode == .full, type == "text", let t = m.text { text = sanitizePreview(t) }
        e.preview = UnreadPreview(conversationId: e.id, messageId: m.id, seq: m.seq, senderId: mode == .none ? nil : m.senderId, type: type, text: text, createdAt: m.createdAt)
        if fromSync {
            if e.previewOrder == 0 { order += 1; e.previewOrder = order }
        } else {
            order += 1
            e.previewOrder = order
        }
    }

    private func touch(_ id: String) {
        cache = nil
        changed.insert(id)
        if scheduled { return }
        scheduled = true
        schedule { [weak self] in self?.flush() }
    }

    private func flush() {
        scheduled = false
        changed.removeAll()
        let s = get()
        for cb in listeners.values { cb(s) }
    }
}
