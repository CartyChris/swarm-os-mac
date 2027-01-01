#!/usr/bin/env node
/*
 * SWARM OS BRIDGE
 * A small companion for the SWARM OS web app. Zero dependencies, Node 18+.
 *
 *   node swarm-bridge.mjs
 *
 * It does four jobs a web page cannot do for itself:
 *
 *   1. Reaches providers that refuse browser requests. api.z.ai, Cerebras,
 *      Tavily and Moonshot's Anthropic surface all reject cross-origin calls.
 *      This forwards them.
 *   2. Finds the credentials your CLIs already have, and uses them WITHOUT
 *      handing them to the browser. The page asks for "zai"; the key is
 *      attached here and never crosses into the tab. A credential is only ever
 *      attached to its own provider's hosts.
 *   3. Runs your installed coding CLIs as swarm agents. Kimi Code CLI, Claude
 *      Code, Codex, Gemini CLI and Continue CLI each get spawned in their own
 *      headless print mode, so work runs on your subscription and your auth.
 *   4. Reads your Continue setup. Models and keys you configured in
 *      ~/.continue/config.yaml become swarm agents, and every local model server
 *      Continue knows how to talk to (Ollama, LM Studio, llama.cpp, Msty,
 *      Lemonade, Jan, Docker Model Runner, text-generation-webui) is detected —
 *      the zero-cost, no-quota route.
 *
 * Security posture, deliberately narrow:
 *   - binds 127.0.0.1 only, never a public interface
 *   - every API request must carry the pairing token printed at startup
 *   - the Host header must name this loopback listener (DNS-rebinding guard)
 *   - upstream hosts are allow-listed; anything else is refused
 *   - credential values are never returned to the browser, only their names
 *   - spawning a CLI is OFF until you pass --allow-cli
 *   - the terminal (a real shell, through pfterm.py) is OFF until --allow-terminal
 *   - the agent browser (Chrome driven over CDP) is OFF until --allow-browser
 *   - nothing is installed, updated or launched without you asking
 *
 * MCP: POST /mcp is a Model Context Protocol server (streamable HTTP, JSON
 * responses) for coding CLIs. Claude Code:
 *   claude mcp add --transport http swarm-os http://127.0.0.1:8787/mcp --header "Authorization: Bearer <token>"
 * Tools: swarm_status, swarm_save_progress, swarm_read_progress, and — only
 * while their switches are on — swarm_run_command / swarm_*_file (workspace)
 * and swarm_browser (agent browser).
 *
 * Flags:
 *   --port <n>        default 8787
 *   --token <s>       use a fixed token instead of a random one
 *   --allow-cli       permit spawning local coding CLIs as agents
 *   --allow-sandbox   permit disposable sandboxes that can run commands
 *   --allow-terminal  permit a real shell in the app (needs python3; runs pfterm.py on 127.0.0.1)
 *   --terminal-root <d> where the terminal starts and files sync (default ~/swarm-os-workspace)
 *   --allow-browser   permit the agent browser (launches Chrome/Chromium/Edge/Brave with its own profile)
 *   --sandbox-root <d>  where sandboxes live (default ~/.swarm-os/sandboxes)
 *   --skills-dir <d>  where SWARM OS writes skills (default ~/.swarm-os/skills)
 *   --allow-host <h>  add one extra upstream host (repeatable)
 *   --serve-app <f>   also serve this HTML file at / (same origin as the API)
 *
 * Embedding (the macOS app does this):
 *   import { startBridge } from "./swarm-bridge.mjs";
 *   const b = await startBridge({ port, token, allowCli, env });
 *   ...; await b.close();
 */

import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { pipeline } from "node:stream";
import { fileURLToPath } from "node:url";

export const VERSION = "1.3.0";

export const DEFAULT_ALLOWED_HOSTS = [
  "openrouter.ai", "api.z.ai", "open.bigmodel.cn",
  "api.moonshot.ai", "api.kimi.com",
  "api.anthropic.com", "api.openai.com", "generativelanguage.googleapis.com",
  "api.deepseek.com", "api.groq.com", "api.mistral.ai", "api.x.ai",
  "api.together.xyz", "api.cerebras.ai", "api.fireworks.ai",
  "api.typesafe.ai",
  // free tiers and no-key providers
  "gen.pollinations.ai", "oai.endpoints.kepler.ai.cloud.ovh.net", "api.llm7.io", "aihorde.net", "api.sambanova.ai",
  "integrate.api.nvidia.com", "api.siliconflow.com", "api.cohere.com", "router.huggingface.co",
  "models.github.ai", "api.kilo.ai",
  "api.tavily.com", "api.exa.ai", "api.firecrawl.dev", "google.serper.dev",
  "api.search.brave.com", "r.jina.ai",
  "127.0.0.1", "localhost"
];

/* Which hosts each credential may be sent to. A key found for one provider is
   never attached to a request bound for another, even an allow-listed one. */
export const CREDENTIAL_HOSTS = {
  openrouter: ["openrouter.ai"],
  openai: ["api.openai.com"],
  anthropic: ["api.anthropic.com"],
  google: ["generativelanguage.googleapis.com"],
  deepseek: ["api.deepseek.com"],
  groq: ["api.groq.com"],
  mistral: ["api.mistral.ai"],
  xai: ["api.x.ai"],
  together: ["api.together.xyz"],
  cerebras: ["api.cerebras.ai"],
  fireworks: ["api.fireworks.ai"],
  zai: ["api.z.ai", "open.bigmodel.cn"],
  moonshot: ["api.moonshot.ai", "api.kimi.com"],
  jev: ["api.typesafe.ai"],
  sambanova: ["api.sambanova.ai"],
  nvidia: ["integrate.api.nvidia.com"],
  siliconflow: ["api.siliconflow.com"],
  cohere: ["api.cohere.com"],
  huggingface: ["router.huggingface.co"],
  github_models: ["models.github.ai"],
  kilo: ["api.kilo.ai"],
  tavily: ["api.tavily.com"],
  exa: ["api.exa.ai"],
  firecrawl: ["api.firecrawl.dev"],
  serper: ["google.serper.dev"],
  brave: ["api.search.brave.com"]
};

/* ------------------------------------------------------------- utilities */
const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return null; } };
const readText = (p) => { try { return fs.readFileSync(p, "utf8"); } catch { return ""; } };
const exists = (p) => { try { fs.accessSync(p); return true; } catch { return false; } };
export const redact = (v) => {
  if (!v) return "";
  const s = String(v);
  return s.length <= 10 ? "****" : s.slice(0, 5) + "…" + s.slice(-4);
};
/* Substitute a {placeholder} literally. String.prototype.replace with a string
   argument would expand "$&", "$'" and friends inside the user's prompt. */
export const fill = (template, key, value) => String(template).split("{" + key + "}").join(String(value));

// Enough TOML for the flat "key = value" lines these configs actually use.
export function tinyToml(text) {
  const out = {};
  let section = "";
  for (const raw of String(text || "").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const sec = line.match(/^\[([^\]]+)\]$/);
    if (sec) { section = sec[1]; continue; }
    const kv = line.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/);
    if (!kv) continue;
    let v = kv[2].trim().replace(/^["']|["']$/g, "");
    out[(section ? section + "." : "") + kv[1]] = v;
  }
  return out;
}

/* Enough YAML for a Continue config.yaml: block maps, block lists, inline
   [a, b] lists, quoted and plain scalars, comments. Anchors, multi-line
   scalars and flow maps are skipped rather than guessed at. */
export function tinyYaml(text) {
  const lines = [];
  for (const raw of String(text || "").replace(/\r/g, "").split("\n")) {
    const noComment = stripYamlComment(raw);
    if (!noComment.trim() || noComment.trim() === "---") continue;
    lines.push({ indent: noComment.match(/^ */)[0].length, text: noComment.trim() });
  }
  let i = 0;
  const isItem = (t) => t === "-" || t.startsWith("- ");
  function scalar(s) {
    s = s.trim();
    if (s === "" || s === "~" || s === "null") return null;
    if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) return s.slice(1, -1);
    if (s.startsWith("[") && s.endsWith("]")) return s.slice(1, -1).split(",").map((x) => scalar(x)).filter((x) => x !== null);
    if (s === "true") return true;
    if (s === "false") return false;
    if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
    return s;
  }
  function block(indent) {
    if (i >= lines.length) return null;
    return isItem(lines[i].text) ? list(lines[i].indent) : map(indent);
  }
  function map(indent) {
    const out = {};
    while (i < lines.length && lines[i].indent === indent && !isItem(lines[i].text)) {
      const m = lines[i].text.match(/^("[^"]*"|'[^']*'|[^:]+?)\s*:(?:\s+(.*))?$/);
      i++;
      if (!m) continue;
      const key = String(scalar(m[1]));
      const rest = m[2];
      if (rest !== undefined && rest !== "") { out[key] = scalar(rest); continue; }
      if (i < lines.length && lines[i].indent > indent) out[key] = block(lines[i].indent);
      else if (i < lines.length && lines[i].indent === indent && isItem(lines[i].text)) out[key] = list(indent);
      else out[key] = null;
    }
    return out;
  }
  function list(indent) {
    const out = [];
    while (i < lines.length && lines[i].indent === indent && isItem(lines[i].text)) {
      const after = lines[i].text.slice(1).trimStart();
      if (!after) { i++; out.push(i < lines.length && lines[i].indent > indent ? block(lines[i].indent) : null); continue; }
      if (!after.startsWith("[") && /^("[^"]*"|'[^']*'|[^:\s][^:]*?)\s*:(\s|$)/.test(after)) {
        // "- key: value" opens a map whose further keys sit one column past the dash.
        const childIndent = indent + (lines[i].text.length - after.length);
        lines[i] = { indent: childIndent, text: after };
        out.push(map(childIndent));
      } else {
        out.push(scalar(after));
        i++;
      }
    }
    return out;
  }
  return lines.length ? block(lines[0].indent) : null;
}
function stripYamlComment(line) {
  let q = null;
  for (let k = 0; k < line.length; k++) {
    const c = line[k];
    if (q) { if (c === q) q = null; continue; }
    if (c === '"' || c === "'") q = c;
    else if (c === "#" && (k === 0 || /\s/.test(line[k - 1]))) return line.slice(0, k).replace(/\s+$/, "");
  }
  return line.replace(/\s+$/, "");
}
export function parseDotEnv(text) {
  const out = {};
  for (const raw of String(text || "").split("\n")) {
    const m = raw.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  return out;
}

/* A prompt that starts with "-" would be read as one of the CLI's own flags
   (--yolo, --dangerously-skip-permissions). A line break in front keeps it text. */
const promptArg = (template, prompt) => fill(template, "prompt", template === "{prompt}" && prompt.startsWith("-") ? "\n" + prompt : prompt);

/* Does this path really end up inside root? Follows links from the deepest part
   that exists; a link to nothing counts as leaving, as writing would create its target. */
function reallyInside(root, p) {
  const there = (x) => { try { fs.lstatSync(x); return true; } catch { return false; } };
  if (!there(root)) return true;                    // nothing on disk yet, so no links either
  let probe = p;
  while (!there(probe) && probe !== root) probe = path.dirname(probe);
  try { const r = path.relative(fs.realpathSync(root), fs.realpathSync(probe)); return !r.startsWith("..") && !path.isAbsolute(r); }
  catch { return false; }
}

/* A redirect would carry the request, its key included, to a host nobody
   allow-listed. Name that host and nothing else from the address. */
export function redirectError(target, location) {
  let host = "an address that could not be read";
  try { host = new URL(location, target).host || host; } catch { /* keep the wording */ }
  return "upstream_redirect: " + target.hostname + " tried to send this request on to " + host + ". The bridge does not follow redirects.";
}
/* Node's reason names the header but never its value, which may be a key. */
export const unsendable = (e) => /header/i.test(e.message)
  ? "The request could not be sent: " + e.message + ". Check the key for a line break, a curly quote or another special character."
  : "The request could not be sent: " + (e.code || "it is not valid HTTP") + ".";

function makeWhich(env) {
  return function whichSync(bin) {
    const exts = process.platform === "win32" ? [".cmd", ".exe", ".bat", ""] : [""];
    for (const dir of (env.PATH || "").split(path.delimiter)) {
      if (!dir) continue;
      for (const ext of exts) {
        const p = path.join(dir, bin + ext);
        try { fs.accessSync(p, fs.constants.X_OK); return p; } catch { /* keep looking */ }
      }
    }
    return null;
  };
}

/* ========================================================== CONTINUE
 * Continue (continue.dev) keeps its models in ~/.continue/config.yaml (or the
 * legacy config.json), with secrets in ~/.continue/.env. Mapping those onto
 * SWARM OS providers means a model you already set up there is one click away
 * here — and its key, like every other, stays inside this process.
 */
export const CONTINUE_PROVIDER_MAP = {
  openai: "openai", anthropic: "anthropic", gemini: "google", mistral: "mistral",
  deepseek: "deepseek", groq: "groq", xai: "xai", together: "together",
  cerebras: "cerebras", fireworks: "fireworks", openrouter: "openrouter",
  moonshot: "moonshot", zai: "zai",
  ollama: "ollama", lmstudio: "lmstudio", "llama.cpp": "llamacpp", llamacpp: "llamacpp",
  llamafile: "llamacpp", msty: "msty", lemonade: "lemonade", docker: "docker_models",
  "text-gen-webui": "textgenwebui", jan: "jan"
};
export function discoverContinue(home, env) {
  const dir = env.CONTINUE_GLOBAL_DIR || path.join(home, ".continue");
  const secrets = parseDotEnv(readText(path.join(dir, ".env")));
  const resolve = (v) => {
    if (typeof v !== "string") return v ?? null;
    const m = v.match(/^\$\{\{\s*secrets\.([A-Za-z0-9_]+)\s*\}\}$/);
    if (!m) return v.includes("${{") ? null : v;
    return secrets[m[1]] || env[m[1]] || null;
  };
  let cfg = null, file = null;
  for (const name of ["config.yaml", "config.yml", "config.json"]) {
    const f = path.join(dir, name);
    if (!exists(f)) continue;
    try { cfg = name.endsWith(".json") ? readJson(f) : tinyYaml(readText(f)); } catch { cfg = null; }
    file = f;
    if (cfg) break;
  }
  const models = [], hubRefs = [], keys = [];
  if (cfg && Array.isArray(cfg.models)) {
    for (const m of cfg.models) {
      if (!m || typeof m !== "object") continue;
      if (m.uses) { hubRefs.push(String(m.uses)); continue; }
      const cProvider = String(m.provider || "").toLowerCase();
      const swarm = CONTINUE_PROVIDER_MAP[cProvider] || null;
      const key = resolve(m.apiKey);
      const apiBase = resolve(m.apiBase);
      if (key && swarm && CREDENTIAL_HOSTS[swarm]) {
        // A custom apiBase means the key belongs to some other endpoint; only
        // adopt it for the provider when it points at that provider's own host.
        let ok = !apiBase;
        if (apiBase) { try { ok = CREDENTIAL_HOSTS[swarm].includes(new URL(apiBase).hostname); } catch { ok = false; } }
        if (ok) keys.push({ provider: swarm, key });
      }
      models.push({
        name: String(m.title || m.name || m.model || "model"),
        provider: cProvider, swarmProvider: swarm, model: String(m.model || ""),
        apiBase: apiBase || null, roles: Array.isArray(m.roles) ? m.roles : [], hasKey: !!key
      });
    }
  }
  const where = file ? (file.startsWith(home) ? "~" + file.slice(home.length) : file) : null;
  return { present: !!cfg, file: where, models, hubRefs, keys };
}

/* =================================================== CREDENTIAL DISCOVERY
 * Read-only. Values stay in this process; the browser only learns the names.
 */
export function discoverCredentials(home, env) {
  const found = {};
  const put = (provider, value, source) => {
    if (!value || found[provider]) return;
    found[provider] = { key: String(value).trim(), source };
  };
  const E = env;

  put("openrouter", E.OPENROUTER_API_KEY, "env OPENROUTER_API_KEY");
  put("openai", E.OPENAI_API_KEY, "env OPENAI_API_KEY");
  put("anthropic", E.ANTHROPIC_API_KEY, "env ANTHROPIC_API_KEY");
  put("google", E.GEMINI_API_KEY || E.GOOGLE_API_KEY, "env GEMINI_API_KEY");
  put("deepseek", E.DEEPSEEK_API_KEY, "env DEEPSEEK_API_KEY");
  put("groq", E.GROQ_API_KEY, "env GROQ_API_KEY");
  put("mistral", E.MISTRAL_API_KEY, "env MISTRAL_API_KEY");
  put("xai", E.XAI_API_KEY || E.GROK_API_KEY, "env XAI_API_KEY");
  put("together", E.TOGETHER_API_KEY, "env TOGETHER_API_KEY");
  put("cerebras", E.CEREBRAS_API_KEY, "env CEREBRAS_API_KEY");
  put("fireworks", E.FIREWORKS_API_KEY, "env FIREWORKS_API_KEY");
  put("zai", E.ZAI_API_KEY || E.ZHIPUAI_API_KEY || E.GLM_API_KEY || E.Z_AI_API_KEY, "env ZAI_API_KEY");
  put("moonshot", E.MOONSHOT_API_KEY || E.KIMI_API_KEY, "env MOONSHOT_API_KEY");
  put("jev", E.TYPESAFE_API_KEY || E.JEV_API_KEY, "env TYPESAFE_API_KEY");
  put("sambanova", E.SAMBANOVA_API_KEY, "env SAMBANOVA_API_KEY");
  put("nvidia", E.NVIDIA_API_KEY || E.NGC_API_KEY, "env NVIDIA_API_KEY");
  put("siliconflow", E.SILICONFLOW_API_KEY, "env SILICONFLOW_API_KEY");
  put("cohere", E.COHERE_API_KEY || E.CO_API_KEY, "env COHERE_API_KEY");
  put("huggingface", E.HF_TOKEN || E.HUGGINGFACE_API_KEY || E.HUGGING_FACE_HUB_TOKEN, "env HF_TOKEN");
  put("github_models", E.GITHUB_MODELS_TOKEN, "env GITHUB_MODELS_TOKEN");
  put("kilo", E.KILO_API_KEY || E.KILOCODE_API_KEY, "env KILO_API_KEY");

  // Claude Code. It may be pointed at z.ai or Kimi via ANTHROPIC_BASE_URL, in
  // which case the token belongs to that plan, not to Anthropic.
  const anthBase = E.ANTHROPIC_BASE_URL || "";
  const anthTok = E.ANTHROPIC_AUTH_TOKEN || "";
  if (anthTok) {
    if (anthBase.includes("z.ai") || anthBase.includes("bigmodel")) put("zai", anthTok, "env ANTHROPIC_AUTH_TOKEN pointed at z.ai");
    else if (anthBase.includes("moonshot") || anthBase.includes("kimi")) put("moonshot", anthTok, "env ANTHROPIC_AUTH_TOKEN pointed at Kimi");
    else put("anthropic", anthTok, "env ANTHROPIC_AUTH_TOKEN");
  }
  for (const f of [path.join(home, ".claude", "settings.json"), path.join(home, ".claude.json"), path.join(home, ".config", "claude", "settings.json")]) {
    const j = readJson(f);
    if (!j) continue;
    const cenv = j.env || {};
    const base = cenv.ANTHROPIC_BASE_URL || "";
    const tok = cenv.ANTHROPIC_AUTH_TOKEN || cenv.ANTHROPIC_API_KEY || "";
    if (!tok) continue;
    const where = f.startsWith(home) ? "~" + f.slice(home.length) : f;
    if (base.includes("z.ai") || base.includes("bigmodel")) put("zai", tok, where);
    else if (base.includes("moonshot") || base.includes("kimi")) put("moonshot", tok, where);
    else put("anthropic", tok, where);
  }

  // Codex
  const codexAuth = readJson(path.join(home, ".codex", "auth.json"));
  if (codexAuth) put("openai", codexAuth.OPENAI_API_KEY || codexAuth.openai_api_key || codexAuth.api_key, "~/.codex/auth.json");
  const codexCfg = tinyToml(readText(path.join(home, ".codex", "config.toml")));
  Object.keys(codexCfg).forEach((k) => { if (/api_key$/i.test(k)) put("openai", codexCfg[k], "~/.codex/config.toml"); });

  // Kimi Code CLI
  const kimiCfg = tinyToml(readText(path.join(home, ".kimi", "config.toml")));
  Object.keys(kimiCfg).forEach((k) => { if (/api_key$/i.test(k)) put("moonshot", kimiCfg[k], "~/.kimi/config.toml"); });
  const kimiJson = readJson(path.join(home, ".kimi", "config.json"));
  if (kimiJson) put("moonshot", kimiJson.api_key || kimiJson.apiKey, "~/.kimi/config.json");

  // Gemini CLI
  const gem = readJson(path.join(home, ".gemini", "settings.json"));
  if (gem) put("google", gem.apiKey || (gem.security && gem.security.auth && gem.security.auth.apiKey), "~/.gemini/settings.json");

  // z.ai helpers
  const zai = readJson(path.join(home, ".z-ai", "config.json")) || readJson(path.join(home, ".zai", "config.json"));
  if (zai) put("zai", zai.api_key || zai.apiKey || zai.token, "~/.z-ai/config.json");

  // Continue — last, so a dedicated CLI's own credential wins a tie.
  const cont = discoverContinue(home, env);
  for (const k of cont.keys) put(k.provider, k.key, cont.file || "~/.continue");

  // Search providers
  const search = {};
  const puts = (n, v, s) => { if (v && !search[n]) search[n] = { key: String(v).trim(), source: s }; };
  puts("tavily", E.TAVILY_API_KEY, "env TAVILY_API_KEY");
  puts("exa", E.EXA_API_KEY, "env EXA_API_KEY");
  puts("firecrawl", E.FIRECRAWL_API_KEY, "env FIRECRAWL_API_KEY");
  puts("serper", E.SERPER_API_KEY, "env SERPER_API_KEY");
  puts("brave", E.BRAVE_API_KEY || E.BRAVE_SEARCH_API_KEY, "env BRAVE_API_KEY");

  return { found, search, continue: cont };
}

/* ========================================================== LOCAL SERVERS
 * Every local runtime Continue ships a provider for, at its default port.
 * Detected only — nothing is ever started for you. Local inference has no
 * per-token price and no quota: this is the genuinely unlimited free route.
 * Every probe must answer with a model list, so an unrelated dev server on a
 * generic port (5000, 8000, 8080) is not mistaken for one.
 */
export const LOCAL_SERVERS = [
  { provider: "ollama", name: "Ollama", base: "http://127.0.0.1:11434/v1", probe: "http://127.0.0.1:11434/api/tags" },
  { provider: "lmstudio", name: "LM Studio", base: "http://127.0.0.1:1234/v1", probe: "http://127.0.0.1:1234/v1/models" },
  // :8080 is llama.cpp's llama-server, a llamafile, or MLX-LM's mlx_lm.server — all OpenAI-compatible.
  { provider: "llamacpp", name: "llama.cpp / Llamafile / MLX-LM", base: "http://127.0.0.1:8080/v1", probe: "http://127.0.0.1:8080/v1/models" },
  // :1337 is Jan's API server or Osaurus (osaurus-ai/osaurus) — both OpenAI-compatible.
  { provider: "jan", name: "Jan / Osaurus", base: "http://127.0.0.1:1337/v1", probe: "http://127.0.0.1:1337/v1/models" },
  { provider: "mlxserve", name: "mlx-serve", base: "http://127.0.0.1:11234/v1", probe: "http://127.0.0.1:11234/v1/models" },
  { provider: "locals", name: "Locals", base: "http://127.0.0.1:8321/v1", probe: "http://127.0.0.1:8321/v1/models" },
  { provider: "msty", name: "Msty", base: "http://127.0.0.1:10000/v1", probe: "http://127.0.0.1:10000/v1/models" },
  { provider: "lemonade", name: "Lemonade", base: "http://127.0.0.1:8000/api/v1", probe: "http://127.0.0.1:8000/api/v1/models" },
  { provider: "docker_models", name: "Docker Model Runner", base: "http://127.0.0.1:12434/engines/v1", probe: "http://127.0.0.1:12434/engines/v1/models" },
  { provider: "textgenwebui", name: "text-generation-webui", base: "http://127.0.0.1:5000/v1", probe: "http://127.0.0.1:5000/v1/models" }
];
export async function detectLocalServers(servers = LOCAL_SERVERS, timeoutMs = 700) {
  const found = await Promise.all(servers.map(async (s) => {
    try {
      const r = await fetch(s.probe, { signal: AbortSignal.timeout(timeoutMs) });
      if (!r.ok) return null;
      const j = await r.json().catch(() => null);
      const list = j && (Array.isArray(j.data) ? j.data : Array.isArray(j.models) ? j.models : null);
      if (!list) return null;
      const models = list.map((m) => (m && (m.id || m.name || m.model)) || null).filter(Boolean).slice(0, 200);
      return { provider: s.provider, name: s.name, url: s.base, models };
    } catch { return null; }
  }));
  return found.filter(Boolean);
}

/* ================================================== CLI AGENT DEFINITIONS
 * Each entry is a headless invocation of a coding CLI the user already has.
 * argv is a template so a changed flag can be fixed from the app without
 * editing this file.
 */
export const CLI_AGENTS = {
  kimi: {
    bin: "kimi", label: "Kimi Code CLI",
    argv: ["-p", "{prompt}", "--output-format", "text", "--yolo"],
    modelFlag: ["-m", "{model}"],
    skillsFlag: ["--skills-dir", "{skills}"],
    note: "Runs on your Kimi coding plan. Ask for sub-agents in the prompt to engage K3 Swarm."
  },
  claude: {
    bin: "claude", label: "Claude Code",
    argv: ["-p", "{prompt}", "--output-format", "text"],
    modelFlag: ["--model", "{model}"],
    note: "Runs on your Claude subscription."
  },
  codex: {
    bin: "codex", label: "Codex CLI",
    argv: ["exec", "{prompt}"],
    modelFlag: ["-m", "{model}"],
    note: "Runs on your OpenAI/ChatGPT plan."
  },
  gemini: {
    bin: "gemini", label: "Gemini CLI",
    argv: ["-p", "{prompt}"],
    modelFlag: ["-m", "{model}"],
    note: "Runs on your Google account."
  },
  continue: {
    bin: "cn", label: "Continue CLI",
    argv: ["-p", "{prompt}", "--silent"],
    note: "Runs whatever model your Continue config points at. Point it at a local model and it costs nothing."
  },
  aider: {
    bin: "aider", label: "Aider",
    // --message runs one instruction and exits; no auto-commits so you review the diff yourself.
    argv: ["--message", "{prompt}", "--yes-always", "--no-auto-commits", "--no-pretty"],
    modelFlag: ["--model", "{model}"],
    note: "Aider pair programmer, one-shot. Edits files in the bridge's working folder; never commits."
  },
  opencode: {
    bin: "opencode", label: "OpenCode",
    argv: ["run", "{prompt}"],
    note: "OpenCode's non-interactive run, on whatever provider its config selects (local models work)."
  },
  cline: {
    bin: "cline", label: "Cline CLI",
    argv: ["--yolo", "{prompt}"],
    note: "Cline's headless mode. --yolo auto-approves its own actions, so this only runs when CLI agents are allowed."
  },
  interpreter: {
    bin: "interpreter", label: "Open Interpreter",
    argv: ["exec", "{prompt}"],
    modelFlag: ["-m", "{model}"],
    note: "Open Interpreter's non-interactive exec mode."
  },
  bsk: {
    bin: "bsk", label: "BrowserSkill",
    argv: ["{prompt}"],          // the app passes an explicit bsk subcommand line
    raw: true,
    note: "Tencent BrowserSkill. Borrows a tab from your real logged-in browser. Page content is untrusted."
  }
};

/* Runtimes worth knowing about. Detected only — SWARM OS never installs or
 * starts them for you. */
export const RUNTIME_BINS = {
  openshell: { bin: "openshell", label: "NVIDIA OpenShell", note: "Kernel-enforced sandboxes for agents. Run CLI agents inside one: openshell sandbox create --name swarm" },
  mlx_lm: { bin: "mlx_lm.server", label: "MLX-LM server", note: "mlx_lm.server --model <repo> serves an OpenAI API on :8080 (Apple silicon)." },
  mlx_serve: { bin: "mlx-serve", label: "mlx-serve", note: "Serves MLX models on :11234." },
  locals: { bin: "locals", label: "Locals", note: "Agent-oriented local server on :8321." },
  ollama: { bin: "ollama", label: "Ollama", note: "ollama serve on :11434." }
};

/* ========================================================== SANDBOXES
 * The pattern Greptile's TREX popularised: give a review agent its own throwaway
 * computer, let it actually run the change, and return evidence instead of an
 * opinion. This is a local reimplementation of that idea, not an integration
 * with their product.
 *
 * Everything is confined under the sandbox root, the whole feature is off until
 * you pass --allow-sandbox, and a small denylist refuses the commands that are
 * only ever destructive.
 */
export const CMD_DENY = /(^|[;&|\s])(rm\s+-rf\s+\/(?!\w)|mkfs|dd\s+if=|shutdown|reboot|halt|:\(\)\{|chmod\s+-R\s+777\s+\/|curl[^|]*\|\s*(ba)?sh|wget[^|]*\|\s*(ba)?sh)/i;

const APP_ASSETS = {
  "/manifest.webmanifest": "application/manifest+json", "/sw.js": "text/javascript; charset=utf-8",
  // the terminal's renderer, vendored (MIT) so it works offline
  "/vendor/xterm/xterm.js": "text/javascript; charset=utf-8", "/vendor/xterm/xterm.css": "text/css; charset=utf-8",
  "/vendor/xterm/addon-fit.js": "text/javascript; charset=utf-8", "/vendor/xterm/LICENSE": "text/plain; charset=utf-8"
};

/* =============================================================== TERMINAL
 * A real shell in the app. pfterm.py (Python 3.8+, standard library only) owns
 * the pty and speaks the Vercel Sandbox PTY protocol over a WebSocket, with an
 * SSE fallback and a file bridge confined to one folder. The bridge starts it
 * on 127.0.0.1 with a fresh random token passed through the environment, never
 * argv, and hands the page the URL and token only over the paired API. */
export const PFTERM_FILE = fileURLToPath(new URL("./pfterm.py", import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
}

/* ========================================================== AGENT BROWSER
 * Chrome (or Chromium, Edge, Brave) with its own throwaway profile, driven
 * over the DevTools protocol: visible on screen ("live") or headless, watched
 * from the app either way through a screencast. Or any remote CDP endpoint. */
export function findChrome(env = process.env, which = () => null) {
  const fromEnv = env.SWARM_CHROME || env.CHROME_PATH;
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  const home = env.HOME || os.homedir();
  const mac = ["Google Chrome", "Chromium", "Microsoft Edge", "Brave Browser", "Google Chrome Canary"].flatMap((n) => {
    const exe = n === "Brave Browser" ? "Brave Browser" : n;
    return ["/Applications/" + n + ".app/Contents/MacOS/" + exe, path.join(home, "Applications", n + ".app", "Contents", "MacOS", exe)];
  });
  const win = ["C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"];
  const list = process.platform === "darwin" ? mac : process.platform === "win32" ? win : [];
  for (const p of list) if (fs.existsSync(p)) return p;
  for (const b of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "brave-browser"]) { const p = which(b); if (p) return p; }
  return null;
}
export async function launchChrome({ executable, headless = true, profileDir, width = 1280, height = 800, extraArgs = [] }) {
  fs.mkdirSync(profileDir, { recursive: true });
  const portFile = path.join(profileDir, "DevToolsActivePort");
  try { fs.rmSync(portFile, { force: true }); } catch { /* none */ }
  const args = ["--remote-debugging-port=0", "--user-data-dir=" + profileDir, "--no-first-run", "--no-default-browser-check",
    "--disable-background-networking", "--disable-component-update", "--disable-sync", "--disable-features=Translate,MediaRouter,OptimizationHints",
    "--enable-features=LocalNetworkAccessChecks,LocalNetworkAccessChecksWebSockets",   // on by default in recent versions; see setLocal in agent-browser.mjs
    "--window-size=" + width + "," + height, ...extraArgs, "about:blank"];
  if (headless) args.unshift("--headless=new");
  if (process.platform === "linux" && process.getuid && process.getuid() === 0) args.unshift("--no-sandbox");
  // stderr goes to a file, not a pipe: Chrome's helpers (crashpad on macOS) outlive it and would hold a
  // pipe open, keeping this process alive after the browser is gone.
  const errFile = path.join(profileDir, "chrome-stderr.log");
  const errFd = fs.openSync(errFile, "w");
  let proc;
  try { proc = spawn(executable, args, { stdio: ["ignore", "ignore", errFd] }); } finally { fs.closeSync(errFd); }
  const errTail = () => { try { return fs.readFileSync(errFile, "utf8").trim().split("\n").slice(-2).join(" ").slice(0, 300); } catch { return ""; } };
  for (let i = 0; i < 200; i++) {
    if (proc.exitCode !== null) throw new Error("The browser exited at start: " + errTail());
    try {
      const [port, p] = fs.readFileSync(portFile, "utf8").trim().split("\n");
      if (port && p) return { proc, wsUrl: "ws://127.0.0.1:" + port.trim() + p.trim() };
    } catch { /* not yet */ }
    await sleep(100);
  }
  try { proc.kill("SIGKILL"); } catch { /* gone */ }
  throw new Error("The browser did not open its DevTools port within 20 s.");
}
/* A provider may hand out an http(s) URL; Chrome's own /json/version turns it
   into the browser-level WebSocket. ws:// and wss:// are used as given. */
export async function resolveCdpUrl(u) {
  const url = new URL(String(u));
  if (url.protocol === "ws:" || url.protocol === "wss:") return url.toString();
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("A CDP endpoint is a ws://, wss://, http:// or https:// URL.");
  const r = await fetch(new URL("/json/version", url), { signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error("No /json/version at that address (" + r.status + ").");
  const j = await r.json();
  if (!j.webSocketDebuggerUrl) throw new Error("That endpoint did not report a webSocketDebuggerUrl.");
  return j.webSocketDebuggerUrl;
}

/* ================================================================ BRIDGE */
export async function startBridge(opts = {}) {
  const env = opts.env || process.env;
  const HOME = opts.home || os.homedir();
  const PORT = opts.port === undefined ? 8787 : Number(opts.port);
  const TOKEN = opts.token || crypto.randomBytes(18).toString("base64url");
  const ALLOW_CLI = !!opts.allowCli;
  const ALLOW_SANDBOX = !!opts.allowSandbox;
  const ALLOW_TERMINAL = !!opts.allowTerminal;
  const ALLOW_BROWSER = !!opts.allowBrowser;
  const TERMINAL_ROOT = path.resolve(opts.terminalRoot || path.join(HOME, "swarm-os-workspace"));
  const SANDBOX_ROOT = path.resolve(opts.sandboxRoot || path.join(HOME, ".swarm-os", "sandboxes"));
  const SKILLS_DIR = path.resolve(opts.skillsDir || path.join(HOME, ".swarm-os", "skills"));
  const APP_FILE = opts.serveApp ? path.resolve(opts.serveApp) : null;
  const ALLOWED_HOSTS = new Set(DEFAULT_ALLOWED_HOSTS.concat(opts.allowHosts || []));
  const BEACON_LOG = path.join(HOME, ".beacon", "endpoint", "logs", "runtime.jsonl");
  const whichSync = makeWhich(env);
  const log = opts.quiet ? () => {} : (...a) => console.log(...a);

  /* ---------------------------------------------------- AGENT BEACON
   * Beacon records agent sessions across Claude Code, Cursor, Codex, OpenCode
   * and the rest into one JSONL event log. Reading it is what lets SWARM OS
   * remember what happened in your OTHER harnesses, not just its own chats.
   */
  function beaconStatus() {
    const installed = !!whichSync("beacon");
    let events = 0, bytes = 0, newest = null;
    try {
      const st = fs.statSync(BEACON_LOG);
      bytes = st.size; newest = st.mtime.toISOString();
    } catch { /* not installed or never run */ }
    return { installed, logPath: BEACON_LOG.startsWith(HOME) ? "~" + BEACON_LOG.slice(HOME.length) : BEACON_LOG, present: bytes > 0, bytes, newest, events };
  }
  /* Tail the log without loading a large file into memory. */
  function beaconRead(limit, since, query) {
    let raw = "";
    try {
      const fd = fs.openSync(BEACON_LOG, "r");
      const size = fs.fstatSync(fd).size;
      const want = Math.min(size, 4 * 1024 * 1024);
      const buf = Buffer.alloc(want);
      fs.readSync(fd, buf, 0, want, size - want);
      fs.closeSync(fd);
      raw = buf.toString("utf8");
      if (want < size) raw = raw.slice(raw.indexOf("\n") + 1);   // drop the partial first line
    } catch (e) { return { ok: false, error: "Beacon log not readable: " + e.message }; }
    const q = String(query || "").toLowerCase();
    const out = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      let j; try { j = JSON.parse(line); } catch { continue; }
      if (since && (j.timestamp || j.time || j.ts || "") < since) continue;
      if (q && !JSON.stringify(j).toLowerCase().includes(q)) continue;
      out.push(j);
    }
    return { ok: true, total: out.length, events: out.slice(-(limit || 200)) };
  }
  /* Append our own runs in the same shape, so SWARM OS work shows up in
     Beacon's dashboard beside every other harness. */
  function beaconWrite(events) {
    try {
      fs.mkdirSync(path.dirname(BEACON_LOG), { recursive: true });
      const lines = (events || []).map((e) => JSON.stringify(Object.assign({ source: "swarm-os", timestamp: new Date().toISOString() }, e))).join("\n");
      if (lines) fs.appendFileSync(BEACON_LOG, lines + "\n", "utf8");
      return { ok: true, written: (events || []).length };
    } catch (e) { return { ok: false, error: e.message }; }
  }

  /* ------------------------------------------------- processes for agents
   * Every CLI agent and command leads its own process group, so stopping it
   * stops what it started too. Windows has no groups: there, only the child. */
  const RUNNING = new Set();
  const WIN = process.platform === "win32";
  let closing = false;
  const signalGroup = (child, sig) => { try { return WIN ? child.kill(sig) : process.kill(-child.pid, sig); } catch { return false; } };
  const groupAlive = (child) => WIN ? child.exitCode === null && child.signalCode === null : signalGroup(child, 0);
  const killAll = () => { for (const child of RUNNING) signalGroup(child, "SIGKILL"); };
  process.on("exit", killAll);                       // a quit that did not wait for close() leaves nothing behind
  function spawnGroup(bin, args, options) {
    if (closing) throw Object.assign(new Error("The bridge is closing."), { status: 503 });
    let child;
    try { child = spawn(bin, args, { ...options, detached: !WIN }); }
    catch (e) {
      if (e.code === "E2BIG") throw Object.assign(new Error("That is too long for this system to pass to " + path.basename(bin) + ". Shorten it, or put the long part in a file."), { status: 413 });
      throw e;
    }
    if (!child.pid) return child;                    // its "error" event says why
    RUNNING.add(child);
    // A job a finished command left in the background is still ours to stop, until it ends by itself.
    child.on("exit", () => {
      if (!groupAlive(child)) return RUNNING.delete(child);
      const t = setInterval(() => { if (!RUNNING.has(child) || !groupAlive(child)) { RUNNING.delete(child); clearInterval(t); } }, 2000);
      t.unref();
    });
    return child;
  }
  /* Ask, then insist after 2 s. Resolves once the group is gone, within 3 s. */
  async function stopGroup(child) {
    if (!RUNNING.has(child)) return;
    signalGroup(child, "SIGTERM");
    for (let i = 0; i < 60 && groupAlive(child); i++) { if (i === 40) signalGroup(child, "SIGKILL"); await sleep(50); }
    RUNNING.delete(child);
  }
  /* Collect a command's output until it ends, runs out of time, or its client goes away. */
  function finish(child, seconds, signal, capOut, capErr) {
    return new Promise((resolve) => {
      let out = "", err = "", timedOut = false;
      const end = (code, error) => { clearTimeout(t); signal?.removeEventListener("abort", stop); resolve({ code, out, err, timedOut, error }); };
      // Answer once the group is gone, even if a process that left it still holds the pipes.
      const stop = () => stopGroup(child).then(() => { child.stdout.destroy(); child.stderr.destroy(); end(null); });
      const t = setTimeout(() => { timedOut = true; stop(); }, seconds * 1000);
      signal?.addEventListener("abort", stop);
      if (signal?.aborted) stop();
      child.stdout.on("data", (d) => { if (out.length < capOut) out += d.toString(); });
      child.stderr.on("data", (d) => { if (err.length < capErr) err += d.toString(); });
      child.on("close", (code) => end(code));
      child.on("error", (e) => end(null, String(e.message || e)));
    });
  }
  /* Aborts when the client leaves before its answer is complete. */
  function clientGone(res) {
    const gone = new AbortController();
    res.on("close", () => { if (!res.writableFinished) gone.abort(); });
    return gone.signal;
  }

  const SANDBOXES = new Map();
  function sandboxPath(id) {
    const safe = String(id || "").replace(/[^a-zA-Z0-9_-]/g, "");
    if (!safe) return null;
    const p = path.join(SANDBOX_ROOT, safe);
    const rel = path.relative(SANDBOX_ROOT, p);
    return (rel.startsWith("..") || path.isAbsolute(rel)) ? null : p;
  }

  function detectClis() {
    return Object.entries(CLI_AGENTS).map(([id, c]) => {
      const bin = whichSync(c.bin);
      return { id, label: c.label, bin: c.bin, path: bin || null, installed: !!bin, note: c.note, argv: c.argv };
    });
  }
  /* Runtimes the app reports but never launches on its own. */
  function detectRuntimes() {
    return Object.entries(RUNTIME_BINS).map(([id, r]) => { const p = whichSync(r.bin) || null; return { id, ...r, path: p, installed: !!p } });
  }

  /* ------------------------------------------------------------- HTTP I/O */
  function cors(res) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Swarm-Token");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Max-Age", "86400");
  }
  function send(res, code, obj) {
    if (res.headersSent) { try { res.end(); } catch { /* already closed */ } return; }
    cors(res);
    res.writeHead(code, { "Content-Type": "application/json" });
    res.end(JSON.stringify(obj));
  }
  function body(req) {
    return new Promise((resolve, reject) => {
      let b = "";
      req.on("data", (c) => {
        b += c;
        if (b.length > 25 * 1024 * 1024) { reject(new Error("body too large")); req.destroy(); }
      });
      req.on("end", () => resolve(b));
      req.on("error", reject);
    });
  }
  // Every route takes an object: a bare null or number is as wrong as broken JSON.
  const parseBody = (text) => { const j = JSON.parse(text); if (!j || typeof j !== "object") throw new Error("not an object"); return j; };
  const tokenBuf = Buffer.from(TOKEN);
  // Compare byte lengths: a non-ASCII token has more bytes than characters, and timingSafeEqual throws on a mismatch.
  const tokenOk = (value) => {
    const got = Buffer.from(String(value || ""));
    return got.length === tokenBuf.length && crypto.timingSafeEqual(got, tokenBuf);
  };
  const authed = (req) => tokenOk(req.headers["x-swarm-token"]);
  let boundPort = PORT;
  /* A page on some other site can make the browser resolve its own hostname to
     127.0.0.1. Refusing any Host that is not this listener closes that door. */
  const hostOk = (req) => {
    const h = String(req.headers.host || "").toLowerCase();
    return h === "127.0.0.1:" + boundPort || h === "localhost:" + boundPort;
  };

  let CREDS = discoverCredentials(HOME, env);
  let CLIS = detectClis();
  let RUNTIMES = detectRuntimes();
  let LOCALS = [];
  let localsAt = 0;
  async function refreshLocals(force) {
    if (!force && Date.now() - localsAt < 5000) return LOCALS;
    LOCALS = await (opts.detectLocalServers || detectLocalServers)();
    localsAt = Date.now();
    return LOCALS;
  }

  /* ---------------------------------------------------------- terminal */
  let TERM = null;
  function pythonFor() {
    for (const b of ["python3", "python"]) {
      const p = whichSync(b);
      if (!p) continue;
      const r = spawnSync(p, ["-c", "import sys, pty, termios, fcntl; sys.exit(0 if sys.version_info >= (3, 8) else 3)"], { env, timeout: 8000 });
      if (r.status === 0) return p;
    }
    return null;
  }
  let TERM_STARTING = null;   // a pfterm that has not answered /health yet
  let TERM_GEN = 0;           // bumped by every stop: a start begun before it must not survive it
  async function terminalStart() {
    if (TERM && TERM.proc.exitCode === null) return TERM;
    const gen = TERM_GEN;
    const stale = () => gen !== TERM_GEN;
    if (process.platform === "win32") throw new Error("The terminal needs a Unix pty (macOS or Linux). On Windows, use WSL or the in-browser Linux.");
    const py = pythonFor();
    if (!py) throw new Error("python3 (3.8 or newer) was not found. On a Mac run: xcode-select --install   (or: brew install python). Or use the in-browser Linux, which needs nothing installed.");
    let src;
    try { src = fs.readFileSync(opts.pftermFile || PFTERM_FILE, "utf8"); }
    catch { throw new Error("pfterm.py is missing next to the bridge. Download it from the app (Bridge view) into the same folder."); }
    const binDir = path.join(HOME, ".swarm-os", "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const script = path.join(binDir, "pfterm.py");
    fs.writeFileSync(script, src, { mode: 0o700 });
    fs.mkdirSync(TERMINAL_ROOT, { recursive: true });
    const port = await freePort();
    const token = crypto.randomBytes(24).toString("base64url");
    if (stale()) throw new Error("pfterm was stopped while starting.");
    const proc = spawn(py, [script, "--host", "127.0.0.1", "--port", String(port), "--root", TERMINAL_ROOT],
      { env: Object.assign({}, env, { PFTERM_TOKEN: token }), stdio: ["ignore", "ignore", "pipe"] });
    TERM_STARTING = proc;
    let err = "";
    proc.stderr.on("data", (d) => { if (err.length < 4000) err += d.toString(); });
    const url = "http://127.0.0.1:" + port;
    try {
      for (let i = 0; i < 80; i++) {
        if (proc.killed || stale()) { try { proc.kill("SIGKILL"); } catch { /* gone */ } throw new Error("pfterm was stopped while starting."); }
        if (proc.exitCode !== null) throw new Error("pfterm exited: " + (err.trim().split("\n").pop() || "code " + proc.exitCode));
        try { const r = await fetch(url + "/health", { signal: AbortSignal.timeout(800) }); if (r.ok) break; } catch { /* starting */ }
        await sleep(100);
        if (i === 79) { try { proc.kill("SIGKILL"); } catch { /* gone */ } throw new Error("pfterm did not answer on " + url + " within 8 s."); }
      }
    } finally { if (TERM_STARTING === proc) TERM_STARTING = null; }
    if (proc.killed || proc.exitCode !== null || stale()) { try { proc.kill("SIGKILL"); } catch { /* gone */ } throw new Error("pfterm was stopped while starting."); }
    TERM = { proc, port, token, url, root: TERMINAL_ROOT, python: py, started: new Date().toISOString() };
    proc.on("exit", () => { if (TERM && TERM.proc === proc) TERM = null; });
    log("  Terminal      :  pfterm on " + url + " (root " + TERMINAL_ROOT + ")");
    return TERM;
  }
  function terminalStop() {
    TERM_GEN++;
    if (TERM_STARTING) { try { TERM_STARTING.kill("SIGKILL"); } catch { /* gone */ } TERM_STARTING = null; }
    if (!TERM) return false;
    try { TERM.proc.kill("SIGTERM"); } catch { /* gone */ }
    TERM = null;
    return true;
  }

  /* ------------------------------------------------------ agent browser */
  let BROWSER = null;       // { b, proc, mode, remote, started, waiters }
  async function browserLoad() { return opts.agentBrowserModule || import("./agent-browser.mjs"); }
  async function browserStart(p) {
    if (BROWSER && !BROWSER.b.cdp.closed) {
      if (!p.restart && (!p.mode || p.mode === BROWSER.mode) && !p.cdpUrl) { await BROWSER.b.setLocal(!!p.allowLocal); return BROWSER; }
      await browserStop();
    }
    const AB = await browserLoad();
    let wsUrl, proc = null, mode = p.mode === "live" ? "live" : "headless", remote = false;
    if (p.cdpUrl) { wsUrl = await resolveCdpUrl(p.cdpUrl); remote = true; mode = "remote"; }
    else {
      const exe = findChrome(env, whichSync);
      if (!exe) throw new Error("No Chrome, Chromium, Edge or Brave found. Install one, set SWARM_CHROME to its path, or connect a remote browser (CDP URL).");
      const launched = await launchChrome({ executable: exe, headless: mode !== "live", profileDir: path.join(HOME, ".swarm-os", "agent-browser-profile"), extraArgs: opts.chromeArgs || [] });
      wsUrl = launched.wsUrl; proc = launched.proc;
    }
    let b;
    try { b = await AB.AgentBrowser.connect(wsUrl, { allowLocal: !!p.allowLocal, own: !remote, lookup: opts.browserLookup }); }
    catch (e) { if (proc) try { proc.kill("SIGKILL"); } catch { /* gone */ } throw e; }
    BROWSER = { b, proc, mode, remote, started: new Date().toISOString(), waiters: new Set(), url: remote ? AB.redactUrl(wsUrl) : null };
    const me = BROWSER;
    await b.startScreencast((f) => { for (const w of me.waiters) w(f); me.waiters.clear(); }).catch(() => {});
    if (proc) proc.on("exit", () => { if (BROWSER === me) BROWSER = null; });
    return BROWSER;
  }
  async function browserStop() {
    const cur = BROWSER; BROWSER = null;
    if (!cur) return false;
    try { await cur.b.close(); } catch { /* gone */ }
    const proc = cur.proc;
    if (proc && proc.exitCode === null && proc.signalCode === null) {
      // Wait for Chromium to really exit, so its profile is no longer being written.
      const exited = new Promise((resolve) => proc.once("exit", resolve));
      try { proc.kill("SIGTERM"); } catch { /* gone */ }
      const t = setTimeout(() => { try { proc.kill("SIGKILL"); } catch { /* gone */ } }, 5000);
      await Promise.race([exited, sleep(7000)]); clearTimeout(t);
    }
    return true;
  }
  function browserStatus() {
    return BROWSER ? { running: true, mode: BROWSER.mode, remote: BROWSER.remote, started: BROWSER.started, allowLocal: BROWSER.b.allowLocal, endpoint: BROWSER.url, frameSeq: BROWSER.b.frameSeq }
      : { running: false };
  }

  /* ------------------------------------------------------------- MCP server
     POST /mcp speaks the Model Context Protocol (streamable HTTP, stateless,
     JSON responses), so Claude Code, Codex, Gemini CLI, Cursor or any other MCP
     client can use the same workspace the swarm uses: its shell, its files, the
     agent browser, and the shared progress log that lets one agent pick up
     another's work. Same pairing token (Authorization: Bearer <token>), same
     loopback-only listener, and each tool exists only while its switch is on. */
  const MCP_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
  const PROGRESS_FILE = path.join(HOME, ".swarm-os", "progress.jsonl");
  function progressAppend(entry) {
    const row = {
      at: new Date().toISOString(),
      agent: String(entry.agent || "agent").slice(0, 80), task: String(entry.task || "").slice(0, 2000),
      done: String(entry.done || "").slice(0, 8000), next: String(entry.next || "").slice(0, 4000),
      files: Array.isArray(entry.files) ? entry.files.slice(0, 50).map((f) => String(f).slice(0, 300)) : [],
      source: String(entry.source || "mcp").slice(0, 40)
    };
    fs.mkdirSync(path.dirname(PROGRESS_FILE), { recursive: true });
    fs.appendFileSync(PROGRESS_FILE, JSON.stringify(row) + "\n", { mode: 0o600 });
    return row;
  }
  function progressRead(limit = 20, filter = "") {
    let lines = [];
    try { lines = fs.readFileSync(PROGRESS_FILE, "utf8").trim().split("\n").filter(Boolean); } catch { return []; }
    const rows = [];
    for (const l of lines.reverse()) {
      try { const r = JSON.parse(l); if (!filter || (r.task + " " + r.agent).toLowerCase().includes(filter.toLowerCase())) rows.push(r); } catch { /* torn line */ }
      if (rows.length >= Math.min(200, Math.max(1, limit))) break;
    }
    return rows;
  }
  /* Resolve a path inside the workspace; refuses .. and symlinks that leave it. */
  function wsPath(rel) {
    const p = path.resolve(TERMINAL_ROOT, String(rel || ".").replace(/^\/+/, ""));
    const inside = (x) => { const r = path.relative(TERMINAL_ROOT, x); return r === "" || (!r.startsWith("..") && !path.isAbsolute(r)); };
    if (!inside(p)) throw new Error("Path leaves the workspace: " + rel);
    if (!reallyInside(TERMINAL_ROOT, p)) throw new Error("Path leaves the workspace through a link: " + rel);
    return p;
  }
  async function runShell(command, cwd, timeoutSec, signal) {
    const sh = fs.existsSync("/bin/bash") ? ["/bin/bash", ["-lc", command]] : ["/bin/sh", ["-c", command]];
    const child = spawnGroup(sh[0], sh[1], { cwd, env: Object.assign({}, env, { TERM: "dumb" }), stdio: ["ignore", "pipe", "pipe"] });
    const r = await finish(child, timeoutSec, signal, 200000, 200000);
    if (r.error) return { exitCode: 127, stdout: "", stderr: r.error, timedOut: false };
    return { exitCode: r.timedOut ? 124 : r.code, stdout: r.out.slice(0, 200000), stderr: r.err.slice(0, 200000), timedOut: r.timedOut };
  }
  function mcpTools() {
    const tools = [
      { name: "swarm_status", title: "SWARM OS status", description: "What this SWARM OS bridge offers right now: workspace folder, whether the shell and agent browser are on, local model servers and installed coding CLIs. Call first.", inputSchema: { type: "object", properties: {}, additionalProperties: false }, annotations: { readOnlyHint: true, openWorldHint: false } },
      { name: "swarm_save_progress", title: "Leave a progress note", description: "Record what you did and what is left, so any other agent (in SWARM OS or another CLI) can pick the work up if you stop or run out of usage. Call it at milestones and before you stop.", inputSchema: { type: "object", properties: { agent: { type: "string", description: "Who you are, e.g. 'claude-code' or 'codex'" }, task: { type: "string", description: "The task in one line" }, done: { type: "string", description: "What is finished, with file paths" }, next: { type: "string", description: "Exact next steps for whoever continues" }, files: { type: "array", items: { type: "string" }, description: "Workspace files that matter" } }, required: ["task", "done", "next"], additionalProperties: false }, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } },
      { name: "swarm_read_progress", title: "Read progress notes", description: "The most recent progress notes left by agents, newest first. Read these before starting so you continue work instead of redoing it.", inputSchema: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 200, default: 20 }, filter: { type: "string", description: "Only notes whose task or agent contains this text" } }, additionalProperties: false }, annotations: { readOnlyHint: true, openWorldHint: false } }
    ];
    if (ALLOW_TERMINAL) tools.push(
      { name: "swarm_run_command", title: "Run a shell command", description: "Run a shell command in the shared SWARM OS workspace (" + TERMINAL_ROOT + ") and return exit code, stdout and stderr (each capped at 200 KB).", inputSchema: { type: "object", properties: { command: { type: "string" }, cwd: { type: "string", description: "Folder inside the workspace (default: its root)" }, timeout_sec: { type: "integer", minimum: 1, maximum: 600, default: 120 } }, required: ["command"], additionalProperties: false }, annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true } },
      { name: "swarm_write_file", title: "Write a workspace file", description: "Create or overwrite a text file in the shared workspace. Paths are relative to the workspace; parent folders are created.", inputSchema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"], additionalProperties: false }, annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false } },
      { name: "swarm_read_file", title: "Read a workspace file", description: "Read a text file from the shared workspace (first 400 KB).", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false }, annotations: { readOnlyHint: true, openWorldHint: false } },
      { name: "swarm_list_files", title: "List workspace files", description: "List a folder of the shared workspace (name, kind, bytes).", inputSchema: { type: "object", properties: { path: { type: "string", default: "." } }, additionalProperties: false }, annotations: { readOnlyHint: true, openWorldHint: false } }
    );
    if (ALLOW_BROWSER) tools.push(
      { name: "swarm_browser", title: "Use the agent browser", description: "Drive SWARM OS's agent browser (its own Chrome profile; local and private addresses are blocked). Actions: open {url}, snapshot (numbered elements + text), click {index}, type {index,text,submit}, press {key}, scroll {dy}, back, text, screenshot. Starts the browser headless if it is not running.", inputSchema: { type: "object", properties: { action: { type: "string", enum: ["open", "snapshot", "click", "type", "press", "scroll", "back", "text", "screenshot", "info"] }, url: { type: "string" }, index: { type: "integer" }, text: { type: "string" }, submit: { type: "boolean" }, key: { type: "string" }, dy: { type: "integer" } }, required: ["action"], additionalProperties: false }, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } }
    );
    return tools;
  }
  const mcpText = (obj, isError) => ({ content: [{ type: "text", text: typeof obj === "string" ? obj : JSON.stringify(obj, null, 2) }], ...(isError ? { isError: true } : {}) });
  async function mcpCall(name, a = {}, signal) {
    const known = mcpTools().some((t) => t.name === name);
    if (!known) {
      const why = /^swarm_(run_command|write_file|read_file|list_files)$/.test(name) ? "The shell and files are off. Turn on Allow Terminal (or start the bridge with --allow-terminal)."
        : name === "swarm_browser" ? "The agent browser is off. Turn on Allow Agent Browser (or start the bridge with --allow-browser)." : "Unknown tool: " + name;
      return mcpText(why, true);
    }
    try {
      switch (name) {
        case "swarm_status": {
          const h = hello();
          return mcpText({ version: h.version, platform: h.platform, workspace: ALLOW_TERMINAL ? TERMINAL_ROOT : null, shell: ALLOW_TERMINAL, browser: ALLOW_BROWSER ? browserStatus() : "off", localModelServers: (await refreshLocals()).map((l) => ({ provider: l.provider, models: (l.models || []).slice(0, 12) })), clis: CLIS.filter((c) => c.installed).map((c) => c.label), recentProgress: progressRead(3) });
        }
        case "swarm_save_progress": return mcpText({ saved: progressAppend({ ...a, source: "mcp" }) });
        case "swarm_read_progress": return mcpText(progressRead(Number(a.limit) || 20, String(a.filter || "")));
        case "swarm_run_command": {
          if (!String(a.command || "").trim()) return mcpText("command is empty", true);
          fs.mkdirSync(TERMINAL_ROOT, { recursive: true });
          const cwd = wsPath(a.cwd || ".");
          const r = await runShell(String(a.command), cwd, Math.min(600, Math.max(1, Number(a.timeout_sec) || 120)), signal);
          return { ...mcpText(r), ...(r.exitCode === 0 ? {} : { isError: true }) };
        }
        case "swarm_write_file": {
          const p = wsPath(a.path);
          fs.mkdirSync(path.dirname(p), { recursive: true });
          fs.writeFileSync(p, String(a.content ?? ""));
          return mcpText({ written: path.relative(TERMINAL_ROOT, p), bytes: Buffer.byteLength(String(a.content ?? "")) });
        }
        case "swarm_read_file": {
          const p = wsPath(a.path);
          const buf = fs.readFileSync(p);
          return mcpText({ path: path.relative(TERMINAL_ROOT, p), bytes: buf.length, truncated: buf.length > 400000, content: buf.subarray(0, 400000).toString("utf8") });
        }
        case "swarm_list_files": {
          const p = wsPath(a.path || ".");
          fs.mkdirSync(TERMINAL_ROOT, { recursive: true });
          const items = fs.readdirSync(p, { withFileTypes: true }).slice(0, 1000).map((d) => {
            let bytes = 0; try { bytes = d.isFile() ? fs.statSync(path.join(p, d.name)).size : 0; } catch { /* raced */ }
            return { name: d.name, kind: d.isDirectory() ? "dir" : d.isSymbolicLink() ? "link" : "file", bytes };
          });
          return mcpText({ path: path.relative(TERMINAL_ROOT, p) || ".", items });
        }
        case "swarm_browser": {
          if (!BROWSER || BROWSER.b.cdp.closed) { BROWSER = null; await browserStart({ mode: "headless" }); }
          const out = await BROWSER.b.act(String(a.action), a);
          if (a.action === "screenshot") return { content: [{ type: "image", data: out.image, mimeType: "image/jpeg" }] };
          return mcpText(out);
        }
      }
    } catch (e) { return mcpText(String(e.message || e), true); }
    return mcpText("Unhandled tool", true);
  }
  async function mcpHandle(msg, signal) {
    const ok = (result) => ({ jsonrpc: "2.0", id: msg.id, result });
    const fail = (code, message) => ({ jsonrpc: "2.0", id: msg?.id ?? null, error: { code, message } });
    if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return fail(-32600, "Invalid request");
    if (msg.id === undefined) return null;          // a notification: nothing to answer
    switch (msg.method) {
      case "initialize": {
        const want = msg.params?.protocolVersion;
        return ok({
          protocolVersion: MCP_VERSIONS.includes(want) ? want : MCP_VERSIONS[1],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "swarm-os", title: "SWARM OS", version: VERSION },
          instructions: "SWARM OS's shared workspace. Read swarm_read_progress before starting, and call swarm_save_progress at milestones and before you stop, so no work is lost if you run out of usage." + (ALLOW_TERMINAL ? " Shell and files work in " + TERMINAL_ROOT + "." : " The shell is off.")
        });
      }
      case "ping": return ok({});
      case "tools/list": return ok({ tools: mcpTools() });
      case "tools/call": return ok(await mcpCall(String(msg.params?.name || ""), msg.params?.arguments || {}, signal));
      case "resources/list": return ok({ resources: [] });
      case "prompts/list": return ok({ prompts: [] });
      default: return fail(-32601, "Method not found: " + msg.method);
    }
  }

  function hello() {
    const cont = CREDS.continue;
    return {
      ok: true, version: VERSION, node: process.version, platform: process.platform,
      native: !!opts.native,
      allowCli: ALLOW_CLI, skillsDir: SKILLS_DIR,
      allowSandbox: ALLOW_SANDBOX, sandboxRoot: SANDBOX_ROOT,
      allowTerminal: ALLOW_TERMINAL, terminalRoot: TERMINAL_ROOT, terminalRunning: !!(TERM && TERM.proc.exitCode === null),
      allowBrowser: ALLOW_BROWSER, browser: browserStatus(), mcp: "/mcp", chrome: ALLOW_BROWSER ? findChrome(env, whichSync) : null,
      beacon: beaconStatus(),
      // provider ids this bridge can authenticate on the browser's behalf
      providers: Object.keys(CREDS.found),
      searchProviders: Object.keys(CREDS.search),
      // names and sources only. Values never leave this process.
      cli: Object.entries(CREDS.found).map(([p, v]) => ({ provider: p, source: v.source, preview: redact(v.key) })),
      searchCli: Object.entries(CREDS.search).map(([p, v]) => ({ provider: p, source: v.source, preview: redact(v.key) })),
      clis: CLIS, localServers: LOCALS, runtimes: RUNTIMES,
      // apiBase can itself come from a secret, so the page only learns whether one is set.
      continue: {
        present: cont.present, file: cont.file, hubRefs: cont.hubRefs,
        models: cont.models.map(({ apiBase, ...m }) => ({ ...m, customApiBase: !!apiBase }))
      },
      allowed: Array.from(ALLOWED_HOSTS)
    };
  }

  /* ---------------------------------------------------------------- routes */
  const route = async (req, res) => {
    if (!hostOk(req)) { res.writeHead(421, { "Content-Type": "text/plain" }); return res.end("Misdirected request."); }
    if (req.method === "OPTIONS") { cors(res); res.writeHead(204); return res.end(); }

    let url;
    try { url = new URL(req.url, "http://127.0.0.1"); } catch { return send(res, 400, { ok: false, error: "Bad request path." }); }

    /* The app itself. Served from the same loopback origin so the page has a
       stable http:// home (IndexedDB persists, OpenRouter's OAuth redirect has
       somewhere to land). It contains no secrets; the token is not in it. */
    if (APP_FILE && req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      const html = readText(APP_FILE);
      if (!html) return send(res, 500, { ok: false, error: "App file missing: " + APP_FILE });
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
        "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer"
      });
      return res.end(html);
    }
    /* The app's installable-web-app files, from the same folder. A fixed list,
       so nothing else beside the app is reachable. */
    if (APP_FILE && req.method === "GET" && (APP_ASSETS[url.pathname] || /^\/icons\/[a-z0-9-]+\.png$/.test(url.pathname))) {
      const file = path.join(path.dirname(APP_FILE), url.pathname.slice(1));
      if (path.relative(path.dirname(APP_FILE), file).startsWith("..")) return send(res, 404, { ok: false, error: "No such route." });
      let data;
      try { data = fs.readFileSync(file); } catch { return send(res, 404, { ok: false, error: "No such file." }); }
      res.writeHead(200, { "Content-Type": APP_ASSETS[url.pathname] || "image/png", "Cache-Control": url.pathname === "/sw.js" ? "no-cache" : "public, max-age=3600" });
      return res.end(data);
    }

    if (url.pathname === "/v1/hello") {
      if (!authed(req)) return send(res, 401, { ok: false, error: "Bad or missing pairing token." });
      CREDS = discoverCredentials(HOME, env);
      CLIS = detectClis(); RUNTIMES = detectRuntimes();
      await refreshLocals(url.searchParams.get("rescan") === "1");
      return send(res, 200, hello());
    }

    if (url.pathname === "/v1/proxy" && req.method === "POST") {
      if (!authed(req)) return send(res, 401, { ok: false, error: "Bad or missing pairing token." });
      let payload;
      try { payload = parseBody(await body(req)); } catch { return send(res, 400, { ok: false, error: "Body was not JSON." }); }
      let target;
      try { target = new URL(payload.target); } catch { return send(res, 400, { ok: false, error: "Bad target URL." }); }
      if (target.protocol !== "https:" && target.protocol !== "http:") return send(res, 400, { ok: false, error: "Only http and https targets." });
      if (!ALLOWED_HOSTS.has(target.hostname)) {
        return send(res, 403, { ok: false, error: "Host not allow-listed: " + target.hostname + ". Restart with --allow-host " + target.hostname + " if you meant it." });
      }
      const headers = Object.assign({}, payload.headers || {});
      delete headers.host; delete headers.Host; delete headers["content-length"]; delete headers["Content-Length"];

      // Attach a discovered credential here so the browser never holds it —
      // and only when the request is going to that credential's own provider.
      const credFor = (name, table) => {
        if (!name || !table[name]) return {};
        const hosts = CREDENTIAL_HOSTS[name] || [];
        if (!hosts.includes(target.hostname)) {
          return { error: "The " + name + " credential is only sent to " + (hosts.join(", ") || "its own provider") + ", not " + target.hostname + "." };
        }
        return { key: table[name].key };
      };
      const model = credFor(payload.credential, CREDS.found);
      if (model.error) return send(res, 403, { ok: false, error: model.error });
      if (model.key) {
        if (payload.credential === "anthropic") { headers["x-api-key"] = model.key; headers["anthropic-version"] = headers["anthropic-version"] || "2023-06-01"; }
        else headers.Authorization = "Bearer " + model.key;
      }
      const search = credFor(payload.searchCredential, CREDS.search);
      if (search.error) return send(res, 403, { ok: false, error: search.error });
      if (search.key) {
        const sc = payload.searchCredential;
        if (sc === "serper") headers["X-API-KEY"] = search.key;
        else if (sc === "brave") headers["X-Subscription-Token"] = search.key;
        else if (sc === "exa") headers["x-api-key"] = search.key;
        else headers.Authorization = "Bearer " + search.key;
      }

      const lib = target.protocol === "http:" ? http : https;
      let up;
      try {
        up = lib.request({ hostname: target.hostname, port: target.port || (target.protocol === "http:" ? 80 : 443), path: target.pathname + target.search, method: payload.method || "POST", headers });
      } catch (e) { return send(res, 400, { ok: false, error: unsendable(e) }); }
      up.on("response", (r) => {
        if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location) {
          up.destroy();
          return send(res, 502, { ok: false, error: redirectError(target, r.headers.location) });
        }
        cors(res);
        const h = Object.assign({}, r.headers);
        delete h["content-encoding"]; delete h["content-length"]; delete h.location;
        delete h["access-control-allow-origin"];
        // Expose-Headers lets the page read upstream headers such as Mcp-Session-Id.
        try { res.writeHead(r.statusCode || 502, Object.assign(h, { "Access-Control-Allow-Origin": "*", "Access-Control-Expose-Headers": "*" })); }
        catch { up.destroy(); return send(res, 502, { ok: false, error: "The provider's answer had headers that could not be passed on." }); }
        // Streams straight through, SSE included. If either side dies, pipeline ends the other at once.
        pipeline(r, res, () => {});
      });
      // Once the answer has begun, a clean end would pass a cut-off reply off as a whole one.
      up.on("error", (e) => { if (res.headersSent) res.destroy(); else send(res, 502, { ok: false, error: "Upstream failed: " + e.message }); });
      // Stop the upstream call when the page aborts (the Stop button).
      res.on("close", () => { if (!res.writableFinished) up.destroy(); });
      if (payload.body) up.write(typeof payload.body === "string" ? payload.body : JSON.stringify(payload.body));
      up.end();
      return;
    }

    /* Run an installed coding CLI as a swarm agent. Output streams back as
       JSONL so the app can show it arriving. */
    if (url.pathname === "/v1/cli/run" && req.method === "POST") {
      if (!authed(req)) return send(res, 401, { ok: false, error: "Bad or missing pairing token." });
      if (!ALLOW_CLI) return send(res, 403, { ok: false, error: opts.native ? "CLI agents are off. Turn them on from the menu bar: SWARM OS → Allow CLI Agents." : "CLI spawning is off. Restart the bridge with --allow-cli to enable it." });
      let p;
      try { p = parseBody(await body(req)); } catch { return send(res, 400, { ok: false, error: "Body was not JSON." }); }
      const def = CLI_AGENTS[p.cli];
      if (!def) return send(res, 400, { ok: false, error: "Unknown CLI: " + p.cli });
      const bin = whichSync(def.bin);
      if (!bin) return send(res, 404, { ok: false, error: def.label + " is not on PATH. Install it, or pick another agent." });

      const prompt = String(p.prompt || "").slice(0, 200000);
      if (!prompt) return send(res, 400, { ok: false, error: "Empty prompt." });

      let args = (Array.isArray(p.argv) && p.argv.length ? p.argv : def.argv).map((a) => promptArg(String(a), prompt));
      if (p.model && def.modelFlag) args = args.concat(def.modelFlag.map((a) => fill(a, "model", p.model)));
      if (p.useSkills && def.skillsFlag && exists(SKILLS_DIR)) args = args.concat(def.skillsFlag.map((a) => fill(a, "skills", SKILLS_DIR)));

      const cwd = p.cwd && exists(p.cwd) ? p.cwd : (opts.cwd || process.cwd());
      // Started before the answer begins, so a start that fails can still be a proper error.
      const child = spawnGroup(bin, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
      cors(res);
      res.writeHead(200, { "Content-Type": "application/x-ndjson", "Cache-Control": "no-cache" });
      const line = (o) => { if (!res.writableEnded && !res.destroyed) res.write(JSON.stringify(o) + "\n"); };
      line({ type: "start", cli: p.cli, bin, args: args.map((a) => (a === prompt || a === "\n" + prompt ? "<prompt>" : a)), cwd });

      const end = (code) => { clearTimeout(killTimer); line({ type: "end", code }); res.end(); };
      // Answer once the group is gone, even if a process that left it still holds the pipes.
      const stop = () => stopGroup(child).then(() => { child.stdout.destroy(); child.stderr.destroy(); end(null); });
      const killTimer = setTimeout(stop, Math.min(1800, Number(p.timeoutSec) || 600) * 1000);
      child.stdout.on("data", (d) => line({ type: "stdout", text: d.toString() }));
      child.stderr.on("data", (d) => line({ type: "stderr", text: d.toString() }));
      child.on("error", (e) => { line({ type: "error", error: e.message }); });
      child.on("close", end);
      // The client going away (Stop, or a closed window) ends the agent too.
      clientGone(res).addEventListener("abort", stop);
      return;
    }

    /* Write SWARM OS skills to disk so the CLIs can load the same folder with
       --skills-dir. Names are sanitised and confined to SKILLS_DIR. */
    if (url.pathname === "/v1/skills" && req.method === "POST") {
      if (!authed(req)) return send(res, 401, { ok: false, error: "Bad or missing pairing token." });
      let p;
      try { p = parseBody(await body(req)); } catch { return send(res, 400, { ok: false, error: "Body was not JSON." }); }
      const written = [];
      const rejected = [];
      for (const s of p.skills || []) {
        const rawName = String(s.name || "");
        if (/[\\/]|\.\./.test(rawName)) { rejected.push({ name: rawName, why: "path separators and .. are not allowed in a skill name" }); continue; }
        const safe = rawName.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[.-]+/, "").slice(0, 64);
        if (!safe) { rejected.push({ name: rawName, why: "name has no usable characters" }); continue; }
        const dir = path.join(SKILLS_DIR, safe);
        const file = path.join(dir, "SKILL.md");
        const rel = path.relative(SKILLS_DIR, file);
        if (rel.startsWith("..") || path.isAbsolute(rel)) continue;   // no escaping the skills root
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(file, String(s.content || ""), "utf8");
        written.push(rel);
      }
      return send(res, 200, { ok: true, dir: SKILLS_DIR, written, rejected });
    }
    if (url.pathname === "/v1/skills" && req.method === "GET") {
      if (!authed(req)) return send(res, 401, { ok: false, error: "Bad or missing pairing token." });
      const out = [];
      try {
        for (const d of fs.readdirSync(SKILLS_DIR, { withFileTypes: true })) {
          if (!d.isDirectory()) continue;
          const f = path.join(SKILLS_DIR, d.name, "SKILL.md");
          if (exists(f)) out.push({ name: d.name, content: readText(f).slice(0, 60000) });
        }
      } catch { /* directory may not exist yet */ }
      return send(res, 200, { ok: true, dir: SKILLS_DIR, skills: out });
    }

    /* ---- Agent Beacon ---- */
    if (url.pathname === "/v1/beacon" && req.method === "GET") {
      if (!authed(req)) return send(res, 401, { ok: false, error: "Bad or missing pairing token." });
      const st = beaconStatus();
      if (!st.present) return send(res, 200, Object.assign({ ok: true, events: [] }, st));
      const r = beaconRead(Number(url.searchParams.get("limit")) || 200, url.searchParams.get("since"), url.searchParams.get("q"));
      return send(res, 200, Object.assign({ ok: true }, st, r));
    }
    if (url.pathname === "/v1/beacon" && req.method === "POST") {
      if (!authed(req)) return send(res, 401, { ok: false, error: "Bad or missing pairing token." });
      let p; try { p = parseBody(await body(req)); } catch { return send(res, 400, { ok: false, error: "Body was not JSON." }); }
      return send(res, 200, beaconWrite(p.events));
    }

    /* ---- sandboxes ---- */
    if (url.pathname === "/v1/sandbox" && req.method === "POST") {
      if (!authed(req)) return send(res, 401, { ok: false, error: "Bad or missing pairing token." });
      if (!ALLOW_SANDBOX) return send(res, 403, { ok: false, error: opts.native ? "Sandboxes are off. Turn them on from the menu bar: SWARM OS → Allow Sandboxes." : "Sandboxes are off. Restart the bridge with --allow-sandbox to enable them." });
      let p; try { p = parseBody(await body(req)); } catch { return send(res, 400, { ok: false, error: "Body was not JSON." }); }

      if (p.op === "create") {
        const id = "sbx_" + crypto.randomBytes(6).toString("hex");
        const dir = sandboxPath(id);
        fs.mkdirSync(dir, { recursive: true });
        let seeded = null;
        if (p.from && exists(p.from)) {
          try { fs.cpSync(p.from, dir, { recursive: true, filter: (src) => !/[\\/](\.git|node_modules|\.next|dist|build|target)$/.test(src) }); seeded = p.from; }
          catch (e) { return send(res, 500, { ok: false, error: "Could not seed the sandbox: " + e.message }); }
        }
        SANDBOXES.set(id, { id, dir, created: new Date().toISOString(), seeded, runs: 0 });
        return send(res, 200, { ok: true, id, dir, seeded });
      }
      if (p.op === "exec") {
        const sb = SANDBOXES.get(p.id);
        if (!sb) return send(res, 404, { ok: false, error: "No such sandbox." });
        const cmd = String(p.command || "");
        if (!cmd.trim()) return send(res, 400, { ok: false, error: "Empty command." });
        if (CMD_DENY.test(cmd)) return send(res, 403, { ok: false, error: "Refused: that command is on the destructive denylist." });
        sb.runs++;
        const sh = process.platform === "win32" ? "cmd" : "sh";
        const shArgs = process.platform === "win32" ? ["/c", cmd] : ["-lc", cmd];
        const child = spawnGroup(sh, shArgs, { cwd: sb.dir, env: Object.assign({}, env, { SWARM_SANDBOX: sb.id }) });
        const r = await finish(child, Math.min(600, Number(p.timeoutSec) || 120), clientGone(res), 400000, 200000);
        if (r.error) return send(res, 500, { ok: false, error: r.error });
        return send(res, 200, { ok: !r.timedOut && r.code === 0, id: sb.id, exit: r.code, timedOut: r.timedOut, stdout: r.out.slice(-120000), stderr: r.err.slice(-40000) });
      }
      if (p.op === "read") {
        const sb = SANDBOXES.get(p.id);
        if (!sb) return send(res, 404, { ok: false, error: "No such sandbox." });
        const target = path.resolve(sb.dir, String(p.path || ""));
        const rel = path.relative(sb.dir, target);
        if (rel.startsWith("..") || path.isAbsolute(rel) || !reallyInside(sb.dir, target)) return send(res, 403, { ok: false, error: "Outside the sandbox." });
        return send(res, 200, { ok: true, path: rel, content: readText(target).slice(0, 200000) });
      }
      if (p.op === "write") {
        const sb = SANDBOXES.get(p.id);
        if (!sb) return send(res, 404, { ok: false, error: "No such sandbox." });
        const target = path.resolve(sb.dir, String(p.path || ""));
        const rel = path.relative(sb.dir, target);
        if (!rel || rel.startsWith("..") || path.isAbsolute(rel) || !reallyInside(sb.dir, target)) return send(res, 403, { ok: false, error: "Outside the sandbox." });
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, String(p.content || ""), "utf8");
        return send(res, 200, { ok: true, path: rel, bytes: String(p.content || "").length });
      }
      if (p.op === "destroy") {
        const sb = SANDBOXES.get(p.id);
        if (!sb) return send(res, 404, { ok: false, error: "No such sandbox." });
        try { fs.rmSync(sb.dir, { recursive: true, force: true }); } catch { /* already gone */ }
        SANDBOXES.delete(p.id);
        return send(res, 200, { ok: true, destroyed: p.id });
      }
      if (p.op === "list") {
        return send(res, 200, { ok: true, root: SANDBOX_ROOT, sandboxes: Array.from(SANDBOXES.values()).map((x) => ({ id: x.id, created: x.created, runs: x.runs, seeded: x.seeded })) });
      }
      return send(res, 400, { ok: false, error: "Unknown sandbox op." });
    }

    if (url.pathname === "/v1/terminal" && req.method === "POST") {
      if (!authed(req)) return send(res, 401, { ok: false, error: "Bad or missing pairing token." });
      if (!ALLOW_TERMINAL) return send(res, 403, { ok: false, error: opts.native ? "The terminal is off. Turn it on from the menu bar: SWARM OS → Allow Terminal." : "The terminal is off. Restart the bridge with --allow-terminal to enable it." });
      let p; try { p = parseBody(await body(req) || "{}"); } catch { return send(res, 400, { ok: false, error: "Body was not JSON." }); }
      if (p.op === "start") {
        try { const t = await terminalStart(); return send(res, 200, { ok: true, url: t.url, token: t.token, root: t.root, python: t.python, platform: process.platform, started: t.started }); }
        catch (e) { return send(res, 500, { ok: false, error: String(e.message || e) }); }
      }
      if (p.op === "stop") return send(res, 200, { ok: true, stopped: terminalStop() });
      if (p.op === "status") return send(res, 200, { ok: true, running: !!(TERM && TERM.proc.exitCode === null), root: TERMINAL_ROOT });
      return send(res, 400, { ok: false, error: "Unknown terminal op." });
    }

    if (url.pathname === "/v1/browser" && req.method === "POST") {
      if (!authed(req)) return send(res, 401, { ok: false, error: "Bad or missing pairing token." });
      if (!ALLOW_BROWSER) return send(res, 403, { ok: false, error: opts.native ? "The agent browser is off. Turn it on from the menu bar: SWARM OS → Allow Agent Browser." : "The agent browser is off. Restart the bridge with --allow-browser to enable it." });
      let p; try { p = parseBody(await body(req) || "{}"); } catch { return send(res, 400, { ok: false, error: "Body was not JSON." }); }
      try {
        if (p.op === "start") { await browserStart(p); return send(res, 200, { ok: true, ...browserStatus() }); }
        if (p.op === "stop") return send(res, 200, { ok: true, stopped: await browserStop() });
        if (p.op === "status") return send(res, 200, { ok: true, ...browserStatus() });
        if (!BROWSER || BROWSER.b.cdp.closed) { BROWSER = null; return send(res, 409, { ok: false, error: "The agent browser is not running. Start it first." }); }
        if (p.op === "frame") {
          const since = Number(p.since) || 0;
          const cur = BROWSER;
          let f = cur.b.frame && cur.b.frame.seq > since ? cur.b.frame : null;
          if (!f) f = await new Promise((resolve) => { const w = (x) => resolve(x); cur.waiters.add(w); setTimeout(() => { cur.waiters.delete(w); resolve(null); }, Math.min(5000, Number(p.waitMs) || 1500)); });
          return send(res, 200, f ? { ok: true, seq: f.seq, data: f.data, meta: f.meta } : { ok: true, seq: since });
        }
        if (p.op === "act") {
          const out = await BROWSER.b.act(String(p.action || ""), p.args || {});
          return send(res, 200, { ok: true, result: out });
        }
        return send(res, 400, { ok: false, error: "Unknown browser op." });
      } catch (e) { return send(res, 500, { ok: false, error: String(e.message || e) }); }
    }

    /* MCP for coding CLIs (Claude Code, Codex, Gemini CLI, Cursor…). */
    if (url.pathname === "/mcp") {
      const bearer = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
      const tokOk = authed(req) || tokenOk(bearer);
      if (!tokOk) { res.writeHead(401, { "Content-Type": "application/json", "WWW-Authenticate": 'Bearer realm="swarm-os"' }); return res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Bad or missing pairing token (Authorization: Bearer <token>)." } })); }
      if (req.method === "GET") { res.writeHead(405, { Allow: "POST", "Content-Type": "text/plain" }); return res.end("This MCP server answers POST requests with JSON; it has no event stream."); }
      if (req.method === "DELETE") { res.writeHead(405, { Allow: "POST" }); return res.end(); }
      if (req.method !== "POST") { res.writeHead(405, { Allow: "POST" }); return res.end(); }
      const origin = req.headers.origin;
      if (origin && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)) { res.writeHead(403, { "Content-Type": "text/plain" }); return res.end("Cross-origin MCP requests are refused."); }
      const signal = clientGone(res);
      let msg; try { msg = JSON.parse(await body(req) || "null"); } catch { return send(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }); }
      if (Array.isArray(msg)) return send(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Batches are not supported" } });
      const out = await mcpHandle(msg, signal);
      if (!out) { res.writeHead(202); return res.end(); }
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify(out));
    }

    /* The shared progress log: in-app agents and CLI agents leave notes here. */
    if (url.pathname === "/v1/progress") {
      if (!authed(req)) return send(res, 401, { ok: false, error: "Bad or missing pairing token." });
      if (req.method === "GET") return send(res, 200, { ok: true, notes: progressRead(Number(url.searchParams.get("limit")) || 30, url.searchParams.get("filter") || "") });
      if (req.method === "POST") { let p; try { p = parseBody(await body(req) || "{}"); } catch { return send(res, 400, { ok: false, error: "Body was not JSON." }); } return send(res, 200, { ok: true, saved: progressAppend({ ...p, source: p.source || "app" }) }); }
    }

    send(res, 404, { ok: false, error: "No such route." });
  };
  // One bad request must never take the bridge down with everyone's work.
  const server = http.createServer((req, res) => {
    route(req, res).catch((e) => {
      if (res.headersSent) return res.destroy();
      send(res, e.status || 500, { ok: false, error: e.status ? e.message : "The bridge could not handle this request: " + String(e.message || e).slice(0, 300) });
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(PORT, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  boundPort = server.address().port;
  refreshLocals(true).catch(() => {});

  const creds = Object.keys(CREDS.found);
  const clis = CLIS.filter((c) => c.installed).map((c) => c.label);
  const bs = beaconStatus();
  log("");
  log("  SWARM OS Bridge " + VERSION + "  ->  http://127.0.0.1:" + boundPort);
  log("  " + "-".repeat(58));
  log("  Pairing token :  " + TOKEN);
  log("  Credentials   :  " + (creds.length ? creds.join(", ") : "none found"));
  log("  Search keys   :  " + (Object.keys(CREDS.search).join(", ") || "none found"));
  log("  Continue      :  " + (CREDS.continue.present ? CREDS.continue.file + " (" + CREDS.continue.models.length + " model(s))" : "no ~/.continue config"));
  log("  CLIs on PATH  :  " + (clis.length ? clis.join(", ") : "none found"));
  log("  CLI spawning  :  " + (ALLOW_CLI ? "ENABLED" : "off (pass --allow-cli)"));
  log("  Sandboxes     :  " + (ALLOW_SANDBOX ? "ENABLED -> " + SANDBOX_ROOT : "off (pass --allow-sandbox)"));
  log("  Terminal      :  " + (ALLOW_TERMINAL ? "ENABLED -> " + TERMINAL_ROOT : "off (pass --allow-terminal)"));
  log("  Agent browser :  " + (ALLOW_BROWSER ? "ENABLED" : "off (pass --allow-browser)"));
  log("  Agent Beacon  :  " + (bs.present ? bs.logPath + " (" + (bs.bytes / 1024).toFixed(0) + " KB)" : bs.installed ? "installed, no log yet" : "not found"));
  log("  MCP           :  http://127.0.0.1:" + boundPort + "/mcp  (Authorization: Bearer <pairing token>)");
  log("  Skills dir    :  " + SKILLS_DIR);
  if (APP_FILE) log("  App           :  http://127.0.0.1:" + boundPort + "/");
  log("");
  log("  Paste the pairing token into SWARM OS -> Providers -> Bridge.");
  log("  Credential values are never sent to the browser.");
  log("");

  return {
    port: boundPort, token: TOKEN, url: "http://127.0.0.1:" + boundPort, server,
    close: async () => {
      closing = true;
      terminalStop();
      const stopped = Promise.all([...RUNNING].map(stopGroup));   // each gives up within 3 s, so this cannot hang
      await browserStop().catch(() => {});
      await stopped;
      process.off("exit", killAll);
      await new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); });
    }
  };
}

/* ------------------------------------------------------------------- CLI */
const isMain = (() => {
  try { return !!process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
})();
if (isMain) {
  const argv = process.argv.slice(2);
  const flag = (name, dflt) => {
    const i = argv.indexOf(name);
    return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : dflt;
  };
  const has = (name) => argv.includes(name);
  const collect = (name) => argv.reduce((acc, v, i) => (v === name && argv[i + 1] ? acc.concat(argv[i + 1]) : acc), []);
  startBridge({
    port: Number(flag("--port", 8787)),
    token: flag("--token", undefined),
    allowCli: has("--allow-cli"),
    allowSandbox: has("--allow-sandbox"),
    allowTerminal: has("--allow-terminal"),
    allowBrowser: has("--allow-browser"),
    terminalRoot: flag("--terminal-root", undefined),
    sandboxRoot: flag("--sandbox-root", undefined),
    skillsDir: flag("--skills-dir", undefined),
    allowHosts: collect("--allow-host"),
    serveApp: flag("--serve-app", undefined)
  }).then((b) => {
    // Agents run in their own process groups, so Ctrl+C or a closed window reaches only this process: pass it on.
    let asked = false;
    for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => {
      if (asked) process.exit(1);                    // asked twice: go now
      asked = true;
      b.close().finally(() => process.exit(0));
    });
  }).catch((e) => {
    console.error("  SWARM OS Bridge could not start: " + (e.code === "EADDRINUSE" ? "port already in use. Pass --port <n>." : e.message));
    process.exit(1);
  });
}
