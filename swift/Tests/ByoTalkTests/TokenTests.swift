import XCTest
@testable import ByoTalk

// A token the server refused must never be sent again.

private actor Counter {
    private(set) var n = 0
    func next() -> Int { n += 1; return n }
}

private final class StubProtocol: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var seen: [String?] = []
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        Self.seen.append(request.value(forHTTPHeaderField: "authorization"))
        let first = Self.seen.count == 1
        let body = first ? #"{"error":{"code":"token_expired","type":"authentication","message":"x"}}"# : "{}"
        let res = HTTPURLResponse(url: request.url!, statusCode: first ? 401 : 200, httpVersion: nil, headerFields: nil)!
        client?.urlProtocol(self, didReceive: res, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
}

final class TokenTests: XCTestCase {
    private func numbered(_ c: Counter) -> AuthManager {
        AuthManager(.provider { "tok\(await c.next())" })
    }

    private func error(_ body: () async throws -> String) async -> ChatError? {
        do { _ = try await body(); return nil } catch { return error as? ChatError }
    }

    func testSameTokenAgainIsAnAuthenticationError() async throws {
        let auth = AuthManager(.provider { "cached" })
        let t = try await auth.get()
        await auth.invalidate(t)
        let e = await error { try await auth.get() }
        XCTAssertEqual(e?.code, "token_invalid")
        XCTAssertEqual(e?.type, "authentication")
        XCTAssertTrue(e?.message.contains("do not cache") ?? false)
    }

    func testProviderFailureIsTemporaryAndRefusedTokenStaysOut() async throws {
        let c = Counter()
        let auth = AuthManager(.provider {
            let n = await c.next()
            if n == 2 { throw URLError(.notConnectedToInternet) }
            return "tok\(n)"
        })
        let t = try await auth.get()
        await auth.invalidate(t)
        let e = await error { try await auth.get() }
        XCTAssertEqual(e?.code, "token_provider")
        XCTAssertEqual(e?.type, "network")
        let next = try await auth.get()
        XCTAssertEqual(next, "tok3")
    }

    func testInvalidateKeepsANewerToken() async throws {
        let c = Counter()
        let auth = numbered(c)
        let first = try await auth.get()
        await auth.invalidate(first)
        let second = try await auth.get()
        await auth.invalidate(first) // late answer to an old request
        let third = try await auth.get()
        XCTAssertEqual([first, second, third], ["tok1", "tok2", "tok2"])
    }

    func testManyCallersShareOneProviderCall() async throws {
        let c = Counter()
        let auth = AuthManager(.provider {
            try await Task.sleep(nanoseconds: 20_000_000)
            return "tok\(await c.next())"
        })
        let all = try await withThrowingTaskGroup(of: String.self) { g in
            for _ in 0..<10 { g.addTask { try await auth.get() } }
            return try await g.reduce(into: Set<String>()) { $0.insert($1) }
        }
        XCTAssertEqual(all, ["tok1"])
    }

    func testClockAheadDoesNotCallTheProviderEveryTime() async throws {
        let c = Counter()
        let exp = Int(Date().timeIntervalSince1970) - 3600
        let auth = AuthManager(.provider {
            let payload = Data(#"{"exp":\#(exp),"n":\#(await c.next())}"#.utf8).base64EncodedString()
                .replacingOccurrences(of: "=", with: "").replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
            return "h.\(payload).s"
        })
        let first = try await auth.get()
        let again = try await auth.get()
        XCTAssertEqual(first, again)
        await auth.invalidate(first)
        let next = try await auth.get()
        XCTAssertNotEqual(first, next)
    }

    func testRestGetsANewTokenOnceAfterTokenExpired() async throws {
        StubProtocol.seen = []
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [StubProtocol.self]
        let rest = RestClient(baseURL: URL(string: "https://api.test")!, env: "env_1", auth: numbered(Counter()), session: URLSession(configuration: cfg))
        let _: JSON = try await rest.request("GET", "/a")
        XCTAssertEqual(StubProtocol.seen, ["Bearer tok1", "Bearer tok2"])
    }
}
