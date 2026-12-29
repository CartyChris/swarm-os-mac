/*
 * Search: how words are matched, how results are ranked and how a snippet is
 * marked. The snippet becomes page HTML made from stored text, so the functions
 * are cut out of the app and tested here on their own, without a browser.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const html = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../app/renderer/swarm-os.html"), "utf8");
const cut = (from, to) => { const a = html.indexOf(from), b = html.indexOf(to, a); assert.ok(a > 0 && b > a, "not found in the app: " + from); return html.slice(a, b); };
const S = new Function(cut("const esc = v =>", "\n") + "\n" + cut("/* ---- search: words, ranking and snippets ---- */", "/* ---- search: the index ---- */")
  + "\nreturn { searchFold, searchParse, searchScore, searchSnippet, searchMark, searchNeedles, searchParts, SEARCH_PART };")();

const doc = (title, ...texts) => ({ title, t: S.searchFold(title), parts: texts.flatMap((x, i) => S.searchParts("p" + i, x)) });
const score = (d, q) => { const g = S.searchScore(d, S.searchParse(q)); let r; while (!(r = g.next()).done); return r.value; };
const rank = (q, docs) => Object.entries(docs).map(([k, d]) => [k, score(d, q)]).filter(([, r]) => r).sort((a, b) => b[1].tier - a[1].tier).map(([k]) => k);
const snip = (raw, q) => S.searchSnippet(raw, S.searchParse(q));

test("ranking: the exact phrase first, then all words, and a title before a text", () => {
  assert.deepEqual(rank("blue whale", {
    spread: doc("Notes", "a blue sky", "one whale"), body: doc("Notes", "a whale that is blue"), titleWords: doc("Whale, blue", "x"),
    phraseBody: doc("Notes", "the Blue\nWhale sings"), phraseTitle: doc("My blue whale", "x"), one: doc("Blue", "only blue here"), none: doc("Red", "fox")
  }), ["phraseTitle", "phraseBody", "titleWords", "body", "spread"]);
});

test("matching: whole words, a prefix on the last one, quotes, accents and case", () => {
  const hit = (text, q) => !!score(doc("", text), q);
  assert.ok(hit("PostgreSQL is fine", "postg"));
  assert.ok(!hit("the compost is ready", "post"), "matched inside a word");
  assert.ok(hit("run the build", "run bui")); assert.ok(!hit("running the build", "run bui"), "only the last word is a prefix");
  assert.ok(!hit("run it, then build", '"run build"')); assert.ok(hit("please run build now", '"run build"')); assert.ok(!hit("run builds", '"run build"'), "a quoted phrase is exact");
  assert.ok(hit("run builds", '"run bui'), "an open quote is still being typed");
  assert.ok(hit("a run build of the nightly", '"run build" night')); assert.ok(!hit("a run build", '"run build" night'));
  assert.ok(hit("Crème brûlée at the CAFÉ", "creme brulee cafe")); assert.ok(hit("creme", "Crème")); assert.ok(hit("cafe\u0301", "café"));
  assert.ok(hit("İstanbul ΟΔΟΣ", "istanbul οδος")); assert.ok(hit("foo_bar(x=1)", "bar(x=1")); assert.ok(hit("今日は東京へ行く", "東京")); assert.ok(hit("서울에서 만나", "서울"));
  assert.equal(S.searchParse("  "), null); assert.equal(S.searchParse('""'), null); assert.equal(S.searchParse('"'), null);
});

test("matching: the best message is the one a result opens", () => {
  const d = doc("Chat", "alpha only", "beta then alpha", "alpha beta", "alpha beta again");
  assert.equal(d.parts[score(d, "alpha beta").part].ref, "p2");
  assert.equal(score(doc("alpha beta", "alpha"), "alpha beta").part, -1, "a title match does not jump to a half match");
});

test("long texts are cut into parts and nothing at a cut is lost", () => {
  const at = S.SEARCH_PART - 4, text = "x".repeat(at - 1) + " needle in here", parts = S.searchParts("c", text);
  assert.equal(parts.length, 2); const r = score({ t: "", parts }, "needle in");
  assert.ok(r); assert.equal(text.slice(parts[r.part].at).includes("needle in"), true);
});

test("snippets: the match is marked, also behind accents and joined letters", () => {
  assert.equal(snip("the Blue\n\n  Whale sings", "blue"), "the <mark>Blue</mark> Whale sings");
  assert.equal(snip("Un café crème", "cafe creme"), "Un <mark>café crème</mark>");
  assert.equal(snip("Un cafe\u0301 noir", "cafe"), "Un <mark>cafe\u0301</mark> noir");
  assert.equal(snip("é🎉 naïve 서울에서", "naive"), "é🎉 <mark>naïve</mark> 서울에서"); assert.equal(snip("é🎉 naïve 서울에서", "서울"), "é🎉 naïve <mark>서울</mark>에서");
  assert.equal(snip("whale then blue", "blue whale"), "<mark>whale</mark> then <mark>blue</mark>");
  const long = snip("start " + "word ".repeat(100) + "needle " + "tail ".repeat(100), "needle");
  assert.match(long, /^…word .*<mark>needle<\/mark> tail .*…$/); assert.ok(long.length < 260);
  assert.deepEqual(S.searchNeedles("Some Blue WHALES sing", S.searchParse("blue whale")), ["Blue WHALE", "WHALE", "Blue"]);
});

test("SECURITY: stored text never becomes markup, wherever the mark falls", () => {
  const nasty = ['<img src=x onerror=alert(1)>', '"><script>alert(1)</script>', "<mark onclick='x'>a</mark>", "&lt;b&gt; &amp;amp;", "a<b>é</b>`${x}`", "</span></button><iframe srcdoc=\"x\">"];
  for (const raw of nasty) for (const q of ["img", "<", ">", "&", "amp", "lt;", '"\\"', "script", "alert(1", "mark", "b", "e", "'", "src=x on", "</", "$"]) for (const out of [snip(raw, q), S.searchMark(raw, S.searchParse(q))]) {
    const rest = out.replace(/<\/?mark>/g, "");
    assert.ok(!/[<>"']/.test(rest), `${q} in ${raw} gave ${out}`); assert.ok(!/&(?!(?:amp|lt|gt|quot|#039);)/.test(rest), `${q} in ${raw} gave ${out}`);
    assert.match(out.replace(/[^<>]*(<\/?mark>)[^<>]*/g, "$1"), /^(<mark><\/mark>)*[^<>]*$/, "badly nested marks: " + out);
    const text = rest.replace(/&(amp|lt|gt|quot|#039);/g, (_, e) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#039": "'" })[e]);
    assert.equal(text, raw, "the text itself changed");
  }
});
