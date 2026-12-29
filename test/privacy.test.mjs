/* What the page may send its pairing token to, read from the source: one helper, and it refuses redirects. */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const html = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "app", "renderer", "swarm-os.html"), "utf8");
// The bridge files are embedded in a script block of their own; only the page's own code counts here.
const lines = html.split("\n").filter((l) => /bridgeHeaders\(|bridgeSend\(|X-Swarm-Token|settings\.bridgeToken\b.*fetch\(/.test(l));

test("every call that carries the pairing token refuses redirects", () => {
  const uses = lines.filter((l) => /bridgeHeaders\(/.test(l) && !/^function bridgeHeaders\(/.test(l));
  assert.deepEqual(uses.map((l) => l.split("(")[0]), ["function bridgeSend"], "bridgeHeaders() is used outside bridgeSend:\n" + uses.join("\n"));
  assert.match(uses[0], /return fetch\([^\n]*\{ headers: bridgeHeaders\(\), \.\.\.init, redirect: "error" \}\) \}$/, "nothing can switch redirects back on");
  assert.ok(lines.filter((l) => /bridgeSend\(/.test(l)).length >= 12, "the bridge calls go through it");
  assert.equal((html.match(/h\["X-Swarm-Token"\] =/g) || []).length, 1, "the token is attached in one place");
});

test("a provider call made straight from the page goes through directFetch", () => {
  const body = html.slice(html.indexOf("async function routedFetch("), html.indexOf("/* =============================================================== ADAPTERS"));
  assert.ok(body.length > 200 && body.length < 4000);
  assert.equal((body.match(/directFetch\(url, init\)/g) || []).length, 2);
  assert.doesNotMatch(body, /[^\w]fetch\(/);
});
