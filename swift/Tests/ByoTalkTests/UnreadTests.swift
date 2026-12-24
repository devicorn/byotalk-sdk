import XCTest
@testable import ByoTalk

final class UnreadVectorTests: XCTestCase {
    private func load() throws -> [String: Any] {
        let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../../test/vectors/unread.json").standardized
        return try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as! [String: Any]
    }

    func testSharedVectors() throws {
        let root = try load()
        let cases = root["cases"] as! [[String: Any]]
        XCTAssertFalse(cases.isEmpty)
        for c in cases {
            let name = c["name"] as! String
            var syncRequests = 0
            let t = UnreadTracker(me: { c["me"] as? String }, requestSync: { syncRequests += 1 }, schedule: { $0() }, preview: .full)
            var steps = c["steps"] as! [[String: Any]]
            if let r = c["repeat"] as? [String: Any] {
                for s in (r["from"] as! Int)...(r["to"] as! Int) {
                    steps.append(["op": "message", "cid": r["cid"]!, "id": "m\(s)", "seq": s, "sender": r["sender"]!])
                }
            }
            for s in steps {
                switch s["op"] as! String {
                case "message":
                    var text = s["text"] as? String
                    if let tr = s["textRepeat"] as? [String: Any] { text = String(repeating: tr["unit"] as! String, count: tr["times"] as! Int) }
                    t.message(UnreadMessageInput(conversationId: s["cid"] as! String, id: s["id"] as! String, seq: s["seq"] as! Int, senderId: s["sender"] as! String, type: nil, text: text, createdAt: nil))
                case "syncRow":
                    t.syncRow(UnreadSyncRow(id: s["id"] as! String, lastSeq: s["lastSeq"] as! Int, unreadCount: s["unreadCount"] as! Int))
                case "fullReload":
                    t.fullReload((s["rows"] as! [[String: Any]]).map { UnreadSyncRow(id: $0["id"] as! String, lastSeq: $0["lastSeq"] as! Int, unreadCount: $0["unreadCount"] as! Int, lastReadSeq: $0["lastReadSeq"] as? Int, muted: $0["muted"] as? Bool) })
                case "ownRead": t.ownRead(s["cid"] as! String, s["seq"] as! Int)
                case "deleted": t.deleted(s["cid"] as! String, s["seq"] as! Int)
                case "removed": t.removed(s["cid"] as! String)
                case "muted": t.muted(s["cid"] as! String, s["muted"] as! Bool)
                default: XCTFail("unknown op in \(name)")
                }
            }
            let st = t.get()
            let e = c["expect"] as! [String: Any]
            XCTAssertEqual(st.total, e["total"] as? Int, name)
            XCTAssertEqual(st.totalUnmuted, e["totalUnmuted"] as? Int, name)
            XCTAssertEqual(st.capped, e["capped"] as? Bool, name)
            XCTAssertEqual(syncRequests, e["syncRequests"] as? Int, name)
            XCTAssertEqual(st.latest?.seq, e["latestSeq"] as? Int, name)
            if let lc = e["latestConversation"] as? String { XCTAssertEqual(st.latest?.conversationId, lc, name) }
            if let lt = e["latestText"] as? String { XCTAssertEqual(st.latest?.text, lt, name) }
            if let n = e["latestTextCodePoints"] as? Int { XCTAssertEqual(st.latest?.text?.unicodeScalars.count, n, name) }
            for (cid, w) in e["byConversation"] as! [String: [String: Int]] {
                guard let g = st.byConversation[cid] else { XCTFail("missing \(cid) in \(name)"); continue }
                XCTAssertEqual(g.count, w["count"], name)
                XCTAssertEqual(g.lastSeq, w["lastSeq"], name)
                XCTAssertEqual(g.lastReadSeq, w["lastReadSeq"], name)
            }
        }
    }

    func testBadgeAndSanitize() {
        XCTAssertEqual(formatBadge(0), "")
        XCTAssertEqual(formatBadge(9), "9")
        XCTAssertEqual(formatBadge(10), "9+")
        XCTAssertEqual(formatBadge(100, max: 99), "99+")
        XCTAssertEqual(sanitizePreview("a\u{202E}b\n\nc\u{07}"), "ab c")
    }
}
