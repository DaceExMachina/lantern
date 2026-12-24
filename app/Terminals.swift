// Running `claude` processes and the apps around them: finding a session's terminal tab and bringing it to the front.
import AppKit

/// pids of running `claude` processes: a terminal's, named plainly, and the Claude app's, named by a full path with spaces in it
func claudePids() -> [String] {
    run("ps", ["-axo", "pid=,comm="]).out.components(separatedBy: "\n")
        .map { $0.trim.split(separator: " ", maxSplits: 1).map(String.init) }.filter { $0.count > 1 && ($0[1] as NSString).lastPathComponent == "claude" }.map { $0[0] }
}

/// The transcript Claude Code says a running `claude` writes, if it says (sessions/<pid>.json) and it's there yet, and
/// whether it says that session is mid-turn: its own `status`, "busy" or "idle" (nil for anything else, or none). "shell" is
/// idle with a background shell task still running, so `shell` says no turn is running while leaving `busy` unknown: work is pending.
/// The record has to be that process's own: it names when the process started (procStart, in UTC and the C locale), and a pid that was reused
/// after the process ended leaves the old record behind, so a record whose start differs from the running process's is stale.
func sessionFile(_ pid: String) -> (file: String, busy: Bool?, shell: Bool)? {
    guard let (dir, d) = CLAUDE_DIRS.lazy.compactMap({ dir in FileManager.default.contents(atPath: "\(dir)/sessions/\(pid).json").map { (dir, $0) } }).first, let j = parse(d) as? JSON,
          let id = j["sessionId"] as? String, UUID_RE.test(id), let cwd = j["cwd"] as? String else { return nil }
    // (a record without procStart, from an older Claude Code, can't be checked and is taken as written)
    if let started = j["procStart"] as? String, run("/usr/bin/env", ["LC_ALL=C", "TZ=UTC", "ps", "-o", "lstart=", "-p", pid]).out.split(whereSeparator: \.isWhitespace) != started.split(whereSeparator: \.isWhitespace) { return nil }
    // the folder that knows this process is where it writes; elsewhere may hold a stale copy
    let mine = "\(dir)/projects/\(cwd.projectName)/\(id).jsonl"
    let f = FileManager.default.fileExists(atPath: mine) ? mine : sessionPath(cwd.projectName, id) + ".jsonl"
    return FileManager.default.fileExists(atPath: f) ? (f, ["busy": true, "idle": false][str(j["status"])], str(j["status"]) == "shell") : nil
}

/// Running processes grouped by the transcript they write: one session can run in several (the Claude app's and a terminal
/// `claude --resume` of it). It's busy when any of them says so, idle when the ones that say anything all say idle, and
/// unknown when none says. check() reads the same mix the same way.
func bySession(_ procs: [(file: String, pid: Int?, busy: Bool?)]) -> [(file: String, pids: [Int], busy: Bool?)] {
    var out = Ordered<(pids: [Int], busy: Bool?)>()
    for p in procs {
        var x = out[p.file] ?? ([], nil)
        if let pid = p.pid { x.pids.append(pid) }
        if p.busy == true || x.busy == nil { x.busy = p.busy }
        out[p.file] = x
    }
    return out.items.map { ($0.0, $0.1.pids, $0.1.busy) }
}

// The transcripts of running terminal `claude`s, however long they've been quiet, each with its processes. Claude Code
// names a process's session in sessions/<pid>.json. A process without a usable record (a session so new its transcript
// isn't written yet) isn't guessed at from its folder's newest transcripts, which are other, long-finished sessions: its
// hooks bring it in.
func liveTranscripts() -> [(file: String, pids: [Int], busy: Bool?)] {
    bySession(claudePids().compactMap { pid in sessionFile(pid).map { ($0.file, Int(pid), $0.busy) } })
}

// The Claude app keeps a file per session it runs, with its own id for it (local_...) next to the Claude Code session
// id, and for its side sessions the session that started them. Only those fields and its title (what the app shows) are read.
let APP_SESSIONS = HOME + "/Library/Application Support/Claude/claude-code-sessions"
typealias AppSession = (cli: String, local: String, from: String?, title: String?, mtime: Double)
// Each file is parsed again only when it has changed (by modification time); files that are gone drop out.
var appSessionCache: [String: (mtime: Date, session: AppSession?)] = [:]
let appSessionLock = NSLock()
func appSessions() -> [AppSession] {
    appSessionLock.lock(); defer { appSessionLock.unlock() }
    var seen: [String: (mtime: Date, session: AppSession?)] = [:]
    let walk = FileManager.default.enumerator(at: URL(fileURLWithPath: APP_SESSIONS), includingPropertiesForKeys: [.contentModificationDateKey])
    while let file = walk?.nextObject() as? URL {
        guard file.lastPathComponent.hasPrefix("local_"), file.pathExtension == "json",
              let mtime = try? file.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate else { continue }
        if let known = appSessionCache[file.path], known.mtime == mtime { seen[file.path] = known; continue }
        var session: AppSession?
        if let data = FileManager.default.contents(atPath: file.path), let j = parse(data) as? JSON,
           let cli = j["cliSessionId"] as? String, let local = j["sessionId"] as? String {
            session = (cli, local, (j["spawnedFrom"] as? JSON)?["sessionId"] as? String, j["title"] as? String, mtime.timeIntervalSince1970 * 1000)
        }
        seen[file.path] = (mtime, session)
    }
    appSessionCache = seen
    return seen.values.compactMap(\.session)
}
/// child id -> parent id, in Claude Code ids, for the side sessions the Claude app started from another session
func spawnLinks() -> [String: String] {
    let all = appSessions(), cliOf = Dictionary(all.map { ($0.local, $0.cli) }, uniquingKeysWith: { a, _ in a })
    return Dictionary(all.compactMap { a in a.from.flatMap { cliOf[$0] }.map { (a.cli, $0) } }, uniquingKeysWith: { a, _ in a })
}

// MARK: bringing a session's window to the front, in whichever terminal (or the Claude app) runs it

/// The app executable among a process's ancestors (its terminal, e.g. /Applications/iTerm.app/Contents/MacOS/iTerm2), and the
/// ancestor just below it: the shell the terminal started, which is how VS Code and Hyper know their terminals.
func terminalOf(_ pid: String) -> (binary: String, shell: String)? {
    var p = pid, below = pid
    for _ in 0..<20 where Re("^[0-9]+$").test(p) && p != "1" {
        let line = run("ps", ["-o", "ppid=,comm=", "-p", p]).out.trim
        guard let gap = line.firstIndex(where: \.isWhitespace) else { return nil }
        let comm = String(line[gap...]).trim
        if comm.contains(".app/Contents/MacOS/") && !comm.contains("/claude-code/") { return (comm, below) } // not Claude Code's own bundled binary
        below = p; p = String(line[..<gap])
    }
    return nil
}

/// Asks Lantern's Hyper plugin (hyper/index.js) to show the tab or pane whose shell has this pid, over the socket it listens
/// on, and waits until it has (it hangs up), so Hyper comes forward with that window. The pid is all that's sent.
func showHyperSession(_ shell: String) {
    let path = HOME + "/.hyper_plugins/local/lantern/focus.sock"
    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0 else { return }
    defer { close(fd) }
    var addr = sockaddr_un()
    addr.sun_family = sa_family_t(AF_UNIX)
    guard path.utf8.count < MemoryLayout.size(ofValue: addr.sun_path) else { return }
    withUnsafeMutableBytes(of: &addr.sun_path) { $0.copyBytes(from: path.utf8) }
    var wait = timeval(tv_sec: 2, tv_usec: 0), on: Int32 = 1 // a hung Hyper doesn't hold the click up
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &wait, socklen_t(MemoryLayout<timeval>.size))
    setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size)) // a plugin that hung up mustn't kill the server
    let line = Array((shell + "\n").utf8)
    guard withUnsafePointer(to: &addr, { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) } }) == 0,
          write(fd, line, line.count) == line.count else { return }
    var end = [UInt8](repeating: 0, count: 8)
    while read(fd, &end, end.count) > 0 {}
}

/// Brings an app (a bundle id, or an app's path) to the front, through Launch Services, so no Accessibility or Automation prompt.
/// macOS lets only the active app hand the front to another, and the app's server is a background child, so it hands the job to
/// the window (main.swift), which is the active app when you click: one `activate <app path>` line on its output. A server on
/// its own (a preview) does it itself. False when the app isn't on this Mac.
var handActivation = false
func bringForward(_ app: String) -> Bool {
    guard let url = app.hasPrefix("/") ? URL(fileURLWithPath: app) : NSWorkspace.shared.urlForApplication(withBundleIdentifier: app),
          FileManager.default.fileExists(atPath: url.path) else { return false }
    if handActivation { print("activate " + url.path) } else { NSWorkspace.shared.openApplication(at: url, configuration: NSWorkspace.OpenConfiguration()) { _, _ in } }
    return true
}

// MARK: Rex, through its CLI

let REX_APP = ProcessInfo.processInfo.environment["LANTERN_REX_APP"] ?? "com.superlogical.rex" // the tests name another app
let REX_BLOCK_RE = Re("^block:[0-9a-f-]{36}$") // REX_BLOCK, the pane a terminal runs in
/// The rex CLI and the Rex app connected to its server (the one that shows sessions), or nil without either. The CLI is the
/// one on PATH, else the one inside Rex.app; LANTERN_REX names another, which the tests use.
struct Rex {
    let cli: String, app: String
    static func connected() -> Rex? {
        let env = ProcessInfo.processInfo.environment
        let bundled = NSWorkspace.shared.urlForApplication(withBundleIdentifier: REX_APP).map { $0.path + "/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex" }
        let candidates = env["LANTERN_REX"].map { [$0] } ?? (env["PATH"] ?? "").split(separator: ":").map { "\($0)/rex" } + [bundled].compactMap { $0 }
        guard let cli = candidates.first(where: FileManager.default.isExecutableFile(atPath:)) else { return nil }
        // ponytail: the first app; a server with several Macs' apps attached would want the one on this Mac
        let clients = Rex(cli: cli, app: "").json(["client", "ls"])?["clients"] as? [JSON] ?? []
        guard let app = clients.first(where: { ($0["info"] as? JSON)?["kind"] as? String == "app" })?["client_id"] as? String else { return nil }
        return Rex(cli: cli, app: app)
    }
    /// Every command talks to the running server: --autostart=false, so a click never starts one.
    func call(_ args: [String]) -> Bool { run(cli, ["--autostart=false"] + args).ok }
    func json(_ args: [String]) -> JSON? { parse(Data(run(cli, ["--autostart=false"] + args + ["--json"]).out.utf8)) as? JSON }
    /// Shows the app on a session, on one of its tabs if given.
    func select(_ session: String, _ window: String? = nil) -> Bool {
        call(["-C", app, "do", "session.select", "session_id=" + session] + (window.map { ["window_id=" + $0] } ?? []))
    }
    /// Shows a pane: its session and tab in the app, with the pane focused within the tab.
    func show(_ block: String) -> Bool {
        guard let b = json(["block", "inspect", block]), let session = b["session_id"] as? String,
              let window = (b["block"] as? JSON)?["window_id"] as? String else { return false }
        return call(["focus", block, "-s", session]) && select(session, window)
    }
    /// A new session whose shell gets `line` typed into it, so the line goes through the interactive shell and its
    /// .zshrc functions. A command given to `rex new` itself runs as a program, which skips those functions.
    func open(_ label: String, typing line: String) -> Bool {
        guard let s = json(["new", label]), let session = s["session_id"] as? String,
              let block = ((s["initial_windows"] as? [JSON])?.first?["block_ids"] as? [String])?.first else { return false }
        return call(["send", "-s", session, "-b", block, line + "\n"]) && select(session)
    }
}

/// Brings a session's terminal tab, or its session in the Claude app, to the front. iTerm2 is handled by the caller,
/// which can look its tabs up. Falls back to just bringing the terminal app forward. Every value used here was checked
/// against a pattern when it arrived, and none of them goes through a shell.
func focusElsewhere(_ s: JSON) -> Bool {
    let term = s["term"] as? String ?? "", app = s["app"] as? String ?? "", pid = (s["pids"] as? [Int])?.last.map(String.init) ?? ""
    let open = { (args: [String]) in run("open", args).ok }
    // The Claude app opens one of its sessions from its own link (it ignores the link when its entry points are switched off,
    // and opening it still brings the app forward). Sessions seeded at startup don't say where they run, so check those too.
    if app == "com.anthropic.claudefordesktop" || app.isEmpty && term.isEmpty,
       let local = appSessions().first(where: { $0.cli == str(s["id"]) })?.local, Re("^local_[A-Za-z0-9-]{1,64}$").test(local) {
        return open(["-g", "claude://code/continue?session=" + local]) && bringForward("com.anthropic.claudefordesktop")
    }
    // Rex shows the pane through its CLI. A seeded session hasn't said which pane, but its process's environment has it.
    let block = s["rex"] as? String ?? (term.isEmpty || term == "rex" ? Re("REX_BLOCK=(block:[0-9a-f-]{36})").match(run("ps", ["-E", "-p", pid, "-o", "command="]).out)?[1] : nil)
    if let block, let rex = Rex.connected(), rex.show(block) { _ = bringForward(REX_APP); return true }
    let terminal = terminalOf(pid), bundle = terminal.map { $0.binary.components(separatedBy: "/Contents/MacOS/")[0] }
    let activate = { bringForward(!app.isEmpty ? app : bundle ?? "") }
    switch term {
    case "Apple_Terminal": // Terminal.app finds the tab by its tty
        // Since Sierra, Terminal's tabs are native window tabs. `set index of w to 1` re-orders the tab group and can bring
        // back whichever tab it had showing, so raise the window with `frontmost` (which also selects it within its group)
        // before selecting the tab, then activate. `contents of` resolves the loop variables, which are otherwise references
        // into the list that `set selected tab` can mishandle. It prints "ok" on a match, so no match falls back to activate().
        let tty = run("ps", ["-o", "tty=", "-p", pid]).out.trim
        if Re("^ttys[0-9]+$").test(tty), run("osascript", ["-e", """
            tell application "Terminal"
              repeat with w in windows
                set win to contents of w
                repeat with t in tabs of win
                  if tty of t is "/dev/\(tty)" then
                    set frontmost of win to true
                    set selected tab of win to contents of t
                    return "ok"
                  end if
                end repeat
              end repeat
            end tell
            """], timeout: 30).out.trim == "ok" { return bringForward("com.apple.Terminal") }
    case "WezTerm": // its CLI sits next to the app's binary
        if truthy(s["pane"]), let bundle, run(bundle + "/Contents/MacOS/wezterm", ["cli", "activate-pane", "--pane-id", str(s["pane"])]).ok { return activate() }
    case "vscode": // VS Code and its forks bring the window that has this folder open forward (or open one)
        // cwd is event data, so only a folder that exists goes to `open` (not a URL, and not an option)
        var isDir: ObjCBool = false
        let cwd = str(s["cwd"])
        guard !app.isEmpty && cwd.hasPrefix("/") && FileManager.default.fileExists(atPath: cwd, isDirectory: &isDir) && isDir.boolValue && open(["-g", "-b", app, cwd]) else { break }
        // VS Code hands a link to its front window, which is now the folder's, so with Lantern's extension installed (vscode/)
        // that window then shows the terminal whose shell runs the session. Without it, VS Code would offer to find it online.
        if app == "com.microsoft.VSCode", let shell = terminal?.shell,
           (try? FileManager.default.contentsOfDirectory(atPath: HOME + "/.vscode/extensions"))?.contains(where: { $0.hasPrefix("lantern.focus-") }) == true {
            _ = open(["-g", "vscode://lantern.focus/focus?pid=" + shell])
        }
        return activate()
    case "rex": // its panes run under its server, not under the app, so the app isn't among their ancestors
        return bringForward(REX_APP)
    case "Hyper": // Lantern's Hyper plugin (hyper/) shows the tab or pane, when it's installed
        if let shell = terminal?.shell { showHyperSession(shell) }
    default: // kitty only takes remote commands when its kitty.conf allows them (allow_remote_control, listen_on)
        if truthy(s["kitty"]) && truthy(s["pane"]), let bundle,
           run(bundle + "/Contents/MacOS/kitten", ["@", "--to", str(s["kitty"]), "focus-window", "--match", "id:" + str(s["pane"])]).ok { return activate() }
    }
    return activate()
}

extension LanternServer {
    // MARK: finding a session's iTerm tab when hooks haven't told us (seeded, or quiet since a restart)

    func findIterm(_ id: String, _ done: @escaping (String?) -> Void) {
        DispatchQueue.global().async {
            // the separator is set outside the tell block: inside it, the word `tab` means iTerm's tab object, not a character
            let list = run("osascript", ["-e", """
                set out to ""
                set sep to character id 9
                if application "iTerm2" is running then
                  tell application "iTerm2"
                    repeat with w in windows
                      repeat with t in tabs of w
                        repeat with ss in sessions of t
                          set out to out & (unique id of ss) & sep & (name of ss) & linefeed
                        end repeat
                      end repeat
                    end repeat
                  end tell
                end if
                return out
                """])
            if !list.ok { print("findIterm: osascript failed") } // its error is in the log just above
            let tabs = list.out.components(separatedBy: "\n").map { $0.components(separatedBy: "\t") }.filter { UUID_RE.test($0[0]) }
            let pids = claudePids()
            var tabOf: [String: String] = [:], dirOf: [String: String] = [:]
            if !pids.isEmpty {
                for line in run("ps", ["-E", "-p", pids.joined(separator: ","), "-o", "pid=,command="]).out.components(separatedBy: "\n") {
                    let pid = line.trim.split(whereSeparator: \.isWhitespace).first.map(String.init) ?? ""
                    if let tab = Re("ITERM_SESSION_ID=\\S*?([0-9A-F-]{36})", .caseInsensitive).match(line)?[1] { tabOf[pid] = tab }
                }
                var pid = ""
                for line in run("lsof", ["-a", "-d", "cwd", "-p", pids.joined(separator: ","), "-Fpn"]).out.components(separatedBy: "\n") {
                    if line.hasPrefix("p") { pid = String(line.dropFirst()) }
                    if line.hasPrefix("n") { dirOf[pid] = String(line.dropFirst()).projectName }
                }
            }
            DispatchQueue.main.async {
                guard let s = self.sessions[id] else { return done(nil) }
                let tabTitle = { (name: String) in Re("\\s*\\(claude\\)$").replace(Re("^[^A-Za-z0-9_(]+").replace(name, ""), "").trim } // "✳ Some title (claude)" -> "Some title"
                // 1. Claude Code puts the session title in the tab name
                if truthy(s["title"]), let hit = tabs.first(where: { $0.count > 1 && tabTitle($0[1]) == str(s["title"]) }) { return done(hit[0]) }
                // 2. Otherwise: the terminal `claude` in this session's project folder whose tab no other session can claim
                if pids.isEmpty { return done(nil) }
                let others = self.sessions.items.filter { $0.0 != id }.map(\.1)
                var claimed = Set(others.compactMap { o in truthy(o["iterm"]) ? str(o["iterm"]) : nil })
                for t in tabs where t.count > 1 && others.contains(where: { truthy($0["title"]) && str($0["title"]) == tabTitle(t[1]) }) { claimed.insert(t[0]) }
                let left = pids.filter { dirOf[$0] == (s["project"] as? String) && tabOf[$0] != nil && !claimed.contains(tabOf[$0]!) }.map { tabOf[$0]! }
                done(left.count == 1 ? left[0] : nil)
            }
        }
    }
    /// Finds each listed session's tab in turn, since each one found is claimed from the next.
    func findItermTabs(_ ids: [String], _ done: @escaping () -> Void) {
        guard let id = ids.first else { return done() }
        findIterm(id) { tab in
            if self.sessions[id] != nil { self.sessions[id]!["iterm"] = tab ?? NSNull() }
            self.findItermTabs(Array(ids.dropFirst()), done)
        }
    }

    // Mark each session the Claude app started from another live session with its parent, so its moth orbits the parent's.
    func linkSpawned() {
        DispatchQueue.global().async {
            let links = spawnLinks()
            DispatchQueue.main.async {
                var changed = false
                for (id, s) in self.sessions.items {
                    let parent: Any = links[id].flatMap { self.sessions[$0] != nil ? $0 : nil } ?? NSNull()
                    if str(s["parent"]) != str(parent) { self.sessions[id]!["parent"] = parent; changed = true }
                }
                if changed { self.broadcast() }
            }
        }
    }
}

/// This Mac's tailnet DNS name (lowercased, no trailing dot), from the Tailscale CLI; nil when Tailscale isn't installed or running.
/// LANTERN_TAILSCALE names another CLI, which the tests use.
func tailnetDNSName() -> String? {
    let app = "/Applications/Tailscale.app/Contents/MacOS/Tailscale"
    let cli = ProcessInfo.processInfo.environment["LANTERN_TAILSCALE"] ?? (FileManager.default.isExecutableFile(atPath: app) ? app : "tailscale")
    let r = run(cli, ["status", "--json"], timeout: 5)
    guard r.ok, let me = (parse(Data(r.out.utf8)) as? JSON)?["Self"] as? JSON, let name = me["DNSName"] as? String else { return nil }
    let trimmed = name.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "."))
    return trimmed.isEmpty ? nil : trimmed
}
