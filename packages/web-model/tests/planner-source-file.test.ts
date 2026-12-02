import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { inspectPlannerSource, maxPlannerSourceBytes, preparePlannerSourcePage } from '../src/planner-source-file.js';

const mocked = vi.hoisted(() => ({
  tool: undefined as ((command: string, args: readonly string[]) => unknown) | undefined,
}));

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: (command: string, args: string[], options: Parameters<typeof actual.spawn>[2]) => mocked.tool
      ? mocked.tool(command, args) : actual.spawn(command, args, options),
  };
});

class ToolProcess extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  kill = vi.fn();
}

function localTool(command: string, args: readonly string[]) {
  return command === '/usr/bin/prlimit' ? args[args.indexOf('--') + 1].split('/').at(-1) : command;
}

function fakeTool(output?: string | Buffer) {
  const child = new ToolProcess();
  queueMicrotask(() => {
    if (output === undefined) child.emit('error', new Error('ENOENT'));
    else {
      child.stdout.end(output);
      child.emit('close', 0);
    }
  });
  return child;
}

function image(width = 600, height = 400) {
  return sharp({ create: { width, height, channels: 3, background: '#ecdfb0' } });
}

afterEach(() => {
  mocked.tool = undefined;
  vi.useRealTimers();
});

function twoPagePdf() {
  const contents = ['BT /F1 14 Tf 40 180 Td (FIRST) Tj ET', 'BT /F1 16 Tf 110 190 Td (4200) Tj ET'];
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 5 0 R /Resources << /Font << /F1 7 0 R >> >> >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 6 0 R /Resources << /Font << /F1 7 0 R >> >> >>',
    ...contents.map(text => `<< /Length ${text.length} >>\nstream\n${text}\nendstream`),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let document = '%PDF-1.4\n';
  const offsets = objects.map((body, i) => {
    const offset = document.length;
    document += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return String(offset).padStart(10, '0') + ' 00000 n ';
  });
  const start = document.length;
  document += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join('\n')}\n`;
  document += `trailer\n<< /Root 1 0 R /Size ${objects.length + 1} >>\nstartxref\n${start}\n%%EOF\n`;
  return Buffer.from(document, 'ascii');
}

const nativePdfTools = ['pdfinfo', 'pdftoppm'].every(command => spawnSync(command, ['-v'], { windowsHide: true }).status === 0);

describe('Файл чертежа для конструктора', () => {
  it.runIf(nativePdfTools)('открывает две разные страницы настоящего PDF', async () => {
    const pdf = twoPagePdf();
    await expect(inspectPlannerSource(pdf)).resolves.toEqual({ format: 'pdf', mimeType: 'application/pdf', pageCount: 2 });
    const first = await preparePlannerSourcePage(pdf, 1);
    const second = await preparePlannerSourcePage(pdf, 2);
    expect(first).toMatchObject({ page: 1, pageCount: 2, widthPx: 1800, heightPx: 1200 });
    expect(second).toMatchObject({ page: 2, pageCount: 2, widthPx: 1800, heightPx: 1200 });
    expect(first.png.equals(second.png)).toBe(false);
    expect(first.labels.some(label => label.text === '4200')).toBe(false);
    if (spawnSync('pdftotext', ['-v'], { windowsHide: true }).status === 0)
      expect(second.labels).toContainEqual(expect.objectContaining({ text: '4200', source: 'pdf-text' }));
  }, 30_000);

  it('передаёт одну страницу в оба инструмента и сопоставляет подписи по CropBox', async () => {
    const png = await image().png().toBuffer();
    const calls: string[] = [];
    mocked.tool = (command, args) => {
      const tool = localTool(command, args);
      calls.push(String(tool));
      if (tool === 'pdfinfo') return fakeTool('Pages: 2\nEncrypted: no\n');
      expect(args.slice(args.indexOf('-f'), args.indexOf('-f') + 4)).toEqual(['-f', '2', '-l', '2']);
      expect(args).toContain('-cropbox');
      expect(args.at(-1)).toBe('-');
      if (tool === 'pdftoppm') return fakeTool(png);
      return fakeTool('<page width="300" height="200">' +
        '<word xMin="90" yMin="20" xMax="120" yMax="40">4200</word>' +
        '<word xMin="130" yMin="20" xMax="150" yMax="40">&#1084;&#1084;</word></page>');
    };
    const result = await preparePlannerSourcePage(twoPagePdf(), 2);
    expect(calls).toEqual(['pdfinfo', 'pdftoppm', 'pdftotext']);
    expect(result.labels).toEqual([
      { text: '4200', source: 'pdf-text', box: [0.3, 0.1, 0.4, 0.2] },
      { text: 'мм', source: 'pdf-text', box: [130 / 300, 0.1, 0.5, 0.2] },
    ]);
  });

  it('ограничивает выход за страницы, число страниц и зашифрованные PDF', async () => {
    const pdf = twoPagePdf();
    const png = await image().png().toBuffer();
    const info = vi.fn(() => fakeTool('Pages: 2\nEncrypted: no\n'));
    mocked.tool = info;
    await expect(preparePlannerSourcePage(pdf, 3)).rejects.toMatchObject({ code: 'SOURCE_INVALID', message: expect.stringContaining('от 1 до 2') });
    await expect(preparePlannerSourcePage(png, 2)).rejects.toMatchObject({ code: 'SOURCE_INVALID' });
    expect(info).toHaveBeenCalledTimes(1);
    info.mockImplementationOnce(() => fakeTool('Pages: 51\nEncrypted: no\n'));
    await expect(inspectPlannerSource(pdf)).rejects.toMatchObject({ code: 'SOURCE_INVALID', message: expect.stringContaining('50') });
    info.mockImplementationOnce(() => fakeTool('Pages: 1\nEncrypted: yes (print:no)\n'));
    await expect(inspectPlannerSource(pdf)).rejects.toMatchObject({ code: 'SOURCE_INVALID', message: expect.stringContaining('паролем') });
  });

  it('проверяет формат и полное декодирование, ограничивает байты, приводит JPEG к PNG без увеличения', async () => {
    mocked.tool = () => fakeTool();
    const jpeg = await image(2600, 1300).jpeg().toBuffer();
    const png = await image().png().toBuffer();
    await expect(inspectPlannerSource(jpeg)).resolves.toEqual({ format: 'image', mimeType: 'image/jpeg', pageCount: 1 });
    await expect(inspectPlannerSource(png)).resolves.toEqual({ format: 'image', mimeType: 'image/png', pageCount: 1 });
    for (const corrupt of [Buffer.from('JPG'), png.subarray(0, 60), jpeg.subarray(0, 100), Buffer.alloc(maxPlannerSourceBytes + 1)]) {
      await expect(inspectPlannerSource(corrupt)).rejects.toMatchObject({ code: 'SOURCE_INVALID' });
    }
    const result = await preparePlannerSourcePage(jpeg, 1);
    expect(result).toMatchObject({ page: 1, pageCount: 1, widthPx: 1800, heightPx: 900, labels: [] });
    await expect(sharp(result.png).metadata()).resolves.toMatchObject({ format: 'png' });
    await expect(preparePlannerSourcePage(png, 1)).resolves.toMatchObject({ widthPx: 600, heightPx: 400 });
  });

  it('возвращает растр при отсутствии необязательных средств чтения текста', async () => {
    const png = await image().png().toBuffer();
    mocked.tool = (command, args) => {
      switch (localTool(command, args)) {
        case 'pdfinfo': return fakeTool('Pages: 2\nEncrypted: no\n');
        case 'pdftoppm': return fakeTool(png);
        default: return fakeTool();
      }
    };
    await expect(preparePlannerSourcePage(twoPagePdf(), 1)).resolves.toMatchObject({ page: 1, widthPx: 600, heightPx: 400, labels: [] });
    mocked.tool = () => fakeTool();
    await expect(inspectPlannerSource(twoPagePdf())).rejects.toMatchObject({ code: 'SOURCE_UNAVAILABLE' });
  });

  it('останавливает зависшее чтение PDF по дедлайну и при отмене', async () => {
    vi.useFakeTimers();
    const timedOut = new ToolProcess();
    const aborted = new ToolProcess();
    mocked.tool = vi.fn().mockReturnValueOnce(timedOut).mockReturnValueOnce(aborted);
    const timeoutCheck = expect(inspectPlannerSource(twoPagePdf())).rejects.toMatchObject({ code: 'SOURCE_TIMEOUT' });
    await vi.advanceTimersByTimeAsync(6000);
    await timeoutCheck;
    expect(timedOut.kill).toHaveBeenCalledWith('SIGKILL');

    const controller = new AbortController();
    const abortCheck = expect(preparePlannerSourcePage(twoPagePdf(), 2, controller.signal)).rejects.toMatchObject({ code: 'SOURCE_CANCELLED' });
    controller.abort();
    await abortCheck;
    expect(aborted.kill).toHaveBeenCalledWith('SIGKILL');
    await expect(inspectPlannerSource(twoPagePdf(), controller.signal)).rejects.toMatchObject({ code: 'SOURCE_CANCELLED' });
    expect(mocked.tool).toHaveBeenCalledTimes(2);
  });

  it('останавливает инструмент при превышении лимита вывода', async () => {
    const child = fakeTool(Buffer.alloc(128 * 1024 + 1));
    mocked.tool = () => child;
    await expect(inspectPlannerSource(twoPagePdf())).rejects.toMatchObject({ code: 'SOURCE_INVALID' });
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });
});
