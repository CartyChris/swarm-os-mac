# SWARM OS

SWARM OS is an agentic super harness. You talk to one orchestrator model, and it calls other models as tools to build a swarm. Every run gets an enforced Definition of Done. You can use it three ways:

- **The Mac app.** The bridge is built in, and local models are free and unlimited.
- **On the web, from any phone or laptop.** Deploy it to Vercel. It installs to the home screen and includes an optional cloud bridge.
- **As a single HTML file in a browser**, next to the standalone bridge script.

## Newest: agents that hand over, trim and unblock themselves

- **Context that fits.** Before every model call the prompt is measured against that model's own window. If it is too long, old tool results are shortened first, then old turns, then whole early steps become one line each; the task and the newest results stay. Whatever was cut can be read back with `recall_context`. If a provider still says "too long", its real limit is learned and the call is sent again. An agent card shows **context trimmed** when this happened.
- **Handoffs that carry everything.** When an agent fails for any reason other than your Stop, a limit or the budget, another model takes over with the original task, checkpoints, tool results, findings, saved artifacts, helpers' work and the partial output, sized to its window. The orchestrator itself is handed over the same way. Unfinished work is passed on, marked as unfinished, instead of being dropped.
- **Self-unblocking (off by default).** Turn it on in **Settings > Providers > Run controls**, or with **Self-unblock** under the message box. A stuck agent can start helpers, race several approaches and keep the first that works, or send help to another agent. The orchestrator can run a swarm in the background and stand down agents that are redundant. Limits: helpers per agent (3), levels of helpers (1), the agent ceiling and the budget. It needs models that can call tools.

## Steering, timelines and a calmer interface

- **Swarm engine.** Agents can depend on each other (`depends_on`), `best_of` runs one task on several models and lets a judge pick or merge, `refine` loops a critic, and any agent can have a time, token or cost limit. Partial work is always kept.
- **Steering.** Stop, retry or continue a single agent on another model. A timeline shows every agent, and **Work log** exports the whole run as one Markdown file.
- **Board.** Kanban with search and filters, a node graph with zoom and a minimap, and a sortable table.
- **Automations.** Swarm, Transform, Loop, Merge, Wait and Notify nodes, retries per node, nine templates, run history, re-run from a node, and JSON or n8n import. Imports arrive switched off.
- **Autopilot (Linux OS).** Describe a task and a model drives the desktop or the agent browser, with a step log, a step limit, Pause and Stop. The desktop needs a model that can see images.
- **Routing.** Failing providers rest and are skipped, with run and daily spending limits, a route preview, a model scoreboard and **Test my models**.
- **Chat.** Type `@` for a role, model, file or artifact; queue messages during a run; find in chat; a draft per chat. Naming a role or model with `@` asks the orchestrator to use it; it is not enforced.
- **Insight.** Telemetry charts, a trace waterfall, run comparison, and memory editing with confirmed merges.
- **Interface.** Press `?` for shortcuts and Ctrl/Cmd-K for the command palette. Every icon comes from one set ([Lucide](https://lucide.dev)); a test keeps emojis out.

## The interface

Seven sections instead of twenty-six tabs: **Chat, Swarm, Build, Memory, Activity, Tools, Settings**. Each section's views are tabs in the top bar, so everything is one click away and the main actions sit in a one-line header above the fold. In the chat views the composer stays on screen; only the messages scroll.

- **A menu that gets out of the way.** Collapse it to icons with « or **⌘B / Ctrl+B**, and expand it the same way. While a run is working it tucks itself away and comes back when the run ends (Settings → Themes → *Tuck the menu away while a run is working*). Jump straight to a section with **⌘1–⌘7**. On a phone it becomes a drawer behind a bottom bar.
- **Live highlighting.** Every action pulses the section it belongs to: a model call lights Chat, an agent lights Swarm, an artifact lights Build, a page fetch lights Activity. Sections you are not looking at count what you missed. The latest action is always in the top bar; click it for the log.
- **Everything links.** An audit entry links to its session, agent, artifact, workflow and the site it touched. An agent card links to its activity and to the artifacts it wrote. A memory links to the session it came from.
- **Themes that work.** Every theme is a full palette, and each swatch shows its own colours. Picking one repaints the whole app (it used to change only a hidden attribute, which the Studio's own colours overrode). The theme button in the menu cycles through them.

## What it does

### Audit log

**Activity → Audit log** records every model call (provider, model, endpoint, prompt excerpt, tokens, cost), every tool call with its arguments and result, agent spawns and finishes, web searches and every page fetched, MCP calls, CLI agent runs, artifact writes, approvals and declines, memory changes, workflow stages and errors. Each entry has an ISO timestamp to the millisecond, a start time and a duration. Filter by kind, by text, by problems only, or by one agent, session or workflow; export as JSON or CSV. Keys and tokens are redacted from the details before anything is stored. Up to 5,000 entries are kept on the device (IndexedDB).

### Long-term memory and Dreaming

Memory follows [Letta](https://github.com/letta-ai/letta) and [mem0](https://github.com/mem0ai/mem0); the code is SWARM OS's own:

- **Core memory.** Three short blocks, about you, the current project and how the swarm should behave. Every orchestrator and agent prompt carries them.
- **Archival memory.** Facts, preferences and lessons, recalled by relevance to each request rather than dumped wholesale (8 by default; pinned ones always). The orchestrator has `remember` and `recall_memory`; agents have `memory_search` and `memory_save`.
- **Extraction.** After each turn, durable facts are pulled out of the exchange. This uses a heuristic, plus a local or free model when one is reachable (a paid model only if you allow it). Near-duplicates update the existing memory instead of piling up.
- **Lessons.** A run that misses part of its Definition of Done leaves a lesson for next time (the Reflexion pattern).
- **Dreaming.** When you have been idle for two minutes and nothing is running, a local or free model free-associates across your memories, recent sessions, artifacts and unfinished criteria, and leaves a few ideas. It runs on a schedule you choose. Nothing acts on a dream until you send it to the chat; with no model available, an offline heuristic still pairs up unrelated threads.

### Workflows

**Build → Workflows** runs well-known shapes of multi-agent work on one small engine. You can watch each stage, every document becomes an artifact, and everything is audited.

| Workflow | Stages | After |
|---|---|---|
| **Elephant–Goldfish design review** | Brainstorm (no code) → Goldfish lenses on the concept → design doc → six fresh-context Goldfish reviewers (comprehension explain-back, structural, hostile design critic, implementation readiness, zoom-out, **security**) → synthesizer → go / no-go Goldfish | [google/elephant-goldfish-model](https://github.com/google/elephant-goldfish-model) |
| **Software factory** | Triage → bounded spec → implement → cold verifier → code review → **your decision** (it never merges on its own) | [addyosmani/factory](https://github.com/addyosmani/factory), [awesome-software-factories](https://github.com/varun1505/awesome-software-factories) |
| **Local research agent** | Plan sub-questions → search → read the best pages → answer citing only what was read → citation check | [outputlayer/local-research-agent](https://github.com/outputlayer/local-research-agent) |
| **Crew** | Researcher → writer → editor, each with a role, goal and expected output | [crewAI](https://github.com/crewAIInc/crewAI) |
| **Critique loop** | Draft and critique until it passes (max 3 rounds) | LangGraph-style state loop |
| **Group chat debate** | Optimist, skeptic and pragmatist, round robin × 2 → moderator decision | AutoGen-style group chat |
| **Coder + tester pair** | Coder → tester (fresh) → coder fixes | — |

"Fresh context" is the Goldfish idea: that reviewer receives only the document, with no chat history and no earlier stages, so it cannot fill gaps from context a real reader will not have. The test suite checks this. The Security Goldfish is SWARM OS's addition; EGM's default panel has none.

### Evals

**Activity → Evals**, after the eval-first habit [ai-engineering-from-scratch](https://github.com/rohitg00/ai-engineering-from-scratch) teaches. Write cases one per line as `prompt | expected | exact · contains · regex · judge`, pick models, and run. Per model you get pass rate, judge score, latency and cost as bars, a case-by-model grid, and a pass-rate-over-time chart across saved runs. Free mode applies here too.

### More coding agents, more local servers, skill packs

- **CLI agents through the bridge**, alongside Claude Code, Codex, Gemini, Kimi and Continue: **Aider** (`--message … --yes-always --no-auto-commits`, so it never commits on its own), **OpenCode** (`run`), **Cline** (headless `--yolo`), **Open Interpreter** (`exec`). As before, CLI agents only run when you allow them.
- **Local servers probed:** MLX-LM's `mlx_lm.server` (:8080, shared with llama.cpp), **mlx-serve** (:11234), **Locals** (:8321), **Osaurus** (:1337, shared with Jan), plus the eight Continue runtimes. All are OpenAI-compatible and free.
- **Runtimes detected, never started for you:** NVIDIA **OpenShell** (kernel-enforced agent sandboxes; run CLI agents inside one for stronger isolation), `mlx_lm.server`, `mlx-serve`, `locals`, `ollama`.
- **Skill packs from GitHub:** browse [affaan-m/ECC](https://github.com/affaan-m/ECC) (imported scoped to coder agents), [addyosmani/agent-skills](https://github.com/addyosmani/agent-skills) and the EGM skills, and import the ones you want. Each keeps its source and license. **Push to disk** then makes them available to Claude Code and Kimi as well. Third-party skills are instructions, so read one before you enable it.

Not integrated, and why: the Swift libraries (mlx-swift, mlx-swift-lm, agent-squad's Swift port) would need a native rewrite of an Electron app. thenamangoyal/multi-agent-mlx has no license, so none of its code is used. Octopus-SI-OS and dsh-superagent are full systems with their own kernels or hosts; their ideas informed Dreaming and the attention-light approvals. past.dev could not be fetched. OpenHands' headless CLI flags could not be verified from its repository, so it is not wired in as a CLI agent; it can still use SWARM OS's local servers.

### Live artifacts: watch the swarm build

When the swarm writes an app, a game, a web page, a React component, a Mermaid diagram, SVG, a Markdown document, CSV or JSON, the result streams into the **Artifact panel** and renders while it is still being written. It works like Claude's artifacts:

- **Live from every source.** This covers the orchestrator's reply, every agent in a swarm, and `create_artifact` tool calls. Tool calls are read from their JSON arguments as they stream.
- **Sandboxed previews.** A running game is not reloaded by the chat re-rendering around it. The preview runs in a sandbox that cannot reach the app's storage, where your API keys live. It still gets a working `localStorage` and keyboard focus.
- **Versions.** A revision of `snake.html` becomes version 2 of the same file, and you can switch between versions. If the preview throws an error, **Ask the swarm to fix it** sends the error back.
- **Cards in chat.** Chat shows a card instead of a wall of code. Each artifact offers Preview/Code, copy, download, PNG snapshot, full screen and a resizable panel.

### Chat, the way Open WebUI does it

- **Chats drawer.** Search titles and message text; pin, rename, archive and delete chats. Export a chat as Markdown, JSON or a standalone web page you can share. Import chats (Open WebUI exports too). Temporary chats are never stored.
- **Message actions.** Edit and resend; regenerate, with every earlier answer kept as a version; continue; read aloud; rate it up or down; delete. Follow-up suggestions appear after each reply.
- **Dictation.** Uses the browser's speech recognition; in the Mac app, macOS Dictation. Math renders with KaTeX. JavaScript and Python code blocks get a **Run** button, running in a sandbox (Python via Pyodide).
- **Library.** Model presets: a base model plus its own instructions, usable anywhere a model is chosen. A prompt library that appears when you type `/`, with `{{CURRENT_DATE}}`, `{{CLIPBOARD}}` and other variables. A personal leaderboard built from your ratings.

### Free AI, honestly

Continue (continue.dev) does not provide unlimited free AI; its hosted trial has fixed caps. What it does support well is **local models**, and SWARM OS builds on the same runtimes at the same default ports: Ollama, LM Studio, llama.cpp/Llamafile, Jan, Msty, Lemonade, Docker Model Runner and text-generation-webui.

| Route | Cost | Limits |
|---|---|---|
| Local model server (Mac app or local bridge) | $0 | None beyond your hardware |
| OpenRouter models ending in `:free`, or priced at $0 | $0 | Needs a free OpenRouter key; OpenRouter sets daily and per-minute limits |
| CLI agents (Claude Code, Codex, Gemini CLI, Kimi, Continue CLI) | Your existing subscription | That subscription's limits |

**Free mode** is enforced in `callModel`, the one function every model call passes through:

- A request for a metered model is swapped for the best free model you can reach.
- If nothing free is reachable, the call is refused. It is never sent to a paid provider.
- Fallbacks only move between free models.
- Jev, OpenRouter's paid web plugin and paid search APIs are switched off.

Quickest start on a Mac:

```sh
brew install ollama && ollama serve & ollama pull qwen2.5-coder:7b
```

On a phone, sign in with OpenRouter and turn free mode on.

### Linux workspace, browser and computer use for agents

Agents get a real Linux to work in, the same one you can watch:

| Linux | Where it runs | Needs |
|---|---|---|
| **This computer** | Your Mac or PC, through the bridge (`bridge/pfterm.py`) | Mac app menu → *Allow Terminal* (off by default) |
| **Cloud sandbox** | A Vercel Sandbox microVM (`api/sandbox.js`), workspace `/vercel/sandbox/project` | The web app on Vercel and `SWARM_SANDBOX_CODE` (or `SWARM_BRIDGE_TOKEN`) set there |
| **Linux in this browser** | [unkernel](https://unkernel.dev), a real kernel in WebAssembly | Chrome or Edge 137+ (JSPI) |
| **Remote host** | Any machine running `pfterm.py` | Its URL and token |

- **Tools.** `run_command`, `write_files` and `read_files` work on whichever Linux is connected. `computer` drives the full desktop below with screenshots, mouse and keyboard. `browser` drives Chromium over CDP, live or headless, and returns numbered page elements; private and loopback addresses are blocked, in new tabs and for WebSockets too (WebSockets need a current Chrome; a remote CDP browser guards only the agent's own tab, and not its WebSockets).
- **Full desktop.** The **Full desktop** button (in *Linux OS* or *Desktop*) shows a real XFCE desktop with panel, dock, file manager, terminal and web browser, live. You watch while agents work; tick **Take control** to use it yourself. The first start installs it (`bridge/swarm-desktop.sh`, apt, dnf or apk), which takes a few minutes. It needs the cloud sandbox, a Linux computer or a remote host, because macOS and the in-browser Linux have no X server. The picture travels over VNC, which listens only on loopback and is reached through `pfterm`'s token-checked `/vnc` tunnel.
- **Computer use.** The `computer` tool uses a Cua-style set of actions: screenshot, click, double-click, right-click, move, drag, type, key, scroll, cursor position, window list and focus, open URL, launch, wait and clipboard. Any action can return the screen it leaves behind.
- **Linux OS view.** A desktop with a dock: Terminal (xterm), Files, System, Agent activity, the agent's Browser, the Full desktop, the Screen, and unkernel.dev's own desktop. On a phone each window fills the screen.
- **Never lose work.** Agents save progress notes as they go. When one hits a usage limit, another model picks up from its notes and partial output, and the handoff is drawn on the board. Notes are also written to `~/.swarm-os/progress.jsonl`, where coding CLIs read them through MCP.

### Swarm board and automations

- **Board.** Watch the swarm as a **Kanban** (Working, Needs you, Review, Done, Stopped) whose cards move by themselves, or as an **n8n-style node graph** of who spawned whom, every handoff and every artifact. Drag a stopped card back to Working to resume it.
- **Automations.** Node workflows in the manner of n8n and Nod: Trigger → Agent / Command / Web page / Condition → Output, run on demand, at startup or on a schedule. Conditions branch true/false, and each node's output is the next one's `{{input}}`.

### Routing, multiplayer and MCP

- **Router.** Four strategies: **S1** (a small model grades each task), **heuristic**, **cascade** (start cheap and escalate when an answer fails, is too short or refuses) and **fixed**. With free mode on, the tiers are a ladder of free models ordered by strength. A chart shows how much work each tier took.
- **Multiplayer rooms.** Windows on one machine (BroadcastChannel) or different machines (WebRTC, paired by swapping two codes, no server) lend each other models, including local models and CLI agents if the lender allows it. The call runs on the lender's machine with the lender's keys; keys never cross the wire. Lending is off by default, each borrower needs approval, and there is an hourly cap.
- **MCP server.** The bridge serves `/mcp` (streamable HTTP, bearer token), so Claude Code, Codex and Gemini CLI can read and write the shared progress log, run commands, edit files and use the agent browser. **Bridge & CLIs** shows the exact `mcp add` command for each.

### No key, no server

Besides local servers and OpenRouter's free models, three routes need no key at all: **Chrome's built-in AI** (Gemini Nano), **WebLLM** (a small model downloaded once and run on your GPU in the tab; opt-in) and **AI Horde** (a volunteer network, anonymous key; slow). Reverse-engineered "free" endpoints whose terms forbid this use are deliberately left out.

### From Agent-OS Forge 5 and RTBT Forge

- **MCP tool servers** (streamable HTTP). Their tools join the orchestrator's and every agent's toolset. Calls need your approval unless you mark the server trusted. There is a tool scratchpad for calling tools by hand.
- **Web source policy.** Allow or block domains, with presets. Each run gets an **evidence ledger** showing what was found, read and cited.
- **Judge panel.** Up to five judges per verdict; the median score and the majority decide.
- **Artifact tools for agents.** `read_artifact` and `preview_artifact` let agents revise an app and show it to you.
- **Request preview and diagnostics.** See the exact request as cURL, and run a health check of the browser.
- **Design Studio additions.** Button styles and shapes, wallpapers, textures, phone navigation modes and large tap targets.
- **Critique and revise.** Optional. An independent reviewer audits each final answer, and it is rewritten when real defects turn up; the review is shown under the reply.
- **Council controls.** Editable judge "house rules" apply to every verdict. A minimum number of admitted contributions can be required before the orchestrator answers.
- **Context budget.** Long chats trim their oldest turns instead of failing or overpaying.
- **Work board.** Next steps and tasks from the final answer become a board you can move cards across.
- **Run exchange.** Runs can be exported as JSON and imported back.
- **Local workspace scan.** Finds secrets, private keys, known token formats and risky code patterns with no model involved, and saves a report. Any imported file can be sent to chat for review.
- **Telemetry.** Risk signals, a legend of what the provenance graph is built from, and graph export.
- **Artifact review.** Send an artifact to an Ops lane for review, or attach a snapshot to chat for a vision model.
- **Model capabilities.** Modalities, context size, tools, reasoning support and price are shown under each model slot.
- **Security and ops lanes.** All 59 were already present from RTBT, in the Ops Deck. RTBT's "seed demo telemetry" was left out on purpose: SWARM OS's telemetry only shows real events.

## The Mac app

Download the `.dmg` for your Mac (Apple Silicon `arm64` or Intel `x64`) from **Releases**, or from the latest run's artifacts in **Actions**. Builds without an Apple Developer certificate are ad-hoc signed, so macOS asks once. Right-click → **Open**, or run:

```sh
xattr -dr com.apple.quarantine "/Applications/SWARM OS.app"
```

- **Terminal environment.** The app reads your login shell's environment, so it finds the `claude`, `codex`, `gemini`, `kimi` and `cn` CLIs and the API keys your terminal knows about.
- **Your Continue setup.** Models and keys in `~/.continue/config.yaml` (with secrets in `~/.continue/.env`) become swarm agents.
- **Menu switches.** **SWARM OS → Allow CLI Agents** and **Allow Sandboxes** are off by default, and each asks before turning on.
- **It calls you back.** When a run ends or an agent waits for your approval while the window is in the background, you get a notification, and the Dock icon counts the approvals. Turn it off in **Settings > Providers > Run controls**.
- **Quit, crashes and logs.** Quitting during a run asks first. If the window crashes or stops responding, you can reload it. **Help > Show Log File** shows starts, bridge restarts and crashes; it never holds prompts, keys or tokens.
- **Menu bar, Dock and shortcut.** The menu bar item shows whether the swarm is idle, working or needs you, with the number of agents and the cost so far. From it, or from the Dock icon's menu, you can start a chat or stop the run. **SWARM OS > Quick Ask Shortcut** (off until you choose one of four) brings the app forward with the cursor in an empty message box. If macOS already uses Option-Command-Space on your Mac, pick another.
- **Open a file.** Open a workspace, a run or a text file (up to 5 MB) with the app, for example with `open -a "SWARM OS" notes.md`. The app always asks before it adds anything.
- **Updates.** **SWARM OS > Check for Updates...** asks GitHub's public release page for the newest version number and sends nothing about you. **Check Daily** (off by default) does it once a day and speaks up only when there is a new version. The app never downloads or installs anything by itself.
- **Check a download.** Each release lists its checksums in `SHA256SUMS.txt`: `shasum -a 256 -c SHA256SUMS.txt --ignore-missing`.

To ship signed and notarized builds, add these repository secrets: `MAC_CERTS`, `MAC_CERTS_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD` and `APPLE_TEAM_ID`.

## On the web (Vercel)

`vercel.json` builds `public/` with a zero-dependency script and serves the app as an installable web app (manifest, service worker, home-screen icons).

**Live at <https://swarm-os-tau.vercel.app>** (Vercel project `swarm-os`). On a phone, open it and choose **Share → Add to Home Screen** (iOS) or **Install app** (Android).

- **Who can open it.** Vercel Authentication is on, the team's default, so the site asks visitors to log in to Vercel with access to this team. To make it open to anyone, turn it off in **Project → Settings → Deployment Protection**. Your API keys stay safe either way: they live in each browser or in Vercel's environment, never in the page.
- **Automatic deploys.** Connect the repository once in **Project → Settings → Git** (`CartyChris/swarm-os-mac`, production branch `main`). Until then, new versions are deployed by hand.

### Cloud bridge (optional)

`api/bridge.js` speaks the same protocol as the local bridge, at `/v1/*`. It serves two purposes:

- It reaches providers that refuse browser requests: z.ai, Cerebras, Tavily, Moonshot's Anthropic surface and TypeSafe.
- It lets you keep API keys in Vercel instead of on each device. Set `OPENROUTER_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` and so on in **Project → Settings → Environment Variables**. The bridge attaches them server-side and never sends them to the browser.

To use it:

1. Set `SWARM_BRIDGE_TOKEN` (16+ random characters) in the Vercel project.
2. On each device, open **Bridge & CLIs** and pair: the URL is the site itself, and the token is that value.

The cloud bridge only speaks https, only to allow-listed hosts, and refuses loopback and private addresses. Extend the list with `SWARM_ALLOW_HOSTS=host1,host2`. It cannot run CLIs or reach model servers on your computer; that is what the Mac app is for.

### Cloud sandbox (optional)

`api/sandbox.js` gives the web app a Linux machine: a [Vercel Sandbox](https://vercel.com/docs/vercel-sandbox) running `pfterm.py`. Set `SWARM_SANDBOX_CODE` (8+ characters; `SWARM_BRIDGE_TOKEN` is used if it is not set), open **Terminal → Cloud sandbox** and enter the code once. It is checked server-side, then a signed, HttpOnly cookie stands in for 12 hours. Requests must come from the site itself, wrong codes are rate limited, and only sandboxes the route created can be touched. Sandboxes stop after 5–45 minutes (your choice), use 2 vCPUs (4 optional) and are billed to the Vercel team. Ports 3000, 5173 and 8000 are exposed for dev-server previews, at unguessable public URLs.

A sandbox is throwaway by default. Tick **Keep my cloud desktop** (Terminal → Settings) to save its disk between sessions, so the desktop is installed once and your files survive. Vercel bills that snapshot storage; the last snapshot is kept for up to 14 days unused, and **Delete the kept desktop** removes it.

Without the cloud bridge, the web app still works fully with browser-reachable providers (OpenRouter, Anthropic, OpenAI, Gemini, Groq, Mistral, xAI, Together, DeepSeek, Moonshot), using keys stored in that browser.

## Security model

- **Local bridge.** Listens on `127.0.0.1` only. Every request needs a random token, and a Host-header check blocks DNS rebinding. In the Mac app, the token reaches only the app's own origin, through the preload script.
- **Credentials.** Values never reach the page. A credential is only ever attached to requests for its own provider's hosts.
- **Isolation.** Artifact previews and the code runner run in iframes without `allow-same-origin`, so they cannot read the app's storage. Artifacts are never opened as same-origin pages.
- **Approvals.** MCP tool calls and flagged agent tools wait for your approval. The approval bar shows in every layout.

## Develop

```sh
npm ci
npm start                 # the Mac app from source
npm test                  # bridge, cloud bridge, terminal, browser, MCP and sandbox tests; sync checks
npm run test:e2e          # Chromium end to end: fake Ollama and MCP servers, live artifacts, chat features
npm run test:cdn          # KaTeX, Pyodide, Mermaid, React previews (needs internet; runs in CI)
npm run test:electron     # the real Electron app, headless: pairs natively, selfTest() must pass
npm run build:web         # public/ for any static host
npm run dist:mac          # .dmg/.zip (on a Mac)
npm run icon              # re-render all icons from their SVG source
```

```
app/main/            Electron main process and preload
app/renderer/        the SWARM OS harness (single HTML file) + web-app manifest, service worker, icons
bridge/              the local bridge: proxy, credential discovery, CLI agents, Continue, local servers
api/bridge.js        the cloud bridge (Vercel function)
api/sandbox.js       the cloud Linux sandbox (Vercel function + Vercel Sandbox)
bridge/pfterm.py     PTY + file server and VNC tunnel for any Linux (local, cloud, remote)
bridge/swarm-desktop.sh  installs and starts the XFCE desktop agents drive
scripts/             web build, icon renderer, embedded-bridge sync
test/                node:test suites and the Electron smoke runner
```

The first commit is the harness and bridge exactly as provided, so `git diff` against it shows every change.

## Acknowledgements

The Elephant–Goldfish workflow follows the method of [google/elephant-goldfish-model](https://github.com/google/elephant-goldfish-model) (Apache-2.0); its reviewer personas are paraphrased and condensed, with attribution in the source and in `THIRD_PARTY_NOTICES.md`. Memory follows ideas from Letta and mem0 (Apache-2.0), and the workflows follow addyosmani/factory, crewAI, LangGraph, AutoGen and outputlayer/local-research-agent. All of it is reimplemented; none of their code is included.

Local-runtime default ports and the `config.yaml`/`.env` layout follow [Continue](https://github.com/continuedev/continue) (Apache-2.0). No Continue source code is included. Features were ported from the author's Agent-OS Forge 5 and RTBT Forge harnesses, and modelled on [Open WebUI](https://github.com/open-webui/open-webui)'s chat experience (reimplemented, not copied).
