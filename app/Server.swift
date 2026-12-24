// Lantern's server, in Swift, inside the app: takes Claude Code hook events, keeps session state, streams it to the
// page over SSE, and rebuilds sessions from their transcripts on start. Sessions are kept as plain JSON dictionaries,
// so the page gets the snapshot as they are. All state lives on the main queue; disk, process and network work runs on background
// queues and hops back.
import Foundation
import Network
import CoreGraphics

// A session with no known process, silent this long, is assumed dead (killed terminal, no SessionEnd)...
let EXPIRE_MS = (Double(ProcessInfo.processInfo.environment["LANTERN_EXPIRE_SECONDS"] ?? "") ?? 20 * 60) * 1000
// ...unless it's waiting on me, which can quietly take a while
let WAITING_EXPIRE_MS = (Double(ProcessInfo.processInfo.environment["LANTERN_WAITING_EXPIRE_SECONDS"] ?? "") ?? 3 * 60 * 60) * 1000
let SEED_RECENT_MS = 15.0 * 60 * 1000 // on startup, also bring back any session whose transcript moved this recently
let TITLE_EVERY_MS = 15.0 * 1000
// A session waiting on background tasks counts as working while one is younger than this, or one of its agents was heard
// from this recently; past both (a dev server, a stuck agent, a long `firefly watch`), it's a finished turn waiting on me.
let TASK_FRESH_MS = (Double(ProcessInfo.processInfo.environment["LANTERN_TASK_FRESH_SECONDS"] ?? "") ?? 30 * 60) * 1000
// ponytail: how long a finished turn waits on the GitHub refresh its Stop asked for (waitsOnCI). It only has to cover one
// round trip (refreshSoon's 1.5 s debounce plus the gh call); a refresh that fails or never answers lands it after this.
let REFRESH_WAIT_MS = (Double(ProcessInfo.processInfo.environment["LANTERN_REFRESH_WAIT_SECONDS"] ?? "") ?? 60) * 1000
let AGENT_FRESH_MS = (Double(ProcessInfo.processInfo.environment["LANTERN_AGENT_FRESH_SECONDS"] ?? "") ?? 5 * 60) * 1000
// An agent whose transcript hasn't moved this long is assumed gone (its SubagentStop never came), finished or not.
let AGENT_EXPIRE_MS = (Double(ProcessInfo.processInfo.environment["LANTERN_AGENT_EXPIRE_SECONDS"] ?? "") ?? 15 * 60) * 1000
// An agent heard from by a hook this recently is alive whatever its transcript says (it may not be written yet).
let AGENT_CHECK_MS = (Double(ProcessInfo.processInfo.environment["LANTERN_AGENT_CHECK_SECONDS"] ?? "") ?? 2 * 60) * 1000
// Tests only: how long reconcile's reads take, as on a slow disk, so a test can stall the server while they're out.
let READ_DELAY_SECONDS = Double(ProcessInfo.processInfo.environment["LANTERN_READ_DELAY_SECONDS"] ?? "") ?? 0
// How long after its last hook event a session Claude Code calls idle may still be waiting for that turn's Stop to arrive.
// How long a GitHub query that fails (a blip) keeps its last answer, so its PRs don't vanish and fly back in.
let GH_KEEP_MS = (Double(ProcessInfo.processInfo.environment["LANTERN_GH_KEEP_SECONDS"] ?? "") ?? 10 * 60) * 1000
let STATUS_LAG_MS = (Double(ProcessInfo.processInfo.environment["LANTERN_STATUS_LAG_SECONDS"] ?? "") ?? 10) * 1000
let WAITING_NOTIFICATIONS: Set<String> = ["permission_prompt", "idle_prompt", "elicitation_dialog", "agent_needs_input"]
let HOME = ProcessInfo.processInfo.environment["HOME"] ?? NSHomeDirectory()
// Claude Code's config folder: CLAUDE_CONFIG_DIR, or `claudeDir` in Lantern's settings.json (an app opened from the Dock
// doesn't see your shell's env, so the installer writes it there), or ~/.claude. Settings can override it at startup.
var CLAUDE_CONFIG_DIR = ProcessInfo.processInfo.environment["CLAUDE_CONFIG_DIR"]
// Lantern reads every config folder there is, so a work account's sessions show beside the personal ones: the one above (or
// ~/.claude), ~/.claude-work and ~/.claude-personal when they exist, and any more in LANTERN_CLAUDE_DIRS (colon-separated) or `claudeDirs` in the
// settings. Each folder's projects are resolved to their real path and listed once, so a work folder whose projects are a
// symlink into the personal one isn't read twice.
var EXTRA_CLAUDE_DIRS = (ProcessInfo.processInfo.environment["LANTERN_CLAUDE_DIRS"] ?? "").split(separator: ":").map(String.init)
var CLAUDE_DIRS: [String] = claudeDirs()
func claudeDirs() -> [String] {
    let main = CLAUDE_CONFIG_DIR ?? HOME + "/.claude", more = [HOME + "/.claude", HOME + "/.claude-work", HOME + "/.claude-personal"] + EXTRA_CLAUDE_DIRS // the rest only when they exist
    var seen = Set<String>()
    return ([main] + more.map { ($0 as NSString).expandingTildeInPath }.filter { FileManager.default.fileExists(atPath: $0) })
        .filter { seen.insert((($0 + "/projects") as NSString).resolvingSymlinksInPath).inserted }
}
var PROJECT_ROOTS: [String] { CLAUDE_DIRS.map { $0 + "/projects" } }
/// A session's folder (the transcript minus .jsonl) in the config folder holding its newest copy (after a migration the old
/// folder keeps a stale one), the first folder when none has it yet.
func sessionPath(_ project: String, _ id: String) -> String {
    let all = PROJECT_ROOTS.map { "\($0)/\(project)/\(id)" }
    return newestCopies(all.map { $0 + ".jsonl" }.filter { FileManager.default.fileExists(atPath: $0) }).first.map { String($0.dropLast(6)) } ?? all.first ?? ""
}
// The user's first name, for the candle's pencil (src/scene/pencil.js): Claude Code's account name, else the Mac's. Claude
// Code keeps its account in .claude.json, inside its config folder when that's set and in HOME when not. Only those two
// fields are used, and the name goes nowhere but the page, once as each page connects. A global outside main.swift is
// set on first use, which is a page connecting, so after the settings' claudeDir is in.
let FIRST_NAME: String = {
    let account = (parse(FileManager.default.contents(atPath: (CLAUDE_CONFIG_DIR ?? HOME) + "/.claude.json") ?? Data()) as? JSON)?["oauthAccount"] as? JSON
    let name = [account?["displayName"], account?["fullName"]].compactMap { $0 as? String }.first { !$0.trim.isEmpty }
    return (name ?? NSFullUserName()).split(whereSeparator: \.isWhitespace).first.map(String.init) ?? ""
}()

typealias JSON = [String: Any]

// MARK: - Small JS-alikes, so the logic treats odd input the way JavaScript would

func now() -> Double { (Date().timeIntervalSince1970 * 1000).rounded(.down) }
/// quietUntil for quiet hours with no end (quiet until switched off): the latest time a JavaScript Date can hold.
let QUIET_FOREVER = 8.64e15

/// JavaScript truthiness for a parsed JSON value.
func truthy(_ v: Any?) -> Bool {
    switch v {
    case nil, is NSNull: return false
    case let s as String: return !s.isEmpty
    case let n as NSNumber: return n.boolValue && !n.doubleValue.isNaN
    default: return true
    }
}
/// What a JSON value turns into inside a JS template string or String(): undefined, null, numbers and all.
func str(_ v: Any?) -> String {
    switch v {
    case nil: return "undefined"
    case is NSNull: return "null"
    case let s as String: return s
    case let n as NSNumber:
        if CFGetTypeID(n) == CFBooleanGetTypeID() { return n.boolValue ? "true" : "false" }
        let d = n.doubleValue
        return d == d.rounded() && abs(d) < 1e21 ? String(Int64(d)) : String(d)
    case let a as [Any]: return a.map { $0 is NSNull ? "" : str($0) }.joined(separator: ",")
    default: return "[object Object]"
    }
}
/// `a || b`, for JSON values.
func or(_ a: Any?, _ b: Any?) -> Any? { truthy(a) ? a : b }

func jsonText(_ v: Any) -> String {
    (try? JSONSerialization.data(withJSONObject: v, options: [.fragmentsAllowed, .withoutEscapingSlashes]))
        .map { String(decoding: $0, as: UTF8.self) } ?? "null"
}
// The reader autoreleases what it builds, and a GCD block drains its pool only when it ends: without a pool of its own,
// a loop that parses thousands of transcript lines (createdPRs at startup) holds every one of them until it's done.
func parse(_ data: Data) -> Any? { autoreleasepool { try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed]) } }

extension String {
    /// JS .slice(0, n), which counts UTF-16 code units.
    func cut(_ n: Int) -> String { utf16.count <= n ? self : String(decoding: Array(utf16.prefix(n)), as: UTF16.self) }
    var trim: String { trimmingCharacters(in: .whitespacesAndNewlines) }
    var full: NSRange { NSRange(location: 0, length: utf16.count) }
    func sub(_ r: NSRange) -> String? { r.location == NSNotFound ? nil : (self as NSString).substring(with: r) }
    /// Every run of non-alphanumerics becomes dashes, one per UTF-16 unit, the way Claude Code names project folders.
    var projectName: String { String(decoding: utf16.map { ($0 < 128 && isalnum(Int32($0)) != 0) ? $0 : 45 }, as: UTF16.self) }
}

// `\w`, `\d` and `\b` mean ASCII in JS but Unicode in ICU, so patterns here spell their classes out.
final class Re {
    let re: NSRegularExpression
    init(_ pattern: String, _ options: NSRegularExpression.Options = []) { re = try! NSRegularExpression(pattern: pattern, options: options) }
    func test(_ s: String) -> Bool { re.firstMatch(in: s, range: s.full) != nil }
    /// Like JS match(): the whole match then each group, nil for a group that didn't take part.
    func match(_ s: String) -> [String?]? { re.firstMatch(in: s, range: s.full).map { m in (0..<m.numberOfRanges).map { s.sub(m.range(at: $0)) } } }
    func matches(_ s: String) -> [NSTextCheckingResult] { re.matches(in: s, range: s.full) }
    func replace(_ s: String, _ template: String) -> String { re.stringByReplacingMatches(in: s, range: s.full, withTemplate: template) }
    func replaceFirst(_ s: String, _ template: String) -> String {
        guard let m = re.firstMatch(in: s, range: s.full) else { return s }
        return (s as NSString).replacingCharacters(in: m.range, with: re.replacementString(for: m, in: s, offset: 0, template: template))
    }
    func split(_ s: String) -> [String] {
        var out: [String] = [], at = 0
        for m in matches(s) where m.range.length > 0 || m.range.location > at {
            out.append(s.sub(NSRange(location: at, length: m.range.location - at))!)
            at = m.range.location + m.range.length
        }
        out.append(s.sub(NSRange(location: at, length: s.utf16.count - at))!)
        return out
    }
}

let RESUME_MS = 45_000.0 // how long a ghost's resume gets to show up as a live session before the ghost flies back (stale.ts RESUME_S)
let UUID_RE = Re("^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$", .caseInsensitive)
let PR_CREATE = Re("\\bgh\\s+pr\\s+create\\b")
// A `firefly watch` a session keeps running is a standing listener for its PRs, not work a turn handed over (Stop).
let PR_WATCH = Re("(^|[/\\s])(?:firefly|lantern-pr)\\s+watch\\b")
let PR_URL = Re("https://github\\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/pull/[0-9]+")

/// An insertion-ordered map, like a JS Map: setting an existing key keeps its place.
struct Ordered<V> {
    private(set) var keys: [String] = []
    private var values: [String: V] = [:]
    subscript(key: String) -> V? {
        get { values[key] }
        set {
            if newValue == nil { if values.removeValue(forKey: key) != nil { keys.removeAll { $0 == key } } }
            else { if values[key] == nil { keys.append(key) }; values[key] = newValue }
        }
    }
    var items: [(String, V)] { keys.map { ($0, values[$0]!) } }
    var count: Int { keys.count }
}


/// Runs a command (found on PATH unless it's a full path) and returns its output, whatever its exit status. Its stderr goes
/// to the app's own, so a chatty command can't fill a pipe nobody reads yet and stall until the timeout. Once the command
/// is gone it waits a second more for the pipe to drain, so a background process it left holding stdout can't hold us up.
func run(_ cmd: String, _ args: [String], cwd: String? = nil, timeout: Double = 10) -> (ok: Bool, out: String) {
    let p = Process(), out = Pipe()
    p.executableURL = URL(fileURLWithPath: cmd.hasPrefix("/") ? cmd : "/usr/bin/env")
    p.arguments = cmd.hasPrefix("/") ? args : [cmd] + args
    if let cwd { p.currentDirectoryURL = URL(fileURLWithPath: cwd) }
    p.standardInput = FileHandle.nullDevice
    p.standardOutput = out
    guard (try? p.run()) != nil else { return (false, "") }
    DispatchQueue.global().asyncAfter(deadline: .now() + timeout) { if p.isRunning { p.terminate() } }
    let lock = NSLock(), drained = DispatchSemaphore(value: 0)
    var data = Data()
    DispatchQueue.global().async {
        while case let chunk = out.fileHandleForReading.availableData, !chunk.isEmpty { lock.lock(); data += chunk; lock.unlock() }
        drained.signal()
    }
    p.waitUntilExit()
    _ = drained.wait(timeout: .now() + 1)
    lock.lock(); defer { lock.unlock() }
    return (p.terminationStatus == 0 && p.terminationReason == .exit, String(decoding: data, as: UTF8.self))
}




// MARK: - The server

final class LanternServer {
    let port: UInt16
    let web: String // the checkout, or the app's Resources: the page is its dist/
    let settingsFile: String, githubCache: String
    var settings: JSON = ["style": "barrel"]
    var sessions = Ordered<JSON>() // session_id -> what the hover card shows, as JSON
    var agents: [String: Ordered<JSON>] = [:] // session_id -> agent_id -> { type, description, model, activity, tries, started, last }
    var clients: [ObjectIdentifier: NWConnection] = [:]
    var reviews: [JSON] = [] // open PRs waiting on my review, from every account the sessions' folders use
    var stale: [JSON] = [] // the wisps: my open PRs that no session owns, oldest first (stale proper: also untouched for a week, staleCount)
    var desk: [JSON] = [] // the review desk's records (~/.firefly/reviews, one file per PR), newest first, each with its url
    var sentDesk = "{}" // the desk event as last sent: { records, inbox }
    /// The PRs the reviews dropdown can list: those asking for my review and those the desk has a record on. A setting kept per PR drops the rest.
    var listedPRs: Set<String> { Set(reviews.map { str($0["url"]) } + desk.map { str($0["url"]) }) }
    /// The PRs known to be merged or closed: the reviews list has one leaving, or the desk marked its record closed. No extra GitHub call; a PR whose state isn't known isn't here.
    var endedPRs: Set<String> {
        let over: (Any?) -> Bool = { ["merged", "closed"].contains(str($0)) }
        return Set(reviews.filter { over($0["need"]) }.map { str($0["url"]) } + desk.filter { over(($0["closed"] as? JSON)?["state"]) }.map { str($0["url"]) })
    }
    /// A review priority map as it's kept: only 0, 1 and 3 (2 is the default), and nothing for a PR known to be over.
    func keptPriorities(_ given: JSON) -> JSON {
        let ended = endedPRs
        return given.filter { !ended.contains($0.key) && [0, 1, 3].contains(($0.value as? NSNumber)?.intValue ?? -1) }
    }
    var owners: JSON = [:] // dead PR url -> the old session that made it (or NSNull: looked, found none); looked up once
    var resuming: [String: Double] = [:] // old session id -> when a ghost moth's click asked to resume it (pages fly the ghost off for a while)
    /// The stale list as the pages get it, each PR with its owner (and when a click asked to resume that session).
    func staleOut() -> [JSON] {
        stale.map { p in
            var p = p
            if var o = owners[str(p["url"])] as? JSON { if let t = resuming[str(o["id"])] { o["resuming"] = t }; p["owner"] = o }
            return p
        }
    }
    var accounts = Ordered<JSON>() // login -> { token, error }
    var signIn: JSON? // a device-flow sign-in in progress: { code, url, until }
    var githubEpoch = 0 // counts clearGitHub, so a refresh that began before one can tell its answer is out of date
    var lastResults: [String: (at: Double, data: JSON)] = [:] // each GitHub query's last answer, by top folder or account (GitHub.swift refreshGitHub)
    var refreshing = false, refreshAgain = false // a refresh asked for while one runs goes once more straight after it
    var lanternPRDue = false // a refresh a firefly event asked for is on its way (GitHub.swift refreshSoon)
    var mirror: URL? // a preview's: the live app's /events, whose sessions it shows instead of finding its own (see follow())
    // the test server replaces it, since the machine running the tests may well be locked
    var screenLocked = { (CGSessionCopyCurrentDictionary() as? [String: Any])?["CGSSessionScreenIsLocked"] as? Bool == true }
    var broadcastDue = false, sentReviews = "[]", sentStale = "[]" // see broadcast()
    var listener: NWListener?
    var tailnetName: String? // this Mac's name on the tailnet, once Tailscale has told us
    var tailnetAsked = 0.0 // when we last asked, in ms
    var started = false
    var pageMtime = 0.0
    // The event log (Stats.swift), and what it last saw, so it only records changes.
    let stats: Stats
    struct Seen { var waiting = false, snoozed = false, rest: String?, title: String? }
    var seen: [String: Seen] = [:]
    var seeded = Set<String>() // sessions rebuilt from disk, not started while the lantern watched
    var recentProse: [String] = [] // runs of prose from the newest transcripts, ended sessions too, for the pages; memory only
    var violet = false, quiet = false
    var ownedPRs: [String: (need: String, session: String)] = [:]
    var strays: Int? // open PRs of mine that no session owns, as of the last refresh
    var buried = Set<String>() // the stale list the log last saw, by url
    var nowPlaying = "null", nowPlayingArt = "" // what's playing and its cover, as the pages last got them (NowPlaying.swift)
    var nowPlayingHelper: (process: Process, input: FileHandle)? // the helper running now, and its stdin

    init(port: UInt16, data: String, web: String) {
        self.port = port
        self.web = web
        try? FileManager.default.createDirectory(atPath: data, withIntermediateDirectories: true)
        settingsFile = data + "/settings.json"
        githubCache = data + "/github-cache.json"
        if let d = FileManager.default.contents(atPath: settingsFile), let j = parse(d) as? JSON { settings.merge(j) { $1 } }
        if let old = settings.removeValue(forKey: "graveyard") { settings["stale"] = settings["stale"] ?? old } // the old name of "stale"
        // Snoozes used to come two ways: "snoozed" (live sessions, until they did something new) and "snoozedForGood". Both are
        // the one snooze now, until it's woken.
        if let old = settings.removeValue(forKey: "snoozedForGood") as? [Any] { settings["snoozed"] = (settings["snoozed"] as? [Any] ?? []) + old }
        settings["prList"] = nil // the card's old per-session PR list setting, dropped with the card's list view (goes from the file at the next save)
        if let dir = settings["claudeDir"] as? String, !dir.isEmpty { CLAUDE_CONFIG_DIR = (dir as NSString).expandingTildeInPath }
        EXTRA_CLAUDE_DIRS += (settings["claudeDirs"] as? [String]) ?? []
        CLAUDE_DIRS = claudeDirs()
        stats = Stats(data + "/stats.sqlite")
        stats.dayStart = clockMinutes(settings["dayStart"]) ?? 0
        // a badge earned for the first time ever flashes on the open pages (repeats just land in the stats); only live, never in a new page's opening burst
        stats.onEarn = { [unowned self] id in self.send("event: badge\ndata: \(jsonText(["id": id]))\n\n") }
    }

    // Takes the port, or, while something else holds it (a lantern run from a checkout, say), keeps trying every few seconds.
    func start() {
        let params = NWParameters.tcp
        params.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: port)!)
        guard let l = try? NWListener(using: params) else { return retry() }
        listener = l
        l.newConnectionHandler = { [weak self] c in self?.accept(c) }
        l.stateUpdateHandler = { [weak self] state in
            guard let self else { return }
            switch state {
            case .ready:
                print("Lantern lit at http://127.0.0.1:\(l.port?.rawValue ?? self.port)") // port 0 takes any free one, which the tests use
                if !self.started { self.started = true; self.begin() }
            case .failed: l.cancel(); self.retry()
            default: break
            }
        }
        l.start(queue: .main)
    }
    func retry() { DispatchQueue.main.asyncAfter(deadline: .now() + 5) { self.start() } }

    // Runs the server for good: as the app's child (main.swift), a preview or a test. It stops on SIGTERM or when whoever started
    // it goes (the app quitting or crashing), so nothing is left holding the port; either way it stops any vite watcher and
    // closes the event log's open spans first, and if the main thread is wedged it leaves anyway after 3 s.
    // watcher: one to start now and stop on the way out (a test's; the app's window runs its own).
    func serve(_ watcher: ViteWatcher? = nil) -> Never {
        start()
        watcher?.start()
        let stop = {
            DispatchQueue.main.async { watcher?.stop(); self.stats.shutdown(); exit(0) }
            DispatchQueue.global().asyncAfter(deadline: .now() + 3) { exit(0) }
        }
        signal(SIGTERM, SIG_IGN)
        let watches: [DispatchSourceProtocol] = [DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global()),
                                                 DispatchSource.makeProcessSource(identifier: getppid(), eventMask: .exit, queue: .global())]
        for w in watches { w.setEventHandler(handler: stop); w.resume() }
        if getppid() == 1 { stop() } // the parent went before it was watched
        withExtendedLifetime(watches) { RunLoop.main.run() }
        exit(0)
    }

    // Claude Code's hooks only reach the live app, so sessions a preview found itself would never change. It shows the
    // app's instead, each time the app sends them. When the stream ends (the app quitting, say) it keeps the last ones
    // and tries again every two seconds; a new stream starts with the app's current list.
    func follow(_ url: URL) {
        // the app's stream is quiet while nothing changes, so no timeout between bytes (the default drops it every 60s)
        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = .infinity
        let session = URLSession(configuration: config)
        Task {
            while true {
                var heard = false
                if let (lines, _) = try? await session.bytes(from: url) {
                    var event: String?
                    do {
                        for try await line in lines.lines {
                            if line.hasPrefix("event: ") { event = String(line.dropFirst(7)); continue }
                            guard line.hasPrefix("data: ") else { continue }
                            // a session messaging another is passed on as it is, for the pages' gold pulse
                            if event == "message" { let msg = "event: message\n\(line)\n\n"; await MainActor.run { self.send(msg) } }
                            // the sessions are the one message without an event name
                            if event == nil, let list = parse(Data(line.utf8.dropFirst(6))) as? [JSON] { heard = true; await MainActor.run { self.mirrored(list) } }
                            event = nil
                        }
                    } catch {}
                }
                if heard { print("Lost the app at \(url); showing its last sessions until it's back") }
                try? await Task.sleep(nanoseconds: 2_000_000_000)
            }
        }
    }
    func mirrored(_ list: [JSON]) {
        sessions = Ordered(); agents = [:]
        for var s in list {
            let id = str(s["id"])
            var a = Ordered<JSON>()
            for var x in s.removeValue(forKey: "subagents") as? [JSON] ?? [] { a[str(x.removeValue(forKey: "id"))] = x }
            sessions[id] = s; agents[id] = a
        }
        broadcast()
    }

    func begin() {
        stats.open()
        stats.begin("server")
        ownedPRs = stats.ownedPRs()
        buried = stats.buried()
        stats.award(warmGoal: warmGoal)
        seed()
        loadAccounts()
        startNowPlaying()
        Timer.scheduledTimer(withTimeInterval: 2 * 60, repeats: true) { _ in self.refreshGitHub() }
        refreshDesk()
        Timer.scheduledTimer(withTimeInterval: 3, repeats: true) { _ in self.refreshDesk() } // ponytail: a poll of one small folder; a file watch if it ever shows up in a profile
        if let mirror { follow(mirror) } else { // a preview's sessions come from the app; its own poll is enough for its PR lists
            listenLanternPR()
            Timer.scheduledTimer(withTimeInterval: Double(ProcessInfo.processInfo.environment["LANTERN_SWEEP_SECONDS"] ?? "") ?? 30, repeats: true) { _ in self.sweep(); self.linkSpawned() }
            Timer.scheduledTimer(withTimeInterval: Double(ProcessInfo.processInfo.environment["LANTERN_ADOPT_SECONDS"] ?? "") ?? 60, repeats: true) { _ in self.adopt() }
        }
        Timer.scheduledTimer(withTimeInterval: 60, repeats: true) { _ in // quiet hours start or end with nothing else happening
            if self.autoQuiet() { self.settingsChanged() } else { self.observe() }
        }
        Timer.scheduledTimer(withTimeInterval: Double(ProcessInfo.processInfo.environment["LANTERN_GAUGE_SECONDS"] ?? "") ?? 5 * 60, repeats: true) { _ in self.gauge() }
        Timer.scheduledTimer(withTimeInterval: Double(ProcessInfo.processInfo.environment["LANTERN_USAGE_SECONDS"] ?? "") ?? 5, repeats: true) { _ in self.sendUsage() }
        // Open pages (the toolbelt panel, the Dock app, the screensaver) reload themselves when the page changes on disk.
        pageMtime = pageVersion()
        Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { _ in
            let v = self.pageVersion()
            if v != self.pageMtime { self.pageMtime = v; self.send("event: version\ndata: \(str(v))\n\n") }
        }
    }

    // MARK: state out

    // Snoozed sessions stay snoozed through new activity and restarts, until they're woken by hand.
    // ponytail: the list is never pruned; ids are small and a resumed session keeps its id.
    // A preview following the app takes the app's word, which comes with each session.
    func snoozed(_ id: String) -> Bool { mirror != nil ? truthy(sessions[id]?["snoozed"]) : (settings["snoozed"] as? [Any] ?? []).contains { str($0) == id } }
    func snapshot() -> String {
        jsonText(sessions.items.map { id, s -> JSON in
            var out = s
            for key in ["titleRead", "unconfirmed", "kitty", "taskSince", "createdPending", "titleSeen", "turn", "awaits", "agentsAwaited", "promptId", "replacedPrompt", "agentAsked", "finished", "githubAt"] { out[key] = nil } // the server's own bookkeeping; the page never reads them
            if snoozed(id) { out["snoozed"] = true }
            out["subagents"] = (agents[id] ?? Ordered()).items.map { aid, a in a.merging(["id": aid]) { $1 }.filter { $0.key != "inTool" } }
            return out
        })
    }
    // Session text (the barrel's pages) are on unless settings.json says "off"; while off, none are read, kept or sent.
    var wordsOn: Bool { settings["lanternText"] as? String != "off" }
    // The now playing widget and the review requests are on unless settings.json says false. Off, the helper isn't running (NowPlaying.swift)
    // and the review searches aren't asked (GitHub.swift).
    func isOn(_ key: String) -> Bool { (settings[key] as? NSNumber)?.boolValue ?? true }
    func send(_ msg: String) { for c in clients.values { write(c, msg) } }
    /// Tells the pages something changed. Hook events arrive in bursts, so one send, a moment later, covers them all.
    func broadcast() {
        if broadcastDue { return }
        broadcastDue = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { self.broadcastDue = false; self.sendState() }
    }
    // The sessions go out every time; the PR lists only when they differ from what the pages last got.
    func sendState() {
        keepBookmarks()
        observe()
        var msg = ""
        let r = jsonText(reviews), g = jsonText(staleOut())
        if r != sentReviews { sentReviews = r; msg += "event: reviews\ndata: \(r)\n\n" }
        if g != sentStale { sentStale = g; msg += "event: stale\ndata: \(g)\n\n" }
        send(msg + "data: \(snapshot())\n\n")
    }
    // CPU and memory (Usage.swift), on its own event so a sample doesn't rebuild the snapshot. Sampled only while a page is open and
    // settings.systemStats isn't off, on its own queue.
    var systemStatsOn: Bool { settings["systemStats"] as? Bool != false }
    let usage = Usage(), usageQueue = DispatchQueue(label: "lantern.usage")
    var lastUsage: String?
    func sendUsage() {
        guard systemStatsOn, !clients.isEmpty else { return }
        let groups = sessions.items.map { ($0.0, $0.1["pids"] as? [Int] ?? []) }
        usageQueue.async {
            let out = jsonText(self.usage.sample(groups))
            DispatchQueue.main.async { if self.systemStatsOn { self.lastUsage = out; self.send("event: usage\ndata: \(out)\n\n") } }
        }
    }
    func githubState() -> JSON { ["accounts": accounts.items.map { ["login": $0.0, "error": or($0.1["error"], "")!] }, "signIn": signIn ?? NSNull()] }
    func broadcastGitHub() { send("event: github\ndata: \(jsonText(githubState()))\n\n") }
    /// A pin whose session ended while Lantern was closed can never show (no window saw it last) or be unpinned, so it
    /// goes once the sessions are back from disk.
    func dropEndedPins() {
        guard let pins = settings["pinned"] as? [JSON] else { return }
        let kept = pins.filter { sessions[str($0["id"])] != nil }
        if kept.count != pins.count { settings["pinned"] = kept; settingsChanged() }
    }
    /// The review desk (a Claude session, see the review-desk skill) writes one JSON file per PR into ~/.firefly/reviews. A file that
    /// isn't there whole yet, or isn't a record, is skipped. A record's links are kept only when they go to GitHub: its url (else
    /// its PR's, which is also what the page keys it by), the posted comment's, the ask's and each post's. The pages also get the inbox session
    /// (firefly keeps its id in ~/.firefly/inbox): the desk's own session, which the detail panel's "Talk it over" brings up.
    func refreshDesk() {
        let bus = ProcessInfo.processInfo.environment["FIREFLY_DIR"] ?? HOME + "/.firefly", dir = deskDir // firefly's folder, which it lets the same variable move
        let names = ((try? FileManager.default.contentsOfDirectory(atPath: dir)) ?? []).filter { $0.hasSuffix(".json") }
        let records: [JSON] = names.compactMap { name in
            guard var r = FileManager.default.contents(atPath: dir + "/" + name).flatMap(parse) as? JSON,
                  let repo = r["repo"] as? String, let pr = r["pr"] as? Int, r["status"] is String, r["kind"] is String else { return nil }
            let github = { (v: Any?) in (v as? String).map { $0.hasPrefix("https://github.com/") } ?? false }
            if !github(r["url"]) { r["url"] = "https://github.com/\(repo)/pull/\(pr)" }
            if !github(r["posted"]) { r["posted"] = nil }
            if !github(r["askUrl"]) { r["askUrl"] = nil }
            if let posts = r["activity"] as? [Any] { r["activity"] = posts.map { p -> Any in guard var p = p as? JSON else { return p }; if !github(p["url"]) { p["url"] = nil }; return p } }
            return r
        }.sorted { str($0["lastActivity"] ?? $0["at"]) > str($1["lastActivity"] ?? $1["at"]) }
        desk = records
        let inbox = (try? String(contentsOfFile: bus + "/inbox", encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let out: JSON = ["records": records, "inbox": inbox.isEmpty ? NSNull() : inbox]
        let text = (try? JSONSerialization.data(withJSONObject: out, options: [.sortedKeys, .withoutEscapingSlashes])).map { String(decoding: $0, as: UTF8.self) } ?? "{}" // sorted, so the same files compare equal
        if text != sentDesk { sentDesk = text; send("event: desk\ndata: \(text)\n\n") }
    }
    /// A bookmark keeps what the bookmarks dropdown needs once its session ends: its title, folder and last activity. They
    /// follow the live session as the sessions go out (in memory, saved with the next save), and one that just ended is
    /// saved and sent to every window. One that ended while Lantern was closed keeps what was last saved.
    var liveBookmarks = Set<String>()
    func bookmark(_ id: String, _ s: JSON) -> JSON { ["id": id, "title": s["title"] ?? NSNull(), "cwd": s["cwd"] ?? NSNull(), "last": s["last"] ?? NSNull()] }
    func keepBookmarks() {
        guard let marks = settings["bookmarks"] as? [JSON] else { return }
        settings["bookmarks"] = marks.map { b in sessions[str(b["id"])].map { bookmark(str(b["id"]), $0) } ?? b }
        let live = Set(marks.map { str($0["id"]) }.filter { sessions[$0] != nil })
        if !liveBookmarks.subtracting(live).isEmpty { settingsChanged() }
        liveBookmarks = live
    }
    /// Saves the settings and tells every open window.
    func settingsChanged() {
        saveSettings()
        observe()
        send("event: settings\ndata: \(jsonText(settings))\n\n")
    }
    // One serial queue, so writes land in the order they were made: on the concurrent global queue two quick saves could finish
    // out of order and leave the older settings on disk.
    let settingsQueue = DispatchQueue(label: "lantern.settings")
    func saveSettings() {
        let text = String(decoding: (try? JSONSerialization.data(withJSONObject: settings, options: [.prettyPrinted, .withoutEscapingSlashes])) ?? Data(), as: UTF8.self)
        settingsQueue.async { [settingsFile] in try? (text + "\n").write(toFile: settingsFile, atomically: true, encoding: .utf8) }
    }
    // What changes when the page does, so open windows reload: the newest file in dist/. A rebuild empties dist/ for a moment
    // (and touches its folders), so the version holds where it was until index.html is back, and folders don't count: a
    // window must not reload into the gap.
    var builtVersion = 0.0
    func pageVersion() -> Double {
        let fm = FileManager.default
        let files = (fm.enumerator(atPath: root)?.allObjects as? [String] ?? []).map { root + "/" + $0 }
        let newest = files.compactMap { f -> Double? in var dir: ObjCBool = false; return fm.fileExists(atPath: f, isDirectory: &dir) && !dir.boolValue ? fileTimes(f)?.mtime : nil }.max()
        if fm.fileExists(atPath: root + "/index.html"), let newest { builtVersion = newest }
        return builtVersion
    }
    // Where the static page is served from: the Vite build in dist/. While a rebuild has emptied it (or before the first
    // build lands) the page is a 503 that retries by itself.
    var root: String { web + "/dist" }
    // MARK: hook events

    let prep = DispatchQueue(label: "lantern.events")
    var starts: [String: Double?] = [:] // "<transcript>\n<task id>" -> when the session started it, or nil: it didn't. Only on prep.
    /// When the session itself started each background task a Stop lists (see taskStart), looked up off the main queue: a
    /// miss scans the whole transcript (110 ms for a 175 MB one), so hits and misses are both remembered. A task's start
    /// line is written before any Stop lists it, so the first answer holds.
    /// ponytail: one entry per task id ever seen, never pruned; a few bytes each.
    func taskStarts(_ e: JSON) -> [String: Double] {
        guard str(e["hook_event_name"]) == "Stop", let dir = sessionDir(e["transcript_path"]) else { return [:] }
        var out: [String: Double] = [:]
        for t in e["background_tasks"] as? [JSON] ?? [] where str(t["type"]) != "subagent" {
            let tid = str(t["id"]), key = dir + "\n" + tid
            guard Re("^[A-Za-z0-9_-]+$").test(tid) else { continue }
            if starts[key] == nil { starts[key] = .some(taskStart(dir + ".jsonl", tid)) }
            if let at = starts[key]! { out[tid] = at }
        }
        return out
    }

    /// The sessions a SendMessage that went through (PostToolUse) could be addressed to, read off the main queue: Claude Code
    /// lists each running session in sessions/<pid>.json with its name and messaging socket, and `to` is one or the other
    /// ("lantern", "uds:/tmp/cc-socks/2780.sock"). A subagent's id or "main" names none. handle() keeps the first that's live.
    func peers(_ e: JSON) -> [String] {
        guard str(e["hook_event_name"]) == "PostToolUse", str(e["tool_name"]) == "SendMessage",
              let to = (e["tool_input"] as? JSON)?["to"] as? String, !to.isEmpty else { return [] }
        return CLAUDE_DIRS.flatMap { dir in
            ((try? FileManager.default.contentsOfDirectory(atPath: dir + "/sessions")) ?? []).filter { $0.hasSuffix(".json") }.compactMap { f -> String? in
                guard let j = FileManager.default.contents(atPath: "\(dir)/sessions/\(f)").flatMap(parse) as? JSON, let sid = j["sessionId"] as? String else { return nil }
                let named = (j["name"] as? String).map { $0.caseInsensitiveCompare(to) == .orderedSame } ?? false
                return named || to == "uds:" + str(j["messagingSocketPath"]) ? sid : nil
            }
        }
    }

    func handle(_ e: JSON) {
        guard let id = e["session_id"] as? String, !id.isEmpty else { return }
        let ev = e["hook_event_name"] as? String
        if ev == "SessionEnd" { sessions[id] = nil; agents[id] = nil; return }
        // one session messaging another (its agents' messages included): the pages fly a spark between their moths. No text.
        if let to = (e["peers"] as? [String])?.first(where: { $0 != id && sessions[$0] != nil }) {
            send("event: message\ndata: \(jsonText(["from": id, "to": to]))\n\n")
        }
        // A session and its own agents messaging each other, named "<session>/<agent>" for an agent: a SendMessage to "main"
        // or to one of its agent ids, and an agent's report reaching whoever started it. Background agents report with
        // SubagentHandback and no SubagentStop follows; the rest end with SubagentStop. Its PreToolUse, since the hand-back
        // ends the agent's run.
        let aid = e["agent_id"] as? String ?? "", tool = str(e["tool_name"])
        var inner: String? // the agent it goes to, "" for the session
        if ev == "PostToolUse" && tool == "SendMessage", let to = (e["tool_input"] as? JSON)?["to"] as? String {
            inner = to == "main" ? "" : agents[id]?[to] != nil ? to : nil
        } else if ev == "SubagentStop" || ev == "PreToolUse" && tool == "SubagentHandback", let a = agents[id]?[aid] {
            inner = a["parent"] as? String ?? ""
        }
        if let inner, inner != aid {
            let name = { (agent: String) in agent.isEmpty ? id : "\(id)/\(agent)" }
            send("event: message\ndata: \(jsonText(["from": name(aid), "to": name(inner)]))\n\n")
        }

        let joining = sessions[id] == nil
        var s = sessions[id] ?? ["id": id, "cwd": or(e["cwd"], "")!, "turn": "running", "started": now(), "last": 0]
        if agents[id] == nil { agents[id] = Ordered() }
        defer { derive(&s, id); sessions[id] = s } // (until the end of this function, s is a copy)
        s["last"] = now()
        if ev == "PreToolUse" { s["ticks"] = ((s["ticks"] as? Int) ?? 0) + 1 } // each tool call, its agents' included, sends a pulse down its thread
        // A session (or one of its agents) that runs `gh pr create` claims the PR: its URL is in the command's output.
        if ev == "PostToolUse" && str(e["tool_name"]) == "Bash" && PR_CREATE.test(str(or((e["tool_input"] as? JSON)?["command"], ""))),
           let url = PR_URL.match(jsonText(or(e["tool_response"], "")!))?[0] {
            var created = s["created"] as? [String] ?? []
            if !created.contains(url) {
                created.append(url); s["created"] = created
                DispatchQueue.main.asyncAfter(deadline: .now() + 3) { self.refreshGitHub() }
            }
        }
        s["unconfirmed"] = false
        if truthy(e["cwd"]) { s["cwd"] = e["cwd"] }
        // the Claude Code process the hook ran under ($PPID). One session can run in several (the Claude app and a terminal
        // `claude --resume`), so each one goes in `pids`, the latest hook's last (focusing uses it).
        if let pid = e["pid"] as? String, Re("^[0-9]{1,9}$").test(pid), let p = Int(pid) { s["pids"] = (s["pids"] as? [Int] ?? []).filter { $0 != p } + [p] }
        // its terminal tab: an iTerm2 session (ITERM_SESSION_ID looks like w0t1p0:<uuid>) or a Rex pane
        let iterm = ((e["iterm"] as? String) ?? "").components(separatedBy: ":").last!, rex = (e["rex"] as? String) ?? ""
        for (key, tab) in [("iterm", iterm), ("rex", rex)] where (key == "iterm" ? UUID_RE : REX_BLOCK_RE).test(tab) {
            s[key] = tab
            // a new session in a tab replaces whichever one was there before it, unless that one still has a process running
            // (a `claude` started from inside it shares the tab id)
            if joining { for (other, o) in sessions.items where str(o[key]) == tab && !(o["pids"] as? [Int] ?? []).contains(where: { kill(pid_t($0), 0) == 0 || errno == EPERM }) { sessions[other] = nil; agents[other] = nil } }
        }
        // which terminal (or app) runs it, so a click can bring the right window to the front; see focusTerminal
        for (key, pattern) in [("term", "^[A-Za-z0-9._ -]{1,40}$"), ("app", "^[A-Za-z0-9.-]{1,100}$"), ("pane", "^[0-9]{1,9}$"), ("kitty", "^(unix|tcp):[^\\s'\"]{1,200}$")] {
            if let v = e[key] as? String, Re(pattern).test(v) { s[key] = v }
        }
        let dir = sessionDir(e["transcript_path"])
        if let dir { s["project"] = ((dir as NSString).deletingLastPathComponent as NSString).lastPathComponent }
        // A session the hooks bring in (a resume, or a restart where its hooks beat seeding) reads back the PRs it created,
        // as seeding does (loadCreated).
        if joining, let dir { s["createdPending"] = true; loadCreated([(id, dir)]) }
        if let dir, now() - ((s["titleRead"] as? Double) ?? 0) > TITLE_EVERY_MS {
            s["titleRead"] = now()
            loadTitle(id, dir)
        }

        // Any event from inside a subagent tells us it exists, so agents started before the hooks or server still show up.
        if truthy(e["agent_id"]) {
            let aid = str(e["agent_id"])
            if ev == "SubagentStop" { agents[id]![aid] = nil }
            else {
                var a = agents[id]![aid] ?? ["type": "", "description": "", "activity": "", "tries": 0]
                if let dir, Re("^[A-Za-z0-9_-]+$").test(aid) {
                    // started: when its transcript was made, as seeding has it
                    if a["started"] == nil, let birth = fileTimes("\(dir)/subagents/agent-\(aid).jsonl")?.birth { a["started"] = birth }
                    // its meta file and model attachment may not be written yet on its first event (SubagentStart), so the
                    // next few events try again. A model it switches to later comes in with the sweep (reconcile).
                    let tries = a["tries"] as? Int ?? 0
                    if (!truthy(a["description"]) || !truthy(a["model"])) && tries < 3 {
                        a["tries"] = tries + 1
                        loadAgentMeta(id, aid, dir)
                    }
                }
                if a["started"] == nil { a["started"] = now() } // a SubagentStart that beats its transcript
                a["type"] = or(e["agent_type"], a["type"])
                if ev == "PreToolUse" { a["activity"] = describe(e["tool_name"] as? String, e["tool_input"] as? JSON ?? [:]) }
                a["last"] = now()
                // a tool call still running (npm test, a CI watch) moves neither its hooks nor its transcript, but the agent is
                // busy: until its next event it counts as heard from now (derive)
                a["inTool"] = ev == "PreToolUse" ? true : nil
                agents[id]![aid] = a
            }
            // Background agents keep working after the turn ends, so their activity mustn't clear "needs you". Them asking for me
            // still counts, and an agent working again after it asked means I answered: the session goes back to what it was doing.
            if ev != "PermissionRequest" && ev != "Notification" {
                if str(s["turn"]) == "blocked", let asked = s["agentAsked"] as? JSON, str(asked["agent"]) == aid { s["turn"] = asked["turn"]; s["note"] = asked["note"]; s["agentAsked"] = nil }
                return
            }
        }

        // Hooks are posted async, so a turn's Stop can land after the next prompt has started (a queued message starts 50 ms
        // after the Stop): a Stop or StopFailure from the turn the latest prompt replaced is old news. Only that one: a
        // prompt whose UPS was lost, or a turn that started without one, still ends with its own Stop.
        if ev == "Stop" || ev == "StopFailure", let p = e["prompt_id"] as? String, p == s["replacedPrompt"] as? String { return }
        // Events record what happened (the turn's `turn` and what it handed over to, `awaits`); derive() turns that into the state.
        switch ev {
        case "SessionStart":
            // after every compaction, automatic ones mid-turn included, so that one only says to look; any other start
            // (startup, resume, clear) is a process at its prompt
            if str(e["source"]) == "compact" { check(&s) } else { s["turn"] = "idle" }
        case "Stop":
            // Three ways a turn ends: background work still open and nothing to ask (not waiting on me), work open but
            // it asked me something, or fully stopped. Only the first one leaves me alone. Only work whose finishing wakes
            // this session counts. The payload lists every running task in the session, with no owner and no start time,
            // and Claude Code keeps a finished subagent there for good (the zombie that kept a session "Waiting on 1
            // background task" for 14 hours), so: a subagent counts while the agents map (hooks, and reconcile() reading
            // its transcript) still has it alive, and a shell, monitor or workflow task only when this session's own
            // transcript started it. A task a subagent started is in that subagent's transcript, and its end wakes the subagent.
            let starts = e["taskStarts"] as? [String: Double] ?? [:] // looked up off the main queue (see taskStarts)
            var since: [String: Double] = [:], described: [Any] = [], awaited: [String] = [], began: JSON = [:]
            for t in e["background_tasks"] as? [JSON] ?? [] where !truthy(t["status"]) || str(t["status"]) == "running" {
                let tid = str(t["id"])
                if str(t["type"]) == "subagent" { awaited.append(tid); continue } // awaitedAgents() keeps the ones still alive
                if PR_WATCH.test(str(t["command"])) { continue }
                // when it started, from the transcript line that started it, so a restart doesn't make an old server fresh
                guard let at = starts[tid] else { continue }
                since[tid] = at
                if truthy(t["description"]) { described.append(t["description"]!); began[str(t["description"])] = at }
            }
            s["taskSince"] = since
            s["agentsAwaited"] = awaited
            s["tasks"] = Array(described.prefix(4))
            s["taskStarted"] = began.isEmpty ? nil : began // description -> when it started, for the card's elapsed time
            let q = questionIn(e["last_assistant_message"]), open = openWork(s, id)
            s["forYou"] = forYou(e["last_assistant_message"])
            if wordsOn {
                let said = s["prose"] as? [String] ?? [], fresh = prose(e["last_assistant_message"]).filter { !said.contains($0) }
                if !fresh.isEmpty { s["prose"] = Array((said + fresh).suffix(10)) } // the newest few runs
            }
            s["error"] = false
            s["turn"] = "ended"
            s["awaits"] = !open.isEmpty && q.isEmpty
            s["finished"] = q.isEmpty ? now() : nil // when it ended with nothing to ask: derive() may hold it on its PRs' checks
            // a push just before the Stop may have started checks the last refresh hasn't seen
            if !(s["github"] as? [JSON] ?? []).isEmpty { refreshSoon() }
            if !truthy(s["awaits"]) { s["note"] = (q.isEmpty ? "Finished its turn" : "Asks: \(q)") + (open.isEmpty ? "" : " (\(open) still running)") }
        case "StopFailure":
            s["turn"] = "ended"
            s["awaits"] = false
            s["finished"] = nil
            s["note"] = "Turn ended with an API error"
            s["error"] = true // the moth lands singed
            stats.event("api_error", id)
        // A /compact you run yourself ends back at the prompt with no Stop after it, and an automatic one carries on with
        // whatever the session was doing, so neither end sets the state: PostCompact (and the SessionStart after it) check().
        case "PreCompact":
            s["activity"] = "Compacting the conversation"
            stats.event("compact", id, ["trigger": e["trigger"] ?? NSNull()])
            // a model call really is running; any next event overwrites it, so a compaction that never reports back (Esc, a
            // failure) heals at the next turn. An automatic one runs inside a turn and changes nothing.
            if str(e["trigger"]) == "manual" { s["turn"] = "compacting" }
        case "PostCompact":
            s["activity"] = ""
            check(&s)
        case "PermissionRequest":
            // An agent asking keeps what the session was doing before, so that agent's next event can put it back; the main
            // thread asking drops it, so no agent clears a wait that isn't its own. Only PermissionRequest says who asked: a
            // Notification never carries agent_id (an agent's permission prompt included), so notifications leave it alone.
            // ponytail: one agent's ask at a time; a second agent asking before the first is answered saves the first one's
            // wait, which then stays until the main thread moves. Keep one record per agent if that turns up.
            s["agentAsked"] = truthy(e["agent_id"]) ? ["agent": str(e["agent_id"]), "turn": s["turn"] ?? "", "note": s["note"] ?? ""] : nil
            s["turn"] = "blocked"
            s["note"] = "Wants permission to use \(truthy(e["tool_name"]) ? str(e["tool_name"]) : "a tool")"
        case "Notification":
            // the idle nudge proves it's back at its prompt, so a /compact that never reported back is over: settle it first
            if str(s["turn"]) == "compacting" && str(e["notification_type"]) == "idle_prompt" { check(&s); if truthy(s["awaits"]) { break } }
            // the "idle, waiting for input" nudge also fires while a session waits on its background work or its CI; that one
            // doesn't count, so an agent that wakes up again still brings it back to paused
            if str(e["notification_type"]) == "idle_prompt" && str(s["turn"]) == "ended" && (truthy(s["awaits"]) || waitsOnCI(s)) { break }
            if let t = e["notification_type"] as? String, WAITING_NOTIFICATIONS.contains(t) { s["turn"] = "blocked"; s["note"] = or(e["message"], s["note"]) }
        default: // UserPromptSubmit, PreToolUse, PostToolUse: the session is moving, so it no longer needs me
            s["turn"] = "running"
            s["note"] = ""
            s["tasks"] = [Any]()
            s["taskStarted"] = nil
            s["error"] = false
            if ev == "UserPromptSubmit" && truthy(e["prompt"]) { s["prompt"] = cleanPrompt(str(e["prompt"])) }
            if ev == "UserPromptSubmit", let p = e["prompt_id"] as? String, p != s["promptId"] as? String { s["replacedPrompt"] = s["promptId"]; s["promptId"] = p }
            if ev == "PreToolUse" { s["activity"] = describe(e["tool_name"] as? String, e["tool_input"] as? JSON ?? [:]) }
            if ev == "UserPromptSubmit" { s["activity"] = "Thinking about your message" }
        }
    }

    /// The agents a turn handed over to that are still alive.
    func awaitedAgents(_ s: JSON, _ id: String) -> [JSON] { (s["agentsAwaited"] as? [String] ?? []).compactMap { agents[id]?[$0] } }
    /// For an event that doesn't say what the session is doing now (a compaction ending): look, rather than guess.
    /// Claude Code's own status comes first: "idle" means no turn is running and nothing is pending, which is definitive;
    /// "busy" (a turn, or agents still pending) or no status at all leave it to what the events recorded. A /compact Dace
    /// ran happens at the prompt, so it answers a finished turn (idle, not waiting), while a turn that handed over to
    /// background work still waits on it, and an automatic compaction leaves the turn it ran inside as it was.
    func check(_ s: inout JSON) {
        if str(s["turn"]) == "compacting" { if truthy(s["awaits"]) { s["turn"] = "ended" } else { s["turn"] = "idle"; s["note"] = "" } }
        // Claude Code idle: nothing is pending. "shell" (idle, a background shell task still running) ends a turn that Esc cut
        // short too, but whatever the last Stop handed over to is still pending: it goes back to waiting on that.
        if (str(s["turn"]) == "running" || truthy(s["awaits"])) && claudeIdle(s) { s["turn"] = "idle"; s["awaits"] = false }
        else if str(s["turn"]) == "running" && claudeIdle(s, shell: true) { s["turn"] = truthy(s["awaits"]) ? "ended" : "idle" }
    }
    /// Whether Claude Code says the session is idle: no turn running and nothing pending. Every live process it runs in that
    /// says anything has to say so (one busy in a terminal while the app's sits idle is busy; a status it doesn't recognise
    /// says nothing either way, as in bySession). Only status files of processes still running, and that name this
    /// session, count: an ended process leaves its last status behind, and a pid can be reused. "shell" (idle, with a
    /// background shell task running) counts only with `shell`: no turn is running, but something is still pending.
    func claudeIdle(_ s: JSON, shell: Bool = false) -> Bool {
        let statuses = (s["pids"] as? [Int] ?? []).filter { kill(pid_t($0), 0) == 0 || errno == EPERM }
            .compactMap { sessionFile(String($0)) }.filter { $0.file.hasSuffix("/\(str(s["id"])).jsonl") }
        let known = statuses.compactMap { shell && $0.shell ? false : $0.busy }
        return !known.isEmpty && known.allSatisfy { !$0 }
    }

    /// A turn that ended with nothing to ask (`finished`) waits on CI, not on me, while a check run is going on one of its open
    /// PRs (firefly wakes the session when they finish), and until the GitHub refresh its Stop asked for has answered, so a
    /// push just before the Stop doesn't land it on the old answer first (for REFRESH_WAIT_MS at most). Never past TASK_FRESH_MS from the Stop, like a
    /// background task: a check run stuck in the queue lets go. A refresh that sees its checks finish clears `finished`
    /// (GitHub.swift refreshGitHub), so a re-run after that doesn't lift a turn that already landed.
    func waitsOnCI(_ s: JSON) -> Bool {
        guard str(s["turn"]) == "ended", let at = s["finished"] as? Double, now() - at < TASK_FRESH_MS else { return false }
        let prs = s["github"] as? [JSON] ?? []
        return prs.contains { !["merged", "closed"].contains(str($0["need"])) } && ((s["githubAt"] as? Double ?? 0) < at && now() - at < REFRESH_WAIT_MS || ciRunning(prs))
    }

    /// The background work a turn handed over to that's still open, in words: its own tasks and its live agents.
    func openWork(_ s: JSON, _ id: String) -> String {
        let n = (s["taskSince"] as? [String: Double] ?? [:]).count, a = awaitedAgents(s, id).count
        return [n > 0 ? "\(n) background task\(n == 1 ? "" : "s")" : nil, a > 0 ? "\(a) agent\(a == 1 ? "" : "s")" : nil].compactMap { $0 }.joined(separator: " and ")
    }

    /// A session's state, worked out in one place from what the events recorded: `turn` (running; ended, with `awaits`
    /// when it handed over to background work; blocked on me; or idle at the prompt). A turn that handed over is paused
    /// (working) while a task is fresh or an agent was heard from lately, and otherwise waits on me as a finished turn.
    /// Runs after every event and on the sweep; says if what the page shows changed.
    /// The only place `state` is set; fix state bugs here or in check() with a fixture test (CONTRIBUTING.md, "Fixing a session-state bug").
    @discardableResult func derive(_ s: inout JSON, _ id: String) -> Bool {
        let before = (str(s["state"]), str(s["note"]))
        switch str(s["turn"]) {
        case "running", "compacting": s["state"] = "working"
        case "idle": s["state"] = "idle"
        case "ended" where truthy(s["awaits"]):
            let t = now(), since = s["taskSince"] as? [String: Double] ?? [:]
            let heard = awaitedAgents(s, id).compactMap { truthy($0["inTool"]) ? t : $0["last"] as? Double }.max() ?? 0
            let busy = since.values.contains { t - $0 < TASK_FRESH_MS } || t - heard < AGENT_FRESH_MS, work = openWork(s, id)
            s["state"] = busy ? "paused" : "waiting"
            s["note"] = busy ? "Waiting on \(work)" : "Finished its turn" + (work.isEmpty ? "" : " (\(work) still running)")
        case "ended" where s["finished"] != nil:
            let ci = waitsOnCI(s)
            s["state"] = ci ? "paused" : "waiting"
            s["note"] = ci ? "Waiting on CI" : "Finished its turn"
        default: s["state"] = "waiting" // a turn that ended without handing over, or one blocked on me (a permission, a question)
        }
        // when it started waiting on me: the footer goes oldest first, and moths grow restless the longer it's been
        if str(s["state"]) == "waiting" { if !truthy(s["waitingSince"]) { s["waitingSince"] = now() } } else { s["waitingSince"] = 0 }
        return before != (str(s["state"]), str(s["note"]))
    }


    // Sessions are judged on what reconcile just read, or an agent's newest writes are a sweep late. Ending them doesn't wait.
    func sweep() { reap(); reconcile(then: settle) }
    func settle() {
        let t = now()
        var changed = false
        for (id, var s) in sessions.items {
            // A turn can end with no Stop (an Esc interrupt, a /compact cancelled before it reported back). Once Claude Code
            // says idle and the hooks have been quiet past their usual lag, look.
            if str(s["state"]) == "working" && t - ((s["last"] as? Double) ?? 0) > STATUS_LAG_MS && claudeIdle(s, shell: true) { check(&s) }
            if derive(&s, id) { sessions[id] = s; changed = true }
        }
        if changed { broadcast() }
    }
    // A closed terminal tab or a killed process can skip SessionEnd, so a session whose Claude process is gone ends here.
    func reap() {
        let t = now()
        var changed = false
        for (id, s) in sessions.items {
            // with its processes known, only they decide: a session goes once every one has closed, and stays however quiet
            if let pids = s["pids"] as? [Int], !pids.isEmpty {
                let alive = pids.filter { kill(pid_t($0), 0) == 0 || errno == EPERM }
                if alive.isEmpty { sessions[id] = nil; agents[id] = nil; changed = true } else if alive != pids { sessions[id]!["pids"] = alive }
                continue
            }
            // a session only seen on disk gets the normal timeout until it proves it's alive with a real event
            let limit = str(s["state"]) == "waiting" && !truthy(s["unconfirmed"]) ? WAITING_EXPIRE_MS : EXPIRE_MS
            if t - ((s["last"] as? Double) ?? 0) > limit { sessions[id] = nil; agents[id] = nil; changed = true; continue }
        }
        if changed { broadcast() }
    }

    // A side session whose parent is still alive reports back to that session, so its waiting isn't waiting on Dace.
    func reportsBack(_ s: JSON) -> Bool { truthy(s["parent"]) && sessions[str(s["parent"])] != nil }


    // MARK: the event log: what changed since it last looked, called on every broadcast so it sees what the page sees

    func observe() {
        let t = now() // one clock reading per look, so spans that change together (a wait and its snooze) share it
        let quietNow = ((settings["quietUntil"] as? NSNumber)?.doubleValue ?? 0) > t
        for (id, s) in sessions.items {
            var was = seen[id] ?? Seen()
            let title = truthy(s["title"]) ? str(s["title"]) : nil, project = s["project"] ?? NSNull()
            if seen[id] == nil { stats.begin("alive", id, ["title": title ?? NSNull(), "project": project, "seeded": seeded.contains(id)], at: t) }
            else if title != was.title, let title { stats.note("alive", id, ["title": title]); if was.waiting { stats.note("waiting", id, ["title": title]) } }
            was.title = title
            let waiting = str(s["state"]) == "waiting" && !reportsBack(s) // a side session reporting back isn't waiting on Dace
            if waiting != was.waiting {
                if waiting { stats.begin("waiting", id, ["title": title ?? NSNull(), "project": project], at: t) } else { stats.end("waiting", id, ["how": str(s["state"]) == "paused" ? "resumed" : "answered"], at: t) } // resumed: an agent woke it, not me
                was.waiting = waiting
                was.snoozed = false
            }
            // snoozed during the wait (by hand; quiet hours don't count)
            let byHand = snoozed(id)
            if waiting && byHand && !was.snoozed { stats.note("waiting", id, ["snoozed": true]); was.snoozed = true }
            // the stretches of the wait it was snoozed, by hand or by quiet hours
            let rest = waiting && (byHand || quietNow) ? "snoozed" : nil
            if rest != was.rest { if let r = was.rest { stats.end(r, id, at: t) }; if let rest { stats.begin(rest, id, at: t) }; was.rest = rest }
            seen[id] = was
        }
        for (id, was) in seen where sessions[id] == nil {
            if was.waiting { stats.end("waiting", id, ["how": "ended"], at: t) }
            if let r = was.rest { stats.end(r, id, at: t) }
            stats.end("alive", id, ["how": "ended"], at: t)
            seen[id] = nil
        }
        // the lantern's colour, worked out the way the page does it
        let violetNow = !quietNow && sessions.items.contains { str($0.1["state"]) == "waiting" && !reportsBack($0.1) && !snoozed($0.0) }
        if quietNow != quiet { if quietNow { stats.begin("quiet", at: t) } else { stats.end("quiet", at: t) }; quiet = quietNow }
        if violetNow != violet { if violetNow { stats.begin("violet", at: t) } else { stats.end("violet", at: t) }; violet = violetNow }
        // badges for what's on screen right now (Stats.earn gives each once a day): ten agents in one session, ten open PRs
        // owned by one session, twenty fireflies in flight, stale PRs past their 50 (the faint cloud shows), and one ghost moth
        // (an old session) behind five stale PRs
        if agents.values.contains(where: { $0.count >= 10 }) { stats.earn("hive_mind") }
        let open = ownedPRs.filter { !["merged", "closed"].contains($0.value.need) }
        if Dictionary(grouping: open.values, by: \.session).values.contains(where: { $0.count >= 10 }) { stats.earn("swarm_season") }
        if open.count >= 20 { stats.earn("light_pollution") }
        if stale.count > 50 { stats.earn("haunted") }
        let ghosts = stale.compactMap { (owners[str($0["url"])] as? JSON)?["id"] as? String }
        if Dictionary(grouping: ghosts) { $0 }.values.contains(where: { $0.count >= 5 }) { stats.earn("restless_spirits") }
    }
    /// Quiet until (settings.quietEnd, on unless settings.quietEndOn is false): whether quiet hours end by themselves.
    var quietEndOn: Bool { (settings["quietEndOn"] as? NSNumber)?.boolValue ?? true }
    /// When quiet hours started now would end: the next quietEnd, or never while quiet until is off.
    func quietEndsAt(_ t: Date = Date()) -> Double {
        guard quietEndOn else { return QUIET_FOREVER }
        let ended = lastAt(clockMinutes(settings["quietEnd"]) ?? 8 * 60, t)
        return (Calendar.current.date(byAdding: .day, value: 1, to: ended)!.timeIntervalSince1970 * 1000).rounded()
    }
    /// Quiet from (settings.quietFrom): quiet hours start by themselves once a night, as if the moon were pressed. Not if
    /// quiet hours already started, or were turned on or off by hand, since that night's quietFrom (quietUntil says when
    /// they last ended, or will), nor once quietEnd has passed while quiet until is on. True when it turned them on.
    @discardableResult
    func autoQuiet() -> Bool {
        guard let from = clockMinutes(settings["quietFrom"]) else { return false }
        let t = Date(), began = lastAt(from, t), ended = lastAt(clockMinutes(settings["quietEnd"]) ?? 8 * 60, t)
        let until = (settings["quietUntil"] as? NSNumber)?.doubleValue ?? 0
        guard !quietEndOn || ended < began, until < began.timeIntervalSince1970 * 1000 else { return false }
        settings["quietUntil"] = quietEndsAt(t)
        return true
    }
    /// The warm moths goal from the stats panel, or 75%: it decides which days count toward a warm streak.
    var warmGoal: Double { ((settings["goals"] as? JSON)?["warm"] as? NSNumber)?.doubleValue ?? 75 }

    // PR changes, from what the sessions own after a refresh. One no session owns any more was merged or closed, or is
    // still open with no session (a stray), or fell out of the closed search (gone). Stale list changes go in too.
    func logPRs(open: Set<String>, quiet: Set<String>, closed: [String: String]) {
        var owned: [String: (need: String, session: String, title: Any)] = [:]
        for (id, s) in sessions.items {
            // a merged or closed one the list keeps for its firefly's exit is logged as it leaves, below
            for p in s["github"] as? [JSON] ?? [] where owned[str(p["url"])] == nil && !["merged", "closed"].contains(str(p["need"])) { owned[str(p["url"])] = (str(p["need"]), id, p["title"] ?? NSNull()) }
        }
        // A session no refresh has looked at yet (it joined while one ran, or is still reading its transcript) keeps what it
        // owned: not looked at isn't owning nothing.
        for (url, was) in ownedPRs where owned[url] == nil && sessions[was.session].map({ $0["github"] == nil }) == true { owned[url] = (was.need, was.session, NSNull()) }
        for (url, p) in owned where ownedPRs[url]?.need != p.need {
            let was = ownedPRs[url]
            stats.event("pr", p.session, ["url": url, "change": was == nil ? "appeared" : "need", "need": p.need, "from": was?.need ?? NSNull(), "title": p.title])
        }
        for (url, was) in ownedPRs where owned[url] == nil {
            let change = open.contains(url) ? "stray" : closed[url].map { $0 == "MERGED" ? "merged" : "closed" } ?? "gone"
            stats.event("pr", was.session, ["url": url, "change": change, "from": was.need])
        }
        ownedPRs = owned.mapValues { ($0.need, $0.session) }
        strays = open.subtracting(owned.keys).count
        // PRs entering the stale list, and leaving it: merged, closed, or revived (someone touched it). One that's still
        // quiet stays stale in the log even while a session owns it, since a session coming back (a restart seeding it
        // again, say) isn't a revival; that session's push or comment would be.
        let dead = Set(stale.map { str($0["url"]) }.filter(quiet.contains))
        for url in dead.subtracting(buried) { stats.event("stale", nil, ["url": url, "change": "entered"]) }
        for url in buried.subtracting(dead).subtracting(quiet) {
            let how = open.contains(url) ? "revived" : closed[url].map { $0 == "MERGED" ? "merged" : "closed" } ?? "gone"
            stats.event("stale", nil, ["url": url, "change": "left", "how": how])
        }
        buried = dead.union(buried.intersection(quiet))
    }

    /// The wisps nobody has touched for a week: the stale PRs the stats count.
    var staleCount: Int {
        let weekAgo = Date().addingTimeInterval(-7 * 24 * 3600), iso = ISO8601DateFormatter()
        return stale.filter { iso.date(from: str($0["updatedAt"])).map { $0 < weekAgo } ?? false }.count
    }

    func gauge() {
        let waiting = sessions.items.filter { str($0.1["state"]) == "waiting" }
        let fireflies = Set(sessions.items.flatMap { ($0.1["github"] as? [JSON] ?? []).filter { !["merged", "closed"].contains(str($0["need"])) }.map { str($0["url"]) } })
        stats.gauge([("alive", sessions.count), ("working", sessions.items.filter { ["working", "paused"].contains(str($0.1["state"])) }.count),
                     ("waiting", waiting.count), ("snoozed", waiting.filter { snoozed($0.0) }.count),
                     ("fireflies", fireflies.count), ("agents", agents.values.reduce(0) { $0 + $1.count }), ("strays", strays), ("stale", staleCount)])
        stats.award(warmGoal: warmGoal)
    }

    // MARK: HTTP

    struct Request { var method = "", url = "", headers: [String: String] = [:], body = Data() }

    func accept(_ c: NWConnection) {
        c.start(queue: .main)
        receive(c, Data())
    }
    // Reads one request: headers, then a Content-Length body. Bodies past the endpoint's limit drop the connection.
    func receive(_ c: NWConnection, _ buffer: Data) {
        c.receive(minimumIncompleteLength: 1, maximumLength: 65536) { data, _, isComplete, error in
            var buffer = buffer
            if let data { buffer.append(data) }
            guard let end = buffer.range(of: Data("\r\n\r\n".utf8)) else {
                if isComplete || error != nil || buffer.count > 65536 { c.cancel() } else { self.receive(c, buffer) }
                return
            }
            let lines = String(decoding: buffer[..<end.lowerBound], as: UTF8.self).components(separatedBy: "\r\n")
            let first = lines[0].components(separatedBy: " ")
            var req = Request(method: first[0], url: first.count > 1 ? first[1] : "")
            for l in lines.dropFirst() { if let i = l.firstIndex(of: ":") { req.headers[l[..<i].lowercased()] = String(l[l.index(after: i)...]).trim } }
            let length = Int(req.headers["content-length"] ?? "") ?? 0
            if length > (req.url == "/event" ? 1_000_000 : 10_000) { return c.cancel() }
            req.body = buffer[end.upperBound...]
            if req.body.count < length {
                if isComplete || error != nil { return c.cancel() }
                return self.receive(c, buffer)
            }
            req.body = req.body.prefix(length)
            self.route(req, c)
        }
    }
    func respond(_ c: NWConnection, _ status: Int, _ type: String? = nil, _ body: Data = Data(), headers: String = "") {
        let reason = [200: "OK", 204: "No Content", 304: "Not Modified", 400: "Bad Request", 403: "Forbidden", 404: "Not Found", 415: "Unsupported Media Type", 500: "Internal Server Error", 502: "Bad Gateway", 503: "Service Unavailable"][status] ?? ""
        var head = "HTTP/1.1 \(status) \(reason)\r\nConnection: close\r\n" + headers
        if let type { head += "Content-Type: \(type)\r\n" }
        if status != 204 && status != 304 { head += "Content-Length: \(body.count)\r\n" }
        c.send(content: Data((head + "\r\n").utf8) + body, completion: .contentProcessed { _ in c.cancel() })
    }
    func write(_ c: NWConnection, _ text: String) {
        c.send(content: Data(text.utf8), completion: .contentProcessed { error in
            if error != nil { self.clients[ObjectIdentifier(c)] = nil; c.cancel() }
        })
    }

    // A page file. `no-cache` makes browsers ask every time (heuristic caching kept a phone on old files after updates), and
    // the ETag (modification time and size) lets that ask end in a 304 with no body when nothing changed.
    func serveFile(_ c: NWConnection, _ req: Request, _ path: String, _ type: String) {
        let file = root + path
        guard let data = FileManager.default.contents(atPath: file), let mtime = fileTimes(file)?.mtime else {
            if path == "/index.html" { // mid-rebuild: a page that lands here tries again by itself
                return respond(c, 503, "text/html; charset=utf-8", Data("<!doctype html><meta http-equiv=\"refresh\" content=\"1\"><title>Lantern</title><p>Rebuilding...".utf8), headers: "Retry-After: 1\r\n")
            }
            return respond(c, 404)
        }
        let etag = "\"\(Int(mtime))-\(data.count)\""
        let headers = "Cache-Control: no-cache\r\nETag: \(etag)\r\n"
        if req.headers["if-none-match"] == etag { return respond(c, 304, headers: headers) }
        respond(c, 200, type, data, headers: headers)
    }

    /// The Host values this server answers: its own loopback address, and this Mac's tailnet name when Tailscale serve
    /// proxies to it (which passes the visitor's Host on, with no port or :443).
    func hostAllowed(_ host: String) -> Bool {
        let at = listener?.port?.rawValue ?? port
        return ["127.0.0.1:\(at)", "localhost:\(at)"].contains(host) || tailnetName.map { [$0, $0 + ":443"].contains(host) } ?? false
    }

    // A page on a domain that rebinds to 127.0.0.1 would be same-origin with this server, so only our own addresses are answered.
    // The tailnet name is asked of Tailscale when a Host doesn't match (it may have started after us), at most every 30 seconds
    // so a flood of foreign Hosts can't spawn a process each. Headers like X-Forwarded-Host aren't trusted: a page can set any.
    func route(_ req: Request, _ c: NWConnection) {
        let host = req.headers["host"]?.lowercased() ?? ""
        if hostAllowed(host) { return dispatch(req, c) }
        guard now() - tailnetAsked > 30_000 else { return respond(c, 403) }
        tailnetAsked = now()
        DispatchQueue.global().async {
            let name = tailnetDNSName()
            DispatchQueue.main.async {
                if let name { self.tailnetName = name }
                if self.hostAllowed(host) { self.dispatch(req, c) } else { self.respond(c, 403) }
            }
        }
    }

    func dispatch(_ req: Request, _ c: NWConnection) {
        let post = req.method == "POST"
        // The endpoints that change things only take a JSON POST, which other websites can't send here without a CORS
        // preflight we never answer.
        let json = post && req.headers["content-type"] == "application/json"
        let body = parse(req.body) as? JSON
        if post && req.url == "/event" {
            guard json else { return respond(c, 415) }
            guard var e = body else { return respond(c, 200) }
            e["iterm"] = req.headers["x-iterm-session"]; e["rex"] = req.headers["x-rex-block"]; e["pid"] = req.headers["x-claude-pid"]
            e["term"] = req.headers["x-term-program"]; e["app"] = req.headers["x-term-app"]
            e["pane"] = req.headers["x-term-pane"]; e["kitty"] = req.headers["x-kitty-socket"]
            // every event passes through one serial queue, so they're handled in the order they came
            prep.async {
                e["taskStarts"] = self.taskStarts(e)
                e["peers"] = self.peers(e)
                DispatchQueue.main.async { self.handle(e); self.broadcast(); self.respond(c, 200) }
            }
            return
        }
        // Resume an old session, behind a dead moth or a bookmark: `claude --resume <id>` typed into a new terminal in its folder.
        // That's a new Rex session when the Rex app is open, else a new iTerm2 tab.
        // Only sessions that own something on the stale list, or are bookmarked, can be resumed this way.
        if json && req.url == "/resume" {
            guard let id = body?["id"] as? String, UUID_RE.test(id),
                  let o = (owners.values.compactMap { $0 as? JSON } + (settings["bookmarks"] as? [JSON] ?? [])).first(where: { str($0["id"]) == id }),
                  let cwd = o["cwd"] as? String, !cwd.isEmpty else { return respond(c, 404) }
            if let t = resuming[id], now() - t < RESUME_MS { return respond(c, 204) } // a second click while it's starting
            resuming = resuming.filter { now() - $0.value < RESUME_MS }; resuming[id] = now(); broadcast() // the ghosts fly off at the click, in every window
            let shell = "cd '\(cwd.replacingOccurrences(of: "'", with: "'\\''"))' && claude --resume \(id)"
            let script = shell.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"")
            DispatchQueue.global().async {
                let rex = Rex.connected()
                let ok = rex.map { $0.open((cwd as NSString).lastPathComponent, typing: shell) } ?? run("osascript", ["-e", """
                    tell application "iTerm2"
                      if (count of windows) = 0 then
                        create window with default profile
                      else
                        tell current window to create tab with default profile
                      end if
                      tell current session of current window to write text "\(script)"
                    end tell
                    """], timeout: 30).ok
                if ok { _ = bringForward(rex == nil ? "com.googlecode.iterm2" : REX_APP) }
                DispatchQueue.main.async { if !ok { self.resuming[id] = nil; self.broadcast() }; self.respond(c, ok ? 204 : 500) } // a failed one: the ghost comes back
            }
            return
        }
        if json && req.url == "/desk/post" { return postDesk(c, body) }
        if json && req.url == "/desk/show" { return showDesk(c, body) }
        if json && req.url == "/desk/code" { return deskCode(c, body) }
        if json && req.url == "/desk/priority" { return deskPriority(c, body) }
        // Bring a session's window to the front: its iTerm2 tab, else whatever focusElsewhere can do for its terminal.
        if json && req.url == "/focus" {
            guard let id = body?["id"] as? String, let s = sessions[id] else { return respond(c, 404) }
            let focus = { (tab: Any?) in
                DispatchQueue.global().async {
                    var ok = false
                    if let tab = tab as? String, UUID_RE.test(tab) {
                        let r = run("osascript", ["-e", """
                            tell application "iTerm2"
                              repeat with w in windows
                                repeat with t in tabs of w
                                  repeat with s in sessions of t
                                    if unique id of s is "\(tab)" then
                                      select w
                                      tell t to select
                                      tell s to select
                                      return "ok"
                                    end if
                                  end repeat
                                end repeat
                              end repeat
                            end tell
                            """], timeout: 60)
                        ok = r.ok
                        if r.out.trim == "ok" { _ = bringForward("com.googlecode.iterm2") }
                    }
                    if !ok { ok = focusElsewhere(s) }
                    if !ok { print("focus failed") }
                    DispatchQueue.main.async { self.respond(c, ok ? 204 : 404) }
                }
            }
            // iTerm2 tabs can be looked up when the hooks haven't said which one (a seeded session says nothing)
            if truthy(s["iterm"]) || truthy(s["term"]) || truthy(s["app"]) { return focus(s["iterm"]) }
            return findIterm(id) { tab in
                if self.sessions[id] != nil { self.sessions[id]!["iterm"] = tab ?? NSNull() }
                focus(tab)
            }
        }
        // Snooze or wake a session: snoozed, it stops counting as needing me until it's woken.
        if json && req.url == "/snooze" {
            // A preview's sessions are the app's, so it snoozes them there and shows the app's next list; the app answers.
            if let mirror {
                var r = URLRequest(url: URL(string: "/snooze", relativeTo: mirror)!, timeoutInterval: 5) // a hung app fails fast
                r.httpMethod = "POST"; r.httpBody = req.body; r.setValue("application/json", forHTTPHeaderField: "Content-Type")
                URLSession.shared.dataTask(with: r) { _, response, _ in
                    let status = (response as? HTTPURLResponse)?.statusCode ?? 502 // the app isn't answering
                    DispatchQueue.main.async { self.respond(c, status) }
                }.resume()
                return
            }
            guard let j = body, let id = j["id"] as? String, sessions[id] != nil else { return respond(c, 404) }
            let rest = (settings["snoozed"] as? [Any] ?? []).filter { str($0) != id }
            settings["snoozed"] = truthy(j["snoozed"]) ? rest + [id] : rest
            saveSettings()
            broadcast()
            return respond(c, 204)
        }
        // Connect GitHub: start a device-flow sign-in, or disconnect an account.
        if json && req.url == "/github" {
            let j = body ?? [:]
            if truthy(j["connect"]) { connectGitHub() }
            else if truthy(j["cancel"]) { signIn = nil; broadcastGitHub() }
            else if let login = j["disconnect"] as? String, accounts[login] != nil { disconnectGitHub(login) }
            else { return respond(c, 400) }
            return respond(c, 204)
        }
        // Change a shared setting and tell every open window.
        if json && req.url == "/settings" {
            var ok = false
            let wasPlaying = isOn("nowPlaying"), wasReviews = isOn("reviews")
            if let j = body {
                for key in ["nowPlaying", "reviews"] { if let on = j[key] as? NSNumber, CFGetTypeID(on) == CFBooleanGetTypeID() { settings[key] = on.boolValue; ok = true } }
                if let github = j["github"] as? NSNumber, CFGetTypeID(github) == CFBooleanGetTypeID() {
                    settings["github"] = github.boolValue; ok = true
                    if github.boolValue { DispatchQueue.main.async { self.refreshGitHub() } } else { clearGitHub() }
                }
                // whose review requests the reviews list shows when gh's account isn't the person's (null: gh's own account)
                if let login = j["githubLogin"] as? String, Re("^[A-Za-z0-9-]+$").test(login) { settings["githubLogin"] = login; ok = true; DispatchQueue.main.async { self.refreshGitHub() } }
                if j["githubLogin"] is NSNull { settings["githubLogin"] = nil; ok = true; DispatchQueue.main.async { self.refreshGitHub() } }
                if let style = j["style"] as? String, Re("^[a-z]+$").test(style) { settings["style"] = style; ok = true }
                // goals for the stats panel: a number turns one on, null turns it off
                if let g = j["goals"] as? JSON {
                    var goals = settings["goals"] as? JSON ?? [:]
                    for key in ["fireflies", "answer", "warm"] {
                        if g[key] is NSNull { goals[key] = nil; ok = true }
                        if let n = g[key] as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(), n.doubleValue.isFinite, n.doubleValue >= 0 { goals[key] = n; ok = true }
                    }
                    settings["goals"] = goals
                }
                if let g = j["stale"] as? NSNumber, CFGetTypeID(g) == CFBooleanGetTypeID() { settings["stale"] = g.boolValue; ok = true }
                if let g = j["systemStats"] as? NSNumber, CFGetTypeID(g) == CFBooleanGetTypeID() {
                    settings["systemStats"] = g.boolValue; ok = true
                    if g.boolValue { sendUsage() } else { lastUsage = nil }
                }
                // session text on the barrel: turning them off drops every word held; turning them on reads the pool afresh
                if let t = j["lanternText"] as? String, ["sessions", "off"].contains(t) {
                    let was = wordsOn
                    settings["lanternText"] = t; ok = true
                    if was && !wordsOn {
                        recentProse = []
                        for (id, _) in sessions.items { sessions[id]!["prose"] = nil }
                        send("event: prose\ndata: []\n\n"); broadcast()
                    }
                    if !was && wordsOn { seedProse() }
                }
                // the last day a recap opened by itself, so every window shows each one once
                if let day = j["recapSeen"] as? String, Re("^[0-9]{4}-[0-9]{2}-[0-9]{2}$").test(day) { settings["recapSeen"] = day; ok = true }
                // quiet hours: every wait counts as snoozed until then. Ending them (a time already past) keeps when they
                // ended, so quiet from (autoQuiet) knows they were turned off tonight and leaves them off.
                if let quiet = j["quietUntil"] as? NSNumber, CFGetTypeID(quiet) != CFBooleanGetTypeID(), quiet.doubleValue.isFinite {
                    settings["quietUntil"] = max(quiet.doubleValue, now()); ok = true
                }
                // times of day, "HH:MM": the day rollover (a stats day starts), when quiet hours end, and when they start by themselves (null: never)
                for key in ["dayStart", "quietEnd", "quietFrom"] where clockMinutes(j[key]) != nil { settings[key] = j[key]; ok = true }
                if j["quietFrom"] is NSNull { settings["quietFrom"] = nil; ok = true }
                // quiet until switched on or off: quiet hours already on now end at quietEnd, or last until the moon is pressed
                if let on = j["quietEndOn"] as? NSNumber, CFGetTypeID(on) == CFBooleanGetTypeID() {
                    settings["quietEndOn"] = on.boolValue; ok = true
                    if ((settings["quietUntil"] as? NSNumber)?.doubleValue ?? 0) > now() { settings["quietUntil"] = quietEndsAt() }
                }
                // the sessions pinned to the sidebar, in the order they were pinned, so every window shows the same: the whole
                // list each time, each `{ id, chips }` (chips: its PRs as chips rather than listed). Each one is a live session
                // or one already pinned, which stays after it ends (the sidebar dims it) until it's unpinned.
                if let given = j["pinned"] as? [Any] {
                    let was = (settings["pinned"] as? [JSON] ?? []).map { str($0["id"]) }
                    let pins: [JSON] = given.compactMap {
                        guard let p = $0 as? JSON, let id = p["id"] as? String, sessions[id] != nil || was.contains(id) else { return nil }
                        guard let chips = p["chips"] else { return ["id": id] }
                        guard let on = chips as? NSNumber, CFGetTypeID(on) == CFBooleanGetTypeID() else { return nil }
                        return ["id": id, "chips": on.boolValue]
                    }
                    if pins.count == given.count {
                        settings["pinned"] = pins.reduce(into: [JSON]()) { kept, p in if !kept.contains(where: { str($0["id"]) == str(p["id"]) }) { kept.append(p) } }; ok = true
                    }
                }
                // the bookmarked sessions, as a list of ids each time: a live session (which gives its title, folder and last
                // activity), an ended one shown as a ghost moth (its owner entry gives them), or one already bookmarked, which
                // stays after it ends until it's removed. Any other id is dropped, not refused, so the settings event puts right
                // a window that bookmarked a session it no longer knows.
                if let given = j["bookmarks"] as? [Any] {
                    let was = settings["bookmarks"] as? [JSON] ?? [], ghosts = owners.values.compactMap { $0 as? JSON }
                    let marks: [JSON] = given.compactMap { x in
                        guard let id = x as? String else { return nil }
                        return sessions[id].map { bookmark(id, $0) } ?? was.first { str($0["id"]) == id } ?? ghosts.first { str($0["id"]) == id }.map { bookmark(id, $0) }
                    }
                    settings["bookmarks"] = marks.reduce(into: [JSON]()) { kept, b in if !kept.contains(where: { str($0["id"]) == str(b["id"]) }) { kept.append(b) } }; ok = true
                    liveBookmarks = Set(marks.map { str($0["id"]) }.filter { sessions[$0] != nil }) // so one that ends before the next sendState is still caught
                }
                // each review's priority, 0 (first) to 3 (low), as the whole `{ url: n }` map each time; 2 is the default and isn't kept.
                // A priority stays while its PR is out of the list (sent back, un-requested, re-requested later), and drops once the PR is
                // known merged or closed (endedPRs), so the map doesn't grow for ever.
                if let given = j["reviewPriority"] as? JSON {
                    settings["reviewPriority"] = keptPriorities(given); ok = true
                }
                // what the page remembers about each PR's desk record, as its news then (a string the page makes), the whole `{ url: news }`
                // map each time: when I last opened it, and when I dismissed it (the desk's files stay). Only listed PRs stay.
                for key in ["reviewSeen", "dismissedReviews"] {
                    if let given = j[key] as? JSON, given.values.allSatisfy({ $0 is String }) { let open = listedPRs; settings[key] = given.filter { open.contains($0.key) }; ok = true }
                }
                if let ribbon = j["ribbon"] as? String, Re("^[a-z]+$").test(ribbon) { settings["ribbon"] = ribbon; ok = true } // the barrel's bookmark colour
            }
            if !ok { return respond(c, 400) }
            stats.dayStart = clockMinutes(settings["dayStart"]) ?? 0
            autoQuiet()
            if wasPlaying != isOn("nowPlaying") { if isOn("nowPlaying") { startNowPlaying() } else { stopNowPlaying() } }
            if wasReviews != isOn("reviews") { if isOn("reviews") { DispatchQueue.main.async { self.refreshGitHub() } } else { reviews = []; broadcast() } }
            settingsChanged()
            return respond(c, 204)
        }
        // The now playing widget's buttons, passed on to the helper ("open" is ours: the app playing, to the front) (NowPlaying.swift).
        if json && req.url == "/now-playing" {
            guard let command = body?["command"] as? String, ["toggle", "next", "previous", "open"].contains(command) else { return respond(c, 400) }
            if command == "open" { return respond(c, openNowPlayingApp() ? 204 : 404) } // the page's own, not the helper's
            guard let input = nowPlayingHelper?.input else { return respond(c, 404) }
            return respond(c, (try? input.write(contentsOf: Data((command + "\n").utf8))) != nil ? 204 : 404)
        }
        if req.url == "/events" {
            clients[ObjectIdentifier(c)] = c
            c.stateUpdateHandler = { state in
                if case .failed = state { self.clients[ObjectIdentifier(c)] = nil }
                if case .cancelled = state { self.clients[ObjectIdentifier(c)] = nil }
            }
            write(c, "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: keep-alive\r\n\r\n")
            write(c, "retry: 2000\nevent: version\ndata: \(str(pageVersion()))\n\nevent: prose\ndata: \(jsonText(recentProse))\n\nevent: settings\ndata: \(jsonText(settings))\n\nevent: github\ndata: \(jsonText(githubState()))\n\nevent: reviews\ndata: \(jsonText(reviews))\n\nevent: desk\ndata: \(sentDesk)\n\nevent: stale\ndata: \(jsonText(staleOut()))\n\nevent: name\ndata: \(jsonText(FIRST_NAME))\n\nevent: nowPlayingArt\ndata: \(jsonText(nowPlayingArt))\n\nevent: nowPlaying\ndata: \(nowPlaying)\n\n" + (systemStatsOn ? lastUsage.map { "event: usage\ndata: \($0)\n\n" } ?? "" : "") + "data: \(snapshot())\n\n")
            // a closed page shows up as the connection ending, so keep reading until it does
            func drain() { c.receive(minimumIncompleteLength: 1, maximumLength: 1024) { _, _, done, error in if done || error != nil { self.clients[ObjectIdentifier(c)] = nil; c.cancel() } else { drain() } } }
            drain()
            return
        }
        // Today and the seven days before it (local days), for the stats panel. Read-only, and computed off the main queue.
        if req.method == "GET" && req.url == "/stats" {
            return stats.report(warmGoal: warmGoal) { self.respond(c, 200, "application/json", Data(jsonText($0).utf8)) }
        }
        let page = req.url.components(separatedBy: "?")[0] // ?panel and friends are for the page, not the server
        if page == "/" || page == "/index.html" { return serveFile(c, req, "/index.html", "text/html; charset=utf-8") }
        // any file in dist/ with a known extension, in plain folders (no dot-names, so no ..)
        let types = ["js": "text/javascript; charset=utf-8", "css": "text/css; charset=utf-8", "svg": "image/svg+xml", "png": "image/png",
                     "woff2": "font/woff2", "json": "application/json", "map": "application/json"]
        if page.range(of: #"^(/[A-Za-z0-9_-][A-Za-z0-9._-]*)+$"#, options: .regularExpression) != nil, let type = types[(page as NSString).pathExtension] {
            return serveFile(c, req, page, type)
        }
        let files = ["/icon.svg": "image/svg+xml", "/icon.png": "image/png", "/icon-indigo.svg": "image/svg+xml", "/icon-indigo.png": "image/png"]
        if let type = files[page] { return serveFile(c, req, page, type) }
        respond(c, 404)
    }
}

// Keeps dist/ built. A checkout with Vite installed gets `vite build --watch`, so a saved change rebuilds, pageVersion()
// notices and open windows reload. The app's window runs it (main.swift), since the window outlives a server restart, which
// must not rebuild dist/ (and reload the page) for nothing; a test server runs it with LANTERN_BUILD, previews don't.
// Its pid is kept in node_modules, so a watcher an earlier run left behind (a crash, a kill) is stopped first: one per
// checkout. If it exits it comes back after a growing pause (a broken config must not spin); one that ran for half a
// minute starts the pause over. Its output joins the app's log. Quitting the app stops it.
final class ViteWatcher {
    let web: String
    var vite: Process?, watching = false
    init(web: String) { self.web = web }
    var vitePid: String { web + "/node_modules/.lantern-vite.pid" }
    func start() {
        guard FileManager.default.isExecutableFile(atPath: web + "/node_modules/.bin/vite"),
              ["js", "ts", "mjs", "mts"].contains(where: { FileManager.default.fileExists(atPath: web + "/vite.config." + $0) }) else { return }
        watching = true
        DispatchQueue.global().async { // asking the user's shell for node takes a moment
            let vite = self.web + "/node_modules/.bin/vite"
            if let old = (try? String(contentsOfFile: self.vitePid, encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines), let pid = Int32(old),
               run("/bin/ps", ["-p", old, "-o", "command="]).out.contains(vite) { kill(pid, SIGTERM) } // ours, not another project's vite on a reused pid
            let node = self.nodeDir()
            DispatchQueue.main.async { if node == nil { self.watching = false } else { self.runVite(node, pause: 1) } } // no node: said once, not retried
        }
    }
    // Where node lives, for Vite's `#!/usr/bin/env node`: $LANTERN_NODE, else what the user's login shell finds, which covers
    // nvm, Homebrew and the rest, since an app's own PATH has none of them.
    func nodeDir() -> String? {
        let env = ProcessInfo.processInfo.environment
        let found = env["LANTERN_NODE"] ?? run(env["SHELL"] ?? "/bin/zsh", ["-ilc", "command -v node"], timeout: 5).out.split(separator: "\n").last.map(String.init)
        guard let node = found, node.hasPrefix("/"), FileManager.default.isExecutableFile(atPath: node) else { print("vite build --watch: can't find node (set LANTERN_NODE)"); return nil }
        return (node as NSString).deletingLastPathComponent
    }
    func runVite(_ node: String?, pause: Double) {
        guard watching else { return }
        let p = Process(), began = Date(), env = ProcessInfo.processInfo.environment
        p.executableURL = URL(fileURLWithPath: web + "/node_modules/.bin/vite")
        p.arguments = ["build", "--watch"]
        p.currentDirectoryURL = URL(fileURLWithPath: web)
        p.environment = env.merging(["PATH": (node.map { $0 + ":" } ?? "") + (env["PATH"] ?? "/usr/bin:/bin")]) { $1 }
        p.standardInput = FileHandle.nullDevice
        p.terminationHandler = { [weak self] _ in DispatchQueue.main.async {
            guard let self, self.vite === p else { return }
            let wait = Date().timeIntervalSince(began) > 30 ? 1 : pause
            print("vite build --watch exited; trying again in \(Int(wait)) s")
            DispatchQueue.main.asyncAfter(deadline: .now() + wait) { self.runVite(node, pause: min(wait * 2, 60)) }
        } }
        guard (try? p.run()) != nil else { return print("vite build --watch won't start") }
        vite = p
        try? "\(p.processIdentifier)".write(toFile: vitePid, atomically: true, encoding: .utf8)
    }
    func stop() {
        watching = false
        let p = vite; vite = nil; p?.terminate()
        // the file may already be a newer app's, after a relaunch: only remove our own
        if let p, (try? String(contentsOfFile: vitePid, encoding: .utf8)) == "\(p.processIdentifier)" { try? FileManager.default.removeItem(atPath: vitePid) }
    }
}
