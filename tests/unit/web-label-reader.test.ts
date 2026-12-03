import qrcode from 'qrcode-generator';
import { describe, expect, it } from 'vitest';
import { decodeLabelFrame } from '../../apps/web/src/label-reader-core';
import { fitLabelFrame, inspectLabelPhoto, labelPhotoType, type LabelFrame } from '../../apps/web/src/label-reader-frame';

const position = '01.02';

function renderFrame(width: number, height: number, isDark: (x: number, y: number) => boolean): LabelFrame {
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = (y * width + x) * 4;
      const level = isDark(x, y) ? 0 : 255;
      pixels.set([level, level, level, 255], offset);
    }
  }
  return { width, height, pixels, photo: true };
}

function qrFrame(value: string) {
  const encoder = qrcode(0, 'M');
  const original = qrcode.stringToBytes;
  try {
    qrcode.stringToBytes = text => Array.from(new TextEncoder().encode(text));
    encoder.addData(value, 'Byte');
  } finally {
    qrcode.stringToBytes = original;
  }
  encoder.make();
  const modules = encoder.getModuleCount();
  const size = (modules + 8) * 5;
  return renderFrame(size, size, (x, y) => {
    const column = Math.floor(x / 5) - 4;
    const row = Math.floor(y / 5) - 4;
    return row >= 0 && row < modules && column >= 0 && column < modules && encoder.isDark(row, column);
  });
}

function code128Frame(rotated = false) {
  // Start B, коды 16/17/14/16/18, контрольное число 41 и Stop для позиции 01.02.
  const symbols = ['211214', '123122', '123221', '122231', '123122', '223211', '231311', '2331112'];
  const widths = symbols.join('').split('').map(Number);
  const bars = widths.flatMap((width, index) => Array<boolean>(width * 4).fill(index % 2 === 0));
  const width = bars.length + 96;
  const height = 88;
  function isDark(x: number, y: number) { return y >= 12 && y < height - 12 && !!bars[x - 48]; }
  return rotated ? renderFrame(height, width, (x, y) => isDark(y, height - 1 - x)) : renderFrame(width, height, isDark);
}

function pngHeader(width: number, height: number) {
  const header = Buffer.alloc(33);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(header);
  header.writeUInt32BE(13, 8);
  header.write('IHDR', 12, 'ascii');
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  return header;
}

function jpegHeader(width: number, height: number, marker = 0xc0) {
  const frame = Buffer.from([0xff, marker, 0, 11, 8, 0, 0, 0, 0, 1, 1, 0x11, 0]);
  frame.writeUInt16BE(height, 5);
  frame.writeUInt16BE(width, 7);
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0, 4, 0xff, 0xc0, 0xff]), frame]);
}

function webpChunk(tag: string, payload: Buffer) {
  const chunk = Buffer.alloc(8 + payload.length + payload.length % 2);
  chunk.write(tag, 0, 'ascii');
  chunk.writeUInt32LE(payload.length, 4);
  payload.copy(chunk, 8);
  return chunk;
}

function webpContainer(...chunks: Buffer[]) {
  const header = Buffer.from('RIFF0000WEBP', 'ascii');
  header.writeUInt32LE(4 + chunks.reduce((size, chunk) => size + chunk.length, 0), 4);
  return Buffer.concat([header, ...chunks]);
}

function webpLossy(width: number, height: number) {
  const payload = Buffer.from([0, 0, 0, 0x9d, 0x01, 0x2a, 0, 0, 0, 0]);
  payload.writeUInt16LE(width, 6);
  payload.writeUInt16LE(height, 8);
  return webpChunk('VP8 ', payload);
}

function webpLossless(width: number, height: number) {
  const payload = Buffer.from([0x2f, 0, 0, 0, 0]);
  payload.writeUInt32LE((width - 1) + (height - 1) * (1 << 14), 1);
  return webpChunk('VP8L', payload);
}

function webpExtended(width: number, height: number, flags = 0) {
  const payload = Buffer.alloc(10);
  payload[0] = flags;
  payload.writeUIntLE(width - 1, 4, 3);
  payload.writeUIntLE(height - 1, 7, 3);
  return webpChunk('VP8X', payload);
}

describe('Считывание бирок из пикселей', () => {
  it('передаёт позицию с ведущим нулём из QR', () => {
    expect(decodeLabelFrame(qrFrame(position))).toBe(position);
  });

  it('сохраняет кириллицу в QR без изменения полного названия', () => {
    expect(decodeLabelFrame(qrFrame('Полка левая 01.02'))).toBe('Полка левая 01.02');
  });

  it('читает Code 128 прямо и после поворота фотографии на 90°', () => {
    expect(decodeLabelFrame(code128Frame())).toBe(position);
    expect(decodeLabelFrame(code128Frame(true))).toBe(position);
  });

  it('возвращает пустой ответ для кадра без кода и повреждённого буфера', () => {
    const blank = renderFrame(50, 50, () => false);
    expect(decodeLabelFrame(blank)).toBeNull();
    expect(decodeLabelFrame({ ...blank, width: 1281 })).toBeNull();
    expect(decodeLabelFrame({ ...blank, pixels: blank.pixels.subarray(0, 3) })).toBeNull();
  });

  it('ограничивает размер кадра, сохраняя пропорции', () => {
    expect(fitLabelFrame(4000, 3000)).toEqual({ width: 1280, height: 960 });
    expect(fitLabelFrame(1080, 1920, 960)).toEqual({ width: 540, height: 960 });
    expect(fitLabelFrame(20, 10)).toEqual({ width: 20, height: 10 });
    expect(fitLabelFrame(0, 1920)).toBeNull();
  });

  it('принимает только сигнатуры JPEG, PNG и WebP', () => {
    expect(labelPhotoType(Uint8Array.of(0xff, 0xd8, 0xff))).toBe('image/jpeg');
    expect(labelPhotoType(Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10))).toBe('image/png');
    expect(labelPhotoType(new TextEncoder().encode('RIFF0000WEBP'))).toBe('image/webp');
    expect(labelPhotoType(new TextEncoder().encode('<svg>'))).toBeUndefined();
  });
});

describe('Размер фото до открытия декодером браузера', () => {
  it('читает размеры PNG из первого полного IHDR и ограничивает площадь и сторону', () => {
    expect(inspectLabelPhoto(pngHeader(8000, 4000))).toEqual({ status: 'ok', type: 'image/png', width: 8000, height: 4000 });
    expect(inspectLabelPhoto(pngHeader(20000, 20000))).toEqual({ status: 'too-large' });
    expect(inspectLabelPhoto(pngHeader(8001, 4000))).toEqual({ status: 'too-large' });
    expect(inspectLabelPhoto(pngHeader(8193, 10))).toEqual({ status: 'too-large' });
    expect(inspectLabelPhoto(pngHeader(0, 600))).toEqual({ status: 'invalid' });
    expect(inspectLabelPhoto(pngHeader(640, 480).subarray(0, 24))).toEqual({ status: 'invalid' });
    const wrongChunk = pngHeader(640, 480);
    wrongChunk.write('IDAT', 12, 'ascii');
    expect(inspectLabelPhoto(wrongChunk)).toEqual({ status: 'invalid' });
  });

  it('читает SOF обычного и прогрессивного JPEG после APP1 и заполняющего байта', () => {
    expect(inspectLabelPhoto(jpegHeader(4032, 3024))).toEqual({ status: 'ok', type: 'image/jpeg', width: 4032, height: 3024 });
    expect(inspectLabelPhoto(jpegHeader(4000, 6000, 0xc2)))
      .toEqual({ status: 'ok', type: 'image/jpeg', width: 4000, height: 6000 });
    expect(inspectLabelPhoto(jpegHeader(12000, 2000))).toEqual({ status: 'too-large' });
    expect(inspectLabelPhoto(jpegHeader(1024, 768).subarray(0, 14))).toEqual({ status: 'invalid' });
    expect(inspectLabelPhoto(Buffer.concat([jpegHeader(1024, 768), Buffer.from([0xff, 0xda, 0, 8])]))).toEqual({ status: 'invalid' });
    const invalidLength = jpegHeader(1024, 768);
    invalidLength.writeUInt16BE(0xffff, 4);
    expect(inspectLabelPhoto(invalidLength)).toEqual({ status: 'invalid' });
  });

  it('читает VP8, VP8L и VP8X, проверяя размер RIFF и совпадение холста с растром', () => {
    expect(inspectLabelPhoto(webpContainer(webpLossy(640, 480)))).toEqual({ status: 'ok', type: 'image/webp', width: 640, height: 480 });
    expect(inspectLabelPhoto(webpContainer(webpLossless(3024, 4032))))
      .toEqual({ status: 'ok', type: 'image/webp', width: 3024, height: 4032 });
    expect(inspectLabelPhoto(webpContainer(webpExtended(640, 480), webpLossy(640, 480))))
      .toEqual({ status: 'ok', type: 'image/webp', width: 640, height: 480 });
    expect(inspectLabelPhoto(webpContainer(webpExtended(12000, 4000), webpLossy(12000, 4000)))).toEqual({ status: 'too-large' });
    expect(inspectLabelPhoto(webpContainer(webpExtended(640, 480), webpLossless(16000, 16000)))).toEqual({ status: 'invalid' });
    expect(inspectLabelPhoto(webpContainer(webpExtended(640, 480, 2)))).toEqual({ status: 'invalid' });
    expect(inspectLabelPhoto(webpContainer(webpLossless(640, 480)).subarray(0, -1))).toEqual({ status: 'invalid' });
  });
});
