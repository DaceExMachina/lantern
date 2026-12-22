# Setting up Lantern

The [README](../README.md#install) has the one-line install. This page has the details, plus the other ways to run Lantern.

- [What the installer does](#what-the-installer-does)
- [Download the app instead](#download-the-app-instead)
- [Terminals and click to focus](#terminals-and-click-to-focus)
- [The iTerm2 toolbelt](#the-iterm2-toolbelt)
- [The screensaver](#the-screensaver)
- [GitHub status](#github-status)
- [Settings](#settings)
- [Known limits](#known-limits)

## What the installer does

```bash
git clone https://github.com/DaceExMachina/lantern && node lantern/install.js
```

First it backs up `~/.claude/settings.json` (or the one in `CLAUDE_CONFIG_DIR`) and adds an async `curl` hook, tagged `#lantern`, for every Claude Code event. If Lantern isn't running, a hook gives up after a second without a peep, so Claude Code never waits on it.

Then it builds the app and the screensaver from source with Xcode's command line tools. It signs them for your Mac alone, so you don't need an Apple developer account, installs them in `~/Applications` and `~/Library/Screen Savers`, and sets the app to open at login.

If you have iTerm2, it also copies the panel script into iTerm2's AutoLaunch folder. [The iTerm2 toolbelt](#the-iterm2-toolbelt) covers switching it on.

It also builds the page with `npm install` and `npm run build`, which needs Node 20.19 or 22.12 and up. The app serves that build (`dist/`) straight from the folder you cloned, so keep that folder, and it rebuilds the page itself when files change. A `git pull` brings in new looks within a second or two. After a pull that changes `package-lock.json`, run `npm install` in that folder.

Running the installer again is safe, since it replaces whatever it installed last time. To undo all of it (your Claude Code settings get backed up first):

```bash
node lantern/install.js uninstall
```

## Download the app instead

Each [GitHub release](https://github.com/DaceExMachina/lantern/releases) has a prebuilt `Lantern.zip` for Apple silicon Macs on macOS 13 or later. Unzip it and move `Lantern.app` to `~/Applications`. To cut a new release, run the release workflow from the repo's Actions tab: it bumps the version and attaches a fresh `Lantern.zip`. On an Intel Mac, use the installer, which builds the app for you.

The app runs the server, but Claude Code still needs hooks to tell it about your sessions, and only the installer adds those. Run it after you've moved the app in. Without Xcode's command line tools, it keeps the app you downloaded and adds just the hooks and the iTerm2 panel.

The download isn't signed with a paid Apple developer ID, so macOS blocks it the first time you open it:

1. Open `Lantern.app`. macOS says it can't check it for malicious software. Click Done.
2. Open System Settings > Privacy & Security, scroll down to Security, and click Open Anyway next to the Lantern message.
3. Confirm with your password or Touch ID. After that it opens normally.

The installer skips all of this, because macOS doesn't quarantine an app built on your own Mac.

## Terminals and click to focus

Clicking the header of a moth's card brings its session to the front. How it does that depends on where the session runs:

| Where the session runs | What a click does |
|---|---|
| iTerm2 | Selects its tab. Sessions from before a Lantern restart are matched by tab title. |
| Terminal | Selects its tab, found by the session's tty. |
| Rex | Shows its session and tab in the Rex app and focuses its pane, with the `rex` CLI. The app needs Remote Control switched on in its settings. |
| The Claude desktop app | Opens that session in the app. |
| VS Code | Brings forward the window with the session's folder, and selects its terminal if [Lantern's extension](guide.md#vs-code-and-hyper-companions) is installed. |
| Cursor and other VS Code forks | Brings forward the window with the session's folder, or opens one. |
| WezTerm | Activates its pane with `wezterm cli`. |
| kitty | Focuses its window with `kitten @`, if `allow_remote_control` and `listen_on` are set in kitty.conf. Otherwise it brings kitty forward. |
| Hyper | Selects its tab and pane, if [Lantern's plugin](guide.md#vs-code-and-hyper-companions) is installed. Otherwise it brings Hyper forward. |
| Ghostty and anything else | Brings the terminal app forward. |

The first click in iTerm2 or Terminal makes macOS ask whether Lantern may control it. Say yes. Sessions started before you installed or updated Lantern send less detail, so until you restart them, a click may only bring their app forward.

Using a terminal Lantern doesn't know yet? [CONTRIBUTING.md](../CONTRIBUTING.md#adding-a-terminal) shows where to add it.

## The iTerm2 toolbelt

1. Turn on iTerm2's Python API (Settings > General > Magic).
2. The installer copies `iterm/lantern.py` to `~/Library/Application Support/iTerm2/Scripts/AutoLaunch/`. If you installed iTerm2 afterwards, run the installer again.
3. Run it once from Scripts > AutoLaunch > lantern.py, and accept the Python runtime download.
4. Choose View > Toolbelt > Show Toolbelt, then tick Lantern.

## The screensaver

Choose Lantern in System Settings > Wallpaper > Screen Saver, under Other. It shows the live page full screen, so the app has to be running.

macOS keeps a screensaver's process running after the screensaver ends. Lantern unloads its page at that point and quits the process a couple of seconds later, so nothing keeps drawing in the background. macOS starts a fresh one next time.

With more than one display, the biggest gets the lantern and the rest get the background and drifting specks. The light spills across onto the other displays, lined up with where they actually sit. The screensaver shows whichever lantern you picked in any other Lantern window.

If the page stops drawing (the server isn't answering, its web process crashed, or the GPU reset), the screensaver loads it again, waiting a little longer each time, up to 30 seconds. To see what it did, for example after a black screen:

```sh
log show --predicate 'subsystem == "com.lantern.screensaver"' --last 1h
```

The screensaver and the page are updated together, so after updating Lantern, run the installer again (or `sh screensaver/build.sh` from the same checkout the app serves the page from).

## GitHub status

GitHub status is optional. Turn it on and fireflies take on the colour of what each PR needs, and [PRs adrift](guide.md#fireflies-and-prs-adrift) show up.

Open the settings menu (the compass icon at the bottom right) and click **Connect an account** under GitHub. Lantern shows a code. Enter it at github.com/login/device and approve Lantern's GitHub App, [lantern-connect](https://github.com/apps/lantern-connect).

The app can only read pull requests, checks and statuses, and only on accounts and orgs where it's installed. [Install it](https://github.com/apps/lantern-connect/installations/new) on your account and any orgs whose PRs you want to see (the settings menu links there too). An org admin may need to approve. Lantern keeps the token in your macOS Keychain, and you can connect more than one account. Disconnecting deletes the token from the Keychain. To cut Lantern off completely, revoke the app in your GitHub settings.

Every two minutes Lantern asks GitHub, once per account, for your open PRs and the reviews requested from you. Merged and closed PRs drop out. If [firefly](https://github.com/DaceExMachina/firefly) is running on your Mac (at `127.0.0.1:8788`, or wherever `FIREFLY_URL` points; set it empty to turn this off) and its GitHub App is subscribed to pull request, review, comment and check events, changes show within a few seconds. The two-minute check keeps running as the backstop.

Rather use your own `gh`? With no account connected, turn it on with:

```bash
curl -H 'Content-Type: application/json' -d '{"github":true}' http://127.0.0.1:7717/settings
```

It runs read-only `gh api graphql` queries from each session's folder, and only in folders that are git repos, so each folder uses whichever account `gh` picks there. Lantern looks for `gh` at `LANTERN_GH`, then `~/.local/bin/gh`, then Homebrew's.

## Settings

Lantern keeps its settings in `settings.json` in `~/Library/Application Support/Lantern`, and the settings menu handles most of them, including quiet from, quiet until, the day rollover (when a stats day starts), and the ribbon colour. You set the few below by hand. The app reads them at startup, so quit and reopen it after an edit.

| Setting | Default | What it does |
|---|---|---|
| `port` | `7717` | The server's port. Run the installer with `LANTERN_PORT=7718` to set it: it writes it here and points the hooks, the iTerm2 panel and the screensaver at it. |
| `claudeDir` | `~/.claude` | Claude Code's config folder. The installer writes it from `CLAUDE_CONFIG_DIR`. |
| `githubLogin` | gh's own account | Whose review requests the reviews list shows, for a `gh` whose account for a folder is an agent's rather than yours (a wrapper that picks a token by folder, say). Only requests addressed to that login count, not to a team it is in. Also set live with `curl -H 'Content-Type: application/json' -d '{"githubLogin":"you"}' http://127.0.0.1:7717/settings`. |
| `supervisorPattern` | `"supervisor\|orchestrat"` | A regular expression, ignoring case, for agent types that fly as supervisors (a size up). |

A review's priority (0 highest, 1 high, 3 low; 2 is normal and isn't stored) can be set for one PR from a shell, without sending the whole `reviewPriority` map the page does. `2` or `null` clears it, a bad value or a URL that isn't a GitHub PR's gets a 400, and open pages update live:

```bash
curl -H 'Content-Type: application/json' -d '{"url":"https://github.com/o/r/pull/1","priority":0}' http://127.0.0.1:7717/desk/priority
```

To read them, look at `reviewPriority` in `settings.json`, or in the `settings` event from `curl -N http://127.0.0.1:7717/events`.

`LANTERN_PORT` in the environment beats the file, as in `open --env LANTERN_PORT=7718 ~/Applications/Lantern.app`.

## Known limits

- **Lantern is macOS only.** The app, its server, the screensaver and click to focus all need a Mac, and the installer won't run anywhere else.
- **Claude Code versions.** Tested with 2.1.302. The installer registers hooks for newer events such as `PermissionRequest` and `PostCompact`, which a much older Claude Code may not know (see [troubleshooting](troubleshooting.md#claude-code-complains-about-the-hooks)).
- **The prebuilt app is Apple silicon only.** On an Intel Mac, the installer builds it from source.
- **The screensaver leans on WebKit settings Apple doesn't document.** It's tested on macOS 26.
- **GitHub status is github.com only.** A session owns a PR when it ran `gh pr create` in Bash, so PRs opened through an MCP tool or the website aren't linked to a session.
- **Resuming a ghost moth's session opens a new Rex session while the Rex app is open, and iTerm2 otherwise**, whatever terminal you use.
- **The card reads English.** Any sentence ending in "?" counts as a question (a full-width "？" doesn't), and the `**You:**` and `**Blocker:**` footer lines are matched in English.
- **Local processes are trusted.** The server listens on 127.0.0.1 only and answers only requests addressed to 127.0.0.1 or localhost, or to this Mac's own tailnet name (so `tailscale serve` to your phone keeps working; Lantern asks the Tailscale CLI for the name), but it has no auth token, so any process running as you on your Mac can send it events and press its buttons. That's fine on a single-user Mac.
