import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, rmdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyB3dParts } from '../../../../packages/web-model/src/verify-b3d.js';
import type { Scene } from './types.js';

const B3D_LIMIT = 32 * 1024 * 1024;

// Отказ процесса и отклонённый при чтении результат требуют разных действий.
export class B3dOutputError extends Error {
  constructor(message: string, readonly tooLarge = false) {
    super(message);
  }
}

export function b3dExport(executable: string) {
  return async (scene: Scene): Promise<Buffer> => {
    const directory = await mkdtemp(join(tmpdir(), 'pero-b3d-'));
    const file = join(directory, 'revision.b3d');
    try {
      const input = JSON.stringify(scene);
      await new Promise<void>((resolve, reject) => {
        const child = spawn(executable, [file], {
          timeout: 45_000, killSignal: 'SIGKILL', windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'],
        });
        let stderr = '';
        child.stderr.on('data', (chunk: Buffer) => {
          if (stderr.length < 4_096) stderr = (stderr + chunk.toString('utf8')).slice(0, 4_096);
        });
        child.once('error', reject);
        child.stdin.on('error', (error) => {
          if ((error as NodeJS.ErrnoException).code !== 'EPIPE') reject(error);
        });
        child.once('close', (code, signal) => {
          if (code === 0) resolve();
          else reject(new Error(`Экспортёр B3D завершился (${code ?? signal}): ${stderr.trim()}`));
        });
        child.stdin.end(input, 'utf8');
      });
      const output = await stat(file);
      if (!output.isFile() || output.size <= 4 || output.size > B3D_LIMIT) {
        throw new B3dOutputError('Экспортёр B3D вернул файл недопустимого размера.', output.size > B3D_LIMIT);
      }
      const bytes = await readFile(file);
      if (bytes.subarray(0, 4).toString('ascii') !== 'BZ85') {
        throw new B3dOutputError('Экспортёр B3D вернул файл без заголовка BZ85.');
      }
      try {
        verifyB3dParts(bytes, scene);
      } catch (error) {
        throw new B3dOutputError(error instanceof Error ? error.message : 'Не удалось проверить детали B3D.');
      }
      return bytes;
    } finally {
      await rm(file, { force: true });
      await rmdir(directory);
    }
  };
}
