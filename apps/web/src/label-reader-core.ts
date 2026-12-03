import {
  BinaryBitmap, ChecksumException, Code128Reader, DecodeHintType, FormatException,
  HybridBinarizer, NotFoundException, QRCodeReader, RGBLuminanceSource,
} from '@zxing/library';
import type { Reader } from '@zxing/library';
import { MAX_LABEL_FRAME_EDGE, type LabelFrame } from './label-reader-frame';

const photoHints = new Map([[DecodeHintType.TRY_HARDER, true]]);

function luminance(pixels: Uint8ClampedArray) {
  const gray = new Uint8ClampedArray(pixels.length / 4);
  for (let index = 0, offset = 0; index < gray.length; index++, offset += 4) {
    const level = (pixels[offset] + 2 * pixels[offset + 1] + pixels[offset + 2]) / 4;
    const alpha = pixels[offset + 3] / 255;
    gray[index] = level * alpha + 255 * (1 - alpha);
  }
  return gray;
}

function rotateGray(gray: Uint8ClampedArray, width: number, height: number) {
  const rotated = new Uint8ClampedArray(gray.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) rotated[(width - 1 - x) * height + y] = gray[y * width + x];
  }
  return rotated;
}

const bitmap = (gray: Uint8ClampedArray, width: number, height: number) =>
  new BinaryBitmap(new HybridBinarizer(new RGBLuminanceSource(gray, width, height)));

function readCode(reader: Reader, image: BinaryBitmap, photo: boolean) {
  try {
    const value = reader.decode(image, photo ? photoHints : undefined).getText();
    return value.trim() ? value : null;
  } catch (error) {
    if (error instanceof NotFoundException || error instanceof ChecksumException || error instanceof FormatException) return null;
    throw error;
  }
}

export function decodeLabelFrame({ width, height, pixels, photo }: LabelFrame): string | null {
  if (!Number.isSafeInteger(width) || width <= 0 || width > MAX_LABEL_FRAME_EDGE ||
      !Number.isSafeInteger(height) || height <= 0 || height > MAX_LABEL_FRAME_EDGE || pixels.length !== width * height * 4) return null;
  const gray = luminance(pixels);
  const image = bitmap(gray, width, height);
  const linear = new Code128Reader();
  return readCode(new QRCodeReader(), image, photo) ?? readCode(linear, image, photo) ??
    readCode(linear, bitmap(rotateGray(gray, width, height), height, width), photo);
}
