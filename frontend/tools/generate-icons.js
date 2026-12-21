#!/usr/bin/env node
// Draws the CertDrill lettermark ("CD") and writes the app icons into frontend/public/.
// Plain Node: shapes are rasterised here with 4x4 supersampling and encoded as PNG with
// zlib, so the output is the same on every machine and needs no font or package.
//
//   node tools/generate-icons.js        (from frontend/)
//
// Writes:
//   logo192.png, logo512.png  purpose "any": the mark on a rounded tile
//   logo512-maskable.png      purpose "maskable": full-bleed tile, the mark inside the
//                             centre circle of 80% diameter that every mask keeps
//   favicon.ico               16-64px, the mark alone on a transparent background, so a
//                             browser tab shows it on light and dark tab strips and a
//                             notification badge (which uses only the alpha channel)
//                             still shows the letters
//
// Colours come from the site: the tile is the manifest's theme/background colour, the C
// is --color-accent and the D is the dark theme's --color-text (src/index.css).

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const TILE = [0x0f, 0x17, 0x2a];   // manifest.json theme_color / background_color
const ACCENT = [0xf9, 0x73, 0x16]; // --color-accent
const TEXT = [0xf1, 0xf5, 0xf9];   // --color-text (dark theme)

// ── Geometry ────────────────────────────────────────────────────────────────
// Each glyph is drawn in a box GW wide and GH high; the mark is two glyphs and a gap.
const GW = 78;
const GH = 100;
const GAP = 18;
const STROKE = 22;
const MARK_W = GW * 2 + GAP;

// Inside test for a rectangle with a separate radius per corner (tl, tr, br, bl).
function inRoundRect(x, y, x0, y0, x1, y1, [tl, tr, br, bl]) {
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  const corner = (cx, cy, r) => (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
  if (tl && x < x0 + tl && y < y0 + tl) return corner(x0 + tl, y0 + tl, tl);
  if (tr && x > x1 - tr && y < y0 + tr) return corner(x1 - tr, y0 + tr, tr);
  if (br && x > x1 - br && y > y1 - br) return corner(x1 - br, y1 - br, br);
  if (bl && x < x0 + bl && y > y1 - bl) return corner(x0 + bl, y1 - bl, bl);
  return true;
}

// A stroked outline: inside the outer shape and outside the same shape inset by STROKE.
function ring(x, y, radii) {
  const inner = radii.map((r) => Math.max(0, r - STROKE));
  return inRoundRect(x, y, 0, 0, GW, GH, radii)
    && !inRoundRect(x, y, STROKE, STROKE, GW - STROKE, GH - STROKE, inner);
}

// C: a rounded outline with the middle of its right side cut away (flat terminals).
const OPENING = 20;
function inC(x, y) {
  if (x > GW / 2 && Math.abs(y - GH / 2) < OPENING) return false;
  return ring(x, y, [34, 34, 34, 34]);
}

// D: square on the left, rounded on the right.
function inD(x, y) {
  return ring(x, y, [0, 38, 38, 0]);
}

// ── Raster ──────────────────────────────────────────────────────────────────
const SS = 4; // samples per axis per pixel

// layers: [{ inside(u, v) with u, v in 0..1 across the image, rgb }], painted in order.
function render(size, layers) {
  const px = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let pxl = 0; pxl < size; pxl++) {
      let r = 0, g = 0, b = 0, a = 0; // premultiplied
      for (const layer of layers) {
        let hits = 0;
        for (let sy = 0; sy < SS; sy++) {
          for (let sx = 0; sx < SS; sx++) {
            const u = (pxl + (sx + 0.5) / SS) / size;
            const v = (py + (sy + 0.5) / SS) / size;
            if (layer.inside(u, v)) hits++;
          }
        }
        const cov = hits / (SS * SS);
        if (!cov) continue;
        r = layer.rgb[0] * cov + r * (1 - cov);
        g = layer.rgb[1] * cov + g * (1 - cov);
        b = layer.rgb[2] * cov + b * (1 - cov);
        a = cov + a * (1 - cov);
      }
      const o = (py * size + pxl) * 4;
      px[o] = a ? Math.round(r / a) : 0;
      px[o + 1] = a ? Math.round(g / a) : 0;
      px[o + 2] = a ? Math.round(b / a) : 0;
      px[o + 3] = Math.round(a * 255);
    }
  }
  return px;
}

// The mark's two layers, scaled so the mark is `width` wide (as a fraction of the image)
// and centred.
function markLayers(width, cColour, dColour) {
  const scale = width / MARK_W;
  const height = GH * scale;
  const left = (1 - width) / 2;
  const top = (1 - height) / 2;
  const local = (u, v, dx) => [(u - left) / scale - dx, (v - top) / scale];
  return [
    { rgb: cColour, inside: (u, v) => inC(...local(u, v, 0)) },
    { rgb: dColour, inside: (u, v) => inD(...local(u, v, GW + GAP)) },
  ];
}

// ── Encoders ────────────────────────────────────────────────────────────────
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function png(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 6;  // RGBA
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0; // filter: none
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
// An .ico holding PNG images, which every current browser reads.
function ico(images) {
  const header = Buffer.alloc(6 + 16 * images.length);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  let offset = header.length;
  images.forEach(({ size, data }, i) => {
    const e = 6 + 16 * i;
    header[e] = size >= 256 ? 0 : size;
    header[e + 1] = size >= 256 ? 0 : size;
    header.writeUInt16LE(1, e + 4);   // colour planes
    header.writeUInt16LE(32, e + 6);  // bits per pixel
    header.writeUInt32LE(data.length, e + 8);
    header.writeUInt32LE(offset, e + 12);
    offset += data.length;
  });
  return Buffer.concat([header, ...images.map((i) => i.data)]);
}

// ── Icons ───────────────────────────────────────────────────────────────────
// "any": rounded tile, mark 64% of the width.
const roundedTile = { rgb: TILE, inside: (u, v) => inRoundRect(u, v, 0, 0, 1, 1, [0.22, 0.22, 0.22, 0.22]) };
const anyIcon = (size) => png(size, render(size, [roundedTile, ...markLayers(0.64, ACCENT, TEXT)]));

// "maskable": square tile to every edge. A mark 62% wide is 35.6% high, so its corners lie
// 36.1% of the width from the centre, inside the 40% radius every mask shape keeps.
const fullTile = { rgb: TILE, inside: () => true };
const MASKABLE_MARK_W = 0.62;
{
  const halfDiagonal = Math.hypot(MASKABLE_MARK_W / 2, (GH * MASKABLE_MARK_W / MARK_W) / 2);
  if (halfDiagonal > 0.4) throw new Error(`maskable mark reaches ${halfDiagonal} of the width from the centre; the safe zone is 0.4`);
}
const maskableIcon = (size) => png(size, render(size, [fullTile, ...markLayers(MASKABLE_MARK_W, ACCENT, TEXT)]));

// favicon: the mark alone, both letters in the accent, 92% of the width.
const faviconImage = (size) => ({ size, data: png(size, render(size, markLayers(0.92, ACCENT, ACCENT))) });

const out = path.join(__dirname, '..', 'public');
const files = {
  'logo192.png': anyIcon(192),
  'logo512.png': anyIcon(512),
  'logo512-maskable.png': maskableIcon(512),
  'favicon.ico': ico([16, 24, 32, 48, 64].map(faviconImage)),
};
for (const [name, data] of Object.entries(files)) {
  fs.writeFileSync(path.join(out, name), data);
  console.log(`wrote public/${name} (${data.length} bytes)`);
}
