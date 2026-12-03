import { decodePDFRawStream, PDFDict, PDFDocument, PDFName, type PDFPage, PDFRawStream, PDFStream, PageSizes } from 'pdf-lib';
import sharp from 'sharp';
import { expect, it, vi } from 'vitest';
import {
  DrawingFormatLimit, DrawingFormatUnavailable, renderDrawingPng, renderDrawingsPdf, renderDrawingsPdfVolumes,
} from '../src/drawing-formats.js';

const sheet = (height = 720, content = '<path d="M 55 95 H 895 V 480 H 55 Z" fill="none" stroke="#23362d" stroke-width="4"/>') =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="960" height="${height}" viewBox="0 0 960 ${height}">`
  + '<text x="55" y="60" font-size="32">Сборка № 12 · Обработка Ø 8</text>' + content + '</svg>';

const smallSvg = (width: number, height: number, content = '') =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${content}</svg>`;

function pagePixels(page: PDFPage) {
  const images = page.node.Resources()!.lookup(PDFName.of('XObject'), PDFDict);
  const image = images.lookup(images.keys()[0], PDFStream);
  if (!(image instanceof PDFRawStream)) throw Error('Для страницы не найдены пиксели изображения.');
  return decodePDFRawStream(image).decode();
}

it('растеризует читаемый PNG в границах SVG', async () => {
  const png = await renderDrawingPng(sheet());
  expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
  const rendered = sharp(png);
  const metadata = await rendered.metadata();
  expect(metadata.width! / metadata.height!).toBeCloseTo(4 / 3, 5);
  expect(metadata.width).toBeGreaterThanOrEqual(960);
  const { channels } = await rendered.stats();
  expect(channels[0].min).toBeLessThan(80);
  expect(channels[0].max).toBe(255);
});

it('пишет непустые страницы A4 и сохраняет кириллическое название PDF', async () => {
  const title = 'Комплект «Перо» · Редакция 12';
  const bytes = await renderDrawingsPdf([sheet(), sheet()], title);
  expect(bytes.subarray(0, 5).toString('ascii')).toBe('%PDF-');
  const pdf = await PDFDocument.load(bytes);
  expect(pdf.getTitle()).toBe(title);
  expect(pdf.getPageCount()).toBe(2);
  for (const page of pdf.getPages()) {
    expect([page.getWidth(), page.getHeight()].sort()).toEqual([...PageSizes.A4].sort());
    expect(page.node.Resources()?.lookup(PDFName.of('XObject'))?.toString()).toMatch(/Image/u);
  }
});

it('пишет исходный RGB в PDF A4 и A3 без кодирования промежуточного PNG', async () => {
  const svg = smallSvg(12, 8, '<rect x="2" y="1" width="6" height="4" fill="#d12658" opacity="0.5"/>');
  const encodePng = vi.spyOn(sharp.prototype, 'png');
  try {
    const pdf = await PDFDocument.load(await renderDrawingsPdf([svg], 'Лист A4'));
    const volumes = renderDrawingsPdfVolumes([svg], 'Лист A3', 'A3');
    const volume = await volumes.next();
    if (volume.done) throw Error('Не получен том A3.');
    expect((await volumes.next()).done).toBe(true);
    const volumePdf = await PDFDocument.load(volume.value.bytes);
    expect(encodePng).not.toHaveBeenCalled();

    const png = await renderDrawingPng(svg);
    const { data: pixels, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
    expect(encodePng).toHaveBeenCalledTimes(1);
    expect([info.width, info.height, info.channels]).toEqual([24, 16, 3]);
    expect(Buffer.from(pagePixels(pdf.getPages()[0]))).toEqual(pixels);
    expect(Buffer.from(pagePixels(volumePdf.getPages()[0]))).toEqual(pixels);
  } finally {
    encodePng.mockRestore();
  }
});

it('разбивает длинный лист на страницы A4, сохраняя маркировку внизу', async () => {
  const marker = '<rect x="55" y="2810" width="40" height="20" fill="#b00000"/>';
  const svg = sheet(2_900, `<text x="55" y="2800" font-size="26">Последняя операция</text>${marker}`);
  const bytes = await renderDrawingsPdf([svg], 'Операции');
  const pdf = await PDFDocument.load(bytes);
  expect(pdf.getPageCount()).toBe(3);
  expect(pdf.getPages().every(page => page.getHeight() === PageSizes.A4[1])).toBe(true);
  const markerOnPage = pdf.getPages().map(page => {
    const rgb = pagePixels(page);
    for (let at = 0; at < rgb.length; at += 3) if (rgb[at] === 176 && rgb[at + 1] === 0 && rgb[at + 2] === 0) return true;
    return false;
  });
  expect(markerOnPage).toEqual([false, false, true]);
});

it('потоково делит физические страницы между томами, включая продолжение текущего чертежа', async () => {
  const tiny = smallSvg(4, 2);
  const tall = smallSvg(8, 24, '<rect x="2" y="10.25" width="4" height="1" fill="#b00000"/>'
    + '<rect x="2" y="22.5" width="4" height="1" fill="#00b000"/>');
  const title = 'Чертежи комплектом';
  let pulled = 0;
  async function* source() {
    for (let index = 0; index < 223; index++) {
      pulled++;
      yield tiny;
    }
    pulled++;
    yield tall;
    pulled++;
    yield tiny;
  }
  const reference = await PDFDocument.load(await renderDrawingsPdf([tall], title));
  expect(reference.getPageCount()).toBe(3);
  const volumes = renderDrawingsPdfVolumes(source(), title);
  const first = await volumes.next();
  if (first.done) throw Error('Не получен первый том.');
  expect(pulled).toBe(224);
  expect([first.value.startPage, first.value.endPage]).toEqual([1, 224]);
  const pdf1 = await PDFDocument.load(first.value.bytes);
  expect(pdf1.getPageCount()).toBe(224);
  expect(pdf1.getTitle()).toBe(title);
  const next = await volumes.next();
  if (next.done) throw Error('Не получен второй том.');
  expect([next.value.startPage, next.value.endPage]).toEqual([225, 227]);
  const pdf2 = await PDFDocument.load(next.value.bytes);
  expect(pdf2.getPageCount()).toBe(3);
  expect(pdf2.getTitle()).toBe(title);
  expect(pdf2.getPages()[0].getSize()).toEqual(reference.getPages()[1].getSize());
  expect(pagePixels(pdf1.getPages()[223])).toEqual(pagePixels(reference.getPages()[0]));
  expect(pagePixels(pdf2.getPages()[0])).toEqual(pagePixels(reference.getPages()[1]));
  expect(pagePixels(pdf2.getPages()[1])).toEqual(pagePixels(reference.getPages()[2]));
  expect((await volumes.next()).done).toBe(true);
});

it('принимает синхронный источник для томов A3 и сохраняет формат листа', async () => {
  const volumes = renderDrawingsPdfVolumes([smallSvg(4, 2)], 'Чертёж A3', 'A3');
  const first = await volumes.next();
  if (first.done) throw Error('Не получен том A3.');
  expect([first.value.startPage, first.value.endPage]).toEqual([1, 1]);
  expect((await volumes.next()).done).toBe(true);
  const pdf = await PDFDocument.load(first.value.bytes);
  expect(pdf.getPages()[0].getSize()).toEqual({ width: PageSizes.A3[1], height: PageSizes.A3[0] });
  expect(pdf.getTitle()).toBe('Чертёж A3');
  await expect(renderDrawingsPdfVolumes([], 'Пустой комплект').next()).rejects.toBeInstanceOf(DrawingFormatUnavailable);
  await expect(renderDrawingsPdfVolumes(['не SVG'], 'Повреждённый чертёж').next()).rejects.toBeInstanceOf(DrawingFormatUnavailable);
});

it('отклоняет отсутствующий чертёж, непомерный холст и внешний ресурс', async () => {
  await expect(renderDrawingsPdf([], 'Пустой комплект')).rejects.toBeInstanceOf(DrawingFormatUnavailable);
  await expect(renderDrawingPng(sheet(250_000))).rejects.toBeInstanceOf(DrawingFormatLimit);
  await expect(renderDrawingsPdf(Array(225).fill(sheet()), 'Слишком большой комплект')).rejects.toBeInstanceOf(DrawingFormatLimit);
  const external = sheet(720, '<image href="https://example.test/fixture.png" width="10" height="10"/>');
  await expect(renderDrawingPng(external)).rejects.toBeInstanceOf(DrawingFormatUnavailable);
  await expect(renderDrawingsPdf([external], 'Внешний ресурс')).rejects.toBeInstanceOf(DrawingFormatUnavailable);
  await expect(renderDrawingsPdfVolumes([external], 'Внешний ресурс').next())
    .rejects.toBeInstanceOf(DrawingFormatUnavailable);
});
