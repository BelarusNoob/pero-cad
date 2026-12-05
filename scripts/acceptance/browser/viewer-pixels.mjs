import assert from 'node:assert/strict';

export function renderedTextContrast(locator) {
  return locator.evaluate(element => {
    const sample = document.createElement('canvas').getContext('2d');
    const layers = [];
    for (let ancestor = element; ancestor; ancestor = ancestor.parentElement)
      layers.unshift(getComputedStyle(ancestor).backgroundColor);
    function luminance() {
      const channels = [...sample.getImageData(0, 0, 1, 1).data].slice(0, 3).map(value => {
        const channel = value / 255;
        return channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4;
      });
      return .2126 * channels[0] + .7152 * channels[1] + .0722 * channels[2];
    }
    for (const color of layers) {
      sample.fillStyle = color;
      sample.fillRect(0, 0, 1, 1);
    }
    const background = luminance();
    sample.fillStyle = getComputedStyle(element).color;
    sample.fillRect(0, 0, 1, 1);
    const foreground = luminance();
    return (Math.max(foreground, background) + .05) / (Math.min(foreground, background) + .05);
  });
}

export async function pixelDifference(page, before, after) {
  const size = png => [png.readUInt32BE(16), png.readUInt32BE(20)];
  assert.deepEqual(size(before), size(after), 'Сравниваемые кадры имеют одинаковый размер');
  return page.evaluate(async ([first, second]) => {
    async function decode(data) {
      const bytes = Uint8Array.from(atob(data), character => character.charCodeAt(0));
      const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      const canvas = new OffscreenCanvas(image.width, image.height);
      const context = canvas.getContext('2d');
      context.drawImage(image, 0, 0);
      image.close();
      return context.getImageData(0, 0, canvas.width, canvas.height).data;
    }
    const [a, b] = await Promise.all([decode(first), decode(second)]);
    let changed = 0, strong = 0, rgbSum = 0, max = 0, alpha = 0;
    for (let i = 0; i < a.length; i += 4) {
      const red = Math.abs(a[i] - b[i]), green = Math.abs(a[i + 1] - b[i + 1]), blue = Math.abs(a[i + 2] - b[i + 2]);
      const delta = Math.max(red, green, blue);
      if (a[i + 3] !== b[i + 3]) alpha++;
      if (delta) changed++;
      if (delta >= 12) strong++;
      max = Math.max(max, delta);
      rgbSum += red + green + blue;
    }
    return { pixels: a.length / 4, changed, strong, max, alpha, meanRgbDelta: rgbSum / (a.length / 4 * 3) };
  }, [before.toString('base64'), after.toString('base64')]);
}
