import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { link, mkdir, mkdtemp, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { digest, WebStore } from '../../apps/api/src/web/storage.js';
import { webConfig, type WebOptions } from '../../apps/api/src/web/config.js';
import { useCadWebFixture } from './cad-web-fixture.js';

const sample = {
  id: 'd'.repeat(24), s: [0, 0, 1, 0, 4, [1]], h: [0, 0, 0, 0], r: 0, n: Array(12).fill(0),
};
const library = JSON.stringify({ version: 1, cards: [{ ...sample, z: [1, 1] }] });
const pilot = JSON.stringify({ version: 1, cards: [sample] });
const item = {
  brand: 'BOYARD', sourceClass: 'table', kind: 'concealed', role: 'drawer', code: 'ZZ999Ax/630',
  nominal: 630, meshes: 11, axisDefinitions: 7, limits: ['mountingUnverified'],
  motion: { kind: 'extension', travel: 515.375, scope: 'drawer' },
};
const internal = { id: 'B90001', format: 'fr3d', profile: '23.15' };
const fileData = JSON.stringify({ version: 1, items: [{ ...item, ...internal }] });
const prefix = 'PERO_APPROVAL3D_MAKER_';
const base = 'PERO_APPROVAL3D_KNOWLEDGE_';
const query = { version: 1, code: item.code };

describe.skipIf(!process.env.BAZIS_WEB_TEST_DATABASE_URL)('Закрытые сведения о фурнитуре через HTTP', () => {
  let provider: WebOptions['knowledge'];
  const { resources, callPlannerModel } = useCadWebFixture(undefined, {
    get mode() { return provider?.mode; },
    get maker() { return provider?.maker; },
    allowed: owner => provider?.allowed(owner) ?? false,
    read: owner => provider!.read(owner),
  });
  let root: string;
  let file: string;
  let main: string;
  let env: Record<string, string>;

  function configure(change: Record<string, string> = {}) {
    provider = webConfig({ ...env, ...change }, root, resources().httpOrigin).knowledge;
  }

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'maker-')));
    for (const name of ['private', 'samples']) await mkdir(join(root, name));
    file = join(root, 'private', 'closed.json');
    main = join(root, 'samples', 'library.json');
    await writeFile(file, fileData);
    await writeFile(main, library);
    env = {
      BAZIS_WEB_INVITES: 'alice:test-invite-alice,bob:test-invite-bob',
      BAZIS_WEB_DIST: join(root, 'site'), BAZIS_WEB_BRAND_FONTS_ROOT: join(root, 'fonts'),
      BAZIS_CAD_OBJECT_ROOT: resources().objectRoot!,
      [base + 'OWNERS']: 'alice', [base + 'MODE']: 'library',
      [base + 'FILE']: main, [base + 'SHA256']: digest(library),
      [prefix + 'FILE']: file, [prefix + 'SHA256']: digest(fileData),
    };
    configure();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (root) await rm(root, { recursive: true, force: true });
  });

  async function search(status: number, body: unknown = query, cookie = resources().alice, path = 'fittings') {
    const response = await fetch(resources().httpOrigin + '/api/web/approval3d/knowledge/' + path, {
      method: 'POST', headers: { cookie, 'Content-Type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
    const text = await response.text();
    expect(response.status, text).toBe(status);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    for (const hidden of [internal.id, 'profile', 'format', 'closed.json', digest(fileData), root, prefix, 'employee:'])
      expect(text).not.toContain(hidden);
    const result: unknown = JSON.parse(text);
    if (status !== 200) expect(result).toEqual({ error: expect.any(String) });
    return result;
  }

  it('показывает разрешённому сотруднику только запрошенные технические сведения', async () => {
    expect(await search(200, { version: 1 })).toEqual({
      version: 1, total: 1, matched: 0, releaseAllowed: false, items: [],
    });
    expect(await search(200)).toEqual({ version: 1, total: 1, matched: 1, releaseAllowed: false, items: [item] });
    expect(await search(200, { ...query, brand: 'HETTICH' })).toMatchObject({ matched: 0, items: [] });
    expect(callPlannerModel).not.toHaveBeenCalled();
  });

  it('проверяет доступ к основной библиотеке и запрещает выдачу в пилоте', async () => {
    await search(401, query, '');
    await search(403, query, resources().bob);
    await search(200);
    await writeFile(main, pilot);
    await search(503);
    configure({ [base + 'MODE']: 'pilot', [base + 'SHA256']: digest(pilot) });
    await search(403);
    expect(await search(200, { version: 1 }, resources().alice, 'search')).toMatchObject({ total: 1 });
  });

  it('проверяет сессию перед выдачей', async () => {
    const login = await resources().app.inject({
      method: 'POST', url: '/api/web/session', payload: { token: 'test-invite-alice' },
    });
    const cookie = login.cookies.map(c => c.name + '=' + c.value).join('; ');
    expect(cookie).not.toBe('');
    const original = WebStore.prototype.session;
    vi.spyOn(WebStore.prototype, 'session').mockImplementationOnce(async function (this: WebStore, hash) {
      const session = await original.call(this, hash);
      await this.deleteSession(hash);
      return session;
    });
    await search(401, query, cookie);
  });

  it('отвергает посторонние параметры, повторы, потерю точности, пути и команды', async () => {
    for (const body of [null, [], {}, { version: 1, limit: 1 }, { ...query, owner: 'alice' }, { ...query, file },
      { ...query, nominal: '630' }, { ...query, token: 'x' }, { ...query, code: 'a1/b.txt\n' },
      { ...query, code: '../f1' }, { ...query, code: 'X1;run' }, { ...query, limit: 7 }, { ...query, brand: 'ALL' },
      '{"version":1,"code":"ZZ1","\\u0063ode":"ZZ2"}', '{"version":1.00000000000000001}',
      '{"version":1,"nominal":630.000000000000001}', '{"version":1,"nominal":63e1}']) await search(400, body);
    await search(400, query, resources().alice, 'fittings?limit=1');
    await search(413, { ...query, name: 'x'.repeat(5000) });
  });

  it('ошибка, замена или удаление справочника фурнитуры не отключает поиск конструкций', async () => {
    await search(200);
    for (const bad of [{ [prefix + 'FILE']: 'relative.json' }, { [prefix + 'SHA256']: '' },
      { [prefix + 'SHA256']: digest(fileData).toUpperCase() }]) {
      configure(bad);
      await search(503);
    }
    configure();
    await search(200);
    const next = join(root, 'next.json');
    await writeFile(next, fileData.replace('ZZ999', 'ZZ998'));
    await rename(next, file);
    await search(503);
    await unlink(file);
    await search(503);
    expect(await search(200, { version: 1 }, resources().alice, 'search')).toMatchObject({ total: 1 });
    delete env[prefix + 'SHA256'];
    delete env[prefix + 'FILE'];
    configure();
    await search(403);
    expect(await search(200, { version: 1 }, resources().alice, 'search')).toMatchObject({ total: 1 });
  });

  it('не использует файл из публичного дерева, хранилища или по ссылке', async () => {
    for (const key of ['BAZIS_WEB_DIST', 'BAZIS_WEB_BRAND_FONTS_ROOT', 'BAZIS_CAD_OBJECT_ROOT']) {
      configure({ [key]: join(root, 'private', 'nested') });
      await search(503);
    }
    configure();
    await search(200);
    const alias = join(root, 'alias');
    await link(file, alias);
    await search(503);
    await unlink(alias);
    await search(200);
    await rename(join(root, 'private'), join(root, 'moved'));
    await symlink(join(root, 'moved'), join(root, 'private'), 'junction');
    await search(503);
  });

  it('при смене набора или разрешений открывает редакцию без скрытых сведений поставщика', async () => {
    const { httpOrigin, alice } = resources();
    const api = httpOrigin + '/api/web/approval3d/';
    const image = await sharp({ create: { width: 40, height: 30, channels: 3, background: '#bbccdd' } }).png().toBuffer();
    const spec = { name: 'Тумба', size: [600, 750, 700],
      cabinets: [{ id: 'box', sections: [{ rows: [{ kind: 'drawer', count: 2 }] }] }] };
    callPlannerModel.mockResolvedValue({ role: 'assistant', content: JSON.stringify({ spec }) });
    const response = await fetch(api + 'turn', {
      method: 'POST', headers: { cookie: alice, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
      body: JSON.stringify({
        quick: false, instruction: 'Тумба с выдвижными ящиками. Нужны направляющие скрытого монтажа BOYARD ' + item.code,
        images: [{ name: 'Фото.png', mime: 'image/png', data: image.toString('base64') }],
      }),
    });
    const data = await response.json();
    expect(response.status, data.error).toBe(200);
    const { id, currentId, revision } = data.project;
    expect(revision.knowledge?.fittings).toMatchObject({ status: 'supplied', items: [item] });
    const prompt = JSON.stringify(callPlannerModel.mock.calls[0][0].messages);
    expect(prompt).toContain('mountingUnverified');
    expect(prompt).not.toContain(internal.id);
    async function selected() {
      const res = await fetch(api + 'projects/' + id + '?revisionId=' + currentId, { headers: { cookie: alice } });
      expect(res.status).toBe(200);
      const project = (await res.json()).project;
      expect(project.revision.scene.size).toEqual(spec.size);
      return project.revision.knowledge?.fittings;
    }
    expect(await selected()).toEqual(revision.knowledge.fittings);
    configure({ [base + 'OWNERS']: 'bob' });
    expect(await selected()).toBeUndefined();
    configure({ [base + 'MODE']: 'pilot', [base + 'SHA256']: digest(pilot) });
    expect(await selected()).toBeUndefined();
    const replacement = fileData.replace('515.375', '516.375');
    await writeFile(file, replacement);
    configure({ [prefix + 'SHA256']: digest(replacement) });
    expect(await selected()).toBeUndefined();
    await unlink(file);
    expect(await selected()).toBeUndefined();
    expect(callPlannerModel).toHaveBeenCalledTimes(1);
  });
});
