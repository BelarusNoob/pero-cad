import { promisify } from 'node:util';
import { deflate } from 'node:zlib';
import { degrees, drawImage, type PDFContext, PDFDocument, PDFWriter, PageSizes } from 'pdf-lib';
import sharp, { type Sharp } from 'sharp';

export class DrawingFormatLimit extends Error {}
export class DrawingFormatUnavailable extends Error {}

const mib = 1024 * 1024;
const maxSvgBytes = 6 * mib;
const maxCoordinate = 16_384;
const pngSide = 2_400;
const pdfSide = 1_680;
const maxPdfPages = 224;
const maxPdfBytes = 48 * mib;
const margin = 24;
const a4Landscape: [number, number] = [PageSizes.A4[1], PageSizes.A4[0]];
const compressRgb = promisify(deflate);

type ParsedSvg = { source: string; root: string; width: number; height: number };
type Paper = 'A4' | 'A3';
type PdfLayout = { pageWidth: number; pageHeight: number; contentWidth: number; contentHeight: number;
  span: number; step: number; count: number };
type PdfRaster = { compressedRgb: Buffer; width: number; height: number };
type PdfVolume = { bytes: Buffer; startPage: number; endPage: number };

function svgAttribute(root: string, name: string) {
  return new RegExp(`\\s${name}\\s*=\\s*(["'])(.*?)\\1`, 'u').exec(root)?.[2];
}

function exportedDrawing(svg: string): ParsedSvg {
  const invalid = () => new DrawingFormatUnavailable('Чертёж не удалось преобразовать в выбранный формат.');
  if (typeof svg !== 'string') throw invalid();
  if (Buffer.byteLength(svg) > maxSvgBytes) throw new DrawingFormatLimit('Размер одного чертежа превышает 6 МиБ.');
  const root = /^\s*(?:<\?xml\s+[^?]*\?>\s*)?(<svg\s[^>]*>)/u.exec(svg)?.[1];
  if (!root || !/<\/svg>\s*$/u.test(svg) || svgAttribute(root, 'xmlns') !== 'http://www.w3.org/2000/svg') throw invalid();
  const width = Number(svgAttribute(root, 'width')), height = Number(svgAttribute(root, 'height'));
  if (![width, height].every(value => Number.isFinite(value) && value >= 1)) throw invalid();
  if (width > maxCoordinate || height > maxCoordinate) throw new DrawingFormatLimit('Размер холста чертежа превышает 16 384 единицы.');
  const box = svgAttribute(root, 'viewBox')?.trim().split(/[ ,]+/u).map(Number);
  if (box?.length !== 4 || box[0] !== 0 || box[1] !== 0 || box[2] !== width || box[3] !== height) throw invalid();

  // Форматы строятся из SVG наших чертежей. Ссылочные ресурсы в этих SVG запрещены.
  if (/<\s*(?:!DOCTYPE|!ENTITY|script\b|foreignObject\b|image\b|use\b|iframe\b)/iu.test(svg)) throw invalid();
  const markup = svg.match(/<[^>]+>/gu) ?? [];
  const styles = Array.from(svg.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/giu), match => match[1]);
  if (markup.some(tag => /\b(?:href|src)\s*=/iu.test(tag)) || [...markup, ...styles].some(code =>
    /@import\b/iu.test(code) || /url\s*\(/iu.test(code.replace(/url\(\s*#[A-Za-z0-9._-]+\s*\)/giu, '')))) throw invalid();
  return { source: svg, root, width, height };
}

async function rasterize<T>(drawing: ParsedSvg, top: number, height: number, side: number,
  encode: (raster: Sharp) => Promise<T>): Promise<T> {
  const scale = Math.min(2, side / Math.max(drawing.width, height));
  const pixelsWide = Math.max(1, Math.round(drawing.width * scale));
  const pixelsHigh = Math.max(1, Math.round(height * scale));
  const root = drawing.root.replace(/\s(?:width|height|viewBox)\s*=\s*(["'])[^"']*\1/gu, '');
  const resized = root.slice(0, -1) + ` width="${pixelsWide}" height="${pixelsHigh}" viewBox="0 ${top} ${drawing.width} ${height}">`;
  const fonts = '<style>text { font-family: "DejaVu Sans", "Segoe UI", sans-serif !important; }</style>';
  const svg = drawing.source.replace(drawing.root, resized).replace(/<\/svg>\s*$/u, fonts + '</svg>');
  try {
    const raster = sharp(Buffer.from(svg), { limitInputPixels: side * side, failOn: 'warning' })
      .flatten({ background: '#ffffff' });
    return await encode(raster);
  } catch {
    throw new DrawingFormatUnavailable('Не удалось отрисовать чертёж.');
  }
}

export async function renderDrawingPng(svg: string): Promise<Buffer> {
  const drawing = exportedDrawing(svg);
  return rasterize(drawing, 0, drawing.height, pngSide, raster => raster.png({ compressionLevel: 4 }).toBuffer());
}

function pdfPageLimit(paper: Paper): never {
  const action = paper === 'A4' ? 'Выберите модуль или группу.' : 'Сократите число листов.';
  throw new DrawingFormatLimit(`В один PDF входит до ${maxPdfPages} страниц ${paper}. ${action}`);
}

function pdfSizeLimit(): never {
  throw new DrawingFormatLimit('Размер одного PDF превышает 48 МиБ. Выберите модуль или группу.');
}

function pdfLayout(drawing: ParsedSvg, paper: Paper): PdfLayout {
  const landscape = drawing.width >= drawing.height;
  const [pageWidth, pageHeight] = paper === 'A3' ? [PageSizes.A3[1], PageSizes.A3[0]]
    : landscape ? a4Landscape : PageSizes.A4;
  const contentWidth = pageWidth - 2 * margin, contentHeight = pageHeight - 2 * margin;
  const span = landscape ? drawing.height : Math.min(drawing.height, drawing.width * contentHeight / contentWidth);
  // У длинной таблицы соседние листы перекрываются на высоту строки с пояснением.
  const step = span - Math.min(72, span / 8);
  const count = 1 + Math.ceil((drawing.height - span) / step);
  return { pageWidth, pageHeight, contentWidth, contentHeight, span, step, count };
}

function rasterPdfPage(drawing: ParsedSvg, layout: PdfLayout, index: number, paper: Paper): Promise<PdfRaster> {
  const top = index * layout.step;
  return rasterize(drawing, top, Math.min(layout.span, drawing.height - top),
    paper === 'A3' ? pngSide : pdfSide, async raster => {
      const { data, info } = await raster.raw().toBuffer({ resolveWithObject: true });
      if (info.channels !== 3) throw new Error('Для встраивания в PDF требуется RGB.');
      return { compressedRgb: await compressRgb(data), width: info.width, height: info.height };
    });
}

async function newPdf(title: string) {
  const pdf = await PDFDocument.create();
  pdf.setTitle(title);
  return pdf;
}

function appendPdfPage(pdf: PDFDocument, raster: PdfRaster, layout: PdfLayout) {
  const { pageWidth, pageHeight, contentWidth, contentHeight } = layout;
  const image = pdf.context.stream(raster.compressedRgb, {
    Type: 'XObject', Subtype: 'Image', ColorSpace: 'DeviceRGB', BitsPerComponent: 8, Filter: 'FlateDecode',
    Width: raster.width, Height: raster.height,
  });
  const ref = pdf.context.register(image);
  const page = pdf.addPage([pageWidth, pageHeight]);
  const imageKey = page.node.newXObject('Image', ref);
  const scale = Math.min(contentWidth / raster.width, contentHeight / raster.height);
  const width = raster.width * scale, height = raster.height * scale;
  const rotation = degrees(0);
  page.pushOperators(...drawImage(imageKey, {
    x: (pageWidth - width) / 2, y: pageHeight - margin - height, width, height,
    rotate: rotation, xSkew: rotation, ySkew: rotation,
  }));
  return raster.compressedRgb.length;
}

async function savePdf(pdf: PDFDocument, useObjectStreams = true) {
  const bytes = await pdf.save({ addDefaultPage: false, useObjectStreams });
  if (bytes.length > maxPdfBytes) pdfSizeLimit();
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function emptyPdf(): never {
  throw new DrawingFormatUnavailable('Нет подтверждённых чертежей для PDF.');
}

export async function renderDrawingsPdf(svgs: Iterable<string>, title: string, paper: Paper = 'A4'): Promise<Buffer> {
  if (Array.isArray(svgs) && svgs.length > maxPdfPages) pdfPageLimit(paper);
  const pdf = await newPdf(title);
  let pages = 0, embeddedBytes = 0;
  for (const svg of svgs) {
    const drawing = exportedDrawing(svg);
    const layout = pdfLayout(drawing, paper);
    if (pages + layout.count > maxPdfPages) pdfPageLimit(paper);
    pages += layout.count;
    for (let index = 0; index < layout.count; index++) {
      const raster = await rasterPdfPage(drawing, layout, index, paper);
      embeddedBytes += appendPdfPage(pdf, raster, layout);
      if (embeddedBytes > maxPdfBytes) pdfSizeLimit();
    }
  }
  if (!pages) emptyPdf();
  return savePdf(pdf);
}

class PdfVolumeSizer extends PDFWriter {
  constructor(context: PDFContext) {
    super(context, Number.MAX_SAFE_INTEGER);
  }

  async byteLength() {
    // У томов обычная таблица ссылок. Считаем размер тем же механизмом, что и при записи, без буфера PDF.
    return (await this.computeBufferSize()).size;
  }
}

function discardPdfPage(pdf: PDFDocument, index: number, checkpoint: number) {
  pdf.removePage(index);
  const context = pdf.context;
  for (const [ref] of context.enumerateIndirectObjects()) {
    if (ref.objectNumber > checkpoint) context.delete(ref);
  }
  context.largestObjectNumber = checkpoint;
}

export async function* renderDrawingsPdfVolumes(svgs: Iterable<string> | AsyncIterable<string>,
  title: string, paper: Paper = 'A4'): AsyncGenerator<PdfVolume> {
  let pdf: PDFDocument | undefined;
  let pages = 0, publishedPages = 0;
  async function finishVolume(document: PDFDocument): Promise<PdfVolume> {
    const bytes = await savePdf(document, false);
    const startPage = publishedPages + 1;
    publishedPages += pages;
    pages = 0;
    pdf = undefined;
    return { bytes, startPage, endPage: publishedPages };
  }

  for await (const svg of svgs) {
    const drawing = exportedDrawing(svg);
    const layout = pdfLayout(drawing, paper);
    for (let index = 0; index < layout.count; index++) {
      pdf ??= await newPdf(title);
      const checkpoint = pdf.context.largestObjectNumber;
      const raster = await rasterPdfPage(drawing, layout, index, paper);
      appendPdfPage(pdf, raster, layout);
      if (await new PdfVolumeSizer(pdf.context).byteLength() > maxPdfBytes) {
        if (!pages) pdfSizeLimit();
        discardPdfPage(pdf, pages, checkpoint);
        yield await finishVolume(pdf);
        pdf = await newPdf(title);
        appendPdfPage(pdf, raster, layout);
        if (await new PdfVolumeSizer(pdf.context).byteLength() > maxPdfBytes) pdfSizeLimit();
      }
      pages++;
      if (pages === maxPdfPages) yield await finishVolume(pdf);
    }
  }
  if (pdf) yield await finishVolume(pdf);
  if (!publishedPages) emptyPdf();
}
