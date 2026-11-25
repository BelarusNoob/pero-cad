import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { deflateSync, inflateSync } from 'node:zlib';

export const sketchName = 'эскиз.png';
export const designPrompt = 'Спроектируй один шкаф по приложениям. На первом чертеже показано число распашных фасадов, на втором — образец их отделки. Последнее изображение — спецификация корпуса и внутреннего наполнения. Дополнительные образцы между ними показывают поверхность фасада крупным планом. Ширина 600, высота 720 и глубина 400 мм. Не добавляй выступающих ручек, перегородок, ящиков, цоколя или столешницы.';
export const editPrompt = 'Увеличь ширину этого же шкафа до 800 мм и добавь ещё одну общую полку. Высоту, глубину, число фасадов и материалы сохрани.';

export const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const width = 480;
const height = 360;
const front = { left: 134, right: 346, top: 54, bottom: 304 };
const rowToRead = 175;

function crc32(bytes) {
  let value = 0xffffffff;
  for (const byte of bytes) {
    value ^= byte;
    for (let bit = 0; bit < 8; bit++) value = value & 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1;
  }
  return (value ^ 0xffffffff) >>> 0;
}

function chunk(type, payload) {
  const tag = Buffer.from(type, 'ascii');
  const data = Buffer.concat([tag, payload]);
  const header = Buffer.alloc(4), checksum = Buffer.alloc(4);
  header.writeUInt32BE(payload.length);
  checksum.writeUInt32BE(crc32(data));
  return Buffer.concat([header, data, checksum]);
}

/** Exact front-view fixtures. Their PNGs contain no text or metadata about the count. */
export function wardrobeSketch(doors) {
  assert.ok(doors === 2 || doors === 3, 'A fixture must contain two or three leaves.');
  const stride = 3 * width + 1;
  const rows = Buffer.alloc(stride * height);
  const paint = (x0, y0, x1, y1, color) => {
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
      const i = y * stride + 1 + x * 3;
      rows[i] = color[0]; rows[i + 1] = color[1]; rows[i + 2] = color[2];
    }
  };
  paint(0, 0, width, height, [248, 245, 240]);
  paint(138, 305, 360, 316, [229, 227, 222]);
  paint(front.left, front.top, front.right, front.bottom, [64, 77, 68]);
  const usable = front.right - front.left - 8;
  for (let leaf = 0; leaf < doors; leaf++) {
    const left = front.left + 4 + Math.round(usable * leaf / doors);
    const right = front.left + 4 + Math.round(usable * (leaf + 1) / doors);
    paint(left + 1, front.top + 4, right - 1, front.bottom - 4, [232, 232, 232]);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([pngSignature, chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

function surfaceSample(index) {
  const w = 96, h = 64, stride = w * 3 + 1;
  const rows = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const highlight = Math.round(8 * Math.cos((x + index * 5 + y) / 13));
    const pixel = stride * y + 1 + x * 3;
    rows.set([81 + highlight, 87 + highlight, 86 + highlight], pixel);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(w, 0);
  header.writeUInt32BE(h, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([pngSignature, chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

export function wardrobeReferences(doors, count = 3) {
  assert.ok(Number.isSafeInteger(count) && count >= 3, 'The wardrobe fixture needs a drawing, a finish and a specification.');
  return [
    { name: sketchName, mimeType: 'image/png', buffer: wardrobeSketch(doors) },
    { name: 'Образец.jpg', mimeType: 'image/jpeg', buffer: readFileSync(new URL('./assets/finish.jpg', import.meta.url)) },
    ...Array.from({ length: count - 3 }, (_, index) => ({
      name: 'Фрагмент-' + (index + 1) + '.png', mimeType: 'image/png', buffer: surfaceSample(index),
    })),
    { name: 'Характеристики.png', mimeType: 'image/png', buffer: readFileSync(new URL('./assets/specification.png', import.meta.url)) },
  ];
}

export function decodePng(bytes) {
  assert.ok(bytes.subarray(0, 8).equals(pngSignature), 'Invalid PNG signature.');
  let at = 8, header, complete = false;
  const payloads = [];
  for (; at + 12 <= bytes.length;) {
    const size = bytes.readUInt32BE(at), tag = bytes.toString('ascii', at + 4, at + 8), end = at + 8 + size;
    assert.ok(end + 4 <= bytes.length, 'Truncated PNG chunk.');
    if (tag === 'IHDR') {
      assert.ok(!header && at === 8 && size === 13, 'Invalid PNG header.');
      header = bytes.subarray(at + 8, end);
    }
    if (tag === 'IDAT') payloads.push(bytes.subarray(at + 8, end));
    at = end + 4;
    if (tag === 'IEND') { complete = true; break; }
  }
  assert.ok(header && payloads.length && complete && at === bytes.length, 'Incomplete PNG.');
  const w = header.readUInt32BE(0), h = header.readUInt32BE(4);
  const channels = header[9] === 2 ? 3 : header[9] === 6 ? 4 : 0;
  assert.ok(w > 0 && h > 0 && w * h <= 16_000_000 && channels && header[8] === 8 &&
    header[10] === 0 && header[11] === 0 && header[12] === 0, 'Unsupported PNG raster.');
  const stride = w * channels;
  const compressed = inflateSync(Buffer.concat(payloads), { maxOutputLength: (stride + 1) * h });
  assert.equal(compressed.length, (stride + 1) * h, 'Incorrect PNG raster length.');
  const pixels = Buffer.alloc(stride * h);
  const paeth = (left, up, corner) => {
    const p = left + up - corner;
    const da = Math.abs(p - left), db = Math.abs(p - up), dc = Math.abs(p - corner);
    return da <= db && da <= dc ? left : db <= dc ? up : corner;
  };
  for (let y = 0; y < h; y++) {
    const filter = compressed[y * (stride + 1)];
    assert.ok(filter <= 4, 'Invalid PNG row filter.');
    for (let x = 0; x < stride; x++) {
      const dst = y * stride + x;
      const a = x >= channels ? pixels[dst - channels] : 0;
      const b = y ? pixels[dst - stride] : 0;
      const c = y && x >= channels ? pixels[dst - stride - channels] : 0;
      const offset = filter === 0 ? 0 : filter === 1 ? a : filter === 2 ? b : filter === 3 ? (a + b) >>> 1 : paeth(a, b, c);
      pixels[dst] = (compressed[y * (stride + 1) + 1 + x] + offset) & 255;
    }
  }
  return { width: w, height: h, channels, pixels };
}

export function countFixtureDoors(bytes) {
  const image = decodePng(bytes);
  assert.equal(image.width, width);
  assert.equal(image.height, height);
  let leaves = 0, open = false;
  for (let x = front.left; x < front.right; x++) {
    const offset = (rowToRead * width + x) * image.channels;
    const inside = image.pixels[offset] > 120 && image.pixels[offset + 1] > 140;
    if (inside && !open) leaves++;
    open = inside;
  }
  assert.ok(leaves === 2 || leaves === 3, 'A recognized fixture must show two or three leaves.');
  return leaves;
}

export function wardrobeSketchGeometry(bytes) {
  return { bbox: [front.left, front.top, front.right, front.bottom],
    faces: [front.left + 4, front.top + 4, front.right - 4, front.bottom - 4], count: countFixtureDoors(bytes) };
}
