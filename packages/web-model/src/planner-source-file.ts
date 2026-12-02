import { spawn } from 'node:child_process';
import sharp from 'sharp';
import type { PlannerAiSourceMime, PlannerSourceLabel } from './planner-ai-source-types.js';

export const maxPlannerSourceBytes = 12 * 1024 * 1024;
const maxPages = 50;
const previewEdge = 1800;
const maxImagePixels = 40_000_000;
const maxPreviewBytes = 10 * 1024 * 1024;
const maxLabels = 96;
const maxTextBytes = 1024 * 1024;
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

type Tool = 'pdfinfo' | 'pdftoppm' | 'pdftotext' | 'tesseract';
type SourceErrorCode = 'SOURCE_INVALID' | 'SOURCE_TIMEOUT' | 'SOURCE_UNAVAILABLE' | 'SOURCE_CANCELLED';
type SourceInfo = { format: 'pdf' | 'image'; mimeType: PlannerAiSourceMime; pageCount: number };
type Raster = { png: Buffer; widthPx: number; heightPx: number };
type SourcePage = Raster & { page: number; pageCount: number; labels: PlannerSourceLabel[] };

export class PlannerSourceFileError extends Error {
  constructor(readonly code: SourceErrorCode, message: string) {
    super(message);
    this.name = 'PlannerSourceFileError';
  }
}

function invalid(message: string): never {
  throw new PlannerSourceFileError('SOURCE_INVALID', message);
}

const cancelled = () => new PlannerSourceFileError('SOURCE_CANCELLED', 'Обработка исходника отменена.');

function assertActive(signal?: AbortSignal) {
  if (signal?.aborted) throw cancelled();
}

function mimeOf(bytes: Buffer): PlannerAiSourceMime {
  if (!bytes.length || bytes.length > maxPlannerSourceBytes) invalid('Выберите непустой файл размером до 12 МиБ.');
  if (bytes.toString('ascii', 0, 5) === '%PDF-') return 'application/pdf';
  if (bytes.subarray(0, pngSignature.length).equals(pngSignature)) return 'image/png';
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  return invalid('Загрузите файл PDF, JPEG или PNG.');
}

function toolEnvironment() {
  const allowed = ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'TESSDATA_PREFIX'];
  return { ...Object.fromEntries(allowed.map(key => [key, process.env[key]])), LC_ALL: 'C', LANG: 'C', OMP_THREAD_LIMIT: '1' };
}

function runTool(tool: Tool, args: string[], input: Buffer, maxBytes: number, timeoutMs: number, signal?: AbortSignal): Promise<Buffer> {
  assertActive(signal);
  const limited = process.platform === 'linux';
  const command = limited ? '/usr/bin/prlimit' : tool;
  const argv = limited ? ['--as=536870912', '--cpu=12', '--nofile=64', '--', `/usr/bin/${tool}`, ...args] : args;
  return new Promise((resolve, reject) => {
    const child = spawn(command, argv, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, env: toolEnvironment() });
    const chunks: Buffer[] = [];
    let size = 0;
    let closed = false;
    const stop = (error?: PlannerSourceFileError, kill = false) => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (kill) child.kill('SIGKILL');
      if (error) reject(error);
      else resolve(Buffer.concat(chunks, size));
    };
    const expired = () => new PlannerSourceFileError('SOURCE_TIMEOUT', 'Исходник не удалось обработать вовремя.');
    const abort = () => stop(cancelled(), true);
    const timer = setTimeout(() => stop(expired(), true), timeoutMs).unref();
    const unavailable = () => new PlannerSourceFileError('SOURCE_UNAVAILABLE', 'Средство чтения исходника временно недоступно.');
    const unreadable = () => new PlannerSourceFileError('SOURCE_INVALID', 'Файл повреждён или защищён паролем.');
    child.once('error', () => stop(unavailable()));
    child.once('close', (code, stoppedBy) => stop(code === 0 ? undefined
      : code === 126 || code === 127 ? unavailable() : stoppedBy === 'SIGXCPU' ? expired() : unreadable()));
    child.stdout.on('data', (chunk: Buffer) => {
      if (closed) return;
      size += chunk.length;
      if (size > maxBytes) stop(new PlannerSourceFileError('SOURCE_INVALID', 'Содержимое страницы слишком велико.'), true);
      else chunks.push(chunk);
    });
    child.stdin.on('error', () => { /* Закрытый процесс может прервать передачу входных байтов. */ });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    else child.stdin.end(input);
  });
}

async function pdfPages(bytes: Buffer, signal?: AbortSignal) {
  const raw = await runTool('pdfinfo', ['-'], bytes, 128 * 1024, 6000, signal);
  const info = raw.toString('utf8');
  if (/^Encrypted:\s+yes\b/im.test(info)) invalid('Снимите защиту паролем с PDF перед загрузкой.');
  const matches = [...info.matchAll(/^Pages:[ \t]+(\d+)[ \t\r]*$/gm)];
  const pageCount = Number(matches[0]?.[1]);
  if (matches.length !== 1 || !Number.isSafeInteger(pageCount) || pageCount < 1)
    return invalid('Не удалось определить число страниц PDF.');
  if (pageCount > maxPages) return invalid('В PDF должно быть не больше 50 страниц.');
  return pageCount;
}

async function rasterImage(bytes: Buffer, expected: 'jpeg' | 'png', signal?: AbortSignal): Promise<Raster> {
  assertActive(signal);
  try {
    const image = sharp(bytes, { limitInputPixels: maxImagePixels, failOn: 'warning' }).timeout({ seconds: 10 });
    const metadata = await image.metadata();
    if (metadata.format !== expected || !metadata.width || !metadata.height || (metadata.pages ?? 1) !== 1)
      return invalid('Выберите однокадровое изображение JPEG или PNG.');
    assertActive(signal);
    const { data: png, info } = await image.rotate().flatten({ background: 'white' })
      .resize({ width: previewEdge, height: previewEdge, fit: 'inside', withoutEnlargement: true })
      .png().toBuffer({ resolveWithObject: true });
    assertActive(signal);
    if (png.length > maxPreviewBytes) return invalid('Растровое изображение слишком велико.');
    return { png, widthPx: info.width, heightPx: info.height };
  } catch (error) {
    if (error instanceof PlannerSourceFileError) throw error;
    assertActive(signal);
    if (error instanceof Error && /timeout|time limit/i.test(error.message))
      throw new PlannerSourceFileError('SOURCE_TIMEOUT', 'Изображение не удалось обработать вовремя.');
    return invalid('Изображение повреждено или превышает допустимое число пикселей.');
  }
}

function checkPage(page: number, pageCount: number) {
  if (!Number.isSafeInteger(page) || page < 1 || page > pageCount)
    invalid(`Выберите страницу от 1 до ${pageCount}.`);
}

function label(text: string, coordinates: [number, number, number, number], width: number, height: number,
  source: PlannerSourceLabel['source'], confidence?: number): PlannerSourceLabel | undefined {
  const clean = text.replace(/[\x00-\x1f\x7f]/gu, ' ').trim().slice(0, 128);
  const [x0, y0, x1, y1] = coordinates;
  if (!clean || !coordinates.every(Number.isFinite) || !(width > 0) || !(height > 0)) return;
  const clamp = (value: number) => Math.min(1, Math.max(0, value));
  const box: PlannerSourceLabel['box'] = [clamp(x0 / width), clamp(y0 / height), clamp(x1 / width), clamp(y1 / height)];
  if (box[2] <= box[0] || box[3] <= box[1]) return;
  return { text: clean, source, box, ...(confidence === undefined ? {} : { confidence }) };
}

const xmlEntities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function decodeXmlText(text: string) {
  // Читаем только текст word из собственного вывода Poppler, без обработки DTD.
  return text.replace(/&(amp|lt|gt|quot|apos|#\d{1,7}|#x[0-9a-f]{1,6});/giu, (original, entity: string) => {
    if (!entity.startsWith('#')) return xmlEntities[entity.toLowerCase()] ?? original;
    const hex = entity[1].toLowerCase() === 'x';
    const code = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
    return code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : original;
  });
}

function pdfWords(bytes: Buffer, raster: Raster): PlannerSourceLabel[] {
  const data = bytes.toString('utf8');
  const pages = [...data.matchAll(/<page\s+width="([^"]+)"\s+height="([^"]+)">([\s\S]*?)<\/page>/gu)];
  if (pages.length !== 1) return [];
  const width = Number(pages[0][1]), height = Number(pages[0][2]);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0 ||
      Math.abs(width / height * raster.heightPx - raster.widthPx) > 3) return [];
  return Array.from(pages[0][3].matchAll(/<word\s+xMin="([^"]+)"\s+yMin="([^"]+)"\s+xMax="([^"]+)"\s+yMax="([^"]+)">([^<]+)<\/word>/gu),
    ([, x0, y0, x1, y1, text]) => label(decodeXmlText(text), [Number(x0), Number(y0), Number(x1), Number(y1)], width, height, 'pdf-text'))
    .filter(word => word !== undefined);
}

async function optionalTool(tool: Tool, args: string[], bytes: Buffer, maxBytes: number, timeoutMs: number, signal?: AbortSignal) {
  try { return await runTool(tool, args, bytes, maxBytes, timeoutMs, signal); }
  catch (error) {
    if (!(error instanceof PlannerSourceFileError) || error.code === 'SOURCE_CANCELLED') throw error;
    return undefined;
  }
}

async function rasterWords(raster: Raster, signal?: AbortSignal): Promise<PlannerSourceLabel[]> {
  const options = ['stdin', 'stdout', '-l', 'rus+eng', '--oem', '1', '--psm', '11', '--dpi', '300', 'tsv'];
  const recognized = await optionalTool('tesseract', options, raster.png, maxTextBytes, 8000, signal);
  if (!recognized) return [];
  const words = (data: Buffer, rotated: boolean) => data.toString('utf8').split(/\r?\n/u).slice(1).flatMap(line => {
    const fields = line.split('\t');
    if (fields[0] !== '5') return [];
    const [left, top, width, height, confidence] = fields.slice(6, 11).map(Number);
    if (!(confidence >= 0 && confidence <= 100) || !(width > 0) || !(height > 0)) return [];
    const box: [number, number, number, number] = rotated
      ? [top, raster.heightPx - left - width, top + height, raster.heightPx - left]
      : [left, top, left + width, top + height];
    const word = label(fields.slice(11).join(' '), box, raster.widthPx, raster.heightPx, 'ocr', confidence);
    return word ? [word] : [];
  });
  const horizontal = words(recognized, false);
  assertActive(signal);
  try {
    const rotated = await sharp(raster.png, { limitInputPixels: previewEdge ** 2 }).rotate(90).png().toBuffer();
    const extra = await optionalTool('tesseract', options, rotated, maxTextBytes, 8000, signal);
    return extra ? [...horizontal, ...words(extra, true).filter(word => /\d/u.test(word.text))] : horizontal;
  } catch (error) {
    assertActive(signal);
    if (error instanceof PlannerSourceFileError) throw error;
    return horizontal;
  }
}

function usefulLabels(words: PlannerSourceLabel[]) {
  const units = /^(?:мм|см|м|mm|cm|m)[.,]?$/iu;
  const captions = /размер|внутрен|ширин|длин|глубин|dimension|width|length|depth/iu;
  const seen = new Set<string>();
  const clean = words.filter(word => {
    const key = JSON.stringify([word.text, ...word.box.map(value => Math.round(value * 333))]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const priority = [...clean.filter(word => units.test(word.text) || captions.test(word.text)),
    ...clean.filter(word => /\d/u.test(word.text)), ...clean];
  const keep = new Set([...new Set(priority)].slice(0, maxLabels));
  return clean.filter(word => keep.has(word));
}

export async function inspectPlannerSource(bytes: Buffer, signal?: AbortSignal): Promise<SourceInfo> {
  assertActive(signal);
  const mimeType = mimeOf(bytes);
  if (mimeType === 'application/pdf') return { format: 'pdf', mimeType, pageCount: await pdfPages(bytes, signal) };
  await rasterImage(bytes, mimeType === 'image/png' ? 'png' : 'jpeg', signal);
  return { format: 'image', mimeType, pageCount: 1 };
}

export async function preparePlannerSourcePage(bytes: Buffer, page: number, signal?: AbortSignal): Promise<SourcePage> {
  assertActive(signal);
  const mime = mimeOf(bytes);
  checkPage(page, mime === 'application/pdf' ? maxPages : 1);
  if (mime !== 'application/pdf') {
    const raster = await rasterImage(bytes, mime === 'image/png' ? 'png' : 'jpeg', signal);
    const labels = usefulLabels(await rasterWords(raster, signal));
    assertActive(signal);
    return { ...raster, page, pageCount: 1, labels };
  }

  const pageCount = await pdfPages(bytes, signal);
  checkPage(page, pageCount);
  const selected = ['-f', String(page), '-l', String(page)];
  const rendered = await runTool('pdftoppm', [...selected, '-singlefile', '-png', '-scale-to', String(previewEdge), '-cropbox', '-'],
    bytes, maxPreviewBytes, 15_000, signal);
  if (!rendered.subarray(0, pngSignature.length).equals(pngSignature)) return invalid('Не удалось открыть выбранную страницу PDF.');
  const raster = await rasterImage(rendered, 'png', signal);
  const text = await optionalTool('pdftotext', [...selected, '-bbox-layout', '-cropbox', '-enc', 'UTF-8', '-', '-'], bytes, maxTextBytes, 6000, signal);
  const native = text ? pdfWords(text, raster) : [];
  const words = native.some(word => /\d{2,}/u.test(word.text)) ? native : [...native, ...await rasterWords(raster, signal)];
  assertActive(signal);
  return { ...raster, page, pageCount, labels: usefulLabels(words) };
}
