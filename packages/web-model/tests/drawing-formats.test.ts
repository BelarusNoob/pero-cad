import { decodePDFRawStream, PDFDict, PDFDocument, PDFName, PDFRawStream, PDFStream, PageSizes } from 'pdf-lib';
import sharp from 'sharp';
import { expect, it } from 'vitest';
import { DrawingFormatLimit, DrawingFormatUnavailable, renderDrawingPng, renderDrawingsPdf } from '../src/drawing-formats.js';

const sheet = (height = 720, content = '<path d="M 55 95 H 895 V 480 H 55 Z" fill="none" stroke="#23362d" stroke-width="4"/>') =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="960" height="${height}" viewBox="0 0 960 ${height}">`
  + '<text x="55" y="60" font-size="32">Сборка № 12 · Обработка Ø 8</text>' + content + '</svg>';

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

it('разбивает длинный лист на страницы A4, сохраняя маркировку внизу', async () => {
  const marker = '<rect x="55" y="2810" width="40" height="20" fill="#b00000"/>';
  const svg = sheet(2_900, `<text x="55" y="2800" font-size="26">Последняя операция</text>${marker}`);
  const bytes = await renderDrawingsPdf([svg], 'Операции');
  const pdf = await PDFDocument.load(bytes);
  expect(pdf.getPageCount()).toBe(3);
  expect(pdf.getPages().every(page => page.getHeight() === PageSizes.A4[1])).toBe(true);
  const markerOnPage = pdf.getPages().map(page => {
    const images = page.node.Resources()!.lookup(PDFName.of('XObject'), PDFDict);
    const image = images.lookup(images.keys()[0], PDFStream);
    if (!(image instanceof PDFRawStream)) throw Error('Для страницы не найдены пиксели изображения.');
    const rgb = decodePDFRawStream(image).decode();
    for (let at = 0; at < rgb.length; at += 3) if (rgb[at] === 176 && rgb[at + 1] === 0 && rgb[at + 2] === 0) return true;
    return false;
  });
  expect(markerOnPage).toEqual([false, false, true]);
});

it('отклоняет отсутствующий чертёж, непомерный холст и внешний ресурс', async () => {
  await expect(renderDrawingsPdf([], 'Пустой комплект')).rejects.toBeInstanceOf(DrawingFormatUnavailable);
  await expect(renderDrawingPng(sheet(250_000))).rejects.toBeInstanceOf(DrawingFormatLimit);
  await expect(renderDrawingsPdf(Array(225).fill(sheet()), 'Слишком большой комплект')).rejects.toBeInstanceOf(DrawingFormatLimit);
  await expect(renderDrawingPng(sheet(720, '<image href="https://example.test/fixture.png" width="10" height="10"/>')))
    .rejects.toBeInstanceOf(DrawingFormatUnavailable);
});
