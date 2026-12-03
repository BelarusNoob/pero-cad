import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { importB3dFileWithNativeMeshes } from '../../../../packages/web-model/src/b3d-import.js';
import { makeGlb } from '../../../../packages/web-model/src/glb.js';

const [folder, sourceName, scratchFile] = process.argv.slice(2);
if (!folder || !sourceName || !scratchFile) throw new Error('Укажите рабочий каталог, имя модели и путь распаковки.');
const storageErrors = new Set(['EACCES', 'EDQUOT', 'EIO', 'EMFILE', 'ENFILE', 'ENOENT', 'ENOSPC', 'EPERM', 'EROFS']);

try {
  const { scene, nativeMeshes } = await importB3dFileWithNativeMeshes(join(folder, 'source.b3d'), scratchFile, sourceName);
  const sceneText = JSON.stringify(scene);
  if (Buffer.byteLength(sceneText) > 32 * 1024 * 1024) throw new Error('Сцена превышает 32 МиБ.');
  const glb = makeGlb(scene, undefined, nativeMeshes);
  await writeFile(join(folder, 'scene.json'), sceneText, { flag: 'wx', mode: 0o600 });
  await writeFile(join(folder, 'model.glb'), glb, { flag: 'wx', mode: 0o600 });
  process.stdout.write(JSON.stringify({ ok: true }));
} catch (error) {
  const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
  if (code && storageErrors.has(code)) process.stdout.write(JSON.stringify({ storageUnavailable: true }));
  else {
    const message = error instanceof Error ? error.message.replace(/[\u0000-\u001F]/gu, ' ').slice(0, 350) : '';
    process.stdout.write(JSON.stringify({ error: message ? 'Не удалось прочитать B3D. ' + message : 'Не удалось прочитать B3D.' }));
  }
}
