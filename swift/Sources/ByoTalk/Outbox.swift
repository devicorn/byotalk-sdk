import Foundation

struct OutboxEntry: Codable, Sendable {
    let clientMsgId: String
    let cid: String
    let payload: JSON
    /// ms since 1970, same as the TS SDK so persisted outboxes read the same.
    var createdAt: Double
}

private let outboxTTLms: Double = 24 * 3600_000

private struct SendAck: Decodable {
    let id: String
    let seq: Int
    let createdAt: Date
}

/// A message with this many failed tries no longer holds back the ones behind it.
private let holdAttempts = 5

/// Pending sends keyed by clientMsgId, sent one at a time and in order per conversation; flushed after every hello;
/// persisted through the chat's adapter.
@MainActor
final class Outbox {
    private weak var chat: ByoTalkChat?
    private var entries: [String: OutboxEntry] = [:]
    private var waiters: [String: [CheckedContinuation<Message, Error>]] = [:]
    private var failedEntries: [String: OutboxEntry] = [:]
    /// One sender per conversation.
    private var pumps: [String: Task<Void, Never>] = [:]
    private var attempts: [String: Int] = [:]
    private var resendTimers: [String: Task<Void, Never>] = [:]
    /// Bumped by clear(): work that started before it must not touch what came after.
    private var generation = 0
    private var persisting: Task<Void, Never>?

    init(chat: ByoTalkChat) {
        self.chat = chat
    }

    var size: Int { entries.count }

    func enqueue(_ e: OutboxEntry) async throws -> Message {
        entries[e.clientMsgId] = e
        persist()
        return try await wait(e)
    }

    func retry(_ clientMsgId: String) async throws -> Message {
        if var failed = failedEntries.removeValue(forKey: clientMsgId) {
            failed.createdAt = Date().timeIntervalSince1970 * 1000
            entries[clientMsgId] = failed
            persist()
        }
        guard let e = entries[clientMsgId] else {
            throw ChatError(code: "not_found", type: "not_found", message: "Message is not in the outbox")
        }
        cancelResend(clientMsgId)
        return try await wait(e)
    }

    private func wait(_ e: OutboxEntry) async throws -> Message {
        try await withCheckedThrowingContinuation { c in
            waiters[e.clientMsgId, default: []].append(c)
            pump(e.cid)
        }
    }

    func flush() async {
        for id in Array(resendTimers.keys) { cancelResend(id) }
        let running = Set(entries.values.map(\.cid)).compactMap { pump($0) }
        for task in running { await task.value }
    }

    /// The next message to send in a conversation; nil while an earlier one waits for its next try.
    private func next(_ cid: String) -> OutboxEntry? {
        for e in entries.values.filter({ $0.cid == cid }).sorted(by: { $0.createdAt < $1.createdAt }) {
            if resendTimers[e.clientMsgId] == nil { return e }
            if attempts[e.clientMsgId, default: 0] < holdAttempts { return nil }
        }
        return nil
    }

    @discardableResult
    private func pump(_ cid: String) -> Task<Void, Never>? {
        if let running = pumps[cid] { return running }
        guard chat?.transport.isOpen == true, next(cid) != nil else { return nil }
        let started = generation
        let task = Task {
            while started == generation, chat?.transport.isOpen == true, let e = next(cid) {
                if !(await sendOne(e)) { break }
            }
            if started == generation { pumps[cid] = nil }
        }
        pumps[cid] = task
        return task
    }

    /// False when the queue must stop: no connection, or the outbox was cleared while this was on its way.
    private func sendOne(_ e: OutboxEntry) async -> Bool {
        guard let chat else { return false }
        if Date().timeIntervalSince1970 * 1000 - e.createdAt > outboxTTLms {
            failed(e, ChatError(code: "expired", type: "invalid_request", message: "Message was not sent within 24 hours"))
            return true
        }
        let started = generation
        do {
            let ack = try await chat.transport.request("message.send", e.payload).decode(SendAck.self)
            guard started == generation else { return false }
            entries[e.clientMsgId] = nil
            attempts[e.clientMsgId] = nil
            persist()
            let conv = chat.cached(e.cid)
            conv?.messages.reconcile(e.clientMsgId, id: ack.id, seq: ack.seq, createdAt: ack.createdAt)
            let msg = conv?.messages.get(ack.id) ?? message(e, id: ack.id, seq: ack.seq, status: .sent, createdAt: ack.createdAt)
            for w in waiters.removeValue(forKey: e.clientMsgId) ?? [] { w.resume(returning: msg) }
            return true
        } catch {
            guard started == generation else { return false }
            let ce = ChatError.from(error)
            if ce.code == "network" { return false } // sent again after the next hello
            // Still connected, so no hello will come to send it again: try again on a timer.
            if ce.retryable || ce.code == "timeout" {
                scheduleResend(e, after: ce.code == "rate_limited" ? ce.retryAfterMs : nil)
            } else {
                failed(e, ce)
            }
            return true
        }
    }

    private func scheduleResend(_ e: OutboxEntry, after delay: Int?) {
        let id = e.clientMsgId
        let ms: Int
        if let delay {
            ms = delay
        } else {
            let attempt = attempts[id, default: 0]
            attempts[id] = attempt + 1
            ms = Int(backoffDelay(attempt, base: 1_000, cap: 30_000))
        }
        resendTimers[id]?.cancel()
        resendTimers[id] = Task { [weak self] in
            await sleep(ms: ms)
            guard !Task.isCancelled, let self else { return }
            resendTimers[id] = nil
            pump(e.cid)
        }
    }

    private func cancelResend(_ id: String) {
        resendTimers.removeValue(forKey: id)?.cancel()
    }

    private func message(_ e: OutboxEntry, id: String?, seq: Int?, status: Message.Status, createdAt: Date) -> Message {
        Message(id: id, clientMsgId: e.clientMsgId, conversationId: e.cid, seq: seq, senderId: chat?.userId ?? "",
                text: e.payload["text"]?.string, replyTo: e.payload["replyTo"]?.string, attachments: [],
                metadata: e.payload["metadata"]?.object ?? [:], version: 1, status: status, createdAt: createdAt)
    }

    private func failed(_ e: OutboxEntry, _ err: ChatError) {
        entries[e.clientMsgId] = nil
        attempts[e.clientMsgId] = nil
        persist()
        failedEntries[e.clientMsgId] = e // retry() can resend it with the same clientMsgId
        if let conv = chat?.cached(e.cid) {
            conv.messages.markFailed(e.clientMsgId, err)
            if let m = conv.messages.getByClientId(e.clientMsgId) { conv.emitFailed(m) }
        }
        for w in waiters.removeValue(forKey: e.clientMsgId) ?? [] { w.resume(throwing: err) }
    }

    func load() async {
        guard let chat else { return }
        let user = chat.userId
        guard let raw = await chat.persistence.get(chat.key("outbox")), user == chat.userId,
              let saved = try? JSONDecoder().decode([OutboxEntry].self, from: Data(raw.utf8)) else { return }
        for e in saved where entries[e.clientMsgId] == nil { entries[e.clientMsgId] = e }
    }

    /// Shows the messages of an earlier run that still wait to be sent.
    func restore(_ conv: Conversation) {
        for e in entries.values.sorted(by: { $0.createdAt < $1.createdAt })
        where e.cid == conv.id && conv.messages.getByClientId(e.clientMsgId) == nil {
            conv.messages.addPending(message(e, id: nil, seq: nil, status: .sending, createdAt: Date(timeIntervalSince1970: e.createdAt / 1000)))
        }
    }

    /// Forgets every unsent message in memory (another user, or clearLocalData).
    func clear() {
        generation += 1
        for t in resendTimers.values { t.cancel() }
        resendTimers = [:]
        pumps = [:]
        attempts = [:]
        entries = [:]
        failedEntries = [:]
        let waiting = waiters.values.flatMap { $0 }
        waiters = [:]
        let err = ChatError(code: "signed_out", type: "authentication", message: "Signed out before the message was sent")
        for w in waiting { w.resume(throwing: err) }
    }

    /// Waits for writes already on their way.
    func settled() async {
        await persisting?.value
    }

    /// Writes are chained so an older snapshot never lands after a newer one.
    func persist() {
        guard let chat, chat.userId != nil, let data = try? JSONEncoder().encode(Array(entries.values)) else { return }
        let key = chat.key("outbox"), value = String(decoding: data, as: UTF8.self), store = chat.persistence
        let previous = persisting
        persisting = Task {
            await previous?.value
            await store.set(key, value)
        }
    }
}

/// Delivered acks batched to at most one frame per second (docs/08 §10).
@MainActor
final class ReceiptBatcher {
    private weak var chat: ByoTalkChat?
    private var pending: [String: Int] = [:]
    private var timer: Task<Void, Never>?

    init(chat: ByoTalkChat) {
        self.chat = chat
    }

    func delivered(_ cid: String, _ seq: Int) {
        pending[cid] = max(pending[cid] ?? 0, seq)
        if timer == nil {
            timer = Task { [weak self] in
                await sleep(ms: 1_000)
                self?.flush()
            }
        }
    }

    func flush() {
        timer?.cancel()
        timer = nil
        guard !pending.isEmpty, let chat, chat.transport.isOpen else { return }
        let items = pending.map { JSON.object(["cid": .string($0.key), "seq": .number(Double($0.value))]) }
        pending = [:]
        chat.transport.send("delivered", ["items": .array(items)])
    }
}
