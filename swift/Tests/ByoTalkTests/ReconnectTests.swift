import Network
import XCTest
@testable import ByoTalk

/// A realtime server in this process: says hello and answers requests the way each test asks.
private final class FakeRealtime: @unchecked Sendable {
    private let lock = NSLock()
    private let queue = DispatchQueue(label: "fake.realtime")
    private let listener: NWListener
    private var sockets: [NWConnection] = []
    private var _user = "u1"
    private var _sent: [String] = []
    private var _answer: @Sendable (String) -> String? = { _ in "ack" }

    var user: String { get { lock.withLock { _user } } set { lock.withLock { _user = newValue } } }
    /// Texts of the message.send requests, in order of arrival.
    var sent: [String] { lock.withLock { _sent } }
    /// "ack", an error code, or nil for no answer, by message text.
    var answer: @Sendable (String) -> String? { get { lock.withLock { _answer } } set { lock.withLock { _answer = newValue } } }

    private var _sync: @Sendable () -> JSON? = { FakeRealtime.synced("k") }
    /// The sync answer; nil is a server error.
    var sync: @Sendable () -> JSON? { get { lock.withLock { _sync } } set { lock.withLock { _sync = newValue } } }

    static func synced(_ cursor: String, _ rows: JSON = [], full: Bool = false) -> JSON {
        ["conversations": rows, "removed": [], "cursor": .string(cursor), "fullReload": .bool(full)]
    }

    init() throws {
        let params = NWParameters.tcp
        params.defaultProtocolStack.applicationProtocols.insert(NWProtocolWebSocket.Options(), at: 0)
        listener = try NWListener(using: params, on: .any)
    }

    func start() async -> URL {
        listener.newConnectionHandler = { [weak self] c in
            guard let self else { return }
            self.lock.withLock { self.sockets.append(c) }
            c.start(queue: self.queue)
            self.receive(c)
        }
        await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
            listener.stateUpdateHandler = { if case .ready = $0 { done.resume() } }
            listener.start(queue: queue)
        }
        return URL(string: "ws://127.0.0.1:\(listener.port!.rawValue)")!
    }

    func stop() {
        listener.cancel()
        dropAll()
    }

    func dropAll() {
        let all = lock.withLock { () -> [NWConnection] in
            defer { sockets = [] }
            return sockets
        }
        all.forEach { $0.forceCancel() }
    }

    func push(_ frame: JSON) {
        lock.withLock { sockets }.forEach { write($0, frame) }
    }

    private func write(_ c: NWConnection, _ frame: JSON) {
        let ctx = NWConnection.ContentContext(identifier: "text", metadata: [NWProtocolWebSocket.Metadata(opcode: .text)])
        c.send(content: try! JSONEncoder().encode(frame), contentContext: ctx, completion: .idempotent)
    }

    private func receive(_ c: NWConnection) {
        c.receiveMessage { [weak self] data, _, _, error in
            guard let self, error == nil else { return }
            if let data, let f = try? JSONDecoder().decode(JSON.self, from: data) { self.handle(c, f) }
            self.receive(c)
        }
    }

    private func handle(_ c: NWConnection, _ f: JSON) {
        if f["t"]?.string == "auth" {
            return write(c, ["t": "hello", "d": ["sessionId": "s", "userId": .string(user), "heartbeatMs": 25_000]])
        }
        guard let id = f["id"]?.string else { return }
        if f["t"]?.string == "sync" {
            guard let d = sync() else { return write(c, ["t": "error", "re": .string(id), "code": "internal", "message": "no"]) }
            return write(c, ["t": "ack", "re": .string(id), "d": d])
        }
        guard f["t"]?.string == "message.send", let text = f["d"]?["text"]?.string else {
            return write(c, ["t": "ack", "re": .string(id), "d": [:]])
        }
        let (seq, answer) = lock.withLock { () -> (Int, String?) in
            _sent.append(text)
            return (_sent.count, _answer(text))
        }
        guard let answer else { return }
        if answer == "ack" {
            write(c, ["t": "ack", "re": .string(id), "d": ["id": .string("m_\(seq)"), "seq": .number(Double(seq)), "createdAt": "2026-01-01T00:00:00.000Z"]])
        } else {
            write(c, ["t": "error", "re": .string(id), "code": .string(answer), "message": "no"])
        }
    }
}

/// REST answers by path for the host "fake.test".
private final class FakeRest: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var routes: [String: () -> (Int, String)] = [:]
    nonisolated(unsafe) static var calls: [String] = []
    static let lock = NSLock()

    override class func canInit(with request: URLRequest) -> Bool { request.url?.host == "fake.test" }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        let path = request.url!.path
        let (status, body) = Self.lock.withLock { () -> (Int, String) in
            Self.calls.append(path)
            return Self.routes[path]?() ?? (200, #"{"data":[],"hasMore":false,"nextCursor":null}"#)
        }
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: ["content-type": "application/json"])!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    static func count(_ path: String) -> Int { lock.withLock { calls.filter { $0 == path }.count } }
    static func route(_ path: String, _ answer: @escaping () -> (Int, String)) { lock.withLock { routes[path] = answer } }
}

@MainActor
final class ReconnectTests: XCTestCase {
    private var server: FakeRealtime!
    private var url: URL!

    override func setUp() async throws {
        URLProtocol.registerClass(FakeRest.self)
        FakeRest.lock.withLock {
            FakeRest.routes = [:]
            FakeRest.calls = []
        }
        FakeRest.route("/v1/conversations/c1") {
            (200, #"{"id":"c1","type":"group","name":"c1","metadata":{},"lastSeq":0,"createdAt":"2026-01-01T00:00:00.000Z"}"#)
        }
        server = try FakeRealtime()
        url = await server.start()
    }

    override func tearDown() async throws {
        server.stop()
        URLProtocol.unregisterClass(FakeRest.self)
    }

    private func newChat(_ persistence: PersistenceAdapter = MemoryPersistence()) throws -> ByoTalkChat {
        try ByoTalkChat(env: "env_1", token: .provider { "t" }, baseURL: URL(string: "https://fake.test")!, realtimeURL: url, persistence: persistence)
    }

    private func send(_ chat: ByoTalkChat, _ text: String, cid: String = "c1", at: Double = Date().timeIntervalSince1970 * 1000) -> Task<String, Never> {
        Task {
            do {
                _ = try await chat.outbox.enqueue(OutboxEntry(clientMsgId: text, cid: cid, payload: ["cid": .string(cid), "clientMsgId": .string(text), "text": .string(text)], createdAt: at))
                return "ok"
            } catch { return ChatError.from(error).code }
        }
    }

    private func until(_ what: String, _ seconds: Double = 6, _ check: @MainActor () -> Bool) async {
        let end = Date().addingTimeInterval(seconds)
        while !check() {
            if Date() > end { return XCTFail("Timed out: \(what)") }
            await sleep(ms: 10)
        }
    }

    func testAFailedMessageIsSentAgainBeforeTheOnesBehindIt() async throws {
        let failed = Flag()
        server.answer = { text in text == "a" && failed.first() ? "internal" : "ack" }
        let chat = try newChat()
        try await chat.connect()
        let a = send(chat, "a", at: 1 + Date().timeIntervalSince1970 * 1000)
        let b = send(chat, "b", at: 2 + Date().timeIntervalSince1970 * 1000)
        let results = [await a.value, await b.value]
        XCTAssertEqual(results, ["ok", "ok"])
        XCTAssertEqual(server.sent, ["a", "a", "b"])
        XCTAssertEqual(chat.outbox.size, 0)
        chat.disconnect()
    }

    func testARefusedMessageDoesNotHoldBackTheNext() async throws {
        server.answer = { $0 == "a" ? "forbidden" : "ack" }
        let chat = try newChat()
        try await chat.connect()
        let a = send(chat, "a", at: 1 + Date().timeIntervalSince1970 * 1000)
        let b = send(chat, "b", at: 2 + Date().timeIntervalSince1970 * 1000)
        let results = [await a.value, await b.value]
        XCTAssertEqual(results, ["forbidden", "ok"])
        chat.disconnect()
    }

    func testAnotherUserNeverSendsTheMessagesOfThePreviousOne() async throws {
        server.answer = { _ in nil }
        let chat = try newChat()
        try await chat.connect()
        let secret = send(chat, "secret")
        await until("sent once") { server.sent == ["secret"] }
        chat.disconnect()
        server.user = "u2"
        server.answer = { _ in "ack" }
        try await chat.connect()
        let result = await secret.value
        XCTAssertEqual(result, "signed_out")
        XCTAssertEqual(server.sent, ["secret"])
        XCTAssertEqual(chat.outbox.size, 0)
        chat.disconnect()
    }

    func testUnsentMessagesShowAgainAfterARestart() async throws {
        let store = MemoryPersistence()
        server.answer = { _ in nil }
        let first = try newChat(store)
        try await first.connect()
        _ = send(first, "later")
        await until("sent once") { server.sent == ["later"] }
        await first.outbox.settled()
        first.disconnect()

        let second = try newChat(store)
        try await second.connect()
        let conv = try await second.conversations.get("c1")
        XCTAssertEqual(conv.messages.getByClientId("later")?.status, .sending)
        XCTAssertEqual(conv.messages.getByClientId("later")?.text, "later")
        second.disconnect()
    }

    func testClearLocalDataForgetsUnsentMessages() async throws {
        let store = MemoryPersistence()
        server.answer = { _ in nil }
        let chat = try newChat(store)
        try await chat.connect()
        let gone = send(chat, "gone")
        await until("sent once") { server.sent == ["gone"] }
        await chat.clearLocalData()
        let result = await gone.value
        XCTAssertEqual(result, "signed_out")
        chat.disconnect()
        let left = await store.get(chat.key("outbox"))
        XCTAssertNil(left)
    }

    func testDisconnectEndsAWaitingConnect() async throws {
        let chat = try ByoTalkChat(env: "env_1", token: .provider {
            try await Task.sleep(nanoseconds: 60_000_000_000)
            return "t"
        }, baseURL: URL(string: "https://fake.test")!, realtimeURL: url)
        let waiting = Task { () -> String in
            do { try await chat.connect(); return "ok" } catch { return ChatError.from(error).code }
        }
        await until("connecting") { chat.connectionState == .connecting }
        chat.disconnect()
        let code = await waiting.value
        XCTAssertEqual(code, "disconnected")
    }

    func testAFailedSyncIsTriedAgainOnTheSameConnection() async throws {
        let failed = Flag()
        server.sync = { failed.first() ? nil : FakeRealtime.synced("k2") }
        let store = MemoryPersistence()
        let chat = try newChat(store)
        try await chat.connect()
        var cursor: String?
        for _ in 0..<800 where cursor == nil {
            cursor = await store.get(chat.key("cursor"))
            await sleep(ms: 10)
        }
        XCTAssertEqual(cursor, "k2")
        chat.disconnect()
    }

    func testAListThatDidNotLoadIsLoadedAfterAReconnect() async throws {
        FakeRest.route("/v1/conversations") { (400, #"{"error":{"code":"internal","type":"internal","message":"no"}}"#) }
        let chat = try newChat()
        try await chat.connect()
        var seen: [String] = []
        let watching = Task { for await list in chat.conversations.watch() { seen = list.map(\.id) } }
        await until("the list was asked for") { FakeRest.count("/v1/conversations") > 0 }
        await sleep(ms: 100)
        chat.disconnect()
        FakeRest.route("/v1/conversations") {
            (200, #"{"data":[{"id":"c1","type":"group","name":"c1","metadata":{},"lastSeq":1,"unreadCount":0,"lastReadSeq":1,"muted":false,"lastActivityAt":"2026-01-01T00:00:00.000Z","lastMessage":null}],"nextCursor":null}"#)
        }
        try await chat.connect() // the sync reports no changed conversation
        await until("the list loads") { seen == ["c1"] }
        watching.cancel()
        chat.disconnect()
    }

    func testConversationsLeftWhileOfflineDisappearAfterAFullReload() async throws {
        let row = { (id: String) in #"{"id":"\#(id)","type":"group","name":"\#(id)","metadata":{},"lastSeq":1,"unreadCount":0,"lastReadSeq":1,"muted":false,"lastActivityAt":"2026-01-01T00:00:00.000Z","lastMessage":null}"# }
        FakeRest.route("/v1/conversations") { (200, #"{"data":[\#(row("c1")),\#(row("c2"))],"nextCursor":null}"#) }
        let chat = try newChat()
        try await chat.connect()
        var seen: [String] = []
        let watching = Task { for await list in chat.conversations.watch() { seen = list.map(\.id).sorted() } }
        await until("both listed") { seen == ["c1", "c2"] }
        let c1 = try await chat.conversations.get("c1")
        FakeRest.route("/v1/conversations/show") {
            (200, #"{"id":"show","type":"livestream","name":"show","metadata":{},"lastSeq":0,"createdAt":"2026-01-01T00:00:00.000Z"}"#)
        }
        let show = try await chat.conversations.get("show")
        FakeRest.route("/v1/conversations") { (200, #"{"data":[\#(row("c2"))],"nextCursor":null}"#) }
        server.sync = { FakeRealtime.synced("k3", [["id": "c2", "lastSeq": 1, "unreadCount": 0]], full: true) }
        server.push(["t": "resync_hint"])
        await until("c1 is gone") { seen == ["c2"] && chat.cached("c1") == nil }
        XCTAssertFalse(chat.cached("c1") === c1)
        XCTAssertTrue(chat.cached("show") === show) // a livestream can be watched without being a member
        watching.cancel()
        chat.disconnect()
    }

    func testAGapIsClosedAfterAFailedCatchUp() async throws {
        let failed = Flag()
        FakeRest.route("/v1/conversations/c1/events") {
            failed.first() ? (500, #"{"error":{"code":"internal","type":"internal","message":"no"}}"#) : (200, #"{"data":[\#(Self.event(1)),\#(Self.event(2))],"hasMore":false}"#)
        }
        let chat = try newChat()
        try await chat.connect()
        let conv = try await chat.conversations.get("c1")
        try? await conv.catchUp()
        server.push(["t": "event", "cid": "c1", "seq": 3, "e": "message.new", "d": ["message": Self.message(3)]])
        await until("all three messages") { conv.messages.items.compactMap(\.seq) == [1, 2, 3] }
        chat.disconnect()
    }

    /// A view can still hold a conversation after the app let go of the chat. That used to crash.
    func testAConversationOutlivesItsChat() async throws {
        var chat: ByoTalkChat? = try newChat()
        weak var gone = chat
        try await chat!.connect()
        let conv = try await chat!.conversations.get("c1")
        chat = nil
        await until("the chat to be released") { gone == nil }
        XCTAssertEqual(conv.unreadCount, 0)
        conv.typing()
        conv.stopTyping()
        do {
            try await conv.send(text: "x")
            XCTFail("must throw")
        } catch { XCTAssertEqual((error as? ChatError)?.code, "disconnected") }
    }

    func testAHangingTokenProviderTimesOut() async throws {
        do {
            _ = try await withTimeout(ms: 50) {
                await withCheckedContinuation { (c: CheckedContinuation<String, Never>) in
                    DispatchQueue.global().asyncAfter(deadline: .now() + 5) { c.resume(returning: "late") }
                }
            }
            XCTFail("must throw")
        } catch { XCTAssertEqual((error as? ChatError)?.code, "token_provider") }
    }

    private nonisolated static func message(_ seq: Int) -> JSON {
        ["id": .string("m\(seq)"), "conversationId": "c1", "seq": .number(Double(seq)), "senderId": "u9", "text": .string("t\(seq)"),
         "attachments": [], "metadata": [:], "version": 1, "createdAt": "2026-01-01T00:00:00.000Z"]
    }

    private nonisolated static func event(_ seq: Int) -> String {
        let e: JSON = ["seq": .number(Double(seq)), "type": "message.new", "message": message(seq)]
        return String(decoding: try! JSONEncoder().encode(e), as: UTF8.self)
    }
}

/// True the first time only.
private final class Flag: @unchecked Sendable {
    private let lock = NSLock()
    private var used = false
    func first() -> Bool {
        lock.withLock {
            defer { used = true }
            return !used
        }
    }
}
