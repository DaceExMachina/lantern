# Lantern guide

What everything on screen means. Installing and settings live in [setup](setup.md).

- [Moths and the lantern](#moths-and-the-lantern)
- [Cards, clicks and snooze](#cards-clicks-and-snooze)
- [Fireflies and PRs adrift](#fireflies-and-prs-adrift)
- [Session text on the paper](#session-text-on-the-paper)
- [Picking a lantern](#picking-a-lantern)
- [Stats, badges and the recap](#stats-badges-and-the-recap)
- [Quiet hours](#quiet-hours)
- [The app](#the-app)

## Moths and the lantern

The flame grows brighter with every session that's working, and five or more lights it fully.

Each big moth is a session. It keeps its own patch of the dark, trails a thread of light back to the lantern, and its wingbeat drifts between a top-down and a side view. Small moths are subagents, circling the session that started them. Supervisor agents fly a size up: any agent type matching `supervisor` or `orchestrat`, or your own `supervisorPattern` (see [settings](setup.md#settings)).

Side sessions orbit their parent. When the Claude desktop app starts one session from another, the new one flies as a slightly smaller, untethered satellite around its parent's moth. While the parent is alive, the side session reports to it instead of to you. So when it finishes, it keeps orbiting, its card says "reported back", and it never turns the lantern violet. The parent's card lists its side sessions alongside its agents.

When a session needs you, its moth lands on the lantern, folds its wings and keeps its own colour, and the flame, paper and glow all shift to violet. A session that's only waiting on its own background agents stays in the air. Once that work goes quiet (no agent heard from for five minutes, no background task younger than half an hour), it lands like any finished turn. If it also asked you something, it lands. The same goes for a session that finished its turn without asking you anything while a check run is still going on one of its PRs: its card says "waiting on CI" and it stays up until a GitHub refresh sees the checks done, then lands. A commit status left pending doesn't count, since one can be waiting on a person (a label to add, say), and a check run stuck in the queue lets it go after half an hour. This needs [GitHub status](setup.md#github-status) on.

Landed moths get fidgety. Now and then one takes a slow breath, opening its wings and closing them again. After 15 minutes it gets restless and sometimes hops off the paper.

On the pillar candle, a moth whose PR has failing checks (its red firefly) flies too close to the flame about once a minute. There's a puff and a few sparks as it touches, then it darts about with its wing tips smoking and its wings a little charred, and settles back down. The whole thing takes about 20 seconds, and it keeps at it until the checks pass. Only a session's own moth drifting near home gets scorched, side sessions included. A landed moth, one flying off and a subagent never do, and a moth that lands before it reaches the flame skips it. It needs [GitHub status](setup.md#github-status) on, and quiet hours don't stop it. Every window scorches the same moth at the same moment.

A few smaller things to watch for:

- Threads pulse with a little glow each time a session or one of its agents runs a tool.
- When one session sends another a message, the sender glows gold, a gold pulse runs down its thread to the lantern and up the other's, and the receiver glows gold too. Only that a message went is shown, never what it said.
- In focus mode, messages between the focused session and its agents, and an agent's report when it finishes, glow gold on their moths the same way: the sender as it sends, then the receiver. Agents have no thread, so that's all. Outside focus mode these messages show nothing.
- Each session gets its own colour, one of twelve spread around the colour wheel, so you can tell moths apart. The same colour marks it in the system dropdown (the CPU and RAM readout at the top left) and on its cards.
- A singed moth (grey) means the turn ended with an API error.

The scene stretches to fill any window shape, wide, tall or square, and the lantern stays the same size in the middle.

## Cards, clicks and snooze

Hover a session's moth for a quick card: its name and status, one line of what it's doing or asking, and a count of its agents and PRs. It's a tooltip, gone a moment after the pointer leaves the moth.

Click the moth for its full card, which stays open until you click somewhere else, press Escape, or keep the pointer away from it and its moth for two seconds. Click the moth again to put it away. The top says what it needs from you: its questions, and its "You:" line (from a `**You:**` status footer, or else the last paragraph of its final message). Below, under Running, are its agents and the shell commands it left going, then its PRs as chips, or as a list with the arrow. Click an agent to read it in full. Past five agents, click "more" for the rest. The card stays exactly where it opened, however the moth wanders or the lantern sways, until you put it away.

Double-click the moth, or click the card's header, to open the session. Click the card's status to snooze it. Ghost moths and wisps work the same way: hover for a quick card, click for the full one, double-click to act (see Fireflies and PRs adrift).

To keep a session in view, click the pin on its card. It opens in full in a sidebar on the right, and you can pin as many as you like. Click a pin again to let that session go. When a pinned session ends, it stays there, dimmed. Pins need a window at least 800 pixels wide.

To work on one session without the others in the way, click the focus button (the square of corners, just left of the bookmark) on its card. That moth becomes the only one on the lantern: every other session's moth steps back as a ghost moth, drifting off the lamp, and their fireflies and the review fireflies round the lamp turn to wisps. Only the focused moth can be hovered or clicked. Its side sessions and fireflies carry on as usual. Its own agents stop circling and gather just past its moth, on the far side from the lamp, at least a supervisor's size, and an agent one of them started gathers just past that agent's moth. Near an edge of the window they turn round their moth to stay on screen. The other sessions' agents step back with them, as smaller ghost moths. The lantern's flame and colour follow the focused session alone, and the review fireflies round the lamp slow right down. Click the button again, or press Escape, to bring everyone back. Focus mode also ends when its session does. It belongs to the window you turned it on in and doesn't survive a reload.

To come back to a session later, click the bookmark beside the pin. A ghost moth's card has one too, for a session that has already ended. Your bookmarks are listed under the bookmark button at the bottom right, beside stats, the most recently active first, each with its folder, whether it's running, and when it was last active. Hovering a bookmark turns the lantern down and lights up its moth or ghost moth, if it has one on screen, and the other moths go grey and faint; hovering a session in the system dropdown does the same. Click a bookmark for that moth's or ghost's card. Double-click it (or press Enter) to bring a running session to the front, or to resume one that has ended in a new terminal with `claude --resume` in its folder, the way double-clicking a ghost moth does. The cross removes a bookmark. Bookmarks are shared by every window and survive a restart. The iTerm2 panel and the screensaver have no room for the button.

Click the header of a moth's full card to bring its session to the front: its terminal tab, or the session itself in the Claude desktop app. [Setup](setup.md#terminals-and-click-to-focus) lists what a click does in each terminal. In VS Code and Hyper, a small companion lets the click pick the exact terminal (see below). "N need you" in the footer opens whichever session has waited longest, then the next one. "N snoozed" steps through its sessions the same way.

Right-click a moth, or shift-click it, to snooze it. When it waits, it rests on the lantern in a plain, pale indigo (its own colour is for moths that need you), breathing out the odd z, and doesn't turn the light violet. It stays snoozed until you wake it, however much the session does in between, which is handy for a chat you only drop into now and then. Right-click or shift-click it again to wake it. A snooze survives a restart. The footer counts snoozed sessions, along with every waiting one during quiet hours.

### VS Code and Hyper companions

VS Code and Hyper can't be driven from outside, so Lantern ships a tiny companion for each. With it installed, a click brings forward the exact terminal running the session, even with several in one window. Without it, a click brings forward the window for the session's folder (VS Code) or the app (Hyper). Each companion takes only the process id of the terminal's shell and does nothing else. Install one from a checkout of Lantern:

- **VS Code**: run `scripts/install-vscode`. It installs the Lantern focus extension with VS Code's `code` command (set `CODE` to use another build's). The first click asks "Allow 'Lantern focus' extension to open this URI?". Tick "Do not ask me again" and click Open. VS Code forks such as Cursor keep today's behaviour.
- **Hyper**: open Hyper once, then run `scripts/install-hyper`. It copies the plugin to `~/.hyper_plugins/local/lantern` and adds `lantern` to `localPlugins` in `~/.hyper.js`. Restart Hyper (or choose View > Reload in each window) to load it.

Run the script again after updating Lantern.

Forgot what something means? "What's what?" at the bottom of the settings menu has the short version of this page.

## Fireflies and PRs adrift

Fireflies hang around a session's moth, one for each open PR it owns, up to ten. Hover the cluster and you get the session's card, PRs and all. They're always lit, each one slowly brightening and dimming on its own rhythm, and their glow lights the air behind the lantern and moths.

A session owns a PR when it, or one of its agents in any worktree, created it with `gh pr create`. It also owns its branch's PR when it's the only session in that folder. Merely mentioning a PR doesn't count. Without GitHub status, a firefly appears when the "You:" line points at one of those PRs.

A moth always keeps to one side of the lantern, and lands on that side, facing its home, as high up the paper as its home sits round the lantern, so landed moths spread out and their threads don't cross. While it's landed, a dotted line in its thread colour ties it to one of its fireflies back home.

With [GitHub status](setup.md#github-status) on, fireflies show what each PR needs:

| Colour | PR |
|---|---|
| Green | Ready to merge |
| Red, pulsing faster | Failing checks |
| Orange | Changes requested |
| Gold | Feedback waiting: a reviewer (not a bot) had the last word, in a review or a comment, since your latest push. Pushing, replying or an approval clears it |
| Pale yellow | Draft |
| Blue | Waiting on review |

A new PR's firefly flies in from the window edge nearest its moth. When one turns green it flashes. When a PR merges, its firefly flares and shakes, loops, then zooms off the window on the side away from its moth. A closed PR's firefly dims and drifts off the nearest edge. Reviews requested from you circle the lantern in the colour of their PR's state; hover one for its PR, and double-click to open it. The footer's bottom left shows how many there are, and opens a list of them. Each row has a priority control at its right: double caret up is highest, caret up is high, caret down is low, and normal, the default, shows nothing until you hover or focus the row. Click it and a small picker of the four floats over it, like a pop-up menu: stacked with highest at the top and low at the bottom, normal a dash, and the current choice (marked) sitting right over the button. One click sets it, and Up and Down move between the four. Escape, a click elsewhere in the list, or scrolling the list closes the picker without a change. The list sorts by priority, highest first, then by what needs you most, and re-sorts only once you have chosen, so rows don't move while you pick. PRs stacked on one another stay together, whatever tool made them, or none: a PR whose base branch is another listed PR's branch, in the same repo, sits one step in under the stack's first PR, with a line tying them together, and the rest of the chain follows in order at that same step. The whole stack sits where its most pressing PR would. A PR whose parent isn't in the list starts its own stack. Priorities are saved in settings.json under `reviewPriority` (each PR's link and its priority, 0 highest to 3 low), so they survive a restart, and one is dropped once its PR leaves the list. Open PRs that someone else made and assigned to you circle the lantern and join the list too, marked "assigned" (one that also asks for your review shows once, unmarked).

PRs adrift are your open PRs that no session owns, shown as wisps, whatever their age (the stats count only the ones nobody has touched for a week). They drift low in the scene as wisps, pale ghost fireflies in a washed-out shade of their PR colour. The oldest sit lowest and dimmest, and every so often one slowly brightens and fades again. Up to 50 drift on their own, and the rest gather into a faint cloud with a count. Hover a wisp for a quick look at what it needs, click it for its full card, which says which session made it, and double-click it to open the PR. A wisp whose PR belongs to a session shows that session's card instead, and behaves like that session's moth (or its ghost, below). When someone touches the PR again, its wisp rises away.

Ghost moths drift behind the wisps: pale, nearly see-through moths for the old sessions that made some of those PRs, flapping like the living ones. Their wisps circle them. Up to eight show, the most recently active first, and older ones sit lower and fainter. Hover one for a quick look, and click it for its full card: the session, when it was last active, and its PRs adrift. Double-click it, or click the card's title, to resume that session in a new terminal, running `claude --resume` in its folder: a new Rex session while the Rex app is open, else a new iTerm2 tab. The ghost flies off at the double click, its wisps with it, and the session's own moth flies in once it's live, its PRs now its fireflies. If the session never turns up within 45 seconds, the ghost flies back.

PRs adrift need GitHub status, and "show PRs adrift" in the settings menu hides them.

The fireflies circling the lantern itself, and the reviews button at the footer's left, are PRs waiting on your review, or assigned to you. Switch "review requests" off in the settings menu to hide them. Lantern then stops asking GitHub for them too.

The reviews list also holds your review desk's notes. The desk is a Claude session you start with `/review-desk`: it audits each PR asked of you before you review it, notes the comments that mention you with a draft reply, and keeps track of new posts on PRs you have reviewed or commented on (follow-ups), even when nobody is asking for your review. A request the desk has notes on shows how the audit stands beside its title: while the desk is still at it, a pulsing "Queued" or "Reviewing…" pill with the row tinted, so it reads as not ready for you yet (the pulse stops if your Mac is set to reduce motion); failed; or once ready its findings counted by severity (a coloured dot each: blocker, major, minor, nit, and grey for any other), or "clean". A mention or a follow-up (with a speech bubble and how many posts) gets a row of its own while the desk has a question or a draft reply for you on it, and a PR already flying as a moth's firefly joins the list too once the desk has something on it. A review whose request has gone (you reviewed it, or it was withdrawn) leaves the list, since Lantern can't tell whether you read its notes through Claude. Any of these rows can take a priority. Once the PR merges or closes, the desk marks its record and the PR leaves the list altogether (Lantern doesn't show merged or closed PRs).

Click a row with notes to open them in a panel over the list: the verdict, the findings worst first (each file and line links to that spot in the PR's diff), what is being asked of you (with a link to the exact comment that asks it, when the desk has one) with the desk's draft reply and a button to copy it, and the recent posts, newest first. Each finding has a checkbox, all ticked to start. An "Ask the desk to post 3" button at the far right of the actions row (the count follows your ticks, and there is no button while nothing is ticked) asks the review desk to write a review from the ticked findings and post it, with anything you type in the note field above the row. Lantern posts nothing itself: firefly hands the request to the session that holds its inbox (`firefly own --inbox`) as an `inbox-desk-post-findings` event, and if no session holds it, the panel says so beside the button and nothing is sent. The button reads "Sending…" until the desk writes the review's link into its notes (or, if it decides not to post, its reason as `postError`, which shows instead). After three minutes with neither, the panel says the desk hasn't answered yet and the button comes back. Once the desk posts, a link to the review shows beside where the button was, and those findings show as posted and aren't offered again until the desk audits new commits. In the actions row, "Open on GitHub" opens the PR, "Talk it over" brings up the desk's own session (shown while it runs), and "Dismiss" hides the notes until there is something new on the PR. The desk's own file is never deleted. A row without notes opens the PR on GitHub, as before.

Click a finding's title to step into it: the finding on its own, with its severity, its file and line linked into the diff, its title, the desk's longer explanation (or its one-line detail when there isn't one), the code it cites, and anything else the desk wrote on it. "All findings" at the top left, or Escape, steps back to it in the list. The code is the PR's change around the cited lines: added lines green, removed lines red, numbered on the old and new side, coloured by the file's language, with a bar beside the cited lines. When the finding is about code the PR didn't change, it's the file as it was at the commit the desk audited, fifteen lines either side, instead. Lantern fetches both through the same GitHub account it posts reviews with, the first time you open a finding on that PR, and keeps them until it restarts. When it can't get either (no account can see the repo, or the file is too big), the finding keeps just its text and its link to the diff.

Each finding in a desk record has a `severity`, a `title` (the claim, in a line), a `detail` (a sentence the list shows), and usually a `file` and a `line` (a number, or a range like `4-9`). It can also have an `explanation`: a few paragraphs of Markdown on what's wrong, why, a concrete case that breaks, and the fix, with inline code and short code blocks. The finding's own view shows it in place of the detail. Lantern shows it with no raw HTML and no images, and only http(s) links, which open in your browser. Any other text or number field on a finding shows at the bottom of its view.

### Links into the panel

A link opens the panel on one PR's notes, in the Lantern window, which comes to the front (the desk puts these in its chat, so you can click straight from your terminal or the Claude app):

```
lantern://review/<owner>/<repo>/<pr>#finding-<i>
lantern://review/<owner>/<repo>/<pr>#summary
lantern://review/<owner>/<repo>/<pr>#ask
lantern://review/<owner>/<repo>/<pr>
```

`<i>` counts from 0 in the order of the record's `findings`, whatever order the panel lists them in. A finding link opens that finding on its own, as if you had clicked it, and "All findings" steps back to the list. A summary or ask link scrolls the notes to it and outlines it. With no anchor, or one past the last finding, the notes open at the top. A PR the desk has no notes on, or a link that doesn't fit the pattern, opens the reviews list instead. Clicking one opens Lantern (launching it if it isn't running), whatever app the link is in; any app can send a `lantern://` link, so anything that doesn't fit the pattern is dropped.

The link goes to your browser first. Lantern answers with a small page that hands the PR and anchor back and closes its own tab, and the Lantern window opens the notes. If your browser won't let the page close itself, the tab says "Opened in Lantern" and you can close it.

## Session text on the paper

On the book-page barrel and the round chōchin, paragraphs your sessions wrote wrap round the paper like print on a drum or a globe. They squeeze as they turn toward the sides and vanish round the back, on the rows between the wires. On the chōchin they also squash toward the top and bottom, where the paper curves away. A new one fades in every twenty seconds or so and lingers for about a minute, overlapping the others. Some are printed on the inside, mirrored. They read best near the flame.

Only plain sentences make it onto the paper. Lantern drops anything with code, a link or path, a number, a name (a capitalised word past the first), or talk to or about you, and it keeps the words in memory only. Besides the sessions running now, it reads the newest few transcripts when it starts, ended sessions included. With nothing to show, the paper stays blank.

"show session text" in the settings menu turns it off. The words fade out, and Lantern stops reading and keeping them until you turn it back on.

## Picking a lantern

The settings menu (the compass icon at the bottom right) has four lanterns: the book-page barrel, a round chōchin, a brass Moroccan lantern and a pillar candle. The barrel is the default. Every window, the iTerm2 panel and the screensaver share the choice, so they all switch together.

The pillar candle is ivory wax on a bronze altar candlestick, wound with a grapevine and purple grapes, on a marble pedestal the vine climbs. It stands on its own foot, so it has no string or chain and doesn't sway in the wind. Moths that need you land on the wax. Its bare flame throws sparks, like the Moroccan's, and the room below the candle's rim sits in its shade. The flame shines on the candlestick too, with glints on the brass that slide as it leans and brighten as it flickers, a reflection in the molten pool at the crown, a highlight on each grape's near side and a warm patch on the marble round the foot. The air above it shimmers and carries dust up, and every minute or two a thin curl of smoke leaves its tip and fades over about 6 seconds, at the same moment in every window. It has no paper, so it shows no session text.

The same menu holds "notify when a session waits", the PRs adrift and session text switches (session text is greyed out on the Moroccan and the candle), the barrel's ribbon colour (a handful of swatches, greyed out on the other lanterns), quiet from, quiet until and the day rollover, and GitHub.

## Stats, badges and the recap

The chart button beside the settings button opens your stats, read from the app's event log.

A day in the stats starts at midnight, or at the time in "day rollover" in the settings menu. Set it later, say to 8am, and work past midnight still counts toward the day it belongs to: a day running from 8am Saturday to 8am Sunday is Saturday. Everything that counts days goes by it: the panel's today and week, badges, warm streaks, and the recap's today and yesterday.

The headline is two numbers. **Lantern warmth** is the share of the time Lantern ran, outside quiet hours, that no session was waiting on you. **Moths flying** is the share of your sessions' time, added up across sessions, not spent waiting on you, so two sessions running for an hour count as two hours. A snoozed wait still counts as waiting. Below the graph you'll find how quickly you answered, PRs merged and in flight, and stale PRs.

The day ribbon runs from your first session to now in three strips. The top one counts the sessions alive, stacked by state in the moths' own colours: whitish for working, indigo for waiting, the paler purple of a snoozed moth for waits you snoozed (by hand or with quiet hours), and the near-grey of a resting idle moth for the rest. The middle blends those colours by the share of moths flying. The bottom one is the lantern itself: warm, violet, or dim in quiet hours. Ticks along the bottom mark sessions starting. Hover the ribbon, or touch and drag along it, and a line follows you while the headline and legend show that moment: the lantern's state (warm, waiting or quiet) and the share of moths flying up top, and the time and sessions working, waiting, snoozed or sleeping, and idle below. Away from it, they show the day's totals. The week before sits underneath as mini ribbons.

Badges come from the log too: Warm all day, Clear night, Small batches, Revived, Ghostbuster, Séance, Lights Out, warm streaks, Haunted, Restless spirits, Light Pollution, Swarm Season, Hive Mind, Purple Rain, Ghosted and Snooze Button Champion. None of them are sorted into good or bad, so what each one means is up to you. The panel shows this week's, and **All badges** lists every one. Hover or tap a badge for what it is, how to earn it and when you last did. A tap keeps it open.

When you earn a badge, a swarm of fireflies in the lantern's colours flies in from the sides and packs into a glowing pill near the top with its name, holds for a few seconds, then scatters back out. Click the pill to open the stats panel on that badge. Several badges play one after another. There's no flash in quiet hours or on the screensaver, and the iTerm2 panel shows a smaller one with just the name. To see it without earning anything, open the page with `?demoBadge=hive_mind` (a comma-separated list plays a queue) or run `lanternBadge('hive_mind')` in the console. A few knobs can be added there too. Two speeds, in screen pixels per millisecond as they look in a 1024x768 window: `flySpeed` for flying in and off (0.4 by default) and `swarmSpeed` for the slow drift round the pill (0.002). And `jostle` for how much they swirl and wander about while the pill holds (1 by default). For example: `?demoBadge=hive_mind&flySpeed=0.3&jostle=2`. A slower fly speed takes longer to arrive, so the flash runs longer.

The daily recap opens by itself when quiet hours start. If you miss that, it shows up as yesterday's recap the first time you look at the lantern the next day. It opens once a day across all your windows, and never in the iTerm2 panel or the screensaver. You get the day's ribbon, lantern warmth and moths flying, answer time, fireflies merged and left open, how the stale PR count changed, the badges you earned, your warm streak, and the day's sessions as a small constellation, one star per session, bigger the longer it ran. The recap's ribbon has the same hover line and legend as the stats panel. In the constellation, a session sits higher and whiter the more of its time it spent not waiting on you, and lower and more indigo the more it waited. Hover a star for that session's day in a card just below the recap: when it ran, how warm it was, its waits, its PRs and its folder. Click or tap a star to pin its card, so you can click its PRs or its title (which takes you to the session while it's still running). Click the star again, click empty space or press Escape to let it go. With "notify when a session waits" on, it sends a notification too. To see any day of the past week, click it in the stats panel's week, or click **recap** next to Today.

## Quiet hours

The moon in the footer snoozes everything on every display until 8am, or the time in "quiet until" in the settings menu. Switch "quiet until" off and quiet lasts until you click the moon again. Either way, click it to end quiet early. Wisps and ghost moths keep drifting through it.

To have quiet come on by itself every night, switch "quiet from" on in the settings menu and pick a time. It works with no window open, since the app does it. It ends at "quiet until", or when you click the moon if that's off. If quiet is already on by then, it stays as it is, and if you end it early, it stays off until the next night.

## Now playing

When an app on your Mac is playing something (Spotify, Music, a video in a browser, a podcast), a small strip sits at the bottom left, just above the footer: the cover, the title, the artist and the app, with previous, play or pause, and next. It stays while that app has something paused, so you can play it again, and goes when nothing is up. It reads the same Now Playing information as Control Center's media widget, with no permission prompts.

It gets there by an unofficial route: macOS only shares that information with Apple's own programs, so the app has the Mac's built-in `perl` load a small helper. A macOS update could close that route. If it does, the strip just never shows. Switch "now playing" off in the settings menu and the strip goes, and Lantern stops asking your Mac what's playing until you switch it back on. To see it without playing anything, open the page with `?fakeplaying` (or the dev panel's "now playing" under Demo); its buttons then only change the made-up song.

## The app

The installer puts `Lantern.app` in `~/Applications`. It's a plain window around the page, with the moth as its Dock icon and a badge counting the sessions that need you. It remembers where you left its window, and links open in your default browser. Drag it to your Dock to keep it there.

The server lives inside the app, so there's nothing else to run. Closing the window keeps it running, so the hooks still have somewhere to report and the Dock badge keeps counting. Click the Dock icon to bring the window back. Quitting the app stops the server, and until you open it again the hooks quietly do nothing. It opens at login so the server is up before your first session. You can turn that off in System Settings > General > Login Items.

When the page changes, every Lantern window (the app, the iTerm2 panel, the screensaver) reloads on its own.

Your settings, the GitHub status cache and the stats log (`stats.sqlite`) live in `~/Library/Application Support/Lantern`.
