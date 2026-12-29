/*
 * Comparing versions, the .zip writer and the page builder for projects of
 * several files: all three are plain functions, so they are cut out of the app
 * and tested here without a browser. The zip is read back by python3.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const html = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../app/renderer/swarm-os.html"), "utf8");
const cut = (from, to) => { const a = html.indexOf(from), b = html.indexOf(to, a); assert.ok(a > 0 && b > a, "not found in the app: " + from); return html.slice(a, b); };
const { diffLines, diffWords, zipStore, zipName, projectDoc } = new Function([
  cut("const esc = v =>", "\n"), cut("const extOf = n =>", "\n"), cut("function bytesToB64(", "\n"), cut("const utf8ToB64 =", "\n"),
  cut("/* ---- comparing two versions", "/* ---- end of the diff"), cut("/* ---- a .zip without compression", "/* ---- end of the zip"), cut("/* ---- a page and the files it names", "/* ---- end of the page builder"),
  "return { diffLines, diffWords, zipStore, zipName, projectDoc }"].join("\n"))();

/* Reads both sides back out of a diff; anything lost, doubled or out of order shows here. */
function check(x, y) {
  const d = diffLines(x, y), l = [], r = [];
  for (const s of d.segs) {
    assert.equal(s.a, l.length); assert.equal(s.b, r.length);
    if (s.same) { assert.ok(s.n > 0); for (let i = 0; i < s.n; i++) assert.equal(d.a[s.a + i], d.b[s.b + i]); l.push(...d.a.slice(s.a, s.a + s.n)); r.push(...d.b.slice(s.b, s.b + s.n)); }
    else { assert.ok(s.an + s.bn > 0); l.push(...d.a.slice(s.a, s.a + s.an)); r.push(...d.b.slice(s.b, s.b + s.bn)); }
  }
  assert.deepEqual(l, x === "" ? [] : x.split(/\r?\n/)); assert.deepEqual(r, y === "" ? [] : y.split(/\r?\n/));
  return d;
}
const shape = (d) => d.segs.map((s) => s.same ? "=" + s.n : "-" + s.an + "+" + s.bn).join(" ");
const rnd = (seed) => () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;

test("diff: small edits, empty files and line endings", () => {
  assert.equal(shape(check("a\nb\nc", "a\nb\nc")), "=3");
  assert.equal(shape(check("a\nb\nc", "a\nX\nc")), "=1 -1+1 =1");
  assert.equal(shape(check("", "a\nb")), "-0+2");
  assert.equal(shape(check("a\nb", "")), "-2+0");
  assert.equal(shape(check("", "")), "");
  assert.equal(shape(check("a\r\nb", "a\nb")), "=2");
  assert.equal(shape(check("a\nb\nc\nd", "b\nc\nd\ne")), "-1+0 =3 -0+1");
  // Lines that all occur twice have no unique anchor, so this one is found by the second step.
  assert.equal(shape(check("x\ny\nx\ny\nz\nz", "x\nx\ny\nz\nz")), "=1 -1+0 =4");
  // A function added between two others keeps both, although their closing lines are the same.
  assert.equal(shape(check("f(){\n  1\n}\n\nh(){\n  3\n}", "f(){\n  1\n}\n\ng(){\n  2\n}\n\nh(){\n  3\n}")), "=4 -0+4 =3");
});

test("diff: any two files can be read back from it", () => {
  const r = rnd(7);
  for (let k = 0; k < 400; k++) {
    const n = 1 + (r() * 30 | 0), pool = 1 + (r() * 12 | 0), line = () => "l" + (r() * pool | 0), a = Array.from({ length: n }, line);
    const b = a.flatMap((x) => r() < .15 ? [] : r() < .2 ? [x, line()] : r() < .15 ? [line()] : [x]);
    check(a.join("\n"), b.join("\n"));
  }
});

test("diff: 5,000 lines in under 200 ms, and larger or hostile files stay bounded", () => {
  const r = rnd(3), src = Array.from({ length: 5000 }, (_, i) => i % 4 === 3 ? "}" : i % 9 === 0 ? "" : `  const v${i} = compute(${i}); // step`);
  const time = (a, b) => { diffLines("warm\nup", "warm"); const t = performance.now(); const d = diffLines(a.join("\n"), b.join("\n")); const ms = performance.now() - t; return [ms, d]; };
  const cases = {
    "edited here and there": src.map((x) => r() < .1 ? x + " // edited" : x),
    "rewritten": src.map((x, i) => i % 4 === 3 ? "}" : "other " + i),
    "shuffled": [...src].sort(() => r() - .5),
    "reversed": [...src].reverse(),
    "few different lines": Array.from({ length: 5000 }, () => "k" + (r() * 5 | 0)),
  };
  for (const [name, b] of Object.entries(cases)) {
    const a = name === "few different lines" ? Array.from({ length: 5000 }, () => "k" + (r() * 5 | 0)) : src, [ms] = time(a, b);
    console.log(`# 5,000 lines, ${name}: ${ms.toFixed(0)} ms`);
    assert.ok(ms < 200, name + " took " + ms + " ms"); check(a.join("\n"), b.join("\n"));
  }
  const big = Array.from({ length: 30000 }, (_, i) => "line " + i), [ms, d] = time(big, big.map((x, i) => i % 100 ? x : x + "!"));
  assert.equal(d.plain, true); assert.equal(d.segs.filter((s) => !s.same).length, 300); assert.ok(ms < 1000, "30,000 lines took " + ms + " ms");
  assert.equal(diffLines("a", "b").plain, false);
});

test("diff: words inside a changed line", () => {
  const w = diffWords("const speed = 10;", "const speed = 25;");
  assert.deepEqual(w, [[["const speed = ", false], ["10", true], [";", false]], [["const speed = ", false], ["25", true], [";", false]]]);
  assert.equal(diffWords("completely different", "nothing shared here at all"), null, "lines with nothing in common are not marked word by word");
  assert.equal(diffWords("x".repeat(9000), "y"), null);
  const [l, r] = diffWords("Zürich 日本 a😀b", "Zürich 日本 a😎b"); assert.equal(l.map((x) => x[0]).join(""), "Zürich 日本 a😀b"); assert.equal(r.map((x) => x[0]).join(""), "Zürich 日本 a😎b");
});

test("zip: python reads back every byte and every name", (t) => {
  if (spawnSync("python3", ["-V"]).status !== 0) return t.skip("no python3");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-zip-"));
  const files = [
    { name: "a.html", data: "<!doctype html>\n<p>hi</p>" }, { name: "empty.txt", data: "" }, { name: "artifacts/日本 ü.md", data: "# 日本\r\n😀" },
    { name: "bin", data: Uint8Array.from({ length: 70000 }, (_, i) => (i * 7) & 255) }, { name: "versions/a.v1.html", data: "old", at: "2026-02-03T04:05:06Z" }, { name: "bad-date", data: "x", at: "nonsense" }, { name: "old-date", data: "x", at: "1970-01-01" },
  ];
  try {
    fs.writeFileSync(path.join(dir, "t.zip"), zipStore(files));
    const py = spawnSync("python3", ["-I", "-c", "import zipfile,sys,json,base64\nz=zipfile.ZipFile(sys.argv[1])\nassert z.testzip() is None\nprint(json.dumps([[i.filename,base64.b64encode(z.read(i)).decode(),i.date_time[0]] for i in z.infolist()]))", path.join(dir, "t.zip")], { encoding: "utf8" });
    assert.equal(py.status, 0, py.stderr);
    const back = JSON.parse(py.stdout);
    assert.deepEqual(back.map((x) => x[0]), files.map((f) => f.name));
    files.forEach((f, i) => assert.ok(Buffer.from(back[i][1], "base64").equals(Buffer.from(f.data)), f.name));
    assert.equal(back[4][2], 2026); assert.equal(back[6][2], 1980);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("zip: file names are safe on every system and never repeat", () => {
  const n = (...names) => { const used = new Set(); return names.map((x) => zipName(x, used)); };
  assert.deepEqual(n("../../etc/passwd", "a\\b:c*?.txt", "..", "", "x\u0000\u202Egpj.exe", "name. . ", ".env"), [".-.-etc-passwd", "a-b-c--.txt", "file", "file (2)", "xgpj.exe", "name", ".env"]);
  assert.deepEqual(n("CON", "nul.txt", "com1.tar.gz", "aux .md", "console.md", "LPT9"), ["_CON", "_nul.txt", "_com1.tar.gz", "_aux .md", "console.md", "_LPT9"]);
  assert.deepEqual(n("a.html", "A.html", "a.html", "a (2).html"), ["a.html", "A (2).html", "a (3).html", "a (2) (2).html"]);
  const [long] = n("日".repeat(300) + ".html"); assert.ok(Buffer.byteLength(long) <= 200 && long.endsWith(".html"));
  for (const x of n("....//....//x", "a..b", "/", "\\\\srv\\share", " . ")) { assert.ok(x && !x.includes("..") && !/[\\/]/.test(x), x); }
});

test("project: a page gets the files it names, and only those", () => {
  const files = [{ name: "app.js", content: 'document.title = "</script>"' }, { name: "style.css", content: "body{background:url(bg.svg)}/* </style> */" }, { name: "bg.svg", content: "<svg/>" }, { name: "secret.txt", content: "SECRET" }, { name: "js-util.js", content: "1" }];
  const out = projectDoc('<!doctype html><head><link rel="stylesheet" media="screen" href="./style.css?v=2"></head><script defer src="app.js"></script><script src=/js/util.js></script><img alt=x src=\'bg.svg\'>', files);
  assert.deepEqual(out.used, ["style.css", "bg.svg", "app.js", "js-util.js"]);
  assert.ok(out.html.startsWith("<!doctype html><head><style media=\"screen\">body{background:url(\"data:image/svg+xml;base64,"));
  assert.ok(!/<\/style> \*\//.test(out.html), "a style file cannot close its own tag");
  assert.match(out.html, /<script defer src="data:text\/javascript;base64,[\w+/=]+"><\/script>/);
  assert.ok(!out.html.includes("blob:") && !out.html.includes(Buffer.from("SECRET").toString("base64")));
  // Addresses elsewhere, comments, text in scripts and missing files stay exactly as they were.
  for (const same of ['<script src="https://x.test/app.js"></script>', '<script src="//x.test/app.js"></script>', '<script src="data:,app.js"></script>', '<!-- <script src="app.js"></script> -->', '<script>const t = \'<script src="app.js">\'</script>', '<img data-src="app.js" src="none.png">', '<link rel="icon" href="none.ico">', "<p>app.js</p>", '<script src="app.js'])
    assert.deepEqual(projectDoc(same, files), { html: same, used: [] });
  assert.deepEqual(projectDoc('<script src="app.js"></script>', []), { html: '<script src="app.js"></script>', used: [] });
});

test("project: modules find each other through an import map, circles included", () => {
  const files = [{ name: "main.js", content: 'import {b} from "./b.js";\nimport "three";\nimport("./c.js");' }, { name: "b.js", content: "import * as m from './main.js';export const b = 1" }, { name: "c.js", content: "export{}" }, { name: "b.css", content: '@import "a.css" print;' }, { name: "a.css", content: '@import url(b.css);p{}' }];
  const own = '<script type="importmap">{"imports":{"three":"https://cdn.test/three.js","c":"./c.js"}}</script>';
  const map = (h) => { const m = [...h.matchAll(/<script type="importmap">([^]*?)<\/script>/g)]; assert.equal(m.length, 1); return JSON.parse(m[0][1]).imports; };
  const one = projectDoc('<head></head><script type="module" src="main.js"></script>', files), a = map(one.html);
  assert.deepEqual(Object.keys(a).sort(), ["swarm-file/b.js", "swarm-file/c.js", "swarm-file/main.js"]);
  assert.ok(one.html.indexOf("importmap") < one.html.indexOf('type="module"'));
  assert.match(Buffer.from(a["swarm-file/b.js"].split(",")[1], "base64").toString(), /from 'swarm-file\/main\.js'/);
  const two = map(projectDoc(own + '<script type="module">import {b} from "./b.js"</script>', files).html);
  assert.equal(two.three, "https://cdn.test/three.js"); assert.match(two.c, /^data:text\/javascript;base64,/); assert.ok(two["swarm-file/b.js"]);
  assert.deepEqual(projectDoc('<link rel=stylesheet href=b.css>', files).used, ["b.css", "a.css"]);
  // Files that import each other twice over double at each level; the page stops growing instead.
  const deep = Array.from({ length: 40 }, (_, i) => ({ name: `s${i}.css`, content: `@import "s${i + 1}.css" a;@import "s${i + 1}.css" b;` + "p{}".repeat(50) })), t = performance.now();
  assert.ok(projectDoc("<link rel=stylesheet href=s0.css>", deep).html.length < 6e7); assert.ok(performance.now() - t < 5000);
});
