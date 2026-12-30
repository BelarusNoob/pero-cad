import { dirname, isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { parseJointEnvelope } from '../../../../packages/web-model/src/approval-b3d-assembly-envelope.js';
import { checkDirectory, separate, verifiedFile } from './catalog-files.js';
export { checkDirectory, separate, unchanged, verifiedFile } from './catalog-files.js';

const sha256 = /^[a-f0-9]{64}$/u;
const mm = z.number().finite().positive().max(1_000_000);
const uid = z.number().int().positive().max(0x7fff_ffff);
const item = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/u).refine(id => !['constructor', 'prototype'].includes(id)),
  label: z.string().min(3).max(64).regex(/^[а-яё][а-яё0-9]*(?:[ -][а-яё0-9]+)*$/iu)
    .refine(label => label.replace(/\D/gu, '').length <= 6),
  thicknessMm: mm,
  referenceSha256: z.string().regex(sha256),
  sample: z.object({ ownerUid: uid, faceUid: uid, edgeUid: uid }).strict()
    .refine(sample => new Set(Object.values(sample)).size === 3),
  offsets: z.object({ startMm: mm, endMm: mm }).strict(),
  envelope: z.unknown().transform(parseJointEnvelope).optional(),
}).strict();
const index = z.object({ version: z.literal(1), items: z.array(item).min(1).max(16) }).strict();

export type ProductionKit = z.infer<typeof item> & { indexSha256: string; reference: Buffer };
export type ProductionKitProvider = {
  allowed(owner: string): boolean;
  read(owner: string, thicknessMm: number): Promise<ProductionKit | undefined>;
};

function ensure(valid: unknown): asserts valid {
  if (!valid) throw new Error('Проверьте настройку PERO_APPROVAL3D_KIT и состав библиотеки.');
}

function parseIndex(bytes: Buffer) {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const input = JSON.parse(text, (key, value, context?: { source?: string }) => {
    if (typeof value === 'number') {
      const source = context?.source ?? '';
      ensure(source.length <= 64 && /^\d+(?:\.\d+)?$/u.test(source));
      if (key === 'version' || key.endsWith('Uid')) ensure(/^[1-9]\d*$/u.test(source));
      // Обычная десятичная запись. Допустимы только незначащие нули дробной части.
      const [whole, fraction] = source.split('.');
      const tail = fraction?.replace(/0+$/u, '');
      ensure(String(value) === (tail ? whole + '.' + tail : whole));
    }
    return value;
  });
  const result = index.parse(input);
  // Ни одна строка схемы не содержит двоеточий. Каждый повтор ключа
  // добавляет разделитель, даже если его имя записано через экранирование.
  ensure(text.split(':').length === JSON.stringify(result).split(':').length);
  ensure(new Set(result.items.map(row => row.thicknessMm)).size === result.items.length &&
    new Set(result.items.map(row => row.id)).size === result.items.length);
  return result.items;
}

export function productionKitConfig(
  env: Record<string, string | undefined>, invites: ReadonlyMap<string, string>,
  roots: { staticRoot: string; brandFontsRoot?: string; cadObjectRoot?: string },
): ProductionKitProvider | undefined {
  const { PERO_APPROVAL3D_KIT_DIR: path, PERO_APPROVAL3D_KIT_SHA256: indexSha256,
    PERO_APPROVAL3D_KIT_OWNERS: handles } = env;
  if (path === undefined && indexSha256 === undefined && handles === undefined) return;
  ensure(path && isAbsolute(path) && path === path.trim() &&
    !/^[\\/]{2}|[\x00-\x1f]|[\\/]\.{1,2}(?:[\\/]|$)/u.test(path));
  if (process.platform === 'win32') {
    ensure(/^[a-z]:[\\/]/iu.test(path) && !/[:*?"<>|]|[ .](?:[\\/]|$)/u.test(path.slice(2)));
  }
  const dir = resolve(path);
  ensure(dirname(dir) !== dir && indexSha256 && sha256.test(indexSha256) && handles);
  const excluded = [roots.staticRoot, join(roots.staticRoot, 'assets'), roots.brandFontsRoot, roots.cadObjectRoot]
    .filter((name): name is string => !!name);
  separate(dir, excluded);
  const owners = new Set<string>();
  for (const handle of handles.split(',').map(value => value.trim())) {
    const owner = 'employee:' + handle;
    ensure(/^[\p{L}\p{N}_.-]{1,80}$/u.test(handle) && invites.has(owner) && !owners.has(owner));
    owners.add(owner);
  }
  return Object.freeze({
    allowed: (owner: string) => owners.has(owner),
    async read(owner: string, thicknessMm: number) {
      if (!owners.has(owner)) return;
      try {
        await checkDirectory(dir, excluded);
        const manifest = await verifiedFile(join(dir, 'kit.json'), indexSha256, 64 * 1024);
        const selected = parseIndex(manifest.bytes).find(row => row.thicknessMm === thicknessMm);
        if (!selected) return;
        const hash = selected.referenceSha256;
        const sample = await verifiedFile(join(dir, hash + '.b3d'), hash, 32 * 1024 * 1024);
        await checkDirectory(dir, excluded);
        // Пока загружался образец, администратор мог снять или заменить индекс.
        await Promise.all([manifest.recheck(), sample.recheck()]);
        return { ...selected, indexSha256, reference: sample.bytes };
      } catch {
        throw new Error('Не удалось проверить библиотеку крепежа. Обратитесь к администратору.');
      }
    },
  });
}
