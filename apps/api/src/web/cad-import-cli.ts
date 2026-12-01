import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { importB3d } from '../../../../packages/web-model/src/b3d-import.js';
import { makeGlb } from '../../../../packages/web-model/src/glb.js';

const [folder, sourceName] = process.argv.slice(2);
if (!folder || !sourceName) throw new Error('Укажите рабочий каталог импорта и имя модели.');

try {
  const scene = importB3d(await readFile(join(folder, 'source.b3d')), sourceName);
  const sceneText = JSON.stringify(scene);
  if (Buffer.byteLength(sceneText) > 32 * 1024 * 1024) throw new Error('Сцена превышает 32 МиБ.');
  const glb = makeGlb(scene);
  if (glb.length > 96 * 1024 * 1024) throw new Error('Модель просмотра превышает 96 МиБ.');
  await writeFile(join(folder, 'scene.json'), sceneText, { flag: 'wx', mode: 0o600 });
  await writeFile(join(folder, 'model.glb'), glb, { flag: 'wx', mode: 0o600 });
  process.stdout.write(JSON.stringify({ ok: true }));
} catch (error) {
  const message = error instanceof Error ? error.message.replace(/[\u0000-\u001F]/gu, ' ').slice(0, 350) : '';
  process.stdout.write(JSON.stringify({ error: message ? 'Не удалось прочитать B3D. ' + message : 'Не удалось прочитать B3D.' }));
}
