import { CanvasTexture, SRGBColorSpace } from 'three';

export interface ProjectiveAtlasPage {
  readonly width: number;
  readonly height: number;
  finish(): CanvasTexture;
}

type Slot = { page: ProjectiveAtlasPage; x: number; y: number };
type Shelf = { y: number; height: number; nextX: number };

const emptyPixels = new Uint8ClampedArray(0);
const unavailable = () => new Error('Не удалось подготовить проективный атлас для Quick Look.');

class AtlasPage implements ProjectiveAtlasPage {
  private readonly shelves: Shelf[] = [];
  private pixels = emptyPixels;
  private capacityWidth = 0;
  private capacityHeight = 0;
  private usedWidth = 0;
  private usedHeight = 0;
  private texture: CanvasTexture | undefined;

  constructor(private readonly maxSide: number, private readonly reservePixels: (delta: number) => void) {}

  get width() { return this.usedWidth; }
  get height() { return this.usedHeight; }

  write(width: number, height: number, bottomUpPixels: Uint8Array): Slot | undefined {
    if (this.texture) return undefined;
    let shelf: Shelf | undefined;
    for (let index = this.shelves.length - 1; index >= 0; index--) {
      const current = this.shelves[index];
      if (current.height >= height && current.nextX + width <= this.maxSide) {
        shelf = current;
        break;
      }
    }
    const x = shelf?.nextX ?? 0;
    const y = shelf?.y ?? this.usedHeight;
    const nextWidth = Math.max(this.usedWidth, x + width);
    const nextHeight = Math.max(this.usedHeight, y + height);
    if (nextHeight > this.maxSide) return undefined;
    this.grow(nextWidth, nextHeight);

    // WebGL отдаёт строки снизу вверх, а атлас хранит их сверху вниз.
    const stride = width * 4;
    for (let row = 0; row < height; row++) {
      const start = (height - row - 1) * stride;
      this.pixels.set(bottomUpPixels.subarray(start, start + stride), ((y + row) * this.capacityWidth + x) * 4);
    }
    if (shelf) shelf.nextX += width;
    else this.shelves.push({ y, height, nextX: width });
    this.usedWidth = nextWidth;
    this.usedHeight = nextHeight;
    return { page: this, x, y };
  }

  private grow(width: number, height: number) {
    if (width <= this.capacityWidth && height <= this.capacityHeight) return;
    const expandedSide = (requested: number, current: number) =>
      Math.max(current, Math.min(this.maxSide, 2 ** Math.ceil(Math.log2(requested))));
    const newWidth = expandedSide(width, this.capacityWidth);
    const newHeight = expandedSide(height, this.capacityHeight);
    this.reservePixels(newWidth * newHeight - this.capacityWidth * this.capacityHeight);
    const expanded = new Uint8ClampedArray(newWidth * newHeight * 4);
    this.copyRows(expanded, newWidth);
    this.pixels = expanded;
    this.capacityWidth = newWidth;
    this.capacityHeight = newHeight;
  }

  private copyRows(target: Uint8ClampedArray, targetWidth: number) {
    const stride = this.usedWidth * 4;
    for (let row = 0; row < this.usedHeight; row++) {
      const start = row * this.capacityWidth * 4;
      target.set(this.pixels.subarray(start, start + stride), row * targetWidth * 4);
    }
  }

  finish(): CanvasTexture {
    if (this.texture) return this.texture;
    if (!this.pixels.length || typeof document === 'undefined') throw unavailable();
    const canvas = document.createElement('canvas');
    canvas.width = this.usedWidth;
    canvas.height = this.usedHeight;
    const context = canvas.getContext('2d');
    if (!context) throw unavailable();
    const image = new ImageData(this.pixels, this.capacityWidth, this.capacityHeight);
    context.putImageData(image, 0, 0, 0, 0, this.usedWidth, this.usedHeight);
    const texture = new CanvasTexture(canvas);
    texture.colorSpace = SRGBColorSpace;
    this.texture = texture;
    this.release();
    return texture;
  }

  release() {
    this.pixels = emptyPixels;
    this.capacityWidth = 0;
    this.capacityHeight = 0;
    this.shelves.length = 0;
  }
}

export function createProjectiveAtlas(maxSide: number, reservePixels: (delta: number) => void) {
  if (!Number.isSafeInteger(maxSide) || maxSide <= 0 || !Number.isSafeInteger(maxSide * maxSide * 4)) throw unavailable();
  const pages: AtlasPage[] = [];
  let released = false;
  return {
    write(width: number, height: number, bottomUpPixels: Uint8Array): Slot {
      if (released || !Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
          width <= 0 || height <= 0 || width > maxSide || height > maxSide ||
          bottomUpPixels.length !== width * height * 4) throw unavailable();
      for (let index = pages.length - 1; index >= 0; index--) {
        const slot = pages[index].write(width, height, bottomUpPixels);
        if (slot) return slot;
      }
      const page = new AtlasPage(maxSide, reservePixels);
      const slot = page.write(width, height, bottomUpPixels);
      if (!slot) throw unavailable();
      pages.push(page);
      return slot;
    },
    release() {
      released = true;
      for (const page of pages) page.release();
      pages.length = 0;
    },
  };
}
