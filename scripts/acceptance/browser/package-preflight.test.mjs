import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { promisify } from 'node:util';

const run = promisify(execFile);

test('loads the release browser package with a shared node_modules and checks fixture bytes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pero-qa-package-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = fileURLToPath(new URL('../', import.meta.url));
  const staged = join(root, 'scripts', 'acceptance');
  await cp(source, staged, { recursive: true, filter: path => basename(path) !== 'node_modules' });
  await symlink(join(source, 'browser', 'node_modules'), join(root, 'node_modules'), 'junction');
  const suite = join(root, 'reference-suite'), file = 'source.png';
  await mkdir(suite);
  const bytes = await readFile(join(source, 'assets', 'specification.png'));
  await writeFile(join(suite, file), bytes);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  await writeFile(join(suite, 'manifest.json'), JSON.stringify({ version: 1, cases: [{ key: 'sample', prompt: 'One cabinet.',
    files: [{ name: file, path: file, type: 'image/png', sha256 }], expected: { rules: [{ label: 'Door', roles: ['front'], count: 1 }] },
  }] }));
  const prepare = () => run(process.execPath, ['scripts/acceptance/browser/package-preflight.mjs', suite], { cwd: root });
  const { stdout } = await prepare();
  assert.match(stdout, /checked 1 references/u);
  await writeFile(join(suite, file), 'different bytes');
  await assert.rejects(prepare, /Reference bytes changed/u);
});
