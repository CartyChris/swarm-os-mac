/*
 * Nothing may disappear by accident: every tool, action, setting, view, saved
 * store, bridge route and Mac channel in inventory.json has to be there still.
 * New ones are added with `node test/inventory.mjs --write`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { inventory, FILE } from "./inventory.mjs";

const want = JSON.parse(fs.readFileSync(FILE, "utf8")), have = inventory();
for (const kind of Object.keys(want)) test("every one of the " + want[kind].length + " " + kind + " is still there", () => {
  assert.ok(want[kind].length, "the list is not empty"); assert.deepEqual(want[kind].filter((x) => !have[kind].includes(x)), []);
  assert.deepEqual(have[kind].filter((x) => !want[kind].includes(x)), [], "new: add it with node test/inventory.mjs --write");
});
