// Asking the review desk to post the findings I checked, from the detail panel (POST /desk/post), links that open the panel
// (lantern:// URLs, POST /desk/show), and the code each finding cites (POST /desk/code).
import Foundation
import Network

/// One read from GitHub as one account: an API path in, a status and JSON out.
typealias GitHubGet = (_ path: String) -> (status: Int, json: Any?) // an object, or a list (pull files)

/// A finding the page can show: it needs a severity and a title, like the page's own parser. Findings are counted by their place in the
/// desk's file, the ones that can't be shown included, so the page, /desk/post, the desk and its `sent` all mean the same finding by an index.
func validFinding(_ f: Any) -> Bool { (f as? JSON).map { $0["severity"] is String && $0["title"] is String } ?? false }

extension LanternServer {
    var deskDir: String { (ProcessInfo.processInfo.environment["LANTERN_PR_DIR"] ?? HOME + "/.ghbus") + "/reviews" } // lantern-pr's folder, which it lets the same variable move

    /// The calls to try, one per GitHub account Lantern has signed in, else one per top folder's `gh` (the way the PR query picks them).
    /// Runs on a background queue; `tokens` and `cwds` are what the main thread had.
    func githubCalls(tokens: [(String, JSON)], cwds: [String]) -> [GitHubGet] {
        if !tokens.isEmpty {
            return tokens.map { _, account in { path in
                fetchAny(GH_API + path, headers: ["Authorization": "Bearer \(str(account["token"]))", "User-Agent": "lantern-pr", "Accept": "application/vnd.github+json"])
            } }
        }
        return accountFolders(cwds.filter { git($0, ["rev-parse", "--is-inside-work-tree"]) != nil }).map { f in { path in
            let r = run(GH, ["api", path], cwd: f.cwd, timeout: 30)
            return (r.ok ? 200 : 400, parse(Data(r.out.utf8)))
        } }
    }

    /// POST /desk/post { url, head, findings: [index], note }: asks the review desk, the session that holds lantern-pr's inbox, to write
    /// and post a review from the findings I ticked. The PR's record must exist, its findings must be the ones the page saw, and the
    /// indices must be in range; lantern-pr (POST /desk-post-findings beside its event stream) hands it to that session. The desk posts
    /// it and writes the review's link into the record's `posted`, which the panel shows. The answer is 204, or { error }.
    func postDesk(_ c: NWConnection, _ body: JSON?) {
        let fail = { (status: Int, error: String) in self.respond(c, status, "application/json", Data(jsonText(["error": error]).utf8)) }
        guard let url = body?["url"] as? String, url.hasPrefix("https://github.com/"), let given = body?["findings"] as? [Int], !given.isEmpty, Set(given).count == given.count,
              (body?["note"] as? String ?? "").count <= 4000, body?["note"] == nil || body?["note"] is String
        else { return fail(400, "That isn't something to post.") }
        guard let record = desk.first(where: { str($0["url"]) == url }) else { return fail(404, "The desk has no notes on that PR.") }
        let head = record["head"] as? String ?? ""
        let all = record["findings"] as? [Any] ?? []
        guard given.allSatisfy({ all.indices.contains($0) && validFinding(all[$0]) }) else { return fail(400, "That finding isn't in the desk's notes.") }
        guard head == body?["head"] as? String ?? "" else { return fail(409, "The desk has new notes on this PR. Look again before posting.") }
        guard !PR_STREAM.isEmpty, let to = URL(string: PR_STREAM)?.deletingLastPathComponent().appendingPathComponent("desk-post-findings").absoluteString
        else { return fail(502, "lantern-pr is off, so the desk can't be asked.") }
        let ask: JSON = ["url": url, "head": head, "findings": given.sorted(), "note": body?["note"] as? String ?? ""]
        DispatchQueue.global().async {
            let status = fetchAny(to, method: "POST", headers: ["Content-Type": "application/json"], body: ask).status
            DispatchQueue.main.async {
                switch status {
                case 200: self.respond(c, 204)
                case 409: fail(502, "No session holds the review desk's inbox, so nothing was sent.")
                case 0: fail(502, "lantern-pr isn't answering, so nothing was sent.")
                default: fail(502, "lantern-pr refused the request (status \(status)).")
                }
            }
        }
    }
}

// MARK: links into the detail panel, and the code a finding cites

/// A link to a record's detail: lantern://review/<owner>/<repo>/<pr>, with #finding-<i> (its place in the record's findings), #summary or
/// #ask. Any app can open one, so the app (main.swift) forwards the URL as it came to POST /desk/show, which holds it to these patterns.
let PR_URL_ONLY = Re("^" + PR_URL.re.pattern + "$")
let REVIEW_URL = Re("^lantern://review/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/([0-9]{1,9})/?$")
let REVIEW_ANCHOR = Re("^(finding-[0-9]{1,4}|summary|ask)$")

/// The lines a finding cites: its line, a number or a range like "4-9" or "L4-L9", at most ten lines. Nil for anything else.
func citedLines(_ line: Any?) -> (Int, Int)? {
    guard let m = Re("^L?([0-9]{1,7})(?:\\s*-\\s*L?([0-9]{1,7}))?$").match(str(line)), let a = Int(m[1] ?? ""), a >= 1 else { return nil }
    return (a, min(max(a, Int(m[2] ?? "") ?? a), a + 9))
}
/// One line to show: added "+", removed "-" or context " ", its number on the old and new side (0 where it has none), and its text.
func codeLine(_ kind: String, _ old: Int, _ new: Int, _ text: String) -> JSON { ["kind": kind, "old": old, "new": new, "text": text] }

/// The PR's change around the cited lines: the hunk of the file's patch (GitHub's unified diff) that holds the first one, cut to fifteen lines
/// either side of them. Nil when no hunk does, so the finding is about code the PR didn't touch.
func diffAround(_ patch: String, _ a: Int, _ b: Int) -> JSON? {
    var hunks: [[JSON]] = [], old = 0, new = 0
    for l in patch.components(separatedBy: "\n") {
        if let h = Re("^@@ -([0-9]+)(?:,[0-9]+)? \\+([0-9]+)").match(l) { old = Int(h[1] ?? "") ?? 0; new = Int(h[2] ?? "") ?? 0; hunks.append([]); continue }
        guard !hunks.isEmpty, let kind = l.first.map(String.init), ["+", "-", " "].contains(kind) else { continue } // "\ No newline at end of file"
        let text = String(l.dropFirst())
        switch kind {
        case "+": hunks[hunks.count - 1].append(codeLine("+", 0, new, text)); new += 1
        case "-": hunks[hunks.count - 1].append(codeLine("-", old, 0, text)); old += 1
        default: hunks[hunks.count - 1].append(codeLine(" ", old, new, text)); old += 1; new += 1
        }
    }
    let cited = { (l: JSON) in l["kind"] as? String != "-" && (a...b).contains(l["new"] as? Int ?? 0) }
    guard let hunk = hunks.first(where: { $0.contains(where: { $0["kind"] as? String != "-" && $0["new"] as? Int == a }) }),
          let first = hunk.firstIndex(where: cited), let last = hunk.lastIndex(where: cited) else { return nil }
    return ["diff": true, "lines": Array(hunk[max(0, first - 15)...min(hunk.count - 1, last + 15)]), "mark": [a, b]]
}

/// The file at the audited head around the cited lines, fifteen either side, for a finding about code the PR didn't change. Nil past the end.
func fileAround(_ text: [String], _ a: Int, _ b: Int) -> JSON? {
    guard a <= text.count else { return nil }
    let start = max(1, a - 15), end = min(text.count, b + 15)
    return ["diff": false, "lines": (start...end).map { codeLine(" ", 0, $0, text[$0 - 1]) }, "mark": [a, min(b, text.count)]]
}

/// Each changed file's patch in a PR, by path, from GitHub's pull files API through the first account that has it. Nil when none does.
/// ponytail: ten pages (1,000 files); GitHub itself stops at 3,000.
func prPatches(repo: String, pr: Int, calls: [GitHubGet]) -> [String: String]? {
    for call in calls {
        var patches: [String: String] = [:]
        for page in 1...10 {
            let r = call("/repos/\(repo)/pulls/\(pr)/files?per_page=100&page=\(page)")
            guard r.status == 200, let files = r.json as? [JSON] else { break }
            for f in files { if let name = f["filename"] as? String, let patch = f["patch"] as? String { patches[name] = patch } }
            if files.count < 100 { return patches }
        }
        if !patches.isEmpty { return patches }
    }
    return nil
}

/// A file's lines at a commit, from GitHub's contents API through the first account that has it. Nil when none does (or it's too big for the API).
func fileLines(repo: String, head: String, file: String, calls: [GitHubGet]) -> [String]? {
    let parts = file.split(separator: "/", omittingEmptySubsequences: false)
    guard !file.hasPrefix("/"), !parts.contains(where: { $0.isEmpty || $0 == "." || $0 == ".." }) else { return nil }
    let path = parts.map { $0.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-._~"))) ?? "" }.joined(separator: "/")
    for call in calls {
        let r = call("/repos/\(repo)/contents/\(path)?ref=\(head)")
        guard r.status == 200, let j = r.json as? JSON, j["encoding"] as? String == "base64", let b64 = j["content"] as? String,
              let data = Data(base64Encoded: b64, options: .ignoreUnknownCharacters) else { continue }
        var lines = String(decoding: data, as: UTF8.self).components(separatedBy: "\n").map { $0.hasSuffix("\r") ? String($0.dropLast()) : $0 }
        if lines.last == "" { lines.removeLast() } // the newline that ends the file isn't a line of its own
        return lines
    }
    return nil
}

/// What's been fetched, kept by head: files by "repo@head:path", a PR's patches by "repo#pr@head". Main thread only. What couldn't be fetched
/// isn't kept, so the next open tries again. ponytail: never evicted, a few KB a file or PR; prune by head if it ever shows in memory.
var codeCache: [String: [String]] = [:], patchCache: [String: [String: String]] = [:]

extension LanternServer {
    /// POST /desk/show { url } (from the app, which was opened with a lantern:// URL): brings the app's window forward and tells the page which record to open, and where.
    /// Whatever doesn't fit the patterns is dropped, so a bad link still opens the reviews list.
    func showDesk(_ c: NWConnection, _ body: JSON?) {
        let parts = (body?["url"] as? String ?? "").split(separator: "#", maxSplits: 1, omittingEmptySubsequences: false).map(String.init)
        let m = REVIEW_URL.match(parts[0]), anchor = parts.count > 1 ? parts[1] : ""
        let pr = m.flatMap { Int($0[2] ?? "") } ?? 0
        send("event: show\ndata: \(jsonText(["repo": pr > 0 ? m?[1] ?? "" : "", "pr": pr, "anchor": REVIEW_ANCHOR.test(anchor) ? anchor : ""]))\n\n")
        if handActivation { print("show") } // the app's window, its parent, comes forward (main.swift); a bare server (tests, previews) has no window
        respond(c, 204)
    }

    /// POST /desk/priority { url, priority }: sets one PR's review priority (0 highest, 1 high, 3 low; 2 or null is the default, which clears it)
    /// and leaves the others as they are, so a session can set one without sending the whole map the page's POST /settings replaces. 400 for
    /// a url that isn't a GitHub PR's or a priority that isn't null or 0 to 3. A PR known merged or closed isn't kept, as with /settings (still 204).
    /// Read them from the settings event (`curl -N localhost:7717/events`) or settings.json. curl -d '{"url":"https://github.com/o/r/pull/1","priority":0}' localhost:7717/desk/priority
    func deskPriority(_ c: NWConnection, _ body: JSON?) {
        guard let url = body?["url"] as? String, PR_URL_ONLY.test(url) else { return respond(c, 400) }
        var map = settings["reviewPriority"] as? JSON ?? [:]
        if let given = body?["priority"], !(given is NSNull) {
            guard let n = (given as? NSNumber).flatMap({ CFGetTypeID($0) == CFBooleanGetTypeID() ? nil : $0.intValue }), (0...3).contains(n) else { return respond(c, 400) }
            map[url] = n // 2 is dropped by keptPriorities
        } else { map[url] = nil }
        settings["reviewPriority"] = keptPriorities(map)
        settingsChanged()
        respond(c, 204)
    }

    /// POST /desk/code { url }: for each of the record's findings, in its order, the code it cites ({ diff, lines, mark }, see diffAround and
    /// fileAround) or null. The PR's change when a hunk holds the cited line, else the file at the record's head. 404 when there's no such
    /// record or it has no head; the page then keeps its links to the diff.
    func deskCode(_ c: NWConnection, _ body: JSON?) {
        guard let url = body?["url"] as? String, let record = desk.first(where: { str($0["url"]) == url }), let repo = record["repo"] as? String, let pr = record["pr"] as? Int,
              Re("^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$").test(repo), let head = record["head"] as? String, Re("^[0-9a-f]{7,40}$").test(head)
        else { return respond(c, 404) }
        let findings = (record["findings"] as? [Any] ?? []).map { $0 as? JSON ?? [:] }, files = codeCache, patchKey = "\(repo)#\(pr)@\(head)", cachedPatches = patchCache[patchKey]
        let tokens = accounts.items, cwds = sessions.items.map { str($0.1["cwd"]) }.filter { !$0.isEmpty }
        DispatchQueue.global().async {
            lazy var calls = self.githubCalls(tokens: tokens, cwds: cwds)
            var fetched: [String: [String]] = [:]
            let cites = findings.compactMap { f in (f["file"] as? String).flatMap { file in citedLines(f["line"]).map { (file, $0) } } }
            let patches = cites.isEmpty ? nil : cachedPatches ?? prPatches(repo: repo, pr: pr, calls: calls)
            let out = findings.map { f -> Any in
                guard let file = f["file"] as? String, let (a, b) = citedLines(f["line"]) else { return NSNull() }
                if let patch = patches?[file], let diff = diffAround(patch, a, b) { return diff }
                let key = "\(repo)@\(head):\(file)"
                if fetched[key] == nil, let lines = files[key] ?? fileLines(repo: repo, head: head, file: file, calls: calls) { fetched[key] = lines }
                return fetched[key].flatMap { fileAround($0, a, b) } ?? NSNull()
            }
            DispatchQueue.main.async {
                codeCache.merge(fetched) { a, _ in a }
                if let patches { patchCache[patchKey] = patches }
                self.respond(c, 200, "application/json", Data(jsonText(out).utf8))
            }
        }
    }
}
