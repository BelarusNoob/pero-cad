export const MAX_LABEL_FRAME_EDGE = 1280;
export const MAX_LABEL_PHOTO_BYTES = 16 * 1024 * 1024;
const maxPhotoEdge = 8192;
const maxPhotoPixels = 32_000_000;

export type LabelFrame = {
  width: number;
  height: number;
  pixels: Uint8ClampedArray<ArrayBuffer>;
  photo: boolean;
};

export function fitLabelFrame(width: number, height: number, limit = MAX_LABEL_FRAME_EDGE) {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) return null;
  const scale = Math.min(1, limit / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

const jpeg = [0xff, 0xd8, 0xff];
const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const riff = [0x52, 0x49, 0x46, 0x46];
const webp = [0x57, 0x45, 0x42, 0x50];

export function labelPhotoType(header: Uint8Array): 'image/jpeg' | 'image/png' | 'image/webp' | undefined {
  if (jpeg.every((byte, index) => byte === header[index])) return 'image/jpeg';
  if (png.every((byte, index) => byte === header[index])) return 'image/png';
  if (riff.every((byte, index) => byte === header[index]) && webp.every((byte, index) => byte === header[index + 8])) return 'image/webp';
}

type Dimensions = { width: number; height: number };
type PhotoInspection = { status: 'ok'; type: NonNullable<ReturnType<typeof labelPhotoType>> } & Dimensions |
  { status: 'unsupported' | 'invalid' | 'too-large' };

function pngDimensions(view: DataView): Dimensions | undefined {
  if (view.byteLength < 33 || view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452) return;
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

const jpegFrames = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc9, 0xca, 0xcb]);

function jpegDimensions(bytes: Uint8Array, view: DataView): Dimensions | undefined {
  let offset = 2;
  let dimensions: Dimensions | undefined;
  for (let count = 0; offset < bytes.length && count < 1024; count++) {
    if (bytes[offset++] !== 0xff) return;
    while (bytes[offset] === 0xff) offset++;
    if (offset >= bytes.length) return;
    const marker = bytes[offset++];
    if (marker === 0x01) continue;
    if (marker < 0xc0 || (marker >= 0xd0 && marker <= 0xd9) || marker === 0xde || offset + 2 > bytes.length) return;
    const length = view.getUint16(offset);
    if (length < 2 || offset + length > bytes.length) return;
    if (marker === 0xda) return dimensions;
    if ((marker >= 0xc0 && marker <= 0xcf) && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (dimensions || !jpegFrames.has(marker) || length < 11) return;
      const components = bytes[offset + 7];
      if (components < 1 || components > 4 || length !== 8 + 3 * components) return;
      dimensions = { width: view.getUint16(offset + 5), height: view.getUint16(offset + 3) };
    }
    offset += length;
  }
  return offset === bytes.length ? dimensions : undefined;
}

const uint24le = (view: DataView, offset: number) => view.getUint16(offset, true) + view.getUint8(offset + 2) * 65536;

function webpImageDimensions(tag: string, view: DataView, start: number, length: number): Dimensions | undefined {
  if (tag === 'VP8L') {
    if (length < 5 || view.getUint8(start) !== 0x2f) return;
    const bits = view.getUint32(start + 1, true);
    if (bits >>> 29) return;
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (length < 10 || (view.getUint8(start) & 1) || uint24le(view, start + 3) !== 0x2a019d) return;
  return { width: view.getUint16(start + 6, true) & 0x3fff, height: view.getUint16(start + 8, true) & 0x3fff };
}

function webpDimensions(bytes: Uint8Array, view: DataView): Dimensions | undefined {
  if (view.getUint32(4, true) + 8 !== bytes.length) return;
  let canvas: Dimensions | undefined;
  let raster: Dimensions | undefined;
  let offset = 12;
  for (let count = 0; offset < bytes.length && count < 1024; count++) {
    const start = offset + 8;
    if (start > bytes.length) return;
    const tag = String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
    const length = view.getUint32(offset + 4, true);
    const next = start + length + length % 2;
    if (next > bytes.length || tag === 'ANIM' || tag === 'ANMF') return;
    if (tag === 'VP8X') {
      if (offset !== 12 || length !== 10 || (bytes[start] & 2)) return;
      canvas = { width: uint24le(view, start + 4) + 1, height: uint24le(view, start + 7) + 1 };
    } else if (tag === 'VP8 ' || tag === 'VP8L') {
      if (raster) return;
      raster = webpImageDimensions(tag, view, start, length);
      if (!raster) return;
    }
    offset = next;
  }
  if (offset !== bytes.length || !raster || (canvas && (canvas.width !== raster.width || canvas.height !== raster.height))) return;
  return raster;
}

export function inspectLabelPhoto(bytes: Uint8Array): PhotoInspection {
  const type = labelPhotoType(bytes);
  if (!type) return { status: 'unsupported' };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const size = type === 'image/png' ? pngDimensions(view) : type === 'image/jpeg' ? jpegDimensions(bytes, view) : webpDimensions(bytes, view);
  if (!size || !size.width || !size.height) return { status: 'invalid' };
  if (size.width > maxPhotoEdge || size.height > maxPhotoEdge || size.width * size.height > maxPhotoPixels) return { status: 'too-large' };
  return { status: 'ok', type, ...size };
}
