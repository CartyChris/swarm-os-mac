/*
 * The Markdown renderer's output becomes page HTML, so it is tested here
 * without a browser: md() is cut out of the app, run on its own, and every
 * result is also checked against a list of the only tags and attributes it may
 * ever produce.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const html = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../app/renderer/swarm-os.html"), "utf8");
const cut = (from, to) => { const a = html.indexOf(from), b = html.indexOf(to, a); assert.ok(a > 0 && b > a, "not found in the app: " + from); return html.slice(a, b); };
const src = cut("const esc = v =>", "\n") + "\n" + cut("function codeHash(s)", "\n") + "\n"
  + cut("function extractMath(text)", "/* The assistant's markdown")
  + cut("/* ------------------------------------------------------------- markdown", "/* ------------------------------------------------------------ DoD render");
const { md, codeHash, rich } = new Function(`const I = { play: "<svg></svg>" }, KATEX = { state: "failed" };\n${src}\nreturn { md, codeHash, rich: (t) => { const x = extractMath(t); return renderMath(md(x.text), x.spans) } }`)();

const unesc = (s) => s.replace(/&(amp|lt|gt|quot|#039);/g, (_, e) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#039": "'" })[e]);
/* Styles off, link attributes off, code boxes down to their language and code: what is left is easy to read in a test. */
const plain = (h) => h.replace(/ style="[^"]*"/g, "").replace(/ target="_blank" rel="noopener noreferrer"/g, "").replace(/ class="mono"/g, "").replace(/ class='hr'/g, "")
  .replace(/<div class="codebox"><div class="msg-meta"><span>([^<]*)<\/span>.*?<\/div><pre data-code="cb\d+"><code>([^]*?)<\/code><\/pre>(?:<div class="run-out"[^>]*><\/div>)?<\/div>/g, "[$1:$2]");
const codes = (h) => [...h.matchAll(/<pre data-code="(cb\d+)"><code>([^]*?)<\/code>/g)].map((m) => unesc(m[2]));

const VOID = new Set(["br", "hr", "input"]);
const ALLOWED = {
  p: {}, br: {}, b: {}, i: {}, del: {}, ul: {}, h2: {}, h3: {}, table: {}, thead: {}, tbody: {}, tr: {}, svg: {},
  hr: { class: /^hr$/ }, ol: { start: /^\d+$/ }, li: { style: /^list-style:none$/ },
  th: { style: /^text-align:(left|center|right)$/ }, td: { style: /^text-align:(left|center|right)$/ },
  a: { href: /^(https?:\/\/|mailto:)[^\s"<>]+$/i, title: /^[^"<>]*$/, target: /^_blank$/, rel: /^noopener noreferrer$/ },
  blockquote: { style: /^border-left:3px solid var\(--line2\);[\w\s:;()-]+$/ },
  code: { class: /^mono$|^math-raw$/, style: /^background:var\(--panel3\);padding:1px 5px;border-radius:5px$/ },
  input: { type: /^checkbox$/, disabled: /^$/, checked: /^$/, "aria-label": /^(Done|Not done)$/, style: /^margin:0 7px 0 -20px$/ },
  div: { class: /^(codebox|msg-meta|run-out)$/, "data-run-out": /^r[a-z0-9]+$/, hidden: /^$/ },
  span: { class: /^row$/, style: /^gap:6px$/ }, pre: { "data-code": /^cb\d+$/ },
  button: { class: /^btn tiny$/, "data-run-code": /^r[a-z0-9]+$/, "data-code-id": /^cb\d+$/, "data-lang": /^\w+$/, "data-copy-code": /^cb\d+$/, title: /^Run in a sandbox$/ }
};
/* Reads HTML the way a browser does and throws on anything md() has no business writing. */
function assertSafe(h, from) {
  const why = (m) => assert.fail(m + "\n  input: " + JSON.stringify(from) + "\n  output: " + h);
  const stack = [];
  let i = 0;
  while (i < h.length) {
    const lt = h.indexOf("<", i), text = h.slice(i, lt < 0 ? undefined : lt);
    if (text.includes(">") || text.includes("\0")) why("stray character in the text");
    if (/&(?!(?:amp|lt|gt|quot|#039);)/.test(text)) why("unescaped & in the text");
    if (lt < 0) break;
    const tag = /^<(\/?)([a-z][a-z0-9]*)((?:\s+[a-z-]+(?:=(?:"[^"]*"|'[^']*'))?)*)\s*>/.exec(h.slice(lt)) || why("not a tag: " + h.slice(lt, lt + 60));
    const [all, end, name, attrs] = tag;
    if (!ALLOWED[name]) why("tag not allowed: " + name);
    for (const [, k, , d, s] of attrs.matchAll(/\s+([a-z-]+)(=(?:"([^"]*)"|'([^']*)'))?/g)) {
      if (!ALLOWED[name][k]?.test(d ?? s ?? "")) why(`attribute not allowed on ${name}: ${k}="${d ?? s ?? ""}"`);
    }
    if (end) { if (stack.pop() !== name) why("badly nested </" + name + ">"); } else if (!VOID.has(name)) stack.push(name);
    i = lt + all.length;
  }
  if (stack.length) why("left open: " + stack);
}
const F = "```";

const CASES = {
  "plain paragraph": ["hello", "<p>hello</p>"],
  "empty": ["", ""],
  "two paragraphs and a line break": ["a\nb\n\nc", "<p>a<br>b</p><p>c</p>"],
  "hard breaks": ["a  \nb\\\nc", "<p>a<br>b<br>c</p>"],
  "h1 to h6": ["# a\n## b\n### c\n#### d\n##### e\n###### f", "<h2>a</h2><h2>b</h2><h3>c</h3><h3>d</h3><h3>e</h3><h3>f</h3>"],
  "heading with closing marks, then text": ["## T ##\nbody", "<h2>T</h2><p>body</p>"],
  "C# keeps its mark in a heading": ["## C#", "<h2>C#</h2>"],
  "seven marks or no space is text": ["####### x\n#tag", "<p>####### x<br>#tag</p>"],
  "rules": ["a\n\n---\n\n***\n\n- - -\n___", "<p>a</p><hr><hr><hr><hr>"],
  "bold, italic, struck": ["**a** __b__ *c* _d_ ~~e~~", "<p><b>a</b> <b>b</b> <i>c</i> <i>d</i> <del>e</del></p>"],
  "bold italic": ["***a*** and **b *c***", "<p><b><i>a</i></b> and <b>b <i>c</i></b></p>".replace("<b><i>a</i></b>", "<i><b>a</b></i>")],
  "bold over italic over bold": ["**a *b* c**", "<p><b>a <i>b</i> c</b></p>"],
  "products stay text": ["2 * 3 * 4, 5*6*7, 2**8 and 3**9", "<p>2 * 3 * 4, 5*6*7, 2**8 and 3**9</p>"],
  "snake case stays text": ["a_b_c and _x_y", "<p>a_b_c and _x_y</p>"],
  "bold touching text and quotes": ["re**mark**able **\"q\"**x", "<p>re<b>mark</b>able <b>&quot;q&quot;</b>x</p>"],
  "lone marks stay": ["** a ** * b ~~ c", "<p>** a ** * b ~~ c</p>"],
  "crossed marks still nest": ["**a _b** c_", "<p><b>a _b</b> c_</p>"],
  "escaped marks": ["\\*a\\* \\_b\\_ 1\\. \\`c\\`", "<p>*a* _b_ 1. `c`</p>"],
  "Windows path keeps its backslashes": ["C:\\Users\\me", "<p>C:\\Users\\me</p>"],
  "code span": ["`a **b** _c_ <d>`", "<p><code>a **b** _c_ &lt;d&gt;</code></p>"],
  "code span wins over links": ["`https://a.b` `[x](https://a.b)`", "<p><code>https://a.b</code> <code>[x](https://a.b)</code></p>"],
  "double ticks": ["``a ` b`` and `` ` ``", "<p><code>a ` b</code> and <code>`</code></p>"],
  "bold around code": ["**use `a*b` now**", "<p><b>use <code>a*b</code> now</b></p>"],
  "unclosed tick": ["it`s **b**", "<p>it`s <b>b</b></p>"],
  "three ticks inline": ["Use " + F + "foo" + F + " now", "<p>Use <code>foo</code> now</p>"],
  "fence": [F + "sh\nls -l\n" + F, "[sh:ls -l]"],
  "fence between paragraphs": ["a\n" + F + "\nx\n" + F + "\nb", "<p>a</p>[code:x]<p>b</p>"],
  "fence info line": [F + "ts title=\"a.ts\"\nx\n" + F, "[ts:x]"],
  "tilde fence": ["~~~js\nlet a = **1**;\n~~~", "[js:let a = **1**;]"],
  "four ticks hold three": ["````md\n" + F + "js\nx\n" + F + "\n````", "[md:" + F + "js\nx\n" + F + "]"],
  "fence keeps blank lines and indent": [F + "\na\n\n    b\n\tc\n" + F, "[code:a\n\n    b\n\tc]"],
  "fence being written": ["text\n" + F + "js\nlet a = **1**\n# x", "<p>text</p>[js:let a = **1**\n# x]"],
  "half a closing fence is held back": [F + "sh\nls\n``", "[sh:ls]"],
  "fence in a list": ["1. one\n   " + F + "sh\n   a\n     b\n   " + F + "\n2. two", "<ol><li>one[sh:a\n  b]</li><li>two</li></ol>"],
  "badly indented fence in a list": ["1. one\n  " + F + "sh\nx\n\n    y\n  " + F + "\n2. two", "<ol><li>one[sh:x\n\n  y]</li><li>two</li></ol>"],
  "fence in a quote": ["> " + F + "sh\n> a\n> " + F, "<blockquote>[sh:a]</blockquote>"],
  "bullets": ["- a\n* b\n+ c", "<ul><li>a</li><li>b</li><li>c</li></ul>"],
  "three levels": ["- a\n  - b\n    - c\n- d", "<ul><li>a<ul><li>b<ul><li>c</li></ul></li></ul></li><li>d</li></ul>"],
  "three levels, four spaces each": ["- a\n    - b\n        - c\n- d", "<ul><li>a<ul><li>b<ul><li>c</li></ul></li></ul></li><li>d</li></ul>"],
  "bullets in numbers": ["1. a\n   - b\n2. c\n  - d", "<ol><li>a<ul><li>b</li></ul></li><li>c<ul><li>d</li></ul></li></ol>"],
  "start number": ["3. a\n4. b", '<ol start="3"><li>a</li><li>b</li></ol>'],
  "1) form": ["1) a\n2) b", "<ol><li>a</li><li>b</li></ol>"],
  "blank lines between items": ["1. a\n\n2. b\n\n3. c", "<ol><li>a</li><li>b</li><li>c</li></ol>"],
  "continuation lines": ["1. a\n   more\nlazy\n2. b", "<ol><li>a<br>more<br>lazy</li><li>b</li></ol>"],
  "second paragraph in an item": ["- a\n\n  b\n- c", "<ul><li><p>a</p><p>b</p></li><li>c</li></ul>"],
  "text after a list": ["- a\n\nb", "<ul><li>a</li></ul><p>b</p>"],
  "list right after text": ["Do:\n- a\n- b", "<p>Do:</p><ul><li>a</li><li>b</li></ul>"],
  "numbers after bullets": ["- a\n1. b", "<ul><li>a</li></ul><ol><li>b</li></ol>"],
  "a year does not start a list": ["It began in\n2024. Then", "<p>It began in<br>2024. Then</p>"],
  "task list": ["- [ ] a\n- [x] b", '<ul><li><input type="checkbox" disabled aria-label="Not done"> a</li><li><input type="checkbox" disabled checked aria-label="Done"> b</li></ul>'],
  "quote": ["> a\n> b\n>\n> - c", "<blockquote><p>a<br>b</p><ul><li>c</li></ul></blockquote>"],
  "nested quote": ["> a\n>> b\n> > c\n\nd", "<blockquote>a<blockquote>b<br>c</blockquote></blockquote><p>d</p>"],
  "table": ["| a | b |\n|---|---|\n| 1 | **2** |", "<table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>1</td><td><b>2</b></td></tr></tbody></table>"],
  "two tables in a row": ["| a |\n|---|\n| 1 |\n\n| b |\n|---|\n| 2 |\nafter", "<table><thead><tr><th>a</th></tr></thead><tbody><tr><td>1</td></tr></tbody></table><table><thead><tr><th>b</th></tr></thead><tbody><tr><td>2</td></tr></tbody></table><p>after</p>"],
  "table without outer pipes": ["a | b\n---|---\n1 | 2", "<table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>"],
  "pipes in cells": ["| a | b |\n|---|---|\n| x \\| y | `p|q` |\n| `a\\|b` |", "<table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>x | y</td><td><code>p|q</code></td></tr><tr><td><code>a|b</code></td><td></td></tr></tbody></table>"],
  "table after a list": ["- a\n| x | y |\n|---|---|\n| 1 | 2 |", "<ul><li>a</li></ul><table><thead><tr><th>x</th><th>y</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>"],
  "Windows line ends": ["# T\r\n\r\n- a\r\n- b\r\n\r\n| a |\r\n|---|\r\n| 1 |\r\n", "<h2>T</h2><ul><li>a</li><li>b</li></ul><table><thead><tr><th>a</th></tr></thead><tbody><tr><td>1</td></tr></tbody></table>"],
  "link": ["[a **b**](https://x.y/z?a=1&b=2)", '<p><a href="https://x.y/z?a=1&amp;b=2">a <b>b</b></a></p>'],
  "link with brackets": ["[w](https://en.org/Foo_(bar)) end", '<p><a href="https://en.org/Foo_(bar)">w</a> end</p>'],
  "link with a title": ["[t](https://a.b \"it's\") [m](mailto:a@b.co) [u](<https://a.b/c>)", '<p><a href="https://a.b" title="it&#039;s">t</a> <a href="mailto:a@b.co">m</a> <a href="https://a.b/c">u</a></p>'],
  "address as its own text": ["[https://a.b](https://a.b)", '<p><a href="https://a.b">https://a.b</a></p>'],
  "bare address": ["see https://x.com/a_b_c?q=1&r=2. (https://y.z/w), \"https://q.r\"!", '<p>see <a href="https://x.com/a_b_c?q=1&amp;r=2">https://x.com/a_b_c?q=1&amp;r=2</a>. (<a href="https://y.z/w">https://y.z/w</a>), &quot;<a href="https://q.r">https://q.r</a>&quot;!</p>'],
  "bare address with brackets, in bold and in <>": ["https://en.org/Foo_(bar) **https://a.b** <https://c.d>", '<p><a href="https://en.org/Foo_(bar)">https://en.org/Foo_(bar)</a> <b><a href="https://a.b">https://a.b</a></b> <a href="https://c.d">https://c.d</a></p>'],
  "picture becomes a link": ["![cat](https://a.b/c.png)", '<p><a href="https://a.b/c.png">cat</a></p>'],
  "relative link stays text": ["[r](/x) [n] (y)", "<p>[r](/x) [n] (y)</p>"]
};
for (const [name, [input, want]] of Object.entries(CASES)) test("markdown: " + name, () => {
  const h = md(input);
  assert.equal(plain(h), want);
  assertSafe(h, input);
});

test("markdown: aligned columns", () => {
  const h = md("| a | b | c | d |\n|:--|:-:|--:|---|\n| 1 | 2 | 3 | 4 |");
  assert.deepEqual([...h.matchAll(/<td( style="text-align:(\w+)")?>/g)].map((m) => m[2] || ""), ["left", "center", "right", ""]);
  assertSafe(h);
});

test("markdown: code is kept byte for byte", () => {
  for (const code of ["x.replace(/a/, '$&') + \"$\" + `$`", "echo $'hi' && kill $$; X=$<b", "&lt;b&gt; &amp; \0CODE0 $1 $` @@X@@".replace("\0", ""), "a\n\n\n  b  \n\t<script>\\n\"'", "\\*\\_ [x](https://a.b) | --- |\n# h\n- i\n> q"]) {
    assert.deepEqual(codes(md("BEFORE\n\n" + F + "js\n" + code + "\n" + F + "\n\nAFTER")), [code]);
    assert.deepEqual(codes(md("- i\n  " + F + "js\n" + code.split("\n").map((l) => "  " + l).join("\n") + "\n  " + F)), [code]);
  }
});

test("markdown: Run and Copy point at their own block; an unfinished block has no Run", () => {
  const h = md(F + "js\n1 < 2\n" + F + "\n" + F + "py\n1\n" + F);
  const pre = [...h.matchAll(/data-code="(cb\d+)"/g)].map((m) => m[1]);
  assert.equal(new Set(pre).size, 2);
  assert.deepEqual([...h.matchAll(/data-copy-code="(cb\d+)"/g)].map((m) => m[1]), pre);
  assert.deepEqual([...h.matchAll(/data-code-id="(cb\d+)"/g)].map((m) => m[1]), pre);
  assert.ok(h.includes(`data-run-code="${codeHash("js\n1 &lt; 2")}"`));
  assert.ok(!md(F + "js\n1").includes("data-run-code"));
});

test("markdown: math survives next to code and addresses", () => {
  assert.equal(plain(rich("$x_1$ and `$y_1$`")), '<p><code class="math-raw">$x_1$</code> and <code>$y_1$</code></p>');
  assert.equal(plain(rich("[a](https://x.y/?q=$a_b$) https://x.y/$c_d$")), '<p><a href="https://x.y/?q=$a_b$">a</a> <a href="https://x.y/$c_d$">https://x.y/$c_d$</a></p>');
});

const HOSTILE = [
  "<script>alert(1)</script>", "<img src=x onerror=alert(1)>", "<svg/onload=alert(1)>", "<iframe srcdoc='<script>1</script>'>",
  "[x](javascript:alert(1))", "[x](JaVaScRiPt:alert(1))", "[x](java\tscript:alert(1))", "[x](&#106;avascript:alert(1))", "[x](javascript&colon;alert(1))",
  "[x](data:text/html;base64,PHNjcmlwdD4=)", "[x](vbscript:x)", "[x](file:///etc/passwd)", "[x](//evil.example)", "<javascript:alert(1)>", "<a href=\"javascript:1\">x</a>",
  "[x](https://a.b\" onmouseover=\"alert(1))", "[x](https://a.b' onmouseover='alert(1))", "[x](https://a.b \"t\" onclick=\"alert(1)\")", "[x](https://a.b \"\" onclick=\"y\")",
  "[x](https://a.b \"t&quot; onclick=&quot;alert(1)\")", "https://a.b/\"onmouseover=\"alert(1)", "https://a.b/<img src=x onerror=alert(1)>", "[<img src=x onerror=alert(1)>](https://a.b)", "![x\" onerror=\"alert(1)](https://a.b/x.png)", "![x](https://a.b/x.png\"onerror=\"alert(1))",
  F + "js\" onclick=\"alert(1)\nx\n" + F, F + "js\"><img src=x onerror=alert(1)>\nx\n" + F, F + "\n</code></pre><script>alert(1)</script>\n" + F, F + "html\n<script>alert(1)</script>", "`</code><script>alert(1)</script>`",
  "| <img src=x onerror=alert(1)> |\n|---|\n| <script>1</script> |", "| a |\n|:--\" onclick=\"x|\n| b |", "> <script>alert(1)</script>", "- [x] <img src=x onerror=1>", "1000\" onclick=\"x. a", "# <script>1</script>",
  "&lt;script&gt;alert(1)&lt;/script&gt;", "&#60;script&#62;", "\0" + "0\0 `<b>` \0" + "1\0", "`a` \0" + "0\0", "[a](https://x.y/@@MATH0@@) [b](https://x.y \"@@ARTIFACT0@@\") https://x.y/@@MATH1@@",
  "[a [b](https://x.y) c](https://z.w)", "[`a](https://x.y)`", "**[a** b](https://x.y)", "*a **b* c** _d ~~e_ f~~", "[[[[](https://a.b)](https://c.d)", "\\<script>\\[x](javascript:1)", "[x](https://a.b\\) onclick=1)", "<https://a.b\" onclick=\"x>", "<https://a.b onclick=x>"
];
for (const input of HOSTILE) test("markdown, hostile: " + JSON.stringify(input).slice(0, 70), () => {
  const h = md(input);
  assertSafe(h, input);
  assert.doesNotMatch(h, /href="(?!https?:\/\/|mailto:)/i);
  const wrapped = "> - **" + input.replace(/\n/g, "\n>   ") + "**";
  assertSafe(md(wrapped), wrapped);
});

test("markdown, hostile: 30,000 random mixes stay inside the allowed tags", () => {
  const bits = ["*", "**", "***", "_", "__", "~~", "`", "``", F, "~~~", "[", "](", "](https://a.b", ")", "!", "(", "<", ">", "\"", "'", "&", "&quot;", "&#x3c;", "\\", "|", "\n", "\n\n", "\n|---|:-:|\n", "- ", "1. ", "3) ", "> ", "# ", "    ", "  ", "\t", " ", "a", "9", "https://x.y/z", "mailto:a@b", "javascript:1", " \"t\"", "onclick=", "<img src=x onerror=1>", "@@MATH0@@", "\0", "0", "[x] ", "é", "\u2028", "---"];
  let seed = 7; const rnd = (n) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
  for (let k = 0; k < 30000; k++) { let s = ""; for (let n = 1 + rnd(24); n--;) s += bits[rnd(bits.length)]; assertSafe(md(s), s); }
});

test("markdown: every prefix of a reply renders safely, and an open code block stays open", () => {
  const s = "# T\n\nSome **bold** and `code`.\n\n| a | b |\n|---|--:|\n| 1 | `x|y` |\n\n1. one\n   " + F + "js\n   let a = \"$&\";\n   " + F + "\n2. [two](https://a.b/c_(d) \"t\")\n\n> q\n\n" + F + "py\nprint(1)\n" + F + "\nend";
  let open = 0;
  for (let k = 0; k <= s.length; k++) { const h = md(s.slice(0, k)); assertSafe(h, s.slice(0, k)); const n = h.split('class="codebox"').length - 1; assert.ok(n >= open, "a code block vanished at " + k); open = n; }
  assert.equal(open, 2);
});

test("markdown: 100 KB takes under 60 ms, and awkward input does not blow up", () => {
  const part = "## Part\n\nSome **bold** text with `code`, a [link](https://a.b/c_(d)) and https://x.y/z?a=1.\n\n| a | b |\n|---|--:|\n| 1 | `x|y` |\n\n1. one\n   - two\n     more\n\n> quote\n\n" + F + "js\nconst a = 1; // *x*\n" + F + "\n\n";
  const text = part.repeat(Math.ceil(102400 / part.length));
  const time = (t) => Math.min(...[1, 2, 3, 4, 5].map(() => { const a = performance.now(); md(t); return performance.now() - a; }));
  const ms = time(text); console.log("# 100 KB of mixed Markdown: " + ms.toFixed(1) + " ms");
  assert.ok(ms < 60, ms + " ms");
  const N = 100000;
  for (const bad of ["*a ", "**a", "_a *b ", "`", "` `` ``` ", "[", "[a](", "[](http://a", "[](https://a(", "![a](https://a \"", "<https://a", "<", "https://", "https://a@@MATH0@@", "\\", "|", "a|b\n-|-\n", "> ", ">", "- ", "- a\n  ", " ", "\t", "#", "# #", "~~~\n", "1. ", "\u2028 ", "(", "* a **b _c_ ", "- - a\n", "[x](https://a.b \"t\" "]) {
    const t = performance.now(); md(bad.repeat(Math.ceil(N / bad.length))); md("- " + bad.repeat(Math.ceil(N / bad.length)) + "x");
    const d = performance.now() - t; assert.ok(d < 1500, JSON.stringify(bad) + " took " + Math.round(d) + " ms");
  }
});
