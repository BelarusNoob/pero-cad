import { execFile } from 'node:child_process';
import { mkdtemp, readdir, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { deflateSync } from 'node:zlib';
import { expect, it } from 'vitest';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../../apps/api/src/web/cad-import-cli.ts', import.meta.url));
const cwd = fileURLToPath(new URL('../../', import.meta.url));
type Record = { name: string; children: Record[]; value?: number | Buffer };
const field = (name: string, value: number | Buffer): Record => ({ name, children: [], value });
const node = (name: string, ...children: Record[]): Record => ({ name, children });

function int32(value: number) {
  const bytes = Buffer.alloc(4);
  bytes.writeInt32LE(value);
  return bytes;
}

function section(root: Record) {
  const names = new Map<string, number>(), records: Buffer[] = [];
  function append({ name, value, children }: Record) {
    if (!names.has(name)) names.set(name, names.size);
    records.push(int32(names.get(name)!), int32(children.length));
    if (Buffer.isBuffer(value)) records.push(Buffer.of(7), int32(value.length), value);
    else if (value === undefined) records.push(Buffer.of(0));
    else if (Number.isInteger(value)) records.push(Buffer.of(4), int32(value));
    else {
      const bytes = Buffer.alloc(8);
      bytes.writeDoubleLE(value);
      records.push(Buffer.of(5), bytes);
    }
    children.forEach(append);
  }
  append(root);
  const dictionary = [...names.keys()].map(name => Buffer.from(name, 'latin1'));
  return Buffer.concat([int32(names.size), ...dictionary.flatMap(name => [int32(name.length), name]), ...records]);
}

const camera = node('Camera', field('AngleX', 30), field('AngleY', 60), node('NavRot',
  field('x', 0.2241438680420134), field('y', 0.4829629131445341), field('z', 0.12940952255126037), field('q', 0.8365163037378079)));

function source(...cameras: Record[]) {
  // Камера находится за границей одного файлового окна. Тип объекта импортёр моделей не поддерживает.
  const model = node('Model', node('Obj', field('Type', 7600), field('ID', 1), field('Unused', Buffer.alloc(96 * 1024))));
  const document = section(node('Document', field('VersionMajor', 23), field('VersionMinor', 15), model, ...cameras));
  const wrap = (compressed: Buffer) => Buffer.concat([Buffer.of(0x42, 0x5a, 0x38, 0x35, 1, 0, 0, 255, 0),
    section(node('Header', field('Version', 15))), Buffer.of(1, 0, 0, 255, 1), compressed]);
  return { bytes: wrap(deflateSync(document)), corruptZlib: () => wrap(Buffer.of(0, 0, 0)),
    extraBytes: () => wrap(deflateSync(Buffer.concat([document, Buffer.of(1)]))) };
}

async function readInCli(sourceBytes: Buffer) {
  const folder = await mkdtemp(join(tmpdir(), 'pero-camera-cli-test-'));
  const scratch = join(folder, 'document.b3d.raw');
  try {
    await writeFile(join(folder, 'source.b3d'), sourceBytes);
    const { stdout } = await run(process.execPath, ['--max-old-space-size=384', '--import', 'tsx', cli, folder,
      'Контроль', scratch, 'camera'], { cwd, windowsHide: true, timeout: 15_000, maxBuffer: 8_192 });
    expect(await readdir(folder)).toEqual(['source.b3d']);
    return JSON.parse(stdout);
  } finally {
    await Promise.all(['source.b3d', 'document.b3d.raw', 'scene.json', 'model.glb'].map(file => rm(join(folder, file), { force: true })));
    await rmdir(folder);
  }
}

const expected = {
  direction: [expect.closeTo(-.75, 8), expect.closeTo(.5, 8), expect.closeTo(Math.sqrt(3) / 4, 8)],
  flipDepth: true,
  perspectiveOnly: true,
};

it('извлекает камеру из B3D с неподдерживаемой геометрией без сцены и GLB', async () => {
  expect(await readInCli(source(camera).bytes)).toEqual({ ok: true, referenceView: expected });
});

it.each([
  { name: 'отсутствует', cameras: [] },
  { name: 'повторяется', cameras: [camera, camera] },
  { name: 'неполная запись', cameras: [node('Camera', field('AngleX', 20))] },
])('возвращает null при отсутствии однозначной камеры ($name)', async ({ cameras }) => {
  expect(await readInCli(source(...cameras).bytes)).toEqual({ ok: true, referenceView: null });
});

it.each(['corruptZlib', 'extraBytes'] as const)('проверяет полный документ и очищает временные данные при %s', async corrupt => {
  expect(await readInCli(source(camera)[corrupt]())).toEqual({ error: expect.stringMatching(/^Не удалось прочитать B3D\./u) });
});

it('читает поток исходника через фабрику и сохраняет штатный 503 при ошибке ввода-вывода', async () => {
  const { createCadNativeCameraReader } = await import('../../apps/api/src/web/cad-import-process.js');
  const read = createCadNativeCameraReader();
  const bytes = source(camera).bytes;
  expect(await read(Readable.from([bytes.subarray(0, 27), bytes.subarray(27)]))).toEqual({ referenceView: expected });
  async function* invalidStream() {
    yield bytes.subarray(0, 27);
    throw new Error('Внутренний путь хранилища.');
  }
  await expect(read(Readable.from(invalidStream()))).rejects.toMatchObject({ statusCode: 503, message: 'Хранилище CAD временно недоступно.' });
});
