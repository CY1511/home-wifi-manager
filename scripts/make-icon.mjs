// 生成 exe 图标：build/icon.ico（纯代码绘制，无第三方依赖）
// 图案与网页 favicon 一致：渐变圆角方块 + Wi-Fi 弧线 + 圆点
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'build');
const SIZES = [256, 64, 48, 32, 16];

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

// 归一化坐标 (x,y ∈ [0,1]) 处采样颜色；返回 [r,g,b,a] 0-255
function sample(x, y) {
  // 圆角矩形
  const rad = 0.22;
  const dx = Math.max(rad - x, 0, x - (1 - rad));
  const dy = Math.max(rad - y, 0, y - (1 - rad));
  if (dx * dx + dy * dy > rad * rad) return [0, 0, 0, 0];
  // 对角渐变 #4f5dff → #7c5cff(0.55) → #22b8cf
  const t = clamp01((x + y) / 2);
  const stops = [
    [0, [0x4f, 0x5d, 0xff]],
    [0.55, [0x7c, 0x5c, 0xff]],
    [1, [0x22, 0xb8, 0xcf]],
  ];
  let a = stops[0], b = stops[1];
  for (let i = 0; i < stops.length - 1; i++) {
    if (t >= stops[i][0] && t <= stops[i + 1][0]) { a = stops[i]; b = stops[i + 1]; break; }
  }
  const k = (t - a[0]) / (b[0] - a[0] || 1);
  let r = a[1][0] + (b[1][0] - a[1][0]) * k;
  let g = a[1][1] + (b[1][1] - a[1][1]) * k;
  let bl = a[1][2] + (b[1][2] - a[1][2]) * k;
  // 白色 Wi-Fi 弧线与圆点
  const cx = 0.5, cy = 0.78;
  const px = x - cx, py = cy - y; // 向上为正
  const d = Math.hypot(px, py);
  const ang = Math.abs(Math.atan2(px, py)); // 与竖直向上轴的夹角
  const arcs = [
    [0.385, 0.066],
    [0.255, 0.062],
    [0.128, 0.058],
  ];
  let white = false;
  if (ang <= 50 * Math.PI / 180) {
    for (const [rad0, th] of arcs) {
      if (Math.abs(d - rad0) <= th / 2) { white = true; break; }
    }
  }
  if (Math.hypot(x - 0.5, y - 0.775) <= 0.058) white = true;
  if (white) return [255, 255, 255, 255];
  return [Math.round(r), Math.round(g), Math.round(bl), 255];
}

function render(size) {
  const SS = 3; // 3x 超采样抗锯齿
  const buf = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const c = sample((x + (sx + 0.5) / SS) / size, (y + (sy + 0.5) / SS) / size);
          r += c[0] * c[3]; g += c[1] * c[3]; b += c[2] * c[3]; a += c[3];
        }
      }
      const n = SS * SS;
      const i = (y * size + x) * 4;
      const al = a / n;
      buf[i] = al ? Math.round(r / a) : 0;
      buf[i + 1] = al ? Math.round(g / a) : 0;
      buf[i + 2] = al ? Math.round(b / a) : 0;
      buf[i + 3] = Math.round(al);
    }
  }
  return buf;
}

// ---- 极简 PNG 编码（RGBA8） ----
const crcTable = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; }
  return t;
})();
function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function encodePng(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---- ICO 封装（各尺寸用 PNG 条目） ----
const images = SIZES.map((s) => encodePng(s, render(s)));
const header = Buffer.alloc(6 + 16 * SIZES.length);
header.writeUInt16LE(0, 0); header.writeUInt16LE(1, 2); header.writeUInt16LE(SIZES.length, 4);
let offset = header.length;
SIZES.forEach((s, i) => {
  const e = 6 + i * 16;
  header[e] = s >= 256 ? 0 : s;
  header[e + 1] = s >= 256 ? 0 : s;
  header[e + 2] = 0; header[e + 3] = 0;
  header.writeUInt16LE(1, e + 4);
  header.writeUInt16LE(32, e + 6);
  header.writeUInt32LE(images[i].length, e + 8);
  header.writeUInt32LE(offset, e + 12);
  offset += images[i].length;
});

fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'icon.ico'), Buffer.concat([header, ...images]));
fs.writeFileSync(path.join(outDir, 'icon-256.png'), images[0]); // 预览用
console.log('生成 build/icon.ico（' + SIZES.join('/') + '）');
