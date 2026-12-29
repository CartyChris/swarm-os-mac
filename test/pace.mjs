/*
 * Time limits that mean the same on any machine. pace(page) runs a fixed piece
 * of work in the page, the kind the app does (build markup, lay it out, sort,
 * search text), and says how many times slower than a normal laptop it was.
 * A limit is then written as "80 ms on a laptop": under(ms, 80, k, what).
 */
import assert from "node:assert/strict";
const LAPTOP = 28;   // ms, what the work below takes there
export async function pace(page) {
  const ms = await page.evaluate(() => {
    const box = document.createElement("div"); box.style.cssText = "position:absolute;left:0;top:0;width:600px;visibility:hidden"; document.body.append(box);
    const once = () => {
      const a = performance.now(), words = Array.from({ length: 6000 }, (_, i) => "word" + (i * 7919) % 6007).sort((x, y) => x.localeCompare(y)), text = words.join(" ");
      box.innerHTML = words.slice(0, 1200).map((w, i) => `<div class="row"><b>${w}</b> <span>${text.slice(i, i + 80).replace(/\d/g, "x")}</span></div>`).join("");
      void box.offsetHeight; return performance.now() - a;
    };
    const all = Array.from({ length: 7 }, once).sort((a, b) => a - b); box.remove(); return all[3];
  });
  return Math.min(12, Math.max(1, ms / LAPTOP));   // never stricter than on a laptop, and never without a limit
}
export function under(ms, limit, k, what) { assert.ok(ms < limit * k, `${what} took ${ms.toFixed(0)} ms, over ${limit} ms on a laptop (this machine is ${k.toFixed(1)} times slower)`); }
