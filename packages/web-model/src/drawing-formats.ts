import { PDFDocument, PDFStream, PageSizes } from 'pdf-lib';
import sharp from 'sharp';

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

type ParsedSvg = { source: string; root: string; width: number; height: number };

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

async function rasterize(drawing: ParsedSvg, top: number, height: number, side: number) {
  const scale = Math.min(2, side / Math.max(drawing.width, height));
  const pixelsWide = Math.max(1, Math.round(drawing.width * scale));
  const pixelsHigh = Math.max(1, Math.round(height * scale));
  const root = drawing.root.replace(/\s(?:width|height|viewBox)\s*=\s*(["'])[^"']*\1/gu, '');
  const resized = root.slice(0, -1) + ` width="${pixelsWide}" height="${pixelsHigh}" viewBox="0 ${top} ${drawing.width} ${height}">`;
  const fonts = '<style>text { font-family: "DejaVu Sans", "Segoe UI", sans-serif !important; }</style>';
  const svg = drawing.source.replace(drawing.root, resized).replace(/<\/svg>\s*$/u, fonts + '</svg>');
  try {
    return await sharp(Buffer.from(svg), { limitInputPixels: side * side, failOn: 'warning' })
      .flatten({ background: '#ffffff' }).png({ compressionLevel: 4 }).toBuffer();
  } catch {
    throw new DrawingFormatUnavailable('Не удалось отрисовать чертёж.');
  }
}

export async function renderDrawingPng(svg: string): Promise<Buffer> {
  const drawing = exportedDrawing(svg);
  return rasterize(drawing, 0, drawing.height, pngSide);
}

function pdfPageLimit(paper: 'A4' | 'A3'): never {
  const action = paper === 'A4' ? 'Выберите модуль или группу.' : 'Сократите число листов.';
  throw new DrawingFormatLimit(`В один PDF входит до ${maxPdfPages} страниц ${paper}. ${action}`);
}

function pdfSizeLimit(): never {
  throw new DrawingFormatLimit('Размер одного PDF превышает 48 МиБ. Выберите модуль или группу.');
}

export async function renderDrawingsPdf(svgs: Iterable<string>, title: string, paper: 'A4' | 'A3' = 'A4'): Promise<Buffer> {
  if (Array.isArray(svgs) && svgs.length > maxPdfPages) pdfPageLimit(paper);
  const pdf = await PDFDocument.create();
  pdf.setTitle(title);
  let pages = 0, embeddedBytes = 0;
  for (const svg of svgs) {
    const drawing = exportedDrawing(svg);
    const landscape = drawing.width >= drawing.height;
    const [pageWidth, pageHeight] = paper === 'A3' ? [PageSizes.A3[1], PageSizes.A3[0]]
      : landscape ? a4Landscape : PageSizes.A4;
    const contentWidth = pageWidth - 2 * margin, contentHeight = pageHeight - 2 * margin;
    const span = landscape ? drawing.height : Math.min(drawing.height, drawing.width * contentHeight / contentWidth);
    // У длинной таблицы соседние листы перекрываются на высоту строки с пояснением.
    const step = span - Math.min(72, span / 8);
    const count = 1 + Math.ceil((drawing.height - span) / step);
    if (pages + count > maxPdfPages) pdfPageLimit(paper);
    pages += count;
    for (let index = 0; index < count; index++) {
      const top = index * step;
      const png = await rasterize(drawing, top, Math.min(span, drawing.height - top), paper === 'A3' ? pngSide : pdfSide);
      const image = await pdf.embedPng(png);
      const scaled = image.scaleToFit(contentWidth, contentHeight);
      pdf.addPage([pageWidth, pageHeight]).drawImage(image, {
        x: (pageWidth - scaled.width) / 2, y: pageHeight - margin - scaled.height, ...scaled,
      });
      // Сразу освобождаем распакованные пиксели этой страницы перед растеризацией следующей.
      await image.embed();
      embeddedBytes += pdf.context.lookup(image.ref, PDFStream).getContentsSize();
      if (embeddedBytes > maxPdfBytes) pdfSizeLimit();
    }
  }
  if (!pages) throw new DrawingFormatUnavailable('Нет подтверждённых чертежей для PDF.');
  const bytes = await pdf.save({ addDefaultPage: false });
  if (bytes.length > maxPdfBytes) pdfSizeLimit();
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}
