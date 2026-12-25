import Foundation

// The client: connection machine, sync engine, outbox, receipts, presence (docs/09-SDK-DESIGN.md §3–4).

private struct SyncResult: Decodable {
    struct Item: Decodable {
        let id: String
        let lastSeq: Int
        let unreadCount: Int
        let lastReadSeq: Int?
        let muted: Bool?
    }

    let conversations: [Item]
    let removed: [String]
    let cursor: String
    let fullReload: Bool
}

@MainActor
public final class ByoTalkChat {
    public nonisolated static let sdkVersion = "0.2.0"

    /// `dev:<userId>`; accepted only by development environments with dev tokens enabled.
    public nonisolated static func devToken(_ userId: String) -> String {
        "dev:\(userId)"
    }

    public let env: String
    let rest: RestClient
    let transport: Transport
    let persistence: PersistenceAdapter
    private(set) lazy var outbox = Outbox(chat: self)
    private(set) lazy var receipts = ReceiptBatcher(chat: self)
    private(set) lazy var tracker = UnreadTracker(
        me: { [weak self] in self?.userId },
        requestSync: { [weak self] in Task { @MainActor in self?.scheduleBaseline() } },
        preview: unreadPreview
    )
    private let unreadPreview: UnreadPreviewMode
    private var unreadWanted = false
    /// Counts may be missing events: the next sync is a full one (set again when a full sync fails).
    private var wantBaseline = false
    private let unreadWatchers = Broadcaster<UnreadState>()
    private var unreadUnsub: (() -> Void)?
    private let states = Broadcaster<ConnectionState>()
    private let errorStream = Broadcaster<ChatError>()
    private var convs: [String: Conversation] = [:]
    private var loading: [String: Task<Conversation, Error>] = [:]
    private var summaries: [String: ConversationSummary] = [:]
    private let summaryWatchers = Broadcaster<[ConversationSummary]>()
    private var presenceWatchers: [Int: (userIds: Set<String>, cont: AsyncStream<Presence>.Continuation)] = [:]
    private var presenceSeq = 0
    private var syncCursor: String?
    private var connectWaiters: [CheckedContinuation<Void, Error>] = []
    public private(set) var userId: String?

    /// - Parameters:
    ///   - token: a user token, or a function returning one (called before expiry and after token_expired). Never a secret key.
    public init(
        env: String,
        token: TokenSource,
        baseURL: URL = URL(string: "https://api.byotalk.com")!,
        realtimeURL: URL = URL(string: "wss://rt.byotalk.com")!,
        persistence: PersistenceAdapter = MemoryPersistence(),
        unreadPreview: UnreadPreviewMode = .sender
    ) throws {
        self.unreadPreview = unreadPreview
        if env.isEmpty { throw ChatError(code: "invalid_request", type: "invalid_request", message: "env is required") }
        if case .token(let t) = token {
            if t.isEmpty { throw ChatError(code: "invalid_request", type: "invalid_request", message: "token is required") }
            if t.hasPrefix("sk_") {
                throw ChatError(code: "invalid_request", type: "invalid_request",
                                message: "That is a secret key: it belongs on your server. Pass a user token (ChatServer.createToken) instead")
            }
            if t.hasPrefix("dev:") { userId = String(t.dropFirst(4)) }
        }
        self.env = env
        let auth = AuthManager(token)
        rest = RestClient(baseURL: baseURL, env: env, auth: auth)
        transport = Transport(realtimeURL: realtimeURL, env: env, sdk: "swift/\(Self.sdkVersion)", auth: auth)
        self.persistence = persistence

        transport.onState = { [weak self] s in
            self?.states.yield(s)
        }
        transport.onError = { [weak self] e in
            guard let self else { return }
            self.errorStream.yield(e)
            // `failed` is always followed by its error: connect() must report the real reason.
            if self.transport.state == .failed { self.rejectConnect(e) }
        }
        transport.onHello = { [weak self] in
            Task { await self?.afterHello() }
        }
        transport.onFrame = { [weak self] f in self?.onFrame(f) }
    }

    public var connectionState: ConnectionState { transport.state }

    /// Current state now, then every change.
    public func connectionStates() -> AsyncStream<ConnectionState> {
        states.stream(initial: transport.state)
    }

    /// Errors not tied to a call you made (server errors, token refresh failures, connection failures).
    public func errors() -> AsyncStream<ChatError> {
        errorStream.stream()
    }

    /// Namespaced persistence key for this environment and user.
    func key(_ name: String) -> String {
        "byotalk:\(env):\(userId ?? "anon"):\(name)"
    }

    /// Returns once connected (hello received and sync finished).
    public func connect() async throws {
        if transport.state == .connected { return }
        try await withCheckedThrowingContinuation { (c: CheckedContinuation<Void, Error>) in
            connectWaiters.append(c)
            transport.start()
        }
    }

    /// Unread counts across all conversations. Use `unread.totalUnmuted` for a badge. Starts a full sync on first use.
    public var unread: UnreadState {
        wantUnread()
        return tracker.get()
    }

    /// Emits the current state, then every change. Counts only (no notifications are shown by the SDK).
    public func unreadUpdates() -> AsyncStream<UnreadState> {
        wantUnread()
        return unreadWatchers.stream(.bufferingNewest(1), initial: tracker.get())
    }

    private func wantUnread() {
        if unreadWanted { return }
        unreadWanted = true
        unreadUnsub = tracker.subscribe { [weak self] s in self?.unreadWatchers.yield(s) }
        if transport.isOpen { Task { await syncOrRetry(full: true) } }
    }

    /// Deletes what this user left behind (unsent messages, sync cursor, counts). Call on sign-out, before disconnect.
    public func clearLocalData() async {
        tracker.clear()
        outbox.clear()
        syncCursor = nil
        await outbox.settled()
        for k in ["outbox", "cursor"] { await persistence.delete(key(k)) }
    }

    /// Closes the socket; unsent messages stay in the outbox until the next connect.
    public func disconnect() {
        receipts.flush()
        tracker.markStale()
        transport.stop()
        for t in retries.values { t.cancel() }
        retries = [:]
        rejectConnect(ChatError(code: "disconnected", type: "network", message: "disconnect() was called before the connection was ready"))
    }

    /// Reconnect now (the SDK already does this on network return and app foreground).
    public func reconnectNow() {
        transport.reconnectNow()
    }

    private func rejectConnect(_ e: ChatError) {
        let waiters = connectWaiters
        connectWaiters = []
        for w in waiters { w.resume(throwing: e) }
    }

    // MARK: sync after hello (docs/08 §7.2)

    private func afterHello() async {
        guard let hello = transport.hello, let socket = transport.ws else { return }
        /// False once this socket closed or another one replaced it: its work must not touch the new session.
        func current() -> Bool { transport.isOpen && transport.ws === socket }
        let firstUser = userId != hello.userId
        if let prev = userId, prev != hello.userId {
            // Another user on the same client: nothing of the previous one may show or be sent, then a full sync.
            tracker.clear()
            wantBaseline = true
            syncCursor = nil
            outbox.clear()
            for conv in convs.values { conv.close() }
            convs = [:]
            loading = [:]
            summaries = [:]
            notifySummaries()
        }
        userId = hello.userId
        if firstUser || syncCursor == nil {
            let cursor = await persistence.get(key("cursor"))
            guard current() else { return }
            syncCursor = cursor
            await outbox.load()
            guard current() else { return }
            outbox.persist() // messages written before the first hello had no user to be stored under
            for conv in convs.values { outbox.restore(conv) }
        }
        transport.setState(.syncing)
        // A failed sync still leaves the socket up: live events are served while it is tried again.
        async let synced: Void = syncOrRetry(full: unreadWanted)
        async let flushed: Void = outbox.flush()
        async let watched: Void = rewatchPresence()
        _ = await (synced, flushed, watched)
        guard current() else { return }
        transport.setState(.connected)
        let waiters = connectWaiters
        connectWaiters = []
        for w in waiters { w.resume() }
    }

    private func syncOrRetry(full: Bool = false, attempt: Int = 0) async {
        do {
            try await runSync(full: full)
        } catch {
            retryLater("sync", attempt, error) { [weak self] in await self?.syncOrRetry(full: full, attempt: attempt + 1) }
        }
    }

    /// Runs `work` again after a delay, only while the same connection is still open (a new hello starts over anyway).
    private func retryLater(_ name: String, _ attempt: Int, _ error: Error, _ work: @escaping @MainActor () async -> Void) {
        if let e = error as? ChatError, !e.retryable, !["timeout", "network"].contains(e.code) { return }
        guard transport.isOpen, let socket = transport.ws else { return }
        retries[name]?.cancel()
        retries[name] = Task { [weak self] in
            await sleep(ms: Int(backoffDelay(attempt, base: 2_000, cap: 60_000)))
            guard !Task.isCancelled, let self else { return }
            self.retries[name] = nil
            if self.transport.isOpen, self.transport.ws === socket { await work() }
        }
    }

    /// Internal: counts may be missing events (a conversation resync jumped ahead): ask for a full sync.
    func scheduleBaseline() {
        wantBaseline = true
        guard transport.isOpen else { return } // the next hello's sync is the full one
        Task { await syncOrRetry() }
    }

    private var retries: [String: Task<Void, Never>] = [:]
    private var syncTail: Task<Void, Never>?

    /// Syncs run one at a time so an older reply never lands after a newer one.
    private func runSync(full force: Bool = false) async throws {
        let prev = syncTail
        let run = Task { @MainActor in
            _ = await prev?.value
            try await self.doSync(full: force)
        }
        syncTail = Task { _ = try? await run.value }
        try await run.value
    }

    private func doSync(full force: Bool) async throws {
        let full = force || wantBaseline
        wantBaseline = false
        let cursor: JSON = full ? .null : (syncCursor.map { .string($0) } ?? .null)
        let r: SyncResult
        let user = userId
        let known = Set(convs.keys).union(summaries.keys) // not the ones that arrive while we wait
        do {
            r = try await transport.request("sync", ["cursor": cursor], timeoutMs: 10_000).decode(SyncResult.self)
        } catch {
            if full { wantBaseline = true }
            throw error
        }
        guard user == userId else { return } // the previous user's answer
        let rows = r.conversations.map { UnreadSyncRow(id: $0.id, lastSeq: $0.lastSeq, unreadCount: $0.unreadCount, lastReadSeq: $0.lastReadSeq, muted: $0.muted, lastMessage: nil) }
        if r.fullReload { tracker.fullReload(rows) } else { for row in rows { tracker.syncRow(row) } }
        // Lists are only refreshed when something in them is older than the server's answer.
        let stale = r.fullReload || listStale || r.conversations.contains { c in summaries[c.id].map { c.lastSeq > $0.lastSeq } ?? true }
        // Gone first: a slow catch-up must not keep a removed conversation on screen.
        var gone = r.removed
        if r.fullReload {
            // The full list has every conversation of this user: one that is missing was left while offline.
            // Livestreams can be watched without membership, so a missing one proves nothing.
            gone += known.subtracting(r.conversations.map(\.id)).filter { (convs[$0]?.type ?? summaries[$0]?.type) != "livestream" }
        }
        for id in gone {
            tracker.removed(id)
            summaries[id] = nil
            convs[id]?.markRemoved()
        }
        for c in r.conversations {
            summaries[c.id]?.unreadCount = c.unreadCount
            if let conv = convs[c.id], c.lastSeq > conv.lastSeq { try? await conv.catchUp() }
        }
        for conv in Array(convs.values) where conv.behind { try? await conv.catchUp() }
        guard user == userId else { return }
        if stale { refreshOrRetry() } else { notifySummaries() }
        syncCursor = r.cursor
        await persistence.set(key("cursor"), r.cursor)
    }

    // MARK: incoming frames

    private func onFrame(_ f: WireFrame) {
        let d = f.d ?? .null
        switch f.t {
        case "event":
            guard let cid = f.cid, let seq = f.seq, let e = f.e else { return }
            let conv = convs[cid]
            // An opened conversation feeds the tracker itself, in seq order after any catch-up.
            conv?.applyEvent(seq, e, d)
            feedTracker(e, cid, seq, d, opened: conv != nil)
            updateSummary(e, cid, seq, d)
            if e == "conversation.created" && conv == nil { notifySummaries() }
        case "receipt":
            guard let cid = d["cid"]?.string, let user = d["userId"]?.string else { return }
            if user == userId, let r = d["lastReadSeq"]?.int { tracker.ownRead(cid, r) }
            convs[cid]?.onReceipt(userId: user, lastReadSeq: d["lastReadSeq"]?.int, lastDeliveredSeq: d["lastDeliveredSeq"]?.int)
        case "typing":
            guard let cid = d["cid"]?.string, let user = d["userId"]?.string, let state = d["state"]?.string else { return }
            convs[cid]?.onTyping(userId: user, state: state)
        case "presence":
            guard let p = try? d.decode(Presence.self) else { return }
            for w in presenceWatchers.values where w.userIds.contains(p.userId) { w.cont.yield(p) }
        case "resync_required":
            if let cid = d["cid"]?.string, let conv = convs[cid] { Task { try? await conv.resync() } }
        case "resync_hint":
            Task { await syncOrRetry() }
        default:
            return
        }
    }

    private func feedTracker(_ e: String, _ cid: String, _ seq: Int, _ d: JSON, opened: Bool) {
        switch e {
        case "message.new":
            guard !opened, let m = try? d["message"]?.decode(Message.self), let mid = m.id else { return }
            tracker.message(UnreadMessageInput(conversationId: cid, id: mid, seq: m.seq ?? seq, senderId: m.senderId, type: (m.text == nil && !m.attachments.isEmpty) ? "attachment" : "text", text: m.text, createdAt: m.createdAt))
        case "message.deleted":
            guard !opened, d["id"]?.string != nil, let ms = d["seq"]?.int else { return }
            tracker.deleted(cid, ms)
        case "member.removed":
            if d["userId"]?.string == userId { tracker.removed(cid) }
        default:
            return
        }
    }

    private func updateSummary(_ e: String, _ cid: String, _ seq: Int, _ d: JSON) {
        if e == "member.removed" && d["userId"]?.string == userId {
            summaries[cid] = nil
            if refreshing != nil { refreshAgain = true } // its answer may still list this conversation
            return notifySummaries()
        }
        guard var next = summaries[cid] else {
            if e == "conversation.created" || e == "message.new" { refreshOrRetry() }
            return
        }
        let newer = seq > next.lastSeq // a replay after a reconnect is not new activity
        next.lastSeq = max(next.lastSeq, seq)
        if e == "message.new", newer, let m = try? d["message"]?.decode(Message.self) {
            next.lastMessage = m
            next.lastActivityAt = m.createdAt
            if m.senderId != userId { next.unreadCount = min(99, next.unreadCount + 1) }
        }
        if e == "message.updated", let m = try? d["message"]?.decode(Message.self), m.id != nil, m.id == next.lastMessage?.id {
            next.lastMessage = m
        }
        if e == "message.deleted", let id = d["id"]?.string, id == next.lastMessage?.id {
            next.lastMessage?.text = nil
            next.lastMessage?.attachments = []
            next.lastMessage?.metadata = [:]
            next.lastMessage?.deletedAt = Date()
        }
        if e == "conversation.updated" {
            if let n = d["changes"]?["name"] { next.name = n.string }
            if let md = d["changes"]?["metadata"] { next.metadata = md.object ?? [:] }
        }
        summaries[cid] = next
        notifySummaries()
    }

    /// The user read a conversation up to `seq`: clear its badge in conversations.watch().
    func noteRead(_ cid: String, _ seq: Int) {
        guard var s = summaries[cid] else { return }
        if seq >= s.lastSeq { s.unreadCount = 0 }
        s.lastReadSeq = max(s.lastReadSeq, seq)
        summaries[cid] = s
        notifySummaries()
    }

    private func notifySummaries() {
        if summaryWatchers.isEmpty { return }
        summaryWatchers.yield(summaries.values.sorted { $0.lastActivityAt > $1.lastActivityAt })
    }

    private var refreshing: Task<Void, Error>?
    private var refreshAgain = false
    /// The last load of the list did not finish: the next sync loads it, even when no conversation changed.
    private var listStale = false

    /// One request at a time; a call during one makes it run once more.
    private func refreshSummaries() async throws {
        if summaryWatchers.isEmpty { return }
        if let refreshing {
            refreshAgain = true
            return try await refreshing.value
        }
        let task = Task {
            defer { refreshing = nil }
            repeat {
                refreshAgain = false
                listStale = true
                let user = userId
                let page: Page<ConversationSummary> = try await rest.request("GET", "/v1/conversations", query: ["limit": "100"])
                if user != nil, user != userId { // the previous user's list
                    refreshAgain = true
                    continue
                }
                let before = summaries
                summaries = [:]
                for s in page.data { putSummary(s, before[s.id]) }
                listStale = false
                notifySummaries()
            } while refreshAgain
        }
        refreshing = task
        try await task.value
    }

    private func refreshOrRetry(attempt: Int = 0) {
        Task { [weak self] in
            guard let self else { return }
            do {
                try await self.refreshSummaries()
            } catch {
                self.retryLater("summaries", attempt, error) { [weak self] in self?.refreshOrRetry(attempt: attempt + 1) }
            }
        }
    }

    /// Events that came while the request ran are newer than its answer.
    private func putSummary(_ s: ConversationSummary, _ old: ConversationSummary?) {
        var next = s
        if let old, old.lastSeq > s.lastSeq {
            next.lastSeq = old.lastSeq
            next.lastMessage = old.lastMessage
            next.lastActivityAt = old.lastActivityAt
            next.unreadCount = old.unreadCount
        }
        summaries[s.id] = next
    }

    // MARK: conversations

    /// A conversation object already in memory.
    func cached(_ id: String) -> Conversation? {
        convs[id]
    }

    func dropConversation(_ id: String) {
        tracker.removed(id)
        convs[id] = nil
        summaries[id] = nil
        notifySummaries()
    }

    private struct MembersPage: Decodable {
        let data: [Member]
    }

    fileprivate func materialize(_ c: ServerConversation) async throws -> Conversation {
        if let inflight = loading[c.id] { return try await inflight.value } // still loading its first page
        if let existing = convs[c.id] { return existing }
        let user = userId
        let conv = Conversation(chat: self, c)
        convs[c.id] = conv
        let task = Task<Conversation, Error> {
            defer { if convs[c.id] == nil || convs[c.id] === conv { loading[c.id] = nil } }
            do {
                try await conv.loadLatest()
                outbox.restore(conv)
                let members: MembersPage = try await rest.request("GET", "/v1/conversations/\(try seg(c.id))/members")
                conv.members = members.data
                if let lastReadSeq = c.lastReadSeq, let me = conv.members.firstIndex(where: { $0.userId == userId }) {
                    conv.members[me].lastReadSeq = max(conv.members[me].lastReadSeq ?? 0, lastReadSeq)
                }
                if transport.isOpen { try? await conv.catchUp() }
                if let user, user != userId {
                    throw ChatError(code: "signed_out", type: "authentication", message: "Another user signed in while the conversation was loading")
                }
                return conv
            } catch {
                if convs[c.id] === conv { convs[c.id] = nil }
                throw error
            }
        }
        loading[c.id] = task
        return try await task.value
    }

    public var conversations: Conversations { Conversations(chat: self) }

    @MainActor
    public struct Conversations {
        let chat: ByoTalkChat

        /// The one-to-one conversation with `userId` (created on first use).
        public func direct(_ userId: String) async throws -> Conversation {
            let c: ServerConversation = try await chat.rest.request("POST", "/v1/conversations",
                                                                    body: ["type": "direct", "members": [.string(userId)]], idempotent: true)
            return try await chat.materialize(c)
        }

        /// A group conversation; you are its owner.
        public func create(name: String? = nil, members: [String], metadata: Json? = nil) async throws -> Conversation {
            var body: Json = ["type": "group", "members": .array(members.map { .string($0) })]
            if let name { body["name"] = .string(name) }
            if let metadata { body["metadata"] = .object(metadata) }
            let c: ServerConversation = try await chat.rest.request("POST", "/v1/conversations", body: .object(body), idempotent: true)
            return try await chat.materialize(c)
        }

        public func get(_ id: String) async throws -> Conversation {
            if let inflight = chat.loading[id] { return try await inflight.value }
            if let hit = chat.convs[id] { return hit }
            let c: ServerConversation = try await chat.rest.request("GET", "/v1/conversations/\(try seg(id))")
            return try await chat.materialize(c)
        }

        /// One page of summaries (unreadCount, lastMessage, metadata), most recent activity first.
        public func list(limit: Int? = nil, cursor: String? = nil) async throws -> Page<ConversationSummary> {
            let page: Page<ConversationSummary> = try await chat.rest.request("GET", "/v1/conversations",
                                                                              query: ["limit": limit.map(String.init), "cursor": cursor])
            for s in page.data { chat.putSummary(s, chat.summaries[s.id]) }
            return page
        }

        /// Live list sorted by activity; updated by events and sync.
        public func watch() -> AsyncStream<[ConversationSummary]> {
            let stream = chat.summaryWatchers.stream(.bufferingNewest(1))
            Task { [chat] in
                do {
                    try await chat.refreshSummaries()
                } catch {
                    chat.errorStream.yield(ChatError.from(error))
                    chat.retryLater("summaries", 0, error) { [weak chat] in chat?.refreshOrRetry(attempt: 1) }
                }
            }
            return stream
        }
    }

    // MARK: presence

    public var presence: PresenceWatch { PresenceWatch(chat: self) }

    @MainActor
    public struct PresenceWatch {
        let chat: ByoTalkChat

        /// Online/offline for these users: a snapshot, then changes (union of all watches ≤ 200 per connection).
        public func watch(_ userIds: [String]) -> AsyncStream<Presence> {
            chat.presenceSeq += 1
            let id = chat.presenceSeq
            let (stream, cont) = AsyncStream.makeStream(of: Presence.self)
            chat.presenceWatchers[id] = (Set(userIds), cont)
            cont.onTermination = { [weak chat] _ in
                Task { @MainActor in
                    chat?.presenceWatchers[id] = nil
                    await chat?.rewatchPresence()
                }
            }
            Task { [chat] in await chat.rewatchPresence(snapshotFor: id) }
            return stream
        }
    }

    private func rewatchPresence(snapshotFor: Int? = nil, attempt: Int = 0) async {
        guard transport.isOpen else { return }
        let union = Array(Set(presenceWatchers.values.flatMap(\.userIds)).prefix(200))
        let r: JSON
        do {
            r = try await transport.request("presence.watch", ["userIds": .array(union.map { .string($0) })])
        } catch {
            if !union.isEmpty {
                retryLater("presence", attempt, error) { [weak self] in await self?.rewatchPresence(attempt: attempt + 1) }
            }
            return
        }
        guard let list = try? r["presence"]?.decode([Presence].self) else { return }
        if union.isEmpty { return }
        for (id, w) in presenceWatchers where snapshotFor == nil || id == snapshotFor {
            for p in list where w.userIds.contains(p.userId) { w.cont.yield(p) }
        }
    }

    // MARK: push

    public var push: Push { Push(chat: self) }

    @MainActor
    public struct Push {
        let chat: ByoTalkChat

        /// Registers this device's APNs (or FCM) token for offline notifications.
        public func register(provider: String = "apns", token: String) async throws {
            let _: JSON = try await chat.rest.request("POST", "/v1/push/devices", body: ["provider": .string(provider), "token": .string(token)], idempotent: true)
        }

        public func unregister(token: String) async throws {
            let _: JSON = try await chat.rest.request("DELETE", "/v1/push/devices/\(try seg(token))")
        }
    }
}
