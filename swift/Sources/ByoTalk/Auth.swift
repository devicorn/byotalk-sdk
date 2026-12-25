import Foundation

// Token cache + token provider calls (docs/09-SDK-DESIGN.md §4 AuthManager).

/// A token, or a function that returns one (called before expiry and after token_expired). It must create a new token on every call.
public enum TokenSource: Sendable, ExpressibleByStringLiteral {
    case token(String)
    case provider(@Sendable () async throws -> String)

    public init(stringLiteral value: String) { self = .token(value) }
}

actor AuthManager {
    private let source: TokenSource
    private var token: String?
    private var expiresAt: Date?
    /// The last token the server refused.
    private var refused: String?
    private var inflight: Task<String, Error>?

    init(_ source: TokenSource) {
        self.source = source
        if case .token(let t) = source {
            token = t
            expiresAt = tokenExpiry(t)
        }
    }

    nonisolated var canRefresh: Bool {
        if case .provider = source { return true }
        return false
    }

    /// A token valid for at least 60 s more (refreshing through the provider when needed).
    func get() async throws -> String {
        if let token, expiresAt.map({ $0.timeIntervalSinceNow > 60 }) ?? true { return token }
        if !canRefresh {
            if let token { return token } // static token: let the server answer token_expired
            throw ChatError(code: "token_invalid", type: "authentication", message: "No token")
        }
        return try await refresh()
    }

    /// The server refused this token: never send it again. A newer token that is already here stays.
    func invalidate(_ t: String) {
        guard canRefresh else { return }
        refused = t
        if token == t {
            token = nil
            expiresAt = nil
        }
    }

    /// Calls the provider once even if many callers ask at the same time.
    func refresh() async throws -> String {
        guard case .provider(let provide) = source else {
            throw ChatError(code: "token_expired", type: "authentication", message: "Token expired and no token provider was given")
        }
        if let inflight { return try await inflight.value }
        let task = Task {
            defer { inflight = nil }
            let t: String
            do {
                t = try await withTimeout(provide)
            } catch let e as ChatError {
                throw e
            } catch {
                // Usually no network: temporary, callers may try again.
                throw ChatError(code: "token_provider", type: "network", message: error.localizedDescription)
            }
            try accept(t)
            return t
        }
        inflight = task
        return try await task.value
    }

    private func accept(_ t: String) throws {
        guard !t.isEmpty else { throw ChatError(code: "token_invalid", type: "authentication", message: "Token provider returned no token") }
        guard t != refused else {
            throw ChatError(code: "token_invalid", type: "authentication", message: "Token provider returned the token that the server just refused. Create a new token on every call: do not cache it")
        }
        token = t
        // Looks expired although it is new: the clock of this device is wrong. Use the token until the server refuses it.
        expiresAt = tokenExpiry(t).flatMap { $0.timeIntervalSinceNow > 60 ? $0 : nil }
    }
}

/// How long a token provider may take. Without a limit one hanging call would block every request and reconnect.
let tokenProviderTimeoutMs = 30_000

/// Runs `work`, or throws after `ms`. The late answer is ignored even when `work` does not react to cancellation.
func withTimeout(ms: Int = tokenProviderTimeoutMs, _ work: @escaping @Sendable () async throws -> String) async throws -> String {
    let (results, cont) = AsyncStream.makeStream(of: Result<String, Error>.self)
    let call = Task {
        do { cont.yield(.success(try await work())) } catch { cont.yield(.failure(error)) }
    }
    let timer = Task {
        try await Task.sleep(nanoseconds: UInt64(ms) * 1_000_000)
        cont.yield(.failure(ChatError(code: "token_provider", type: "network", message: "The token provider did not answer in \(ms / 1000) seconds")))
    }
    defer {
        call.cancel()
        timer.cancel()
        cont.finish()
    }
    for await r in results { return try r.get() }
    throw CancellationError()
}
