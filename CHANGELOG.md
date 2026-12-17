# Changelog

Termdeck ships continuously: 1,110 production deploys in the first 146 days. This is the
curated version: the changes a user would notice, newest first. Agents self-update, so
anything marked *(agent)* reaches connected machines on its own.

## 0.1.1847 · 2026-12-17

Agent release: **0.1.1019** (npm `termdeck-agent` 1.1.1019). Includes 0.1.1018.

- **Adding an account no longer switches to it** *(agent)*. When a machine is already signed in, a new
  Claude, ChatGPT or Google login is saved beside it and the machine stays on the account it was using.
  Chats running there carry on. Press Switch when you want the new one. Signing in again to the same
  account still replaces its login, and a machine with no login yet uses the first one straight away.
- **Esc stops a running turn**. With the composer focused and nothing open over it, Esc stops the
  reply, as it does in the CLI.
- **Command palette fixes**. Key hints show Cmd on a Mac, Stop shows its key, Copy session id says
  whether it worked, and Keyboard shortcuts is one search away.

## 0.1.1843 · 2026-12-16

Agent release: **0.1.1017** (npm `termdeck-agent` 1.1.1017). Includes 0.1.1016.

- **CLI updates are tried before they touch your copy** *(agent)*. For a CLI installed with npm, the
  new release goes into a separate folder and is started there first. A release with no build for
  your processor, a full disk or a dropped download stops there, and the card says why.
- **The old version goes back without a download** *(agent)*. The machine copies the CLI aside before
  replacing it. If the new one does not start, that copy is put back, even offline. After a restart or
  power cut in the middle of an update, the agent checks the CLI when it starts and repairs it.
- **Codex from OpenAI's installer updates in one click** *(agent)*. It runs `codex update`. Termdeck
  used to show an npm command that replaced that copy. pnpm, Bun and Yarn copies now get their own command.
- **An agent restart waits for a CLI update** *(agent)*. Before, it could end npm halfway.
- **Asking twice is one update** *(agent)*. A second press follows the update already running, and an
  update pressed during a chat starts by itself when the chat ends.

## 0.1.1825 · 2026-12-12

Agent release: **0.1.1015** (npm `termdeck-agent` 1.1.1015). Includes 0.1.1011 to 0.1.1014.

- **Update a coding CLI in one click** *(agent)*. Termdeck checks Claude Code, Codex and Grok
  against their newest releases. When a machine is behind, a card says so and offers **Update**.
  The machine page and the model menu show the installed version and the same button. A copy
  installed with npm is reinstalled in place. Claude Code and Grok from their makers' installers
  run their own updaters. Homebrew copies get the command to run instead.
  [Updating from Termdeck](https://termdeck.io/docs/engines#update-from-termdeck) has the details.
- **Updates that cannot break a machine** *(agent)*. An update waits while a chat on that CLI is
  running, and new chats on it wait until the update ends. Afterwards the machine checks that the
  CLI starts. If the new release does not, the previous version goes back on.
- **Codex pages survive a restarting app-server** *(agent)*. A list or transcript read caught by
  the Codex server exiting is asked again of a fresh one instead of failing with "codex app-server
  exited". A Codex updated on disk is picked up without restarting the agent.

## 0.1.1810 · 2026-12-11

Agent release: **0.1.1010** (npm `termdeck-agent` 1.1.1010). Includes 0.1.1009.

- **Usage limits stop showing a window that already reset** *(agent)*. When a machine could not
  read fresh limits (its Claude login had lapsed, or Anthropic was rate-limiting the read), it kept
  showing its last reading, old percentage and all, after the window had reset. A window whose
  reset time has passed now shows 0% until a fresh reading arrives. When several machines share
  one login, the Usage panel shows the newest reading of that login on all of them.
- **Project file previews skip credential files** *(agent)*. Previews and downloads in the file
  dock refuse engine login stores and the agent's own state, including links that point at them,
  and refuse a file that changed while it was being read.
- **Safer failover between Termdeck addresses** *(agent)*. The agent checks a fallback address
  more strictly before dialing it, and its health checks no longer follow redirects.

## 0.1.1804 · 2026-12-09

Agent release: **0.1.1008** (npm `termdeck-agent` 1.1.1008).

- **The agent says which computer it is** *(agent)*. When it connects, the agent reports its
  hostname, operating system and version, processor, memory, Node.js version and the system user
  it runs as. Termdeck stores this encrypted, so support can tell your machines apart without
  asking you. [Security and privacy](https://termdeck.io/docs/security#stored) lists everything
  the master keeps.

## 0.1.1799 · 2026-12-09

Agent release: **0.1.1007** (npm `termdeck-agent` 1.1.1007).

- **Several Antigravity accounts per machine** *(agent)*. Save more than one Google login in the
  machine's Antigravity panel, add accounts, see each one's usage and switch between them, the
  same way Claude and Codex accounts work.
- **Windows installer passes Microsoft Defender**. Defender could block the install script as a
  Trojan Downloader, a false alarm. The installer now runs its elevated step as a file, and
  `npx termdeck-agent install` runs it with `-File`, so the scan comes back clean.

## 0.1.1796 · 2026-12-09

Agent release: **0.1.1006** (npm `termdeck-agent` 1.1.1006).

- **Unstable connection warning**. When a machine keeps dropping its link to Termdeck, or answers
  slowly for minutes at a time, its card gets an **unstable connection** badge. Its page shows how
  many times it dropped and how slow replies were, with what to try, and an open chat on it says
  why it stalls. Drops many machines share are Termdeck's and never count against yours.
- **Machine overloaded** *(agent)*. The agent now reports when it froze for seconds at a time, so a
  machine short on memory or CPU is told that, instead of being blamed on its network.

## 0.1.1792 · 2026-12-09

Agent release: **0.1.1005** (npm `termdeck-agent` 1.1.1005).

- **Google Antigravity is the fourth engine** *(agent)*. Pick it per chat like the others. Termdeck
  drives `agy acp` on your machine with approvals, plan mode, steering, model and thinking level,
  worktrees and restore points, and your Antigravity chats from outside Termdeck show up in the
  sidebar.
- **A new look across the app**. A new composer, sidebar, Home, Usage and Settings, on one design.
- **Features tab**. Turn the parts of Termdeck you use on and off, asked once per account.
- **One notification lane**. Approvals, finished turns and machine alerts arrive as one stack of
  cards in the bottom right, with settings for each kind.
- **Passkeys**. Sign in with a passkey next to your password, and manage them in Settings.
- **Faster chat opens** *(agent)*. A chat opens on a window that starts at a turn's prompt, and
  the agent sends only that window over the link.
- **Codex titles stay put** *(agent)*. A chat's title is its first prompt, and a Rewind no longer
  renames it.

## termdeck-agent 1.1.984 on npm · 2026-12-09

Agent release: **0.1.984** (unchanged, the one termdeck.io serves).

- **Install from npm, built in the open**. `npx -y termdeck-agent@latest install --token agt_…`
  (`npx.cmd` in PowerShell) now carries the whole agent and its installers inside the package,
  so nothing but the agent's two npm dependencies is downloaded. The package is built from this
  repo by `.github/workflows/publish-npm.yml` and published with npm provenance.
- **Checked before it installs**. The CLI verifies every bundled agent file against the signed
  release in `agent/update-signature.json` and refuses on any mismatch.
- **The one-liners stay** for machines without npm, and fetch the same installers from termdeck.io.

## 0.1.1588 · 2026-11-27

Agent release: **0.1.980**.

- **Claude's recap shows in your chats**. The one or two sentence recap Claude Code writes when you come back to a session now appears as a Recap line in the transcript, including recaps written in the terminal. Type `/recap` in a Claude chat to ask for one.
- **A recap while you were away** *(agent)*. About three minutes after a turn ends, if no open window shows the chat, Termdeck asks Claude for a recap and adds it to the chat, as the terminal does. It follows the terminal's rules and its Session recap switch.

## 0.1.1586 · 2026-11-27

Agent release: **0.1.978**.

- **Your CLI decides what needs approval**. Termdeck has no permission rules of its own any more.
  Claude Code, Codex and Grok ask according to their own modes, rules and hooks, and Termdeck
  shows the request and sends back your answer.
- **Removed from the app**. Always allow, the refusal guards, the Settings > Approvals page, the
  per-chat Termdeck rules switch, and the risk word on approval cards and in the Approvals inbox.
  The inbox lists requests oldest first.
- **Stop asking uses the CLI's own rules**. On a Claude card, For this chat and Always, on this
  machine save the rule Claude suggested, in its session rules or its user settings, and appear
  only when Claude suggested one. Codex cards offer the answers Codex offered.
- **`TERMDECK_FULL_ACCESS` is gone** *(agent)*. The agent no longer refuses Full access mode on a
  machine. An approval nobody answers is still denied after five minutes.

## 0.1.1575 · 2026-11-25

Agent release: **0.1.977**.

- **A smaller agent** *(agent)*. It no longer opens pull requests, edits the project instruction
  file, or copies and branches chats, so it writes to fewer places on your machine.
- **Removed from the app**. Create PR, the project instructions editor with its `#` shortcut,
  Branch and Duplicate, the MCP panel in a chat's menu (Settings > Extensions has it), bulk
  approve, the Approvals page's letter keys and History, saved and suggested approval rules, and
  promo codes. Always allow, the refusal guards, Restore files and diffs stay.
- **Claude teammates sit with their lead** *(agent, 0.1.976)*. An agent-teams teammate is listed
  in the Sub-agents panel of the chat that started it, not as a chat of its own in the sidebar.

## 0.1.1572 · 2026-11-24

Agent release: **0.1.975**.

- **Claude Code, Codex and Grok are found wherever you installed them** *(agent)*. The background
  agent has a shorter path than your terminal, so a CLI in a custom npm prefix or a folder your
  shell adds could show as Not installed, and its chats did not open. The agent now searches the
  usual install folders, your npm prefix and the path your own shell sets up. On macOS and Linux
  it also checks for a copy you are running.

## 0.1.1567 · 2026-11-13

Agent release: **0.1.974**.

- **Usage counts very long Codex runs, and opens fast** *(agent)*. Codex rollouts of several
  hundred megabytes were too big to read in one piece, so their tokens were missing from every
  usage report, and each visit to Usage re-read every file. The agent now reads them in chunks
  and only the lines it counts: those runs are included, and a repeat visit answers in well
  under a second with far less memory.
- **Shortened chat titles end in an ellipsis** *(agent)*. A title taken from the opening prompt
  is cut to a few words and now ends in "…" instead of reading as a broken sentence. A title
  you typed yourself is never cut by words.
- **Smaller fixes**. Settings > General names the model Default runs; the compaction summary
  sits under its "compacted" line; Ctrl+K lists each chat's project and only chats from added
  projects; an empty terminal pane's tab says "empty".

## 0.1.1564 · 2026-11-13

Agent release: **0.1.973**.

- **Fewer background requests from each machine** *(agent)*. While connected, the agent times
  termdeck.io and edge.termdeck.io to see which answers faster. It now does that every 15
  minutes instead of every 5, so about a third of the requests. A connection that fails or
  slows down is still noticed within seconds and moved, as before.

## 0.1.1561 · 2026-11-12

Agent release: **0.1.972**.

- **A new chat names the model it will run** *(agent)*. The model button on a new chat said
  "Default model". It now names the model: the newest Opus on Claude, and the model set in
  Codex's own config on Codex.
- **Plain code blocks lost their empty header**. A code block with no language drew a header
  row holding only an icon. The copy button now sits in the block's corner.

## 0.1.1560 · 2026-11-12

Agent release: **0.1.971**.

- **The cost of a resumed Claude turn is right** *(agent)*. Recent Claude Code versions carry a
  chat's running cost over when it resumes, so a short reply in a long chat could show the whole
  chat's cost. Each turn now shows what that turn cost.
- **Background task notices read cleanly** *(agent)*. The summary and result of a finished
  background task showed escaped characters such as `&amp;`. They are decoded now.
- Sending a message scrolls the chat to it, and the composer's focus ring is no longer clipped.

## 0.1.1559 · 2026-11-09

Agent release: **0.1.970**.

- **Usage bars for an active Claude login you have not saved** *(agent)*. In Machines & accounts,
  a login marked Active · unsaved showed no bars and no reason, even though the Usage page had its
  numbers. It now shows its own bars, and reading them does not save the login or switch accounts.
  If there is no reading, the row says why.

## 0.1.1558 · 2026-11-09

Agent release: **0.1.969**.

- **Usage and Check read the right login for your active Claude account** *(agent)*. An account
  in daily use could show no usage bars, and Check could say Anthropic had rejected it, because
  both read a saved copy of the login that Claude Code had already replaced. The active account
  now reads the login the machine is using. If that login is idle or rate limited, the row shows
  the last reading for that account, or says the login renews the next time Claude Code runs.
- **Termdeck no longer invalidates your active Claude login** *(agent)*. Reading usage or running
  Check could renew the login behind Claude Code's back and leave both copies revoked. Termdeck
  now leaves renewing the active login to Claude Code. A login already revoked this way needs one
  more sign-in with Add account; there is no need to remove it first.

## 0.1.1552 · 2026-11-06

Agent release: **0.1.968**.

- **Find a file without remembering its whole path** *(agent)*. Type `@` and part of its name;
  from two letters onward, the menu also searches deeper in the project. Dependency and build
  folders stay out of that search.
- **Pick MCP resources from the composer** *(agent)*. In a Codex chat, the `@` menu lists resources
  offered by your MCP servers alongside files. Tool calls also use the server's display name
  when one is supplied.
- **Reuse prompts from other chats** *(agent)*. With the composer focused, `Ctrl+R` searches this
  chat and up to 30 recent chats in the same project, across engines, plus Claude Code terminal
  prompt history. Partial words work too.
- **See the chat's model before its messages load** *(agent)*. The composer remembers the last
  model and shows it as the chat opens.
- **Follow background command output** *(agent)*. Commands Claude moves to the background after
  a timeout keep their logs. Expand a command row to follow its newest output.
- **Set Claude run limits per chat** *(agent)*. Run options include Max turns and the CLI's
  supported auto-compaction settings. They apply on the next turn.

## 0.1.1522 · 2026-11-02

- **Machines come back sooner after a Termdeck update** *(agent)*. Termdeck now tells every agent
  it is restarting before it goes, and the agent redials on a short step until the new master
  answers, where it used to notice only when the link dropped and then wait a fixed second. It
  writes one line about it in its log instead of one per attempt.
- **A chat's model list and branch arrive with the chat**. Opening a chat no longer waits on the
  machine for the model list, and the branch is asked for alongside the transcript instead of
  after it.

## 0.1.1509 · 2026-11-01

- **Agent updates wait for background shells** *(agent)*. An update restarts the agent, and the
  restart used to end any background shell a chat had left running, such as a dev server. The
  agent now waits until the last one ends, then updates.
- **Chats with a running background shell count as active**. They stay in the sidebar's Active
  section and the board's Working group for as long as the shell runs.
- **Background shells that ended unseen say so**. A shell whose Claude process went away reads as
  ended instead of staying listed as running with a Stop that did nothing, a Stop that fails says
  why, and a log whose file is gone says that instead of staying blank.

## 0.1.1499 · 2026-10-31

- **Codex, natively** *(agent)*. Codex chats now run on Codex's own app-server protocol end to end.
  History comes from Codex itself and is drawn the way Codex records it, turn by turn; older turns
  load their steps as you scroll to them. Approval cards offer exactly the answers Codex offers,
  including Codex's own "allow for this chat", saved command rules and network hosts, plus
  Termdeck's "like this, this turn". Needs Codex 0.163.0 or newer; an older Codex keeps the
  previous support.
- **Branch from or rewind to a Codex turn**. Under a finished turn, **Branch from here** copies the
  chat up to that turn into a new one, and **Rewind to before this** removes that turn and the
  ones after it. Rewind changes the conversation only, never your files.
- **`/review` on Codex** runs Codex's own review of your uncommitted changes.
- **Codex sub-agents and limits update live** *(agent)*: the Sub-agents panel follows workers as
  they run, and the rate-limit panel refreshes when Codex reports new limits.

## 0.1.1497 · 2026-10-30

- **The files panel follows the chat** *(agent)*. When the agent changes into another folder, the
  explorer re-roots there and lists that folder's files, the same directory the CLI is working in.

## 0.1.149x · 2026-10-27

- **The faster route, not just the working one** *(agent)*. The agent times termdeck.io and
  edge.termdeck.io before it connects and uses whichever answers faster. It checks again every five
  minutes and moves when the other is clearly faster twice in a row. A failed connection still
  moves it at once, to the fastest address it has not tried. The browser does the same and
  remembers its pick for the next visit.
- **A second route to Termdeck** *(agent)*. Some internet providers route termdeck.io badly enough
  to drop the connection every few minutes while everything else works. The agent now moves to
  edge.termdeck.io on its own after two missed heartbeats or a minute of slow ones. The browser
  does the same for its live connection; the page stays on termdeck.io. If your firewall
  allow-lists hosts, allow both.
- **Drops are noticed in about 30 seconds**, down from up to 90, on the agent and in the browser.
- **A flaky network no longer rolls back a good update** *(agent)*. An update is only undone when
  Termdeck is reachable and the new version still cannot connect.

## 0.1.148x · 2026-10-26

- **Answer the questions Codex asks while it keeps working** *(agent)*. Codex now asks most of its
  questions without stopping. Each one appears in the chat as a **Codex asked** card: pick a
  choice or type an answer, and it goes into the running turn, or starts a new one if Codex has
  finished. You get a push and a bell alert for it as a question.
- **Codex questions read back as questions.** Reading a chat back, a question Codex asked shows
  the choices and the one you picked, or "not answered", instead of raw JSON.
- **A Codex question on your phone is a question**, not an approval: it notifies under Questions
  and plans, without Approve/Deny buttons.

## 0.1.147x · 2026-10-24

- **A Free plan.** Connect one machine with no card: one session at a time and 30 browser turns
  a month. A cancelled plan moves to Free and keeps your machines, chats and rules.
- **Settings, rebuilt.** One page with a searchable rail, in four groups: Preferences, Workspace,
  Account and Data. New pages:
  - **Profile**: your name and a year of activity as a heatmap, with streaks.
  - **Security & login**: change your password, see every browser signed in and sign any of
    them out.
  - **Billing**: your plan, payments and promo codes. A cancelled plan can be resumed.
  - **Keyboard shortcuts**: every key the app answers to.
  - **Machines**: a list, with a page of its own for each machine.
  - **Usage** and **Archived chats** now live in Settings too.
- **Notifications per event**: choose the in-app toast and sound separately for each kind of
  event, as push already allowed.
- **A short connection blip no longer fails a background shell's turn.** The turn picks up where
  it was instead of showing a false FAILED toast.
- **Terminals keep their chats on a reconnect** instead of blanking every pane to "Loading…".

## 0.1.145x · 2026-10-23

- **Stop all no longer leaves a chat stuck on "running"**: after stopping a background shell, the
  next message runs instead of waiting in the queue.
- **The file explorer opens cleanly on the first chat in a new folder** *(agent)*, instead of
  briefly showing a request error.

## 0.1.137x · 2026-10-12/22

- **`npx termdeck-agent`.** Install, check, repair or remove the agent with npm, the same way on
  macOS, Linux and Windows. It runs the same installer as the one-liners.
- **Live command output on Claude Code** *(agent)*: a running command's output shows under its row
  while it runs, now on Windows too.
- **New chats open at once**, and live turns and setting changes send fewer requests.

## 0.1.131x to 0.1.136x · 2026-10-08/11

- **Extensions in Settings** *(agent)*: list, health-check and switch MCP servers, plugins and
  skills on each machine, for Claude Code, Codex and Grok.
- **Hooks show in the chat**, each as one row saying what the hook said.
- **Codex sub-agents ask in their own chat and show live**, like Claude's. Running sub-agents and
  background shells sit in the composer tray.
- **A chat's runaway child can no longer take the agent down** *(agent)*: an OOM kill stops the
  child, not every running chat.
- **A Mac stays awake while a chat runs on it** *(agent)*.
- **Projects, pins, renames and archives reach every open tab live**, and every chat in an added
  folder is reachable however long the list gets.
- **Grok installs and detects xAI's own Grok CLI.**
- **Terminals open on the last few messages** and page back as you scroll; reads, searches and
  shell calls fold to one line.
- **Clear all** in the notifications panel.

## 0.1.116x to 0.1.130x · 2026-10-01/07

- **Install a missing Claude Code, Codex or Grok CLI from the machine card** *(agent)*.
- **A running command's output streams under its row** *(agent)*, and a pane's tray lists the
  chat's background shells with a stop on each.
- **Codex: approve commands like this one for the rest of the turn**, and `/compact` runs the
  app-server's own compaction with a live bar.
- **Code blocks name their language and are coloured in it**; an `@path` in a prompt is a chip
  that opens the file.
- **A plan remembers the mode it was approved into** *(agent)*.

## 0.1.115x · 2026-09-29/30

- **Every account starts with a card and a 14-day trial.** Pick Starter or Pro, and the first
  charge lands when the trial ends. The no-card trial and the free tier are gone.
- **A new look, Graphite**, across the sidebar, chat, composer, board, Settings, permission
  cards and the file dock.
- **Codex transcripts read like work.** Code-mode calls render as the commands and diffs they
  are rather than JavaScript, and reads, searches and web searches are counted as such.
- **Claude's limit-reset grants show on the usage pill** *(agent)*, lit when one is usable.
- **`@` file completion on the New chat page.**

## 0.1.11xx · 2026-09-27/28 · turns run on your machine

- **Every turn now runs on the machine it belongs to** *(agent)*. The agent spawns the CLI,
  reads its stream itself and keeps a numbered log of the run. A dropped link or a master
  restart is just a viewer going away: the turn carries on, and the dashboard picks up from
  the last event it saw. Codex and Grok each run one shared process per machine, the way
  their own desktop apps do.
- **The agent builds the session index** *(agent)*, so opening a machine is a small answer
  instead of a pile of file reads.
- **Claude runs with the 1M context window** wherever the model supports it.
- **Usage, Board, Approvals, Archive and Terminals share one page kit.**
- **Copy link copies the chat's short URL.**

## 0.1.10xx · 2026-09-14/23

- **Attach any file the CLI can read** *(agent)*. The file goes to the machine the chat runs
  on and the engine is handed its path, so it opens it with its own tools. Grok takes
  attachments too.
- **A refund and cancellation policy**, linked from every footer.

## 0.1.97x · 2026-09-01/06

- **The device you are looking at keeps the others quiet.** A focused window stops the same
  approval buzzing your phone as well.
- **Two devices on one chat know about each other**, and one of them is named the driver, so
  a message from the phone no longer lands in the middle of work the desktop started.
- **A per-chat switch takes Termdeck's own permission rules out of the loop**, and the
  composer says "rules off" while it is.
- **The sidebar's Active window** keeps recently busy chats together, on by default at 15
  minutes.
- **[/fixes](https://termdeck.io/fixes?ref=github)**: a page per error message, saying which
  process actually printed it.

## 0.1.8xx · 2026-08-24/30

- **A deploy no longer costs you a cold index**, and one slow machine no longer blanks the
  whole sidebar.
- **Per-account usage meters** in Machines and accounts.
- **Image previews up to 5 MB, with a lightbox**, and a draggable explorer/reader split on a
  phone.
- **A background tab keeps following the machine**, so switching back is instant.

## 0.1.6xx · 2026-08-12/17

- **Sub-agents get their own pane**: every sub-agent a chat has spawned, as tabs, with a live
  workbench while they run.
- **Claude's native Auto permission mode.**
- **Start a chat in a git worktree**, and pick which one. A Codex chat follows itself into
  the worktree it made.
- **Every path an agent writes is a link** that opens the file in the dock.
- **The slash palette says what each command does**, and skills get badges.
- **A theme picker in Settings.**
- **Reopening a chat you just read costs no fetch**, and scroll-back pages in.
- **Usage says why a limit is being spent**, not just how much is left.
- **A machine tells you when an update is scheduled, and when it lands.**

## 0.1.55x · 2026-08-08/09

- **Background shells survive their turn** *(agent)*. A dev server a chat started keeps
  running after the reply, with a panel to see and stop it.
- **A guided tour** runs once on a new account's first sign-in.

## 0.1.54x · 2026-08-08

- **A documentation site at [/docs](https://termdeck.io/docs?ref=github).** Install, the three
  engines, permissions, machines and troubleshooting, instead of a README and a FAQ page.
- **A machine you removed stops stranding its agent.** That box kept dialling a master which
  no longer knew it. The owner is now told, on the machine card, with the fix.
- **Confirmation links outlive a weekend**, and you can ask for a second one when the first
  has expired instead of starting over.

## 0.1.53x · 2026-08-07

- **New chat is a page, not a modal.** The things the modal was gating (project, machine,
  engine, model) are the page now.
- **Every new account starts on Pro for 14 days**, no card.
- **Annual billing**, with existing subscriptions grandfathered by construction rather than
  by a migration anyone has to remember to run.

## 0.1.52x · 2026-08-06

- **The homepage leads with a run, not a screenshot of one.**
- **One house style for every date on screen**, rendered in the reader's own clock rather
  than the machine's.
- **An install that will not survive a reboot says so** *(agent)*, on the machine card,
  rather than the machine quietly going Offline the next time you log out.

## 0.1.50x · 2026-08-05

- **Machines & accounts is one machine-centric page**, with each engine account living
  inside the machine card it belongs to.
- **The connect wizard is a checkout, not a token dump.**
- **One permission-mode vocabulary across all three engines**, so a mode means the same
  thing whether the chat is Claude, Codex or Grok.
- **One shared dialog chrome**, and the last native `alert()`s are gone.

## 0.1.4xx · 2026-08-03/04 · deploys stop killing turns

- **A restart no longer kills the turn you are watching** *(agent)*. A dropped socket used to
  SIGKILL every CLI child on the machine, so a deploy, a Cloudflare idle drop or one missed
  pong murdered healthy in-flight runs. The link and the child now have independent
  lifetimes: the turn parks on your own box and re-attaches, making a master restart a pause
  of a few seconds instead of lost work. Codex and Grok survive link gaps the same way.
- **A message you queued survives a master restart** too.
- **A restart says goodbye** rather than vanishing mid-stream.

## 0.1.388 · 2026-08-02

- **A missing worktree folder is a notice, not a lock.** The composer went dead behind
  "this chat can't run" while the turn was visibly still running. A folder probe is not
  proof a chat is dead: the CLI holds its own working directory. Recovery buttons stay;
  the lock is gone.
- **A chat is named by what it is about, not by its opening line.** Claude's own title now
  outranks the truncated first prompt. A rename you typed still wins over everything.
- **"continue" is never a title.** Typing `continue` to restart a stalled run used to
  rename the whole chat; it now falls back to the title the chat already had.
- **A chat that enters a worktree stops hiding it.** `EnterWorktree` moves a running
  session's files mid-turn; the header and worktree panel follow it now.

## 0.1.38x · 2026-08-01

- **The thinking dial lives on the machine** *(agent)*, so a master restart stops silently
  reverting it to Default.
- **The composer shows what the chat is actually running**: model, effort and mode, read
  from the session rather than guessed from a global default.
- **A notification is something that needs you.** Finished turns say what the turn actually
  did, in one line, instead of `[object Object]`.
- **The session index is joined, never raced**: no more empty sidebar for a beat after a
  restart.

## 0.1.37x · late July 2026

- **Cross-machine fixes:** renaming a machine carries all of its settings, a re-added
  machine can adopt the old one's, and Claude Code's per-connection `ssh-<uuid>` project
  dirs fold together instead of showing as dozens of projects.
- **An idle dashboard stopped tearing down its own WebSocket every 75 seconds**, and the
  agent gained the mirror-image watchdog for a dead link that never closes *(agent)*.
- **One folder is one project.** A trailing slash used to make `/w/Ai/` and `/w/Ai` two
  separate projects for one directory.
- **A model failure now names the machine and the fix** rather than failing silently with
  a stale hardcoded model list.

## 0.1.36x · mid July 2026

- **One time-sorted chat stream**, paged as you scroll, across every project and machine.
- **The chat list repaints instead of being rebuilt**: no more scroll jumps and lost hover
  twice a second for the length of every turn.
- **`/rewind` works on a remote machine** *(agent)*: one restore point per prompt, not one
  per edit.
- **Branch a conversation from a checkpoint.**
- **Renaming a chat renames it in the terminal too** *(agent)*.
- **The sidebar sorts by your last message**, not the file's mtime.

## 0.1.3xx · engine signals

A run of work exposing what the engines already report and nobody surfaces:

- The activity fold says what a run was **for**, not how many tool calls it made.
- A stall reads as a stall, and a model refusal stops being invisible.
- A chat says which account is paying for it.
- A dead MCP server stops looking exactly like a healthy one.
- Stop one sub-agent, and see what stopping it costs.
- A thinking dial that applies to the turn already running.
- A spend ceiling the engine enforces on itself.
- The context strip says what is filling the window, not just "83% full".
