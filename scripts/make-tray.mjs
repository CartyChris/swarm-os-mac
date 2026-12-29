#!/usr/bin/env node
/*
 * Draws the menu bar images with plain Node: black shapes on a clear ground, so
 * macOS can tint them for a light or dark menu bar ("Template" in the name is
 * what tells it to). 16 px and 32 px (@2x), one per state.
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const out = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "app", "main", "tray");
// The app icon's hexagon on a 16-unit grid: outline when idle, filled at work, a gap and a dot when it needs you.
const hex = Array.from({ length: 6 }, (_, i) => [8 + 6.4 * Math.sin(i * Math.PI / 3), 8 - 6.4 * Math.cos(i * Math.PI / 3)]);
const near = (x, y, [ax, ay], [bx, by]) => { const dx = bx - ax, dy = by - ay, t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy))); return Math.hypot(x - ax - t * dx, y - ay - t * dy); };
const sides = hex.map((p, i) => [p, hex[(i + 1) % 6]]);
const edge = (x, y) => sides.some(([a, b]) => near(x, y, a, b) < 0.75);
const inside = (x, y) => sides.every(([a, b]) => (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]) >= 0);
const dot = (x, y, cx, cy, r) => Math.hypot(x - cx, y - cy) < r;
const shapes = {
  idle: (x, y) => edge(x, y) || dot(x, y, 8, 8, 1.9),
  working: (x, y) => edge(x, y) || (inside(x, y) && !dot(x, y, 8, 8, 2.1)),
  needsYou: (x, y) => dot(x, y, 12.6, 3.4, 2.6) || (!dot(x, y, 12.6, 3.4, 3.9) && shapes.idle(x, y))
};

const crc = (b) => { let c = ~0; for (const x of b) { c ^= x; for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1; } return ~c >>> 0; };
const chunk = (type, data) => { const d = Buffer.concat([Buffer.from(type), data]), n = Buffer.alloc(4), c = Buffer.alloc(4); n.writeUInt32BE(data.length); c.writeUInt32BE(crc(d)); return Buffer.concat([n, d, c]); };
function png(size, on) {
  const rows = [], S = 8;                                        // 8x8 samples a pixel for soft edges
  for (let y = 0; y < size; y++) {
    const row = Buffer.alloc(1 + size * 4);                      // filter 0, then black RGBA with the shape in alpha
    for (let x = 0; x < size; x++) {
      let n = 0; for (let i = 0; i < S * S; i++) n += on((x + (i % S + .5) / S) * 16 / size, (y + ((i / S | 0) + .5) / S) * 16 / size);
      row[4 + x * 4] = Math.round(n / S / S * 255);
    }
    rows.push(row);
  }
  const head = Buffer.alloc(13); head.writeUInt32BE(size, 0); head.writeUInt32BE(size, 4); head.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", head), chunk("IDAT", zlib.deflateSync(Buffer.concat(rows), { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}
fs.mkdirSync(out, { recursive: true });
for (const [name, on] of Object.entries(shapes)) for (const [size, tail] of [[16, ""], [32, "@2x"]]) fs.writeFileSync(path.join(out, name + "Template" + tail + ".png"), png(size, on));
console.log("wrote " + path.relative(process.cwd(), out));
