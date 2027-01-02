# Changelog

What changed in SWARM OS, newest first. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Changed

- On a phone the top and bottom bars stand still and one area scrolls between them. A chat fills the screen with its message box in view, and the keyboard leaves the header where it is.
- Ledes show whole, buttons and figures sit in even rows, buttons are taller to tap, and menus are solid enough to read.

### Fixed

- On an iPhone, from the Home Screen, the top bar sat under the clock and could not be pressed. It now starts below the status bar, and so do the menu, the chat list, the preview panel, sheets and the simple window.
- The bar at the bottom leaves less empty room under its words.

## [1.3.0] - Unreleased

### Added

- Every file a run makes is tested: pages and apps run out of sight in a sealed frame at phone size, and JSON, CSV and JavaScript are read for mistakes. A mark beside the file shows the result, and the panel has a Test button.
- Agents and the orchestrator can test a file with a short script (`test_artifact`) that presses its buttons and types into it, and can change a file in place (`edit_artifact`) instead of writing all of it again.
- Put right: what the final check finds unmet, or what fails when a file is run, goes back to the orchestrator, which repairs it and is checked again. The better of the two answers stays. Choose 0 to 3 rounds in Done criteria.
- An answer that is cut off at its length limit, or by a broken or silent connection, goes on from where it stopped. So does a long file.
- Models without tool calling of their own can lead a swarm: they read the tools as text and ask for them in their answer. Providers, Run controls has the setting.
- Add to this run: a message you queue while the swarm works can be handed to it at once. The orchestrator and the agents at work read it before their next step, nothing stops, and it stays in the chat. Added too late, it is sent as the next message.
- Replay: watch a finished run again on the Board or the graph, with a slider, a step for every moment and a pause.
- The line above the message box opens into a list of every agent with its newest words or tool and its time.
- The graph shows which agent built on whose work.
- The next question in a chat knows which agents and files stood behind the last answer, and can read an agent's whole work back (`recall_run`).
- A test that every tool, action, setting, view and saved store is still there.

### Changed

- The final check reads the files themselves and what happened when they ran, not only what the answer says about them. A plain reply without files or agents takes one checking call instead of two.
- The limit per call counts silence, not total time, so a long answer that keeps coming is never cut. In the middle of a plain text, 90 seconds of silence count as a lost connection.
- After "too many requests", a service gets fewer calls at once and none until the time it asked for is over, then gradually more again. A limit that lasts longer than about a minute moves the work to another service at once.
- The same brief twice on the same model runs once, and the orchestrator hears which criteria no agent is responsible for.
- Two agents that save a file under one name are told about each other.
- Versions of a file belong to one chat. A file of the same name in another chat is another file, and temporary chats stay apart.
- The library for the 3D graph loads when that graph is opened, not at every start.
- On phones the message box starts at one line, rows of buttons slide instead of stacking up, and the criteria under a reply use the full width.
- The swarm map, the chat list and the artifact list draw faster, and a page that takes long to draw is drawn less often while a swarm works.
- On phones the file panel keeps its buttons in one row with Close always in reach, and it shows what the last test found.

### Fixed

- An answer that ran into its length limit counted as finished, and a file that was cut in half was saved as if it were whole.
- The "prompt" way of calling tools was offered in the code but did nothing.
- `read_artifact` could return a file from another chat.
- A button pressed while a swarm was working could miss its click, because the page was redrawn between press and release. That included Stop.
- A slow connection to the library for the 3D graph held up the start of the whole app.

## [1.2.0] - Unreleased

### Added

- Resume: a run cut off by a reload or a crash is kept and can go on from its finished work, or be dismissed.
- Search over chats, artifacts, memories, files, runs, automations, skills and prompts, in Ctrl/Cmd-K and with filters in Ctrl/Cmd-Shift-F.
- A Usage page in Activity: cost and tokens per day, model and provider, limits, a monthly pace, and CSV or JSON export.
- Your own prices for models whose provider publishes none, in Swarm, Router.
- Compare two versions of an artifact by line and word, or with both previews side by side.
- Download all artifacts as one .zip, and pages that run with the `app.js` or `style.css` from the same chat.
- First-time setup: a local model, OpenRouter or a key, which is checked without cost before it is saved.
- A Backup page with a full export, an import that asks first, and the last five safety copies.
- Notifications when a run ends or needs you while you are away, in the Mac app and in browser tabs that allow them.
- "What's new" after an update, and an About sheet with diagnostics you can copy.
- The web app says once when a newer version is live.
- Mac app: a menu bar item with the state, agents and cost of a run, and a Dock menu to start a chat or stop the run.
- Mac app: an optional quick ask shortcut that opens an empty message box from any app.
- Mac app: a File menu with New Chat, Import Workspace and Export Backup, and a remembered zoom level.
- Mac app: Check for Updates asks GitHub for the newest version. It never downloads or installs anything.
- Mac app: text files, runs and workspaces can be opened with the app, which asks before it adds them.
- Mac app: a log of starts and crashes, under Help.
- Releases list the checksum of every download in `SHA256SUMS.txt`.

### Changed

- The approval bar shows every waiting call in full instead of the first 120 characters of one. Allow all covers only the calls it showed, not ones that arrive later.
- Clicking, typing and pressing keys in the agent browser now ask first, also when agents run in a sandbox. "Ask before agents act" therefore reads "On this computer and in browsers (default)". Choose "Never ask" to go back.
- Free public services (Pollinations, OVHcloud, LLM7, AI Horde) are off until you turn them on or pick one of their models. Free mode asks before it uses them, and they no longer count as providers. If an earlier version gave them jobs, the chat says so once and lets you stop it.
- When a model on your computer fails, only another one on your computer steps in, even if you have keys for online services.
- The criteria under a reply fold into one line when all of them are met.
- When Jev is unsure about an action, you are always asked. Before, nobody was asked while tool approvals were off.
- A model without a known price shows "cost unknown" instead of $0 and counts toward a limit at a high price: the dearest known one of that provider, or $5 in and $25 out per million tokens. A run on such a model can stop at its limit sooner than before.
- Each call sets aside what it could cost until it ends, so a call that no longer fits beside the running ones is refused or moved to a free model.
- An import never changes your keys, addresses, approvals, spending limits or other safety settings, and its automations and MCP servers arrive switched off.
- Exports leave out keys, tokens, vault entries, temporary chats and any secret inside an address. After importing one on a new device, enter your keys again.
- The database moves to version 3 the first time 1.2 opens. Nothing is lost, but an older build cannot read it afterwards and starts empty. Close other SWARM OS tabs when asked.
- Automations have their own budget and their own Stop. A chat's Stop no longer ends them.
- Calls that only read run up to six at a time, and agents asked for in one turn start together, up to the usual limits.
- Prompts to Claude are marked for caching, and their cost is counted at the cached price.
- Quitting the Mac app during a run asks first, and a crashed or hung window can be reloaded.

### Fixed

- Closing or reloading the page during a run lost the question and the answer.
- The simple window was cut off at the sides on laptops and large screens.
- Long chats stalled while a reply was being written, and selected text lost its selection.
- Tables, nested and numbered lists, quotes and code with special characters were drawn wrongly.
- Parallel tool calls could be joined into one, and the last words of a streamed answer could be lost.
- An error in the middle of a streamed answer looked like a finished one.
- Agents started together could each spend the same remaining money.
- Stop left the page request, the connected tool or the command running, and could not end a wait for a provider.
- A second Enter just after sending could start a second run.
- A schedule could run twice with two tabs open, and `{{date}}` was in UTC.
- A failed save was silent. Now a notice stays up, offers the export, and the save is tried again.
- Two open tabs could overwrite each other's messages and settings.
- Restoring an older version of an artifact lost the current one.
- The all-time cost shrank when old log entries were removed.
- One malformed request could end the bridge for every tab and agent.
- A provider that failed in the middle of an answer could leave the reply hanging.
- A terminal nobody was reading could fill the memory. It now keeps the newest 4 MB.
- The web app could save a sign-in page as its offline copy.
- A drawer or dialog did not take, hold or return the keyboard focus, and some fields and buttons had no spoken name.

### Security

- Chat text goes only to services you chose: a failing provider no longer hands it to a public one, its own error is shown first, and with a local main model every job you did not change stays on this computer.
- Imported files are rebuilt field by field, and every stored field is escaped on screen, so a file cannot run code or read keys.
- Pages, search results, files, command output and answers of untrusted MCP servers reach the model marked as outside text, which cannot close its own marker.
- Both bridges refuse a provider's redirect, and the page sends its pairing token only to the bridge, so neither the token nor a key sent through a bridge can follow a redirect to another host. A call the page makes to a provider directly refuses redirects too when it carries a key.
- The agent browser refuses private addresses behind public names, in other spellings, in frames, in tabs a page opens and for a page's own requests. WebSockets are covered in a current Chrome. A remote browser is covered less; the Browser view says how.
- The cloud bridge checks the address it really connects to, so a public name cannot lead it to a private one.
- Stop, a timeout and quitting end a CLI agent or command together with everything it started (macOS and Linux).
- A prompt that starts with "-" can no longer be read as a flag by a CLI agent.
- The bridge's file tools no longer follow a link out of the workspace or sandbox.
- Mac app: sign-in mode ends with the window and cannot be started by a frame, and only the app's own page gets permissions, for four named uses.
- Diagnostics name an MCP server only by its host, without its name or path, and any saved secret in them is replaced.

## [1.1.0]

- The version in the code when this file was started.
