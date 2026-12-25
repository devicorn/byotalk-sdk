import Foundation

// One conversation: message window, gapless event application, receipts, typing (docs/09 §3–4, docs/08 §7).

private let typingExpiryMs = 6_000
private let typingThrottle: TimeInterval = 3

private struct MessagePage: Decodable {
    let data: [Message]
    let hasMore: Bool
}

@MainActor
public final class Conversation {
    public let id: String
    /// "direct" or "group"
    public let type: String
    public internal(set) var name: String?
    public internal(set) var metadata: Json
    public internal(set) var members: [Member]
    /// Unread messages here, from the shared tracker (capped at 99).
    public var unreadCount: Int { chat?.tracker.get().byConversation[id]?.count ?? 0 }
    public internal(set) var muted: Bool
    /// Last contiguous event applied.
    public internal(set) var lastSeq: Int
    public internal(set) var removed = false
    /// True while the server has messages older than the oldest one loaded; loadOlder() pages through them.
    public internal(set) var hasOlder = false
    public let messages = MessageStore()

    // The chat owns its conversations. A conversation can outlive it (a view still holds one), so this may be nil.
    private weak var chat: ByoTalkChat?

    /// The chat, kept alive for the length of one call.
    private func owner() throws -> ByoTalkChat {
        guard let chat else { throw ChatError(code: "disconnected", type: "network", message: "The ByoTalkChat of this conversation no longer exists") }
        return chat
    }
    private let emitter = Broadcaster<ConversationEvent>()
    private var typingUsers: [String: Task<Void, Never>] = [:]
    private var lastTypingSent: Date?
    private var held: [(seq: Int, e: String, d: JSON)] = []
    private var catchingUp: Task<Void, Error>?
    private var gapFailures = 0
    /// The last catch-up did not finish, so events may be missing. A timer and the next sync try again.
    private(set) var behind = false
    private var catchUpTimer: Task<Void, Never>?
    private var closed = false

    init(chat: ByoTalkChat, _ c: ServerConversation) {
        self.chat = chat
        id = c.id
        type = c.type
        name = c.name
        metadata = c.metadata ?? [:]
        members = c.members ?? []
        lastSeq = c.lastSeq
        muted = c.muted ?? false
    }

    /// Live events for this conversation; end the loop (or cancel its task) to stop listening.
    public func events() -> AsyncStream<ConversationEvent> {
        emitter.stream()
    }

    private var base: String { "/v1/conversations/\((try? seg(id)) ?? "_")" }

    // MARK: loading

    /// Loads the latest page (called once when the conversation object is created).
    @discardableResult
    public func loadLatest(limit: Int = 50) async throws -> Bool {
        let chat = try owner()
        let page: MessagePage = try await chat.rest.request("GET", "\(base)/messages", query: ["limit": String(limit)])
        messages.upsertMany(page.data)
        hasOlder = page.hasMore
        return page.hasMore
    }

    /// Older page before the oldest loaded message. Throws a ChatError with `isHistoryUnavailable` when the customer DB is down.
    public func loadOlder(limit: Int = 50) async throws -> (messages: [Message], hasMore: Bool) {
        let chat = try owner()
        guard let before = messages.oldestSeq, before > 1 else {
            hasOlder = false
            return ([], false)
        }
        let page: MessagePage = try await chat.rest.request("GET", "\(base)/messages", query: ["before": String(before), "limit": String(limit)])
        messages.upsertMany(page.data)
        hasOlder = page.hasMore
        return (page.data, page.hasMore)
    }

    // MARK: sending

    /// Returns on ack. Network problems do not throw: the message stays pending and is resent after reconnect.
    @discardableResult
    public func send(text: String? = nil, replyTo: String? = nil, attachments: [String] = [], metadata: Json? = nil) async throws -> Message {
        let chat = try owner()
        let clientMsgId = UUID().uuidString.lowercased()
        let pending = Message(id: nil, clientMsgId: clientMsgId, conversationId: id, seq: nil, senderId: chat.userId ?? "", text: text, replyTo: replyTo,
                              attachments: [], metadata: metadata ?? [:], version: 1, status: .sending, createdAt: Date())
        messages.addPending(pending)
        stopTyping()
        var payload: Json = ["cid": .string(id), "clientMsgId": .string(clientMsgId)]
        if let text { payload["text"] = .string(text) }
        if let replyTo { payload["replyTo"] = .string(replyTo) }
        if !attachments.isEmpty { payload["attachments"] = .array(attachments.map { .string($0) }) }
        if let metadata { payload["metadata"] = .object(metadata) }
        return try await chat.outbox.enqueue(OutboxEntry(clientMsgId: clientMsgId, cid: id, payload: .object(payload), createdAt: Date().timeIntervalSince1970 * 1000))
    }

    /// Retries a failed message with the same clientMsgId (dedup makes this safe).
    @discardableResult
    public func retry(_ clientMsgId: String) async throws -> Message {
        let chat = try owner()
        guard let m = messages.getByClientId(clientMsgId), m.id == nil else {
            throw ChatError(code: "not_found", type: "not_found", message: "No failed message with that clientMsgId")
        }
        messages.markSending(clientMsgId)
        return try await chat.outbox.retry(clientMsgId)
    }

    @discardableResult
    public func edit(_ messageId: String, text: String? = nil, metadata: Json? = nil) async throws -> Message {
        let chat = try owner()
        let cur = messages.get(messageId)
        let undo = messages.patch(messageId) { m in
            if let text { m.text = text }
            if let metadata { m.metadata = metadata }
            m.editedAt = Date()
        }
        do {
            let path = "/v1/messages/\(try seg(messageId))"
            let expectedVersion: Int
            if let cur { expectedVersion = cur.version } else { expectedVersion = (try await chat.rest.request("GET", path) as Message).version }
            var body: Json = ["expectedVersion": .number(Double(expectedVersion))]
            if let text { body["text"] = .string(text) }
            if let metadata { body["metadata"] = .object(metadata) }
            var m: Message = try await chat.rest.request("PATCH", path, body: .object(body))
            m.clientMsgId = cur?.clientMsgId
            messages.upsert(m)
            return m
        } catch {
            undo?()
            throw error
        }
    }

    public func delete(_ messageId: String) async throws {
        let chat = try owner()
        let undo = messages.patch(messageId) { m in
            m.text = nil
            m.attachments = []
            m.metadata = [:]
            m.deletedAt = Date()
        }
        do {
            let _: JSON = try await chat.rest.request("DELETE", "/v1/messages/\(try seg(messageId))")
        } catch {
            undo?()
            throw error
        }
    }

    /// Marks everything up to `seq` (default: latest) as read. Monotonic on the server.
    public func markRead(_ seq: Int? = nil) async throws {
        let chat = try owner()
        let target = seq ?? latestSeq
        guard target > 0 else { return }
        chat.tracker.ownRead(id, target)
        if chat.transport.isOpen {
            _ = try await chat.transport.request("read", ["cid": .string(id), "seq": .number(Double(target))])
        } else {
            let _: JSON = try await chat.rest.request("POST", "\(base)/read", body: ["seq": .number(Double(target))])
        }
        chat.noteRead(id, target)
    }

    /// Call on every keystroke; sends at most one `typing start` per 3 s.
    public func typing() {
        if let last = lastTypingSent, Date().timeIntervalSince(last) < typingThrottle { return }
        lastTypingSent = Date()
        chat?.transport.send("typing", ["cid": .string(id), "state": "start"])
    }

    /// Stops the typing indicator (e.g. on blur).
    public func stopTyping() {
        guard lastTypingSent != nil else { return }
        lastTypingSent = nil
        chat?.transport.send("typing", ["cid": .string(id), "state": "stop"])
    }

    public func addMembers(_ userIds: [String]) async throws {
        let chat = try owner()
        let _: JSON = try await chat.rest.request("POST", "\(base)/members", body: ["userIds": .array(userIds.map { .string($0) })])
    }

    public func removeMember(_ userId: String) async throws {
        let chat = try owner()
        let _: JSON = try await chat.rest.request("DELETE", "\(base)/members/\(try seg(userId))")
    }

    public func leave() async throws {
        let chat = try owner()
        try await removeMember(chat.userId ?? "")
    }

    public func mute() async throws {
        let chat = try owner()
        let _: JSON = try await chat.rest.request("PUT", "\(base)/mute")
        muted = true
        chat.tracker.muted(id, true)
    }

    public func unmute() async throws {
        let chat = try owner()
        let _: JSON = try await chat.rest.request("DELETE", "\(base)/mute")
        muted = false
        chat.tracker.muted(id, false)
    }

    /// Renames or replaces metadata; everyone (including this object) picks it up from `conversation.updated`.
    public func update(name: String? = nil, metadata: Json? = nil) async throws {
        let chat = try owner()
        var body: Json = [:]
        if let name { body["name"] = .string(name) }
        if let metadata { body["metadata"] = .object(metadata) }
        let _: JSON = try await chat.rest.request("PATCH", base, body: .object(body))
    }

    /// Members whose read watermark is at or past `seq` (excluding the sender of that message).
    public func readBy(_ seq: Int) -> [String] {
        let sender = messages.items.first { $0.seq == seq }?.senderId
        return members.filter { ($0.lastReadSeq ?? 0) >= seq && $0.userId != sender }.map(\.userId)
    }

    public var typingUserIds: [String] { typingUsers.keys.sorted() }

    private var latestSeq: Int {
        max(messages.items.compactMap(\.seq).max() ?? 0, lastSeq)
    }

    // MARK: incoming (called by the chat)

    /// Applies one stream event in seq order; holds it and catches up when there is a gap.
    func applyEvent(_ seq: Int, _ e: String, _ d: JSON) {
        if seq <= lastSeq || closed { return }
        if catchingUp != nil || seq > lastSeq + 1 {
            held.append((seq, e, d))
            if catchingUp == nil { Task { try? await catchUp() } }
            return
        }
        apply(seq, e, d)
    }

    private func apply(_ seq: Int, _ e: String, _ d: JSON) {
        lastSeq = seq
        switch e {
        case "message.new":
            guard let m = try? d["message"]?.decode(Message.self) else { return }
            messages.upsert(m)
            if let mid = m.id {
                chat?.tracker.message(UnreadMessageInput(conversationId: id, id: mid, seq: m.seq ?? seq, senderId: m.senderId, type: (m.text == nil && !m.attachments.isEmpty) ? "attachment" : "text", text: m.text, createdAt: m.createdAt))
            }
            if m.senderId != chat?.userId {
                chat?.receipts.delivered(id, seq)
                clearTyping(m.senderId)
            }
            emitter.yield(.messageNew(messages.get(m.id!) ?? m))
        case "message.updated":
            guard let m = try? d["message"]?.decode(Message.self) else { return }
            messages.upsert(m)
            emitter.yield(.messageUpdated(messages.get(m.id!) ?? m))
        case "message.deleted":
            guard let mid = d["id"]?.string else { return }
            if let ms = messages.get(mid)?.seq { chat?.tracker.deleted(id, ms) }
            _ = messages.patch(mid) { m in
                m.text = nil
                m.attachments = []
                m.metadata = [:]
                m.deletedAt = d["deletedAt"]?.string.flatMap(parseDate) ?? Date()
            }
            if let m = messages.get(mid) { emitter.yield(.messageDeleted(m)) }
        case "member.added":
            guard let ev = try? d.decode(MemberEvent.self) else { return }
            for u in ev.userIds ?? [] where !members.contains(where: { $0.userId == u }) {
                members.append(Member(userId: u, role: "member"))
            }
            emitter.yield(.memberAdded(ev))
        case "member.removed":
            guard let ev = try? d.decode(MemberEvent.self) else { return }
            members.removeAll { $0.userId == ev.userId }
            emitter.yield(.memberRemoved(ev))
            if ev.userId == chat?.userId { markRemoved() }
        case "conversation.created":
            if let ms = try? d["conversation"]?["members"]?.decode([Member].self) { members = ms }
        case "conversation.updated":
            if let n = d["changes"]?["name"] { name = n.string }
            if let md = d["changes"]?["metadata"] { metadata = md.object ?? [:] }
            emitter.yield(.updated)
        default:
            return
        }
    }

    /// Fetches events after lastSeq (and applies held live events); 410 → reload the latest page.
    func catchUp() async throws {
        if let catchingUp { return try await catchingUp.value }
        let task = Task { try await runCatchUp() }
        catchingUp = task
        try await task.value
    }

    private func runCatchUp() async throws {
        defer {
            catchingUp = nil
            if behind { scheduleCatchUp() }
        }
        do {
            try await fetchMissedEvents()
            behind = drain()
        } catch {
            behind = true
            // Not a member any more, deleted, signed out: asking again cannot help.
            if let e = error as? ChatError, !e.retryable, !["timeout", "network"].contains(e.code) {
                held = []
                gapFailures = 0
                behind = false
            }
            throw error
        }
    }

    /// Applies held events in order; true when there is still a gap before one of them.
    private func drain() -> Bool {
        let pending = held.sorted { $0.seq < $1.seq }
        held = []
        for h in pending {
            if h.seq == lastSeq + 1 { apply(h.seq, h.e, h.d) } else if h.seq > lastSeq { held.append(h) }
        }
        if !held.isEmpty { gapFailures += 1 }
        return !held.isEmpty
    }

    private func scheduleCatchUp() {
        if catchUpTimer != nil || removed || closed { return }
        let ms = Int(backoffDelay(gapFailures, base: 500, cap: 15_000))
        catchUpTimer = Task { [weak self] in
            await sleep(ms: ms)
            guard !Task.isCancelled, let self else { return }
            self.catchUpTimer = nil
            if !self.removed, !self.closed, self.chat?.transport.isOpen == true { try? await self.catchUp() }
        }
    }

    /// The chat no longer uses this object (another user signed in).
    func close() {
        closed = true
        catchUpTimer?.cancel()
        catchUpTimer = nil
        held = []
        emitter.finish()
    }

    private struct EventPage: Decodable {
        let data: [JSON]
        let hasMore: Bool
    }

    private func fetchMissedEvents() async throws {
        let chat = try owner()
        do {
            while true {
                let before = lastSeq
                let page: EventPage = try await chat.rest.request("GET", "\(base)/events", query: ["after": String(lastSeq), "limit": "200"])
                for ev in page.data {
                    guard var d = ev.object, let seq = d["seq"]?.int, let type = d["type"]?.string else { continue }
                    d["seq"] = nil
                    d["type"] = nil
                    if seq == lastSeq + 1 { apply(seq, type, .object(d)) }
                }
                if !page.hasMore || lastSeq == before { break } // no progress: never spin
            }
            gapFailures = 0
        } catch let e as ChatError where e.code == "resync_required" {
            try await resync()
        } catch {
            gapFailures += 1
            if gapFailures >= 3 { try await resync() } else { throw error }
        }
    }

    /// resync_required: drop the window, reload the latest page, continue from the server's lastSeq.
    func resync() async throws {
        let chat = try owner()
        let c: ServerConversation = try await chat.rest.request("GET", base)
        // Both answers first: a failed second request must not leave an empty window.
        let page: MessagePage = try await chat.rest.request("GET", "\(base)/messages", query: ["limit": "50"])
        messages.clear()
        lastSeq = c.lastSeq
        members = (c.members ?? []).map { m in
            var merged = m
            if let known = members.first(where: { $0.userId == m.userId }) {
                merged.lastReadSeq = known.lastReadSeq
                merged.lastDeliveredSeq = known.lastDeliveredSeq
            }
            return merged
        }
        messages.upsertMany(page.data)
        hasOlder = page.hasMore
        held.removeAll { $0.seq <= lastSeq }
        gapFailures = 0
        // Events between the old and the new lastSeq were skipped: their messages were never counted.
        chat.scheduleBaseline()
    }

    func onReceipt(userId: String, lastReadSeq: Int?, lastDeliveredSeq: Int?) {
        var i = members.firstIndex { $0.userId == userId }
        if i == nil {
            members.append(Member(userId: userId, role: "member"))
            i = members.count - 1
        }
        var m = members[i!]
        if let r = lastReadSeq { m.lastReadSeq = max(m.lastReadSeq ?? 0, r) }
        if let dl = lastDeliveredSeq { m.lastDeliveredSeq = max(m.lastDeliveredSeq ?? 0, dl) }
        if let r = m.lastReadSeq, (m.lastDeliveredSeq ?? 0) < r { m.lastDeliveredSeq = r }
        members[i!] = m
        emitter.yield(.receipt(Receipt(userId: userId, lastReadSeq: m.lastReadSeq ?? 0, lastDeliveredSeq: m.lastDeliveredSeq ?? 0)))
    }

    func onTyping(userId: String, state: String) {
        if userId == chat?.userId { return }
        if state == "stop" { return clearTyping(userId) }
        typingUsers[userId]?.cancel()
        typingUsers[userId] = Task { [weak self] in
            await sleep(ms: typingExpiryMs)
            if !Task.isCancelled { self?.clearTyping(userId) }
        }
        emitter.yield(.typing(typingUserIds))
    }

    private func clearTyping(_ userId: String) {
        guard let t = typingUsers.removeValue(forKey: userId) else { return }
        t.cancel()
        emitter.yield(.typing(typingUserIds))
    }

    func emitFailed(_ m: Message) {
        emitter.yield(.messageFailed(m))
    }

    func markRemoved() {
        if removed { return }
        removed = true
        emitter.yield(.removed)
        chat?.dropConversation(id)
    }
}

extension Member {
    init(userId: String, role: String) {
        self.userId = userId
        self.role = role
    }
}
