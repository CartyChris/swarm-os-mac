# Third-party notices

SWARM OS reimplements ideas from the projects below. No source code from them is included unless stated.

## google/elephant-goldfish-model — Apache License 2.0

Copyright Google LLC. https://github.com/google/elephant-goldfish-model

The Elephant–Goldfish workflow (`WORKFLOWS.egm` and `GOLDFISH` in `app/renderer/swarm-os.html`) follows EGM's brainstorm → draft → fresh-context review method. The reviewer personas (comprehension, structural, design critic, implementation readiness, zoom-out) and the synthesizer are condensed paraphrases of EGM's `agents/*.md` files. The Security Goldfish is original to SWARM OS. EGM skills that a user imports from GitHub keep their Apache-2.0 license and source link inside the app.

## Bundled in the app

- **xterm.js** (`@xterm/xterm` 6.0.0, `@xterm/addon-fit` 0.11.0) — MIT, Copyright The xterm.js authors. Vendored into the page by `scripts/vendor.mjs` for the terminal views.
- **Lucide** (`lucide-static` 0.545.0) — ISC, Copyright Lucide Contributors; portions MIT, Copyright Cole Bemis (Feather). The interface icons (`ICONS` in `app/renderer/swarm-os.html`) are a subset of its SVG paths.

## Loaded at runtime, not bundled

- **unkernel** 0.3.0 (pithings/unkernel) — MIT for its JavaScript, GPL-2.0-only for the Linux kernel image it boots. SWARM OS does not ship it: the page imports it from jsDelivr only when you choose *Linux in this browser*, and its source is at https://github.com/pithings/unkernel.
- **WebLLM** 0.2.89 (mlc-ai/web-llm) — Apache-2.0. Imported from jsDelivr only after you turn on *Run a model in this tab*. Model weights come from their publishers under their own licenses.
- **noVNC** 1.7.0 (`@novnc/novnc`) — MPL-2.0. Imported from jsDelivr only when you open the live desktop; its source is at https://github.com/novnc/noVNC.
- **Desktop packages** (XFCE, Xvfb, x11vnc, xdotool, ImageMagick, Google Chrome or Epiphany) — not shipped. `bridge/swarm-desktop.sh` installs them on your Linux from its distribution (Chrome from Google), each under its own license.
- **@vercel/sandbox** 5.3.1 — Apache-2.0. Installed at deploy time for `api/sandbox.js` on Vercel; not part of the Mac app.

## Reimplemented from (no code included)

- **n8n-io/nod** — Apache-2.0. Automations (scheduled node workflows), the Vault for secrets a browser agent types without the model seeing them, and approvals follow Nod's design.
- **n8n** — the node-graph editor for automations and the swarm board's node view follow n8n's look and model (Sustainable Use License; no code used).
- **OmniRoute** (diegosouzapw/OmniRoute, via the author's fork) — MIT. Its free-tier catalog was the reference for which free and keyless providers to add and which to skip because their terms forbid automated use.
- **OpenAgent 4.1 Liquid Glass preview** — the Liquid Glass look (translucent, blurred panels) was redrawn from the author's own design file.
- **portable-terminal** — `bridge/pfterm.py` (PTY over WebSocket with SSE fallback and a confined file API) follows the portable-terminal pattern.

## Skill packs imported at runtime

Skills are fetched from these repositories only when a user imports them, and each keeps its license and source:

- affaan-m/ECC — MIT
- addyosmani/agent-skills — MIT
- google/elephant-goldfish-model — Apache-2.0

## Patterns referenced (no code included)

letta-ai/letta (Apache-2.0), mem0ai/mem0 (Apache-2.0), crewAIInc/crewAI (MIT), LangGraph (MIT), AutoGen (MIT/CC-BY), addyosmani/factory (MIT), varun1505/awesome-software-factories (CC0), outputlayer/local-research-agent (MIT), rohitg00/ai-engineering-from-scratch (MIT), 2FastLabs/agent-squad (Apache-2.0), NVIDIA/OpenShell (Apache-2.0), ml-explore/mlx and mlx-lm (MIT), ddalcu/mlx-serve (MIT), osaurus-ai/osaurus (MIT), Generated-Computers/Locals (Apache-2.0), Aider (Apache-2.0), OpenCode (MIT), Cline (Apache-2.0), Open Interpreter (Apache-2.0), Continue (Apache-2.0), Open WebUI.
