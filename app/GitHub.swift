// GitHub status: PRs through the Claude Lantern GitHub App's tokens, or the person's own `gh`.
import Foundation

// MARK: - GitHub status: PRs through the Claude Lantern GitHub App's tokens, or the person's own `gh`

let GH = [ProcessInfo.processInfo.environment["LANTERN_GH"], HOME + "/.local/bin/gh", "/opt/homebrew/bin/gh", "/usr/local/bin/gh"]
    .compactMap { $0 }.first { FileManager.default.fileExists(atPath: $0) } ?? "gh" // an app's PATH is minimal, so look in the usual places
// lantern-pr (github.com/DaceExMachina/lantern-pr, a GitHub App called ghbus) streams GitHub's webhooks on this Mac: its events make a refresh come sooner.
// The two-minute poll stays as it is, since a stream that's up doesn't prove webhooks are reaching it.
let PR_STREAM = ProcessInfo.processInfo.environment["LANTERN_PR_URL"] ?? "http://127.0.0.1:8788/events" // empty means off
let CLIENT_ID = "Iv23liGsGuBVmd5HoOSn", KEYCHAIN = "lantern-pr"
// Where GitHub lives and which `security` to run, so a test can point them at stand-ins (never the real Keychain).
let GH_WEB = ProcessInfo.processInfo.environment["LANTERN_GITHUB_WEB"] ?? "https://github.com", GH_API = ProcessInfo.processInfo.environment["LANTERN_GITHUB_API"] ?? "https://api.github.com"
let SECURITY = ProcessInfo.processInfo.environment["LANTERN_SECURITY"] ?? "/usr/bin/security"
let PR_GQL = "url number title state isDraft createdAt updatedAt reviewDecision headRefName baseRefName author { login } repository { name nameWithOwner } reviews(last: 20) { nodes { author { __typename login } state submittedAt } } comments(last: 20) { nodes { author { __typename login } createdAt } } commits(last: 1) { nodes { commit { committedDate statusCheckRollup { state contexts(first: 100) { nodes { __typename ... on CheckRun { status } } } } } } }"
// GitHub's GraphQL gives up after about 10 seconds and `mine` and `reviews` with all their fields take longer than that past ~50 PRs,
// so they come a page at a time: the first query also carries closed, reviewed and requestedClosed, the rest only the next pages.
// `login` is whose review requests count: `@me`, or `githubLogin` in the settings, for a gh whose account is an agent's rather than
// the person's. `user-review-requested` is requests addressed to them, not to a team they are in. `assigned` is open PRs assigned
// to them that someone else made (their own are in `mine`): they join the reviews list, marked, unless also requested.
let PAGE_SIZE = 25, PAGED = ["reviews", "assigned", "mine"]
func prQuery(_ fields: String, _ login: String, after: [String: String]? = nil, reviews: Bool = true) -> String {
    var searches = [
        "reviews": "is:pr is:open archived:false user-review-requested:\(login)", "assigned": "is:pr is:open archived:false assignee:\(login) -author:@me", "mine": "is:pr is:open archived:false author:@me",
        "closed": "is:pr is:closed archived:false author:@me sort:updated-desc", "reviewed": "is:pr is:open archived:false reviewed-by:\(login) sort:updated-desc",
        "requestedClosed": "is:pr is:closed archived:false user-review-requested:\(login) sort:updated-desc",
    ]
    if !reviews { for name in ["reviews", "assigned", "reviewed", "requestedClosed"] { searches[name] = nil } } // the review requests are switched off: don't ask for them
    let search = { (name: String) -> String in
        let paged = PAGED.contains(name), count = paged ? PAGE_SIZE : 30, cursor = after?[name].map { ", after: \"\($0)\"" } ?? ""
        let body = paged ? "pageInfo { hasNextPage endCursor } nodes { ... on PullRequest { \(fields) } }" : "nodes { ... on PullRequest { url state } }"
        return "\(name): search(query: \"\(searches[name]!)\", type: ISSUE, first: \(count)\(cursor)) { \(body) }"
    }
    return "query { \((after.map { Array($0.keys) } ?? Array(searches.keys)).sorted().map(search).joined(separator: "\n")) }"
}
func nodesOf(_ search: Any?) -> [JSON] { (search as? JSON)?["nodes"] as? [JSON] ?? [] }
func nextPages(_ d: JSON) -> [String: String] {
    Dictionary(uniqueKeysWithValues: PAGED.compactMap { name in
        guard let info = (d[name] as? JSON)?["pageInfo"] as? JSON, truthy(info["hasNextPage"]), let cursor = info["endCursor"] as? String else { return nil }
        return (name, cursor)
    })
}
// Asks for every page of `reviews`, `assigned` and `mine` and returns the first answer with all the pages' PRs in it, or nil if the first has no
// `mine` (a token without checks access) or a later one fails (a blip, so the caller keeps what it had). ponytail: 20 pages (500 PRs) at most.
func allPages(_ fields: String, _ login: String, reviews: Bool = true, _ ask: (String) -> JSON?) -> JSON? {
    guard var d = ask(prQuery(fields, login, reviews: reviews)), d["mine"] is JSON else { return nil }
    var next = nextPages(d)
    for _ in 1..<20 {
        if next.isEmpty { break }
        guard let page = ask(prQuery(fields, login, after: next, reviews: reviews)) else { return nil }
        for name in next.keys { d[name] = ["nodes": nodesOf(d[name]) + nodesOf(page[name])] }
        next = nextPages(page)
    }
    return d
}
// Feedback is waiting while the last word after the newest commit belongs to a reviewer: the newest review or page comment
// since (bots skipped, since they comment on every push) is from someone but the author and isn't an approval. A push, the
// author's reply or an approval clears it. Without a commit date (a token without checks access asks for none) there is no
// telling.
// ponytail: committedDate is the committer date, so "Update branch" or a merge from main adds a commit and clears feedback
// nobody answered; GitHub's pushedDate is gone from GraphQL.
func feedbackWaiting(_ p: JSON) -> Bool {
    let login = { (x: JSON?) in (x?["author"] as? JSON)?["login"] as? String }
    guard let committed = (((p["commits"] as? JSON)?["nodes"] as? [JSON])?.first?["commit"] as? JSON)?["committedDate"] as? String else { return false }
    let nodes = { (key: String) in (p[key] as? JSON)?["nodes"] as? [JSON] ?? [] }
    // an unsubmitted review has no date
    let events = nodes("reviews").map { (who: $0, at: $0["submittedAt"] as? String ?? "", approval: str($0["state"]) == "APPROVED") }
        + nodes("comments").map { (who: $0, at: $0["createdAt"] as? String ?? "", approval: false) }
    let since = events.filter { ($0.who["author"] as? JSON)?["__typename"] as? String != "Bot" && $0.at > committed }
    return since.max { $0.at < $1.at }.map { login($0.who) != login(p) && !$0.approval } ?? false
}
// what a PR needs from me: merged/closed (gone), checks failing, changes requested, feedback waiting, ready to merge, or nothing yet
func prNeed(_ p: JSON) -> String {
    if str(p["state"]) != "OPEN" { return str(p["state"]) == "MERGED" ? "merged" : "closed" }
    let checks = p["statusCheckRollup"] as? [JSON] ?? [], result = { (c: JSON) in str(or(c["conclusion"], c["state"])) }
    if checks.contains(where: { ["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED"].contains(result($0)) }) { return "failing" }
    if str(p["reviewDecision"]) == "CHANGES_REQUESTED" { return "changes" }
    if feedbackWaiting(p) { return "feedback" }
    let running = checks.contains { (truthy($0["status"]) && str($0["status"]) != "COMPLETED") || result($0) == "PENDING" }
    if str(p["reviewDecision"]) == "APPROVED" && !running { return "ready" }
    return truthy(p["isDraft"]) ? "draft" : "waiting"
}
// Whether CI is still running on a PR, for derive()'s "Waiting on CI": a check run not yet completed. A commit status left
// pending doesn't count: one can wait on a person for good (extension's e2e-test-summary until someone adds the `test` label).
func checksRunning(_ p: JSON) -> Bool { (p["checkRuns"] as? [JSON] ?? []).contains { str($0["status"]) != "COMPLETED" } }
// a session's PRs with CI running, merged and closed ones aside (stamp keeps those a minute, with their last `running`)
func ciRunning(_ prs: [JSON]) -> Bool { prs.contains { truthy($0["running"]) && !["merged", "closed"].contains(str($0["need"])) } }
// When the page animates a PR's firefly from, so every window plays it at the same moment: `seen` when this list first
// had it (it flies in), `since` when its need last changed, and `was` the need before (its colour crossfades). One that
// left the list merged or closed stays a minute with that as its need, for its firefly's exit.
func stamp(_ prs: [JSON], was old: [JSON], closed: [String: String], at t: Double) -> [JSON] {
    let before = Dictionary(old.map { (str($0["url"]), $0) }, uniquingKeysWith: { a, _ in a })
    var out = prs.map { p -> JSON in
        var p = p
        guard let o = before[str(p["url"])] else { p["seen"] = t; p["since"] = t; return p }
        p["seen"] = o["seen"] ?? 0
        if str(o["need"]) == str(p["need"]) { p["since"] = o["since"] ?? 0; p["was"] = o["was"] } else { p["since"] = t; p["was"] = o["need"] }
        return p
    }
    let still = Set(prs.map { str($0["url"]) })
    for var o in old where !still.contains(str(o["url"])) {
        guard let state = closed[str(o["url"])] else { continue }
        let need = state == "MERGED" ? "merged" : "closed"
        if str(o["need"]) == need { if t - ((o["since"] as? NSNumber)?.doubleValue ?? 0) < 60_000 { out.append(o) } }
        else if !["merged", "closed"].contains(str(o["need"])) { o["was"] = o["need"]; o["need"] = need; o["since"] = t; out.append(o) }
    }
    return out
}
func git(_ cwd: String, _ args: [String]) -> String? {
    let r = run("/usr/bin/git", ["-C", cwd] + args, timeout: 5)
    return r.ok ? r.out.trim : nil
}
// gh prints the response even when the query partly fails; a token without checks access fails the whole thing, so
// that one is asked again without checks
func ghGraphql(_ cwd: String, _ login: String, reviews: Bool) -> JSON? {
    let data = { (q: String) -> JSON? in (parse(Data(run(GH, ["api", "graphql", "-f", "query=\(q)"], cwd: cwd, timeout: 20).out.utf8)) as? JSON)?["data"] as? JSON }
    return allPages(PR_GQL, login, reviews: reviews, data) ?? allPages(Re(" commits\\(.*$").replace(PR_GQL, ""), login, reviews: reviews, data)
}
// Through gh, which GitHub account a folder gets can depend on where it is (a wrapper that picks a token by the
// top folder under home, say: ~/work for one account, ~/projects for another). So the PR query runs once per top folder
// under home (one more for everything outside it), from any one of that folder's repos, not once per repo.
func accountFolders(_ cwds: [String]) -> [(top: String, cwd: String)] {
    var byTop: [String: String] = [:]
    for cwd in cwds {
        let top = cwd.hasPrefix(HOME + "/") ? cwd.dropFirst(HOME.count + 1).split(separator: "/").first.map(String.init) ?? "" : ""
        byTop[top] = byTop[top] ?? cwd
    }
    return byTop.sorted { $0.key < $1.key }.map { (top: $0.key, cwd: $0.value) }
}
/// A blocking HTTPS request, for background queues only.
func fetch(_ url: String, method: String = "GET", headers: [String: String], body: Any? = nil) -> (status: Int, json: JSON?) {
    let r = fetchAny(url, method: method, headers: headers, body: body)
    return (r.status, r.json as? JSON)
}
/// fetch, for an answer that may be a list.
func fetchAny(_ url: String, method: String = "GET", headers: [String: String], body: Any? = nil) -> (status: Int, json: Any?) {
    var req = URLRequest(url: URL(string: url)!, timeoutInterval: 30)
    req.httpMethod = method
    headers.forEach { req.setValue($1, forHTTPHeaderField: $0) }
    if let body { req.httpBody = try? JSONSerialization.data(withJSONObject: body) }
    var result: (Int, Any?) = (0, nil)
    let done = DispatchSemaphore(value: 0)
    URLSession.shared.dataTask(with: req) { data, response, _ in
        result = ((response as? HTTPURLResponse)?.statusCode ?? 0, data.flatMap(parse))
        done.signal()
    }.resume()
    done.wait()
    return result
}
// The Keychain through Apple's own `security` tool: tokens saved by earlier versions stay readable without a prompt, and a
// rebuilt (newly signed) app doesn't have to be allowed in again.
func security(_ args: [String]) -> String? {
    let r = run(SECURITY, args)
    return r.ok ? r.out.trim : nil
}
// What an account keeps in its Keychain item: JSON with the access token and the refresh token. Items saved before refresh
// tokens were kept hold the bare token. (GitHub refuses an expired token or refresh token itself, so no expiry is kept.)
func credential(_ t: JSON) -> JSON? {
    guard let token = t["access_token"] as? String, !token.isEmpty else { return nil }
    var c: JSON = ["token": token]
    c["refresh"] = t["refresh_token"]
    return c
}
func storedCredential(_ text: String) -> JSON { parse(Data(text.utf8)) as? JSON ?? ["token": text] }
func keychainCredential(_ login: String) -> JSON? { security(["find-generic-password", "-s", KEYCHAIN, "-a", login, "-w"]).map(storedCredential) }
func saveCredential(_ login: String, _ c: JSON) {
    if security(["add-generic-password", "-U", "-s", KEYCHAIN, "-a", login, "-l", "Claude Lantern GitHub", "-w", jsonText(c)]) == nil {
        print("GitHub: couldn't save \(login)'s token to the Keychain") // never the token itself
    }
}
enum Renewal { case renewed(JSON), rejected, offline } // rejected: no refresh token, or GitHub refused it, so reconnect

extension LanternServer {
    // MARK: GitHub status (opt-in): one GraphQL query per account (or per folder, through gh), all at once

    // A session owns the PRs it created, plus its branch's PR, but only if it's the only session in that folder
    // (sessions sharing the main checkout don't each own whatever branch happens to be checked out there).
    func refreshGitHub() {
        if accounts.count == 0 && !truthy(settings["github"]) { return }
        if refreshing { refreshAgain = true; return }
        refreshing = true
        let epoch = githubEpoch, asked = now() // a session's `githubAt`: what its github answer is as fresh as
        let list = sessions.items.filter { $0.1["createdPending"] == nil }.map { ($0.0, str($0.1["cwd"]), $0.1["created"] as? [String] ?? []) }
        let tokens = accounts.items, previous = lastResults, wantReviews = isOn("reviews"), me = (settings["githubLogin"] as? String).flatMap { Re("^[A-Za-z0-9-]+$").test($0) ? $0 : nil } ?? "@me"
        DispatchQueue.global().async {
            // Only folders inside a git repo: elsewhere (a home folder, say) gh may fall back to the Keychain, which prompts
            // every time from a background process.
            let live = list.filter { !$0.1.isEmpty && git($0.1, ["rev-parse", "--is-inside-work-tree"]) != nil }
            var errors: [String: String] = [:]
            let folders = tokens.isEmpty ? accountFolders(live.map(\.1)) : [], keys = tokens.isEmpty ? folders.map(\.top) : tokens.map(\.0) // a query is a top folder's gh or an account's token
            let queries: [() -> JSON?] = tokens.isEmpty
                ? folders.map { f in { ghGraphql(f.cwd, me, reviews: wantReviews) } }
                : tokens.map { login, account in {
                    var c = account
                    let ask = { (q: String) -> (status: Int, json: JSON?) in fetch(GH_API + "/graphql", method: "POST", headers: ["Authorization": "Bearer \(str(c["token"]))", "User-Agent": "lantern-pr"], body: ["query": q]) }
                    var expired = false
                    let data = allPages(PR_GQL, me, reviews: wantReviews) { q in
                        var r = ask(q)
                        if r.status == 401 { // expired or revoked: refresh once and ask again
                            switch self.renew(login, c) {
                            case .renewed(let new): c = new; r = ask(q)
                            case .offline: return nil // can't tell yet, so it's a blip
                            case .rejected: break
                            }
                        }
                        if r.status == 401 { expired = true } // reconnect
                        return r.json?["data"] as? JSON
                    }
                    if expired { DispatchQueue.main.sync { errors[login] = "expired" } } else if data != nil { DispatchQueue.main.sync { errors[login] = "" } }
                    return data
                } }
            var results = [JSON?](repeating: nil, count: queries.count)
            DispatchQueue.concurrentPerform(iterations: queries.count) { i in let r = queries[i](); DispatchQueue.main.sync { results[i] = r } }
            // GitHub sometimes answers a good query with nothing at all: no errors, but every list empty. An answer with all of
            // reviews, mine, closed and the review lists empty, from a query whose last answer had something, is a blip too. A really empty account
            // shows empty once what it had ages out (GH_KEEP_MS).
            for i in results.indices {
                let empty = { (d: JSON?) in ["reviews", "assigned", "mine", "closed", "reviewed", "requestedClosed"].allSatisfy { ((d?[$0] as? JSON)?["nodes"] as? [JSON])?.isEmpty != false } }
                if results[i] != nil, empty(results[i]), let last = previous[keys[i]], !empty(last.data) { results[i] = nil }
            }
            // a query that failed (a blip) keeps what it found in the last 10 minutes (GH_KEEP_MS), so its PRs neither vanish and fly back in,
            // nor hold up every other query's. An expired token isn't a blip: its PRs go, and the account row says to reconnect.
            let t0 = now(), answers = results.enumerated().map { i, r -> JSON? in
                if let r = r { return r }
                guard errors[keys[i]] != "expired", let last = previous[keys[i]], t0 - last.at < GH_KEEP_MS else { return nil }
                return last.data
            }
            var all = Ordered<JSON>(), wanted = Ordered<JSON>(), assignedOnly = Ordered<JSON>(), closed: [String: String] = [:], reviewEnded: [String: String] = [:]
            for data in answers {
                for p in (data?["closed"] as? JSON)?["nodes"] as? [JSON] ?? [] where truthy(p["url"]) { closed[str(p["url"])] = str(p["state"]) }
                // how a review request ended, for stamp: merged or closed as it says, and one I reviewed (still open) leaves like a merge.
                // One in neither list was withdrawn (or I can't see it any more), and just drifts away.
                for p in (data?["requestedClosed"] as? JSON)?["nodes"] as? [JSON] ?? [] where truthy(p["url"]) { reviewEnded[str(p["url"])] = str(p["state"]) }
                for p in (data?["reviewed"] as? JSON)?["nodes"] as? [JSON] ?? [] where truthy(p["url"]) { reviewEnded[str(p["url"])] = str(p["state"]) == "OPEN" ? "MERGED" : str(p["state"]) }
                // reshape to gh's form so prNeed can read it: checks become one rollup state, and the check runs are kept for checksRunning
                let shaped = { (p: JSON) -> JSON in
                    var p = p
                    let checks = (((p["commits"] as? JSON)?["nodes"] as? [JSON])?.first?["commit"] as? JSON)?["statusCheckRollup"] as? JSON, rollup = checks?["state"]
                    p["statusCheckRollup"] = truthy(rollup) ? [["state": rollup!]] : [JSON]()
                    p["checkRuns"] = ((checks?["contexts"] as? JSON)?["nodes"] as? [JSON] ?? []).filter { str($0["__typename"]) == "CheckRun" }
                    return p
                }
                for (name, assigned) in [("reviews", false), ("assigned", true)] {
                    for p in (data?[name] as? JSON)?["nodes"] as? [JSON] ?? [] where truthy(p["url"]) {
                        var review: JSON = ["url": p["url"]!, "title": p["title"] ?? NSNull(), "label": "\(str((p["repository"] as? JSON)?["name"]))#\(str(p["number"]))", "author": (p["author"] as? JSON)?["login"] ?? NSNull(), "need": prNeed(shaped(p)),
                                            "head": p["headRefName"] ?? NSNull(), "base": p["baseRefName"] ?? NSNull()] // its branches, which stack the list (ReviewsMenu.vue)
                        if assigned { review["assigned"] = true; assignedOnly[str(p["url"])] = review } else { wanted[str(p["url"])] = review }
                    }
                }
                for p in (data?["mine"] as? JSON)?["nodes"] as? [JSON] ?? [] where truthy(p["url"]) { all[str(p["url"])] = shaped(p) }
            }
            for (url, review) in assignedOnly.items where wanted[url] == nil { wanted[url] = review } // a request, from any account, beats an assignment
            // a PR I made (through the gh account's sessions) is my own work, whoever it asks to review: never a review request
            for url in all.keys { wanted[url] = nil }
            let alone = { (cwd: String) in live.filter { $0.1 == cwd }.count == 1 }
            var github: [String: [JSON]] = [:]
            for (id, cwd, created) in live {
                var prs = Ordered<JSON>()
                if alone(cwd) {
                    let branch = git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]), origin = git(cwd, ["remote", "get-url", "origin"])
                    let repo = origin.flatMap { Re("github\\.com[:/](.+?)(?:\\.git)?$").match($0)?[1] }
                    for (url, p) in all.items where str(p["headRefName"]) == branch && str((p["repository"] as? JSON)?["nameWithOwner"]).lowercased() == repo?.lowercased() { prs[url] = p }
                }
                for url in created { if let p = all[url] { prs[url] = p } }
                github[id] = prs.items.map { ["url": $0.1["url"]!, "title": $0.1["title"] ?? NSNull(), "label": "#\(str($0.1["number"]))", "need": prNeed($0.1), "running": checksRunning($0.1), "createdAt": $0.1["createdAt"] ?? NSNull()] } // createdAt: how long it's been open, for the card; running: its checks, for derive()
            }
            // The wisps: my open PRs that no session owns, oldest first. `quiet` (nobody has touched it for a week) is what makes one stale.
            let owned = Set(github.values.flatMap { $0.map { str($0["url"]) } }), weekAgo = Date().addingTimeInterval(-7 * 24 * 3600)
            let iso = ISO8601DateFormatter()
            let quiet = Set(all.items.filter { iso.date(from: str($0.1["updatedAt"])).map { $0 < weekAgo } ?? false }.map(\.0))
            let dead: [JSON] = all.items.compactMap { url, p in
                guard !owned.contains(url) else { return nil }
                return ["url": url, "title": p["title"] ?? NSNull(), "label": "\(str((p["repository"] as? JSON)?["name"]))#\(str(p["number"]))",
                        "need": prNeed(p), "updatedAt": p["updatedAt"]!]
            }.sorted { str($0["updatedAt"]) < str($1["updatedAt"]) }
            DispatchQueue.main.async {
                // turned off (and perhaps on again) while this ran: its answer was built from what was there before, so don't bring that back
                guard epoch == self.githubEpoch, self.accounts.count > 0 || truthy(self.settings["github"]) else {
                    self.refreshing = false
                    if self.refreshAgain { self.refreshAgain = false; self.refreshGitHub() } // one asked for since is a fresh start
                    return
                }
                for (login, error) in errors { self.accounts[login]?["error"] = error }
                let t = now()
                // fresh answers are remembered with their time; a kept one keeps its old time, so it ages out
                self.lastResults = Dictionary(keys.enumerated().compactMap { i, k in results[i].map { (k, (at: t, data: $0)) } ?? previous[k].map { (k, $0) } }, uniquingKeysWith: { a, _ in a })
                self.reviews = stamp(wanted.items.map(\.1), was: self.reviews, closed: reviewEnded, at: t)
                self.stale = dead
                // checks starting or finishing can change a session's state (derive's "Waiting on CI"). Ones seen to finish end
                // that wait for good: a re-run after it (a comment's workflow, Update branch) doesn't lift a turn that landed.
                for (id, g) in github {
                    guard var s = self.sessions[id] else { continue }
                    let was = s["github"] as? [JSON] ?? [], fresh = stamp(g, was: was, closed: closed, at: t)
                    if ciRunning(was) && !ciRunning(fresh) && str(s["turn"]) == "ended" && s["finished"] != nil { s["finished"] = nil; s["note"] = "Finished its turn" }
                    s["github"] = fresh
                    s["githubAt"] = asked
                    self.derive(&s, id)
                    self.sessions[id] = s
                }
                // a query that failed with nothing from before would make its PRs look gone, so then nothing is logged
                if !answers.isEmpty && answers.allSatisfy({ $0 != nil }) { self.logPRs(open: Set(all.keys), quiet: quiet, closed: closed) }
                // remember the result, so a restart shows the fireflies straight away instead of after the first slow refresh
                self.saveGitHubCache()
                self.refreshing = false
                self.broadcast()
                if self.refreshAgain { self.refreshAgain = false; self.refreshGitHub() }
                // then, in the background, find which old sessions made any dead PRs we haven't looked up yet
                let missing = self.stale.map { str($0["url"]) }.filter { self.owners[$0] == nil }
                if !missing.isEmpty {
                    DispatchQueue.global().async {
                        let found = findOwners(missing)
                        DispatchQueue.main.async { for (url, o) in found { self.owners[url] = o }; self.saveGitHubCache(); self.broadcast() }
                    }
                }
            }
        }
    }

    // a burst of events (a CI run's checks finishing together, say) is one refresh
    func refreshSoon() {
        if lanternPRDue { return }
        lanternPRDue = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { self.lanternPRDue = false; self.refreshGitHub() }
    }
    // Each event that could change a PR's need, title or last update refreshes the lot through refreshGitHub, rather than
    // being applied from its payload. When lantern-pr isn't there (or goes) it tries again, backing off to every 30s.
    func listenLanternPR() {
        guard !PR_STREAM.isEmpty else { return }
        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = 60 // lantern-pr pings every 20s, so a silent minute is a dead stream
        let session = URLSession(configuration: config)
        let url = URL(string: PR_STREAM + "?event=pull_request,pull_request_review,pull_request_review_comment,issue_comment,check_run,check_suite,status")!
        Task {
            var backoff = 1.0, answered = 200 // the last answer logged, so one that keeps coming back is said once
            while true {
                if let (lines, response) = try? await session.bytes(from: url) {
                    let status = (response as? HTTPURLResponse)?.statusCode ?? 0
                    if status != 200 {
                        if status != answered { answered = status; print("lantern-pr answered \(status) at \(PR_STREAM); trying again quietly") }
                    } else {
                        // it counts as connected once it says something (a ping, at least), so one that closes straight away keeps backing off
                        var heard = false
                        do {
                            for try await line in lines.lines {
                                if !heard { heard = true; backoff = 1; answered = 200; print("lantern-pr connected at \(PR_STREAM): GitHub changes show as they happen") }
                                guard line.hasPrefix("data: "), let e = parse(Data(line.utf8.dropFirst(6))) as? JSON else { continue }
                                if str(e["event"]) == "issue_comment" && ((e["payload"] as? JSON)?["issue"] as? JSON)?["pull_request"] == nil { continue } // an issue's, not a PR's
                                await MainActor.run { self.refreshSoon() }
                            }
                        } catch {}
                        if heard { print("lantern-pr lost: GitHub changes show at the next two-minute check until it's back") }
                    }
                }
                try? await Task.sleep(nanoseconds: UInt64(backoff * 1e9))
                backoff = min(backoff * 2, 30)
            }
        }
    }

    func saveGitHubCache() {
        let bySession = sessions.items.filter { $0.1["github"] != nil }.reduce(into: JSON()) { $0[$1.0] = $1.1["github"] }
        let text = jsonText(["reviews": reviews, "stale": stale, "owners": owners, "bySession": bySession]) + "\n"
        DispatchQueue.global().async { try? text.write(toFile: self.githubCache, atomically: true, encoding: .utf8) }
    }

    func clearGitHub() { githubEpoch += 1; lastResults = [:]; reviews = []; stale = []; for (id, var s) in sessions.items { s["github"] = nil; derive(&s, id); sessions[id] = s }; broadcast() }

    // Connect GitHub: the GitHub App's device flow (no server, no secret), tokens kept in the macOS Keychain.
    func loadAccounts() {
        let logins = (settings["githubAccounts"] as? [Any] ?? []).map { str($0) }
        DispatchQueue.global().async {
            let found = logins.compactMap { login in keychainCredential(login).map { (login, $0) } }
            DispatchQueue.main.async {
                for (login, c) in found where (c["token"] as? String)?.isEmpty == false { self.accounts[login] = c }
                if self.accounts.count > 0 { self.refreshGitHub() }
            }
        }
    }
    // Trade an account's refresh token for a new pair. GitHub rotates them, so the new pair goes into the Keychain and the
    // account before anything uses it. Device-flow tokens need no client secret. A second Lantern on the same Keychain (a
    // preview) may have rotated the pair first: its newer one is adopted, before refreshing and again if GitHub refuses ours.
    func renew(_ login: String, _ c: JSON) -> Renewal {
        let adopt = { (k: JSON) -> Renewal in DispatchQueue.main.sync { self.accounts[login] = k }; return .renewed(k) }
        if let k = keychainCredential(login), str(k["token"]) != str(c["token"]) { return adopt(k) }
        guard let refresh = c["refresh"] as? String else { return .rejected }
        let r = fetch(GH_WEB + "/login/oauth/access_token", method: "POST", headers: ["Accept": "application/json", "Content-Type": "application/json"],
                      body: ["client_id": CLIENT_ID, "grant_type": "refresh_token", "refresh_token": refresh])
        if r.status == 0 || r.status >= 500 { return .offline }
        guard let json = r.json, let new = credential(json) else {
            if let k = keychainCredential(login), str(k["refresh"]) != refresh { return adopt(k) }
            return .rejected
        }
        saveCredential(login, new)
        return adopt(new)
    }
    func connectGitHub() {
        DispatchQueue.global().async {
            let post = { (url: String, body: JSON) in
                fetch(url, method: "POST", headers: ["Accept": "application/json", "Content-Type": "application/json"], body: body.merging(["client_id": CLIENT_ID]) { $1 }).json ?? [:]
            }
            let start = post(GH_WEB + "/login/device/code", [:])
            guard let device = start["device_code"] else { return }
            let code = start["user_code"] ?? NSNull()
            let until = now() + (Double(str(start["expires_in"])) ?? 900) * 1000
            DispatchQueue.main.sync { self.signIn = ["code": code, "url": start["verification_uri"] ?? NSNull(), "until": until]; self.broadcastGitHub() }
            var wait = (Double(str(or(start["interval"], 5))) ?? 5)
            let current = { DispatchQueue.main.sync { self.signIn.map { str($0["code"]) == str(code) } ?? false } }
            while current() && now() < until {
                Thread.sleep(forTimeInterval: wait)
                let t = post(GH_WEB + "/login/oauth/access_token", ["device_code": device, "grant_type": "urn:ietf:params:oauth:grant-type:device_code"])
                if str(t["error"]) == "slow_down" { wait += 5 }
                else if let c = credential(t) {
                    guard let login = fetch(GH_API + "/user", headers: ["Authorization": "Bearer \(str(c["token"]))", "User-Agent": "lantern-pr"]).json?["login"] as? String else { break }
                    saveCredential(login, c)
                    DispatchQueue.main.async {
                        self.accounts[login] = c
                        var logins = (self.settings["githubAccounts"] as? [Any] ?? []).map { str($0) }
                        if !logins.contains(login) { logins.append(login) }
                        self.settings["githubAccounts"] = logins
                        self.saveSettings()
                        self.signIn = nil; self.broadcastGitHub(); self.refreshGitHub()
                    }
                    return
                } else if str(t["error"]) != "authorization_pending" { break }
            }
            DispatchQueue.main.async { self.signIn = nil; self.broadcastGitHub() }
        }
    }
    func disconnectGitHub(_ login: String) {
        DispatchQueue.global().async {
            _ = security(["delete-generic-password", "-s", KEYCHAIN, "-a", login])
            DispatchQueue.main.async {
                self.accounts[login] = nil
                self.settings["githubAccounts"] = (self.settings["githubAccounts"] as? [Any] ?? []).filter { str($0) != login }
                self.saveSettings(); self.broadcastGitHub()
                if self.accounts.count == 0 && !truthy(self.settings["github"]) { self.clearGitHub() } else { self.refreshGitHub() }
            }
        }
    }
}
