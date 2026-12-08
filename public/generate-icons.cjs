// Deterministic PNG asset generation using Node's built-ins; no image dependencies.
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
function crc32(bytes) { let crc = 0xffffffff; for (const byte of bytes) { crc ^= byte; for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0); } return (crc ^ 0xffffffff) >>> 0; }
function chunk(type, data) { const name = Buffer.from(type), size = Buffer.alloc(4), crc = Buffer.alloc(4); size.writeUInt32BE(data.length); crc.writeUInt32BE(crc32(Buffer.concat([name, data]))); return Buffer.concat([size, name, data, crc]); }
function distance(px, py, ax, ay, bx, by) { const t = Math.max(0, Math.min(1, ((px - ax) * (bx - ax) + (py - ay) * (by - ay)) / ((bx - ax) ** 2 + (by - ay) ** 2))); return Math.hypot(px - ax - t * (bx - ax), py - ay - t * (by - ay)); }
for (const size of [192, 512]) {
  const rows = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const px = (x + .5) * 512 / size, py = (y + .5) * 512 / size;
    const d = Math.min(distance(px, py, 142, 172, 232, 256), distance(px, py, 232, 256, 142, 340), distance(px, py, 278, 340, 372, 340));
    const alpha = Math.max(0, Math.min(1, (18 - d) / (512 / size)));
    const index = y * (size * 4 + 1) + 1 + x * 4;
    rows[index] = Math.round(32 + (164 - 32) * alpha); rows[index + 1] = Math.round(60 + (243 - 60) * alpha); rows[index + 2] = Math.round(44 + (188 - 44) * alpha); rows[index + 3] = 255;
  }
  const header = Buffer.alloc(13); header.writeUInt32BE(size, 0); header.writeUInt32BE(size, 4); header[8] = 8; header[9] = 6;
  fs.writeFileSync(path.join(__dirname, `icon-${size}.png`), Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]));
}
