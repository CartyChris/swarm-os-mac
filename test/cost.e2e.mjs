/*
 * Money, streams and waiting, in a real Chromium with a scripted provider: the
 * page's fetch is replaced, so each test decides byte for byte what comes back
 * and reads what was sent. No bridge and no network.
 */
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const html = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "app", "renderer", "swarm-os.html");
const CHROME = process.env.CHROME_PATH || ["/opt/pw-browsers/chromium-1194/chrome-linux/chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((p) => fs.existsSync(p));
const srv = http.createServer((req, res) => {
  if (req.url !== "/") { res.writeHead(404); return res.end(); }
  res.writeHead(200, { "Content-Type": "text/html" }); fs.createReadStream(html).pipe(res);
});
let browser, page;
const skip = CHROME ? false : "no Chromium found (set CHROME_PATH)";

before(async () => {
  if (skip) return;
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });
  page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.route((u) => u.hostname !== "127.0.0.1", (r) => r.abort());
  await page.goto("http://127.0.0.1:" + srv.address().port + "/");
  await page.waitForFunction(() => window.SWARM?.state.ready, null, { timeout: 30000 });
  await page.evaluate(() => {
    const real = window.fetch, enc = new TextEncoder();
    window.sl = (ms) => new Promise((r) => setTimeout(r, ms));
    window.reqs = [];
    window.fetch = (u, i = {}) => {
      u = String(u?.url || u);
      if (u.startsWith(location.origin)) return real(u, i);
      let body = null; try { body = JSON.parse(i.body); } catch { /* not JSON */ }
      if (body?.messages) reqs.push({ url: u, body });     // model calls only, not the catalogue or the bridge check
      return new Promise((ok, no) => {
        const stop = () => no(new DOMException("aborted", "AbortError"));
        if (i.signal?.aborted) return stop();
        i.signal?.addEventListener("abort", stop);
        Promise.resolve().then(() => H(u, body)).then(ok, no);
      });
    };
    window.sse = (...parts) => new Response(new ReadableStream({ async start(c) { for (const p of parts) { c.enqueue(typeof p === "string" ? enc.encode(p) : p); await sl(1); } c.close(); } }), { headers: { "content-type": "text/event-stream" } });
    window.js = (x, status = 200, headers = {}) => new Response(JSON.stringify(x), { status, headers: { "content-type": "application/json", ...headers } });
    window.ev = (delta, more = {}) => "data: " + JSON.stringify({ choices: [{ index: 0, delta }], ...more }) + "\n\n";
    window.answer = (usage, message = { content: "answer" }) => js({ choices: [{ message }], ...(usage ? { usage } : {}) });
    window.call = (opt = {}, ref = "openai:gpt-x", content = "hi") => SWARM.callModel([{ role: "user", content }], { ref, stream: true, ...opt })
      .then((r) => ({ content: r.content, tools: r.toolCalls.map((t) => [t.id, t.function.name, t.function.arguments]), usage: r.usage, cost: r.cost }),
        (e) => ({ error: String(e.message), partial: e.partial?.content, status: e.status }));
    window.told = (re) => SWARM.state.events.filter((e) => re.test(e.label)).length;
  });
});
beforeEach(async () => {
  if (skip) return;
  await page.evaluate(() => {
    const S = SWARM, st = S.state;
    Object.assign(st.keys, { openai: "k", anthropic: "k", openrouter: "k", groq: "k" });
    Object.assign(st.settings, { freeMode: false, stream: true, fallbackChain: false, cacheResponses: false, routeStrategy: "fixed", jevGating: false, autoResume: false, countFreeTiers: true, promptCaching: true, stopOnBudget: true, budgetUsd: 1, routeDayBudget: 0, routeBudgetAction: "stop", priceOverrides: {}, max_tokens: 3000, agentMaxTokens: 3000 });
    const price = (p, c, more) => ({ prompt: String(p / 1e6), completion: String(c / 1e6), ...more });
    st.models = [{ id: "gpt-x", provider: "openai", pricing: price(1, 1) }, { id: "dear", provider: "openai", pricing: price(1, 300) }, { id: "no-price", provider: "openai" },
      { id: "claude-x", provider: "anthropic", pricing: price(1, 5) }, { id: "anthropic/claude-x", provider: "openrouter", pricing: price(1, 5, { input_cache_read: "0.0000002" }) }];
    st.modelsByProvider = {}; for (const m of st.models) (st.modelsByProvider[m.provider] ||= []).push(m);
    Object.assign(S.RUN, { active: false, abort: null });
    Object.assign(S.RUN.metrics, { calls: 0, cost: 0, tokens: 0, unknownCalls: 0, unknownTokens: 0, assumed: 0, assumedTold: false, cachedTokens: 0, saved: 0, byModel: {}, byProvider: {} });
    Object.assign(S.ROUTE_H, { calls: [], cool: {}, spend: {}, assumed: {} });
    st.events = []; reqs.length = 0;
  });
});
after(async () => { await browser?.close(); srv.close(); });
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, a + " is not " + b);

test("usage: streams ask for it, and a provider that refuses the option is asked without it from then on", { skip }, async () => {
  const r = await page.evaluate(async () => {
    H = () => sse(ev({ content: "x" }), ev({}, { usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }));
    const a = await call(), asked = reqs[0].body.stream_options, plain = (reqs.length = 0, await call({ stream: false }), reqs[0].body.stream_options);
    H = (u, b) => b.stream_options ? js({ error: { message: "Unknown parameter: stream_options" } }, 400) : sse(ev({ content: "y" }));
    reqs.length = 0; const b = await call({}, "groq:llama"), first = reqs.length; const c = await call({}, "groq:llama");
    H = () => js({ error: { message: "bad temperature" } }, 400); reqs.length = 0; const d = await call();
    return { a, asked, plain, b: b.content, first, c: c.content, second: reqs.length, all: d.error, local: SWARM.buildOpenAIBody("ollama", "m", [], { stream: true }).stream_options, events: told(/stream_options|usage/i) };
  });
  assert.deepEqual(r.asked, { include_usage: true }); assert.equal(r.a.usage.total_tokens, 15); near(r.a.cost, 15e-6);
  assert.equal(r.plain, undefined); assert.equal(r.local, undefined);
  assert.deepEqual([r.b, r.first, r.c, r.second], ["y", 2, "y", 1]);
  assert.match(r.all, /bad temperature/); assert.equal(r.events, 1);
});

test("price: a known count with no known price is unknown, not free, until you set one", { skip }, async () => {
  const r = await page.evaluate(async () => {
    const S = SWARM, m = S.RUN.metrics, o = {};
    H = () => answer({ prompt_tokens: 1000, completion_tokens: 1000, total_tokens: 2000 });
    o.first = (await call({ stream: false }, "openai:no-price")).cost;
    await call({ stream: false }, "openai:no-price");
    Object.assign(o, { calls: m.unknownCalls, tokens: m.unknownTokens, shown: S.costText(m), cost: m.cost, assumed: m.assumed, told: told(/no known price/i), counted: S.routeBudgetNow().spent, day: { ...S.ROUTE_H.assumed } });
    S.RUN.metrics.assumed = 2; o.stopped = (await call({ stream: false }, "openai:no-price")).error; S.RUN.metrics.assumed = 0;
    S.state.settings.priceOverrides = { "openai:no-price": { in: 2, out: 4 } }; o.own = (await call({ stream: false }, "openai:no-price")).cost;
    o.free = (await call({ stream: false }, "groq:whatever")).cost; o.unknownAfter = m.unknownCalls;
    // A provider with no price at all falls back to $5 / $25.
    S.RUN.metrics.assumed = 0; o.ant = (S.state.models = S.state.models.filter((x) => x.provider !== "anthropic"), S.state.modelsByProvider.anthropic = [], H = () => js({ content: [{ type: "text", text: "x" }], usage: { input_tokens: 1000, output_tokens: 1000 } }), await call({ stream: false }, "anthropic:claude-x")).cost; o.antAssumed = S.RUN.metrics.assumed;
    return o;
  });
  assert.equal(r.first, null); assert.deepEqual([r.calls, r.tokens, r.cost, r.told], [2, 4000, 0, 1]);
  assert.match(r.shown, /^cost unknown \(4\.0k tokens\)$/);
  near(r.assumed, 2 * (1000 * 1 + 1000 * 300) / 1e6); near(r.counted, r.assumed); near(Object.values(r.day)[0], r.assumed);
  assert.match(r.stopped, /Budget ceiling/); near(r.own, .006); assert.equal(r.free, 0); assert.equal(r.unknownAfter, 2);
  assert.equal(r.ant, null); near(r.antAssumed, .03);
});

test("price: another provider's price, or a missing one, is never read as $0", { skip }, async () => {
  const r = await page.evaluate(async () => {
    const S = SWARM; S.state.models.push({ id: "same-id", provider: "ollama", pricing: { prompt: "0", completion: "0" } }, { id: "half", provider: "openai", pricing: { prompt: "0.000001" } });
    H = () => answer({ prompt_tokens: 100, completion_tokens: 100, total_tokens: 200 });
    return [(await call({ stream: false }, "openai:same-id")).cost, (await call({ stream: false }, "openai:half")).cost];
  });
  assert.deepEqual(r, [null, null]);
});

test("price: the Router page sets and removes your own price, and shows what is unknown", { skip }, async () => {
  await page.evaluate(async () => { H = () => answer({ prompt_tokens: 1000, completion_tokens: 1000, total_tokens: 2000 }); await call({ stream: false }, "openai:no-price"); SWARM.state.layout = "advanced"; SWARM.state.view = "router"; SWARM.render(); });
  assert.match(await page.locator("#priceOwn").innerText(), /no-price/);
  await page.click('#priceOwn [data-action="price-pick"]');
  await page.fill('[data-price="in"]', "2"); await page.fill('[data-price="out"]', "-1"); await page.click('[data-action="price-save"]');
  assert.deepEqual(await page.evaluate(() => SWARM.state.settings.priceOverrides), {});
  await page.fill('[data-price="out"]', "4"); await page.evaluate(() => SWARM.render());
  assert.equal(await page.inputValue('[data-price="out"]'), "4");
  await page.click('[data-action="price-save"]');
  assert.deepEqual(await page.evaluate(() => SWARM.state.settings.priceOverrides), { "openai:no-price": { in: 2, out: 4 } });
  await page.click('[data-action="price-drop"]');
  assert.deepEqual(await page.evaluate(() => SWARM.state.settings.priceOverrides), {});
});

test("caching: long prompts to Claude carry the markers, short ones and other models do not", { skip }, async () => {
  const r = await page.evaluate(async () => {
    const S = SWARM, long = "word ".repeat(1500), tools = [{ type: "function", function: { name: "f", description: long, parameters: { type: "object" } } }], o = {};
    const msgs = [{ role: "system", content: long }, { role: "user", content: "go" }, { role: "assistant", content: "", tool_calls: [{ id: "a", type: "function", function: { name: "f", arguments: "{}" } }] }, { role: "tool", tool_call_id: "a", content: "result" }];
    const before = JSON.stringify(msgs), n = (b) => JSON.stringify(b).split('"cache_control"').length - 1;
    const a = S.buildAnthropicBody("anthropic", "claude-x", msgs, { tools });
    o.marks = [a.tools.at(-1).cache_control, a.system.at(-1).cache_control, a.messages.at(-1).content.at(-1).cache_control]; o.count = n(a);
    o.text = n(S.buildAnthropicBody("anthropic", "claude-x", [{ role: "user", content: long }], {}));
    o.short = n(S.buildAnthropicBody("anthropic", "claude-x", [{ role: "system", content: "s" }, { role: "user", content: "hi" }], {}));
    const r = S.buildOpenAIBody("openrouter", "anthropic/claude-x", msgs, { tools }); o.or = n(r); o.orParts = [r.messages[0].content[0].cache_control, r.messages[1].content[0].cache_control]; o.toolStaysText = typeof r.messages[3].content;
    o.others = n(S.buildOpenAIBody("openrouter", "openai/gpt-x", msgs, { tools })) + n(S.buildOpenAIBody("openai", "gpt-x", msgs, { tools }));
    S.state.settings.promptCaching = false; o.off = n(S.buildAnthropicBody("anthropic", "claude-x", msgs, { tools })) + n(S.buildOpenAIBody("openrouter", "anthropic/claude-x", msgs, {}));
    o.same = JSON.stringify(msgs) === before; return o;
  });
  const m = { type: "ephemeral" };
  assert.deepEqual(r, { marks: [m, m, m], count: 3, text: 1, short: 0, or: 2, orParts: [m, m], toolStaysText: "string", others: 0, off: 0, same: true });
});

test("caching: cached tokens are read, priced, and shown with what they saved", { skip }, async () => {
  const r = await page.evaluate(async () => {
    const S = SWARM, m = S.RUN.metrics, o = {}, usage = { input_tokens: 100, cache_read_input_tokens: 10000, cache_creation_input_tokens: 1000, output_tokens: 10 };
    H = () => js({ content: [{ type: "text", text: "x" }], usage }); o.plain = await call({ stream: false }, "anthropic:claude-x"); o.saved = m.saved;
    H = () => sse('event: message_start\ndata: {"type":"message_start","message":{"usage":' + JSON.stringify({ ...usage, output_tokens: 1 }) + "}}\n\n", 'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"x"}}\n\n', 'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":10}}\n\n');
    o.stream = await call({}, "anthropic:claude-x"); o.cached = m.cachedTokens;
    H = () => answer({ prompt_tokens: 1000, completion_tokens: 0, total_tokens: 1000, prompt_tokens_details: { cached_tokens: 900 } });
    o.or = (await call({ stream: false }, "openrouter:anthropic/claude-x")).cost; o.oai = (await call({ stream: false })).cost;
    S.state.settings.priceOverrides = { "openai:gpt-x": { in: 1, out: 1, cached: .5 } }; o.own = (await call({ stream: false })).cost;
    H = () => answer({ prompt_tokens: 1000, completion_tokens: 0, total_tokens: 1000, prompt_cache_hit_tokens: 800 }); o.deepseek = (await call({ stream: false })).cost;
    // What a finished answer and its export show.
    const s = S.currentSession(), sw = { id: "swc", objective: "x", agents: [], toolLog: [], blackboard: [], hops: 1, status: "complete", created: new Date().toISOString(), metrics: { tokens: 5000, cost: .5, cachedTokens: 4000, saved: .25, unknownCalls: 1, unknownTokens: 2000 } };
    S.state.swarms.unshift(sw); S.state.currentSwarmId = "swc"; s.messages = [{ id: "u", role: "user", content: "q", created: sw.created }, { id: "a", role: "assistant", content: "done", swarmId: "swc", created: sw.created }];
    S.state.layout = "simple"; S.render(); o.line = document.querySelector(".msg.assistant .msg-meta").innerText.replace(/\s+/g, " "); o.md = S.runMarkdown(sw);
    s.messages = []; S.state.swarms.shift(); return o;
  });
  const cost = (100 + 10000 * .1 + 1000 * 1.25 + 10 * 5) / 1e6;
  near(r.plain.cost, cost); near(r.stream.cost, cost); assert.equal(r.plain.usage.prompt_tokens, 11100); assert.equal(r.stream.usage.total_tokens, 11110);
  near(r.saved, (10000 * .9 - 1000 * .25) / 1e6); assert.equal(r.cached, 20000);
  near(r.or, (100 + 900 * .2) / 1e6); near(r.oai, 1000 / 1e6); near(r.own, 550 / 1e6); near(r.deepseek, 600 / 1e6);
  assert.match(r.line, /5\.0k tokens/i); assert.match(r.line, /4\.0k cached/i); assert.match(r.line, /\$0\.5000 \+ cost unknown \(2\.0k tokens\)/i);
  assert.match(r.md, /Saved by caching:\*\* \$0\.2500/);
});

test("budget: five parallel $0.90 calls under a $1 limit start one, and nothing stays set aside", { skip }, async () => {
  const r = await page.evaluate(async () => {
    const S = SWARM, o = {};
    H = async () => { await sl(80); return answer({ prompt_tokens: 0, completion_tokens: 3000, total_tokens: 3000 }); };
    const all = Promise.all([1, 2, 3, 4, 5].map(() => call({ stream: false }, "openai:dear"))); await sl(30);
    o.during = S.budgetHeld(); const got = await all;
    Object.assign(o, { sent: reqs.length, ok: got.filter((x) => x.content).length, errors: got.filter((x) => x.error).map((x) => x.error), spent: S.RUN.metrics.cost, held: S.budgetHeld() });
    S.RUN.metrics.cost = 0; reqs.length = 0;
    const sw = { id: "s1", objective: "x", agents: [], toolLog: [], blackboard: [], status: "running" }; S.state.swarms.unshift(sw); S.RUN.active = true; S.RUN.abort = new AbortController();
    o.agents = (await Promise.all([1, 2, 3, 4, 5].map((i) => S.runAgent({ role: "coder", task: "t" + i, model: "openai:dear" }, sw)))).map((a) => a.status); o.agentReqs = reqs.length; S.state.swarms.shift();
    S.RUN.active = false; S.RUN.abort = null; S.RUN.metrics.cost = 0;
    H = () => js({ error: "no" }, 400); await call({ stream: false }, "openai:dear"); o.afterError = S.budgetHeld();
    H = () => new Promise(() => {}); S.RUN.abort = new AbortController(); const p = call({ stream: false }, "openai:dear"); await sl(30); o.waiting = S.budgetHeld(); S.RUN.abort.abort(); await p; o.afterAbort = S.budgetHeld(); S.RUN.abort = null;
    // One call on its own may start even when its longest possible answer would pass the limit.
    S.state.settings.budgetUsd = .5; H = () => answer({ prompt_tokens: 0, completion_tokens: 10, total_tokens: 10 }); o.alone = (await call({ stream: false }, "openai:dear")).content;
    // A limit per day counts calls in flight too.
    Object.assign(S.state.settings, { stopOnBudget: false, routeDayBudget: 1 }); S.ROUTE_H.spend = {}; reqs.length = 0; H = async () => { await sl(50); return answer({ prompt_tokens: 0, completion_tokens: 10, total_tokens: 10 }); };
    await Promise.all([1, 2, 3].map(() => call({ stream: false }, "openai:dear"))); o.day = reqs.length;
    S.state.settings.routeDayBudget = 0; reqs.length = 0; await Promise.all([1, 2, 3].map(() => call({ stream: false }, "openai:dear"))); o.noLimit = reqs.length;
    return o;
  });
  assert.ok(r.during > .9 && r.during < .91, "set aside " + r.during);
  assert.deepEqual([r.sent, r.ok, r.errors.length, r.held], [1, 1, 4, 0]); near(r.spent, .9);
  for (const e of r.errors) assert.match(e, /Budget ceiling.*limit/);
  assert.equal(r.agentReqs, 1); assert.equal(r.agents.filter((s) => s === "done").length, 1);
  assert.ok(r.waiting > .9); assert.deepEqual([r.afterError, r.afterAbort, r.alone, r.day, r.noLimit], [0, 0, "answer", 1, 3]);
});

test("budget: with \"switch to free models\" a call that no longer fits goes to a free one", { skip }, async () => {
  const r = await page.evaluate(async () => {
    SWARM.state.settings.routeBudgetAction = "free"; H = async () => { await sl(60); return answer({ prompt_tokens: 0, completion_tokens: 10, total_tokens: 10 }); };
    const got = await Promise.all([1, 2].map(() => call({ stream: false }, "openai:dear"))); return { ok: got.map((x) => x.content), urls: reqs.map((q) => new URL(q.url).host) };
  });
  assert.deepEqual(r.ok, ["answer", "answer"]); assert.equal(r.urls.filter((u) => u === "api.openai.com").length, 1); assert.equal(r.urls.length, 2);
});

test("streams: the last event without a newline and split characters arrive whole", { skip }, async () => {
  const r = await page.evaluate(async () => {
    const bytes = new TextEncoder().encode(ev({ content: "héllo 😀" }).replace(/\n/g, "\r\n"));
    H = () => sse(...[...bytes].map((b) => new Uint8Array([b]))); const a = await call();
    H = () => sse(ev({ content: "first " }), ev({ content: "LAST" }).trim()); const b = await call();
    return [a.content, b.content];
  });
  assert.deepEqual(r, ["héllo 😀", "first LAST"]);
});

test("streams: parallel tool calls stay apart with no index, one shared index or no id", { skip }, async () => {
  const r = await page.evaluate(async () => {
    const tc = (index, id, name, args) => ev({ tool_calls: [{ ...(index == null ? {} : { index }), ...(id ? { id } : {}), function: { ...(name ? { name } : {}), arguments: args } }] }), o = {};
    const run = async (...parts) => { H = () => sse(...parts); return (await call()).tools; };
    o.normal = await run(tc(0, "a", "f", '{"x"'), tc(1, "b", "g", '{"y"'), tc(0, null, null, ":1}"), tc(1, null, null, ":2}"));
    o.noIndex = await run(tc(null, "a", "f", '{"x"'), tc(null, null, null, ":1}"), tc(null, "b", "g", '{"y":2}'));
    o.zero = await run(tc(0, "a", "f", '{"x":1}'), tc(0, "b", "g", '{"y"'), tc(0, null, null, ":2}"));
    o.mixed = await run(tc(0, "a", "f", "{}"), tc(0, "b", "g", "{}"), tc(1, "c", "h", "{}"));
    o.bare = await run(tc(null, null, "f", '{"x":1}'), tc(null, null, "g", '{"y":2}'));
    o.newIdEachPiece = await run(tc(0, "a", "f", '{"x"'), tc(0, "zz", null, ":1}"));
    o.noId = await run(tc(0, null, "f", "{}"), tc(1, null, "g", "{}"));
    H = () => answer(null, { tool_calls: [{ function: { name: "f", arguments: "{}" } }, { id: "b", type: "function", function: { name: "g" } }] }); o.whole = (await call({ stream: false })).tools;
    return o;
  });
  const two = [["a", "f", '{"x":1}'], ["b", "g", '{"y":2}']];
  assert.deepEqual([r.normal, r.noIndex, r.zero], [two, two, two]);
  assert.deepEqual(r.mixed.map((t) => t[0]), ["a", "b", "c"]);
  assert.deepEqual(r.bare.map((t) => t.slice(1)), two.map((t) => t.slice(1)));
  assert.deepEqual(r.newIdEachPiece, [["a", "f", '{"x":1}']]);
  for (const list of [r.bare, r.noId, r.whole]) { assert.ok(list.every((t) => t[0])); assert.notEqual(list[0][0], list[1][0]); }
  assert.deepEqual(r.whole[1], ["b", "g", "{}"]);
});

test("streams: an error in the middle is retried, then thrown with the text so far", { skip }, async () => {
  const r = await page.evaluate(async () => {
    const o = {}; let n = 0;
    H = () => n++ ? sse(ev({ content: "whole answer" })) : sse(ev({ content: "half" }), 'data: {"error":{"message":"upstream overloaded","code":502}}\n\n'); o.again = await call();
    H = () => sse(ev({ content: "half" }), 'data: {"error":{"message":"key expired","code":401}}\n\n'); reqs.length = 0; o.final = await call(); o.once = reqs.length;
    H = () => sse('data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"half"}}\n\n', 'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n'); reqs.length = 0; o.ant = await call({}, "anthropic:claude-x"); o.thrice = reqs.length;
    return o;
  });
  assert.equal(r.again.content, "whole answer");
  assert.match(r.final.error, /^OpenAI .*401.*key expired/); assert.deepEqual([r.final.partial, r.once], ["half", 1]);
  assert.match(r.ant.error, /Overloaded/); assert.deepEqual([r.ant.partial, r.ant.status, r.thrice], ["half", 529, 3]);
});

test("waiting: a backoff is said once, shown, and ends at once on Stop", { skip }, async () => {
  const r = await page.evaluate(async () => {
    const S = SWARM, o = {}, stop = async (p) => { const t = performance.now(); S.RUN.abort.abort(); const e = (await p).error; return [e, performance.now() - t < 200, S.RUN.waiting]; };
    const fresh = () => { S.RUN.abort = new AbortController(); S.RUN.active = true; S.ROUTE_H.cool = {}; };
    fresh(); H = () => js({ error: "slow" }, 429, { "retry-after": "12" }); let p = call({}, "groq:llama"); await sl(200);
    o.provider = S.RUN.waiting?.provider; o.left = S.RUN.waiting?.until - Date.now(); o.events = told(/^Waiting/);
    S.state.layout = "simple"; S.state.swarms.unshift({ id: "w", objective: "x", agents: [], toolLog: [], blackboard: [], status: "running" }); S.state.currentSwarmId = "w"; S.currentSession().messages = [{ id: "u", role: "user", content: "q" }]; S.render();
    o.text = document.querySelector(".working-strip")?.innerText; S.state.swarms.shift(); S.currentSession().messages = [];
    o.rate = await stop(p);
    fresh(); H = () => { throw new TypeError("net"); }; p = call(); await sl(1000); o.net = await stop(p);
    fresh(); let n = 0; H = () => n++ ? sse(ev({ content: "back" })) : js({ error: "x" }, 503, { "retry-after": "0.05" }); o.back = (await call()).content; o.clear = S.RUN.waiting;
    S.RUN.active = false; S.RUN.abort = null; S.ROUTE_H.cool = {}; S.render(); return o;
  });
  assert.equal(r.provider, "Groq"); assert.ok(r.left > 9000 && r.left <= 12000, "left " + r.left); assert.equal(r.events, 1);
  assert.match(r.text, /Waiting 1[12] s for Groq/);
  assert.deepEqual([r.rate, r.net], [["Stopped by user", true, null], ["Stopped by user", true, null]]);
  assert.deepEqual([r.back, r.clear], ["back", null]);
});
