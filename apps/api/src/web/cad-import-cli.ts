import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const [folder, sourceName, scratchFile, mode = 'import'] = process.argv.slice(2);
if (!folder || !sourceName || !scratchFile) throw new Error('Укажите рабочий каталог, имя модели и путь распаковки.');
const storageErrors = new Set(['EACCES', 'EDQUOT', 'EIO', 'EMFILE', 'ENFILE', 'ENOENT', 'ENOSPC', 'EPERM', 'EROFS']);

try {
  const source = join(folder, 'source.b3d');
  if (mode === 'camera') {
    const [{ readNativeCameraFile }, { readB3dCamera }] = await Promise.all([
      import('../../../../packages/web-model/src/native-artifact.js'), import('../../../../packages/web-model/src/b3d-camera.js'),
    ]);
    const referenceView = readB3dCamera(await readNativeCameraFile(source, scratchFile)) ?? null;
    process.stdout.write(JSON.stringify({ ok: true, referenceView }));
  } else {
    const [{ importB3dFileWithNativeMeshes }, { makeGlb }] = await Promise.all([
      import('../../../../packages/web-model/src/b3d-import.js'), import('../../../../packages/web-model/src/glb.js'),
    ]);
    const { scene, nativeMeshes } = await importB3dFileWithNativeMeshes(source, scratchFile, sourceName);
    const sceneText = JSON.stringify(scene);
    if (Buffer.byteLength(sceneText) > 32 * 1024 * 1024) throw new Error('Сцена превышает 32 МиБ.');
    const glb = makeGlb(scene, undefined, nativeMeshes);
    await writeFile(join(folder, 'scene.json'), sceneText, { flag: 'wx', mode: 0o600 });
    await writeFile(join(folder, 'model.glb'), glb, { flag: 'wx', mode: 0o600 });
    process.stdout.write(JSON.stringify({ ok: true }));
  }
} catch (error) {
  const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
  if (code && storageErrors.has(code)) process.stdout.write(JSON.stringify({ storageUnavailable: true }));
  else {
    const message = error instanceof Error ? error.message.replace(/[\u0000-\u001F]/gu, ' ').slice(0, 350) : '';
    process.stdout.write(JSON.stringify({ error: message ? 'Не удалось прочитать B3D. ' + message : 'Не удалось прочитать B3D.' }));
  }
}
