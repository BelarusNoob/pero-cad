import { link, mkdir, mkdtemp, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { digest, WebStore } from '../../apps/api/src/web/storage.js';
import { webConfig, type WebOptions } from '../../apps/api/src/web/config.js';
import { useCadWebFixture } from './cad-web-fixture.js';

const card = {
  id: 'a'.repeat(24), s: [0, 0, 0, 0, 9, [0]], h: [0, 0, 0, 0], r: 0,
  n: [1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], b: [1, 1200, 18, 640],
  p: [[10, 3, 3, 18, 0, 0, [0, 0, 0], [1200, 18, 640], 1200, 640]],
};
const source = 'b'.repeat(20);
const library = JSON.stringify({ version: 1, cards: [{ ...card, z: [1, 1], l: [[source]] }] });
const pilotId = 'c'.repeat(24);
const pilot = JSON.stringify({ version: 1, cards: [{ ...card, id: pilotId }] });
const query = { version: 1, family: 'desk' };
const prefix = 'PERO_APPROVAL3D_KNOWLEDGE_';

describe.skipIf(!process.env.BAZIS_WEB_TEST_DATABASE_URL)('Закрытый поиск конструкций через HTTP и PostgreSQL', () => {
  let provider: WebOptions['knowledge'];
  const { resources, callPlannerModel } = useCadWebFixture(undefined, {
    get mode() { return provider?.mode; },
    allowed: owner => provider?.allowed(owner) ?? false,
    read: owner => provider!.read(owner),
  });
  let root: string;
  let file: string;
  let env: Record<string, string>;

  function configure(change: Record<string, string> = {}) {
    provider = webConfig({ ...env, ...change }, root, resources().httpOrigin).knowledge;
  }

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'knowledge-test-')));
    await mkdir(join(root, 'private'));
    file = join(root, 'private', 'sample-index.json');
    await writeFile(file, library);
    env = {
      BAZIS_WEB_INVITES: 'alice:test-invite-alice,bob:test-invite-bob,reviewer:test-invite-reviewer',
      BAZIS_WEB_DIST: join(root, 'site'), BAZIS_WEB_BRAND_FONTS_ROOT: join(root, 'fonts'),
      BAZIS_CAD_OBJECT_ROOT: resources().objectRoot!,
      [prefix + 'OWNERS']: 'reviewer, alice', [prefix + 'FILE']: file,
      [prefix + 'SHA256']: digest(library), [prefix + 'MODE']: 'library',
    };
    configure();
    // Процесс может обслуживать другой экземпляр сайта. Его окружение не заменяет webConfig.
    for (const [key, value] of Object.entries(env)) if (key.startsWith(prefix)) vi.stubEnv(key, value);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    if (root) await rm(root, { recursive: true, force: true });
  });

  async function search(status: number, body: unknown = query, cookie = resources().alice, suffix = '') {
    const response = await fetch(resources().httpOrigin + '/api/web/approval3d/knowledge/search' + suffix, {
      method: 'POST', headers: { cookie, 'Content-Type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
    const text = await response.text();
    expect(response.status, text).toBe(status);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    for (const hidden of [source, 'sample-index', digest(library), digest(pilot), prefix, 'reviewer', 'employee:'])
      expect(text).not.toContain(hidden);
    const result: unknown = JSON.parse(text);
    if (status !== 200) expect(result).toEqual({ error: expect.any(String) });
    return result;
  }

  it('показывает сотруднику только сводку или подходящий образец без вызова ИИ', async () => {
    vi.stubEnv(prefix + 'OWNERS', 'bob');
    expect(await search(200, { version: 1 })).toMatchObject({
      version: 1, total: 1, matched: 0, releaseAllowed: false, items: [], overview: expect.any(Object),
    });
    expect(await search(200)).toMatchObject({
      version: 1, total: 1, matched: 1, releaseAllowed: false, items: [{ id: card.id }],
    });
    expect(callPlannerModel).not.toHaveBeenCalled();
  });

  it('не принимает чужую сессию, подмену владельца или общее разрешение', async () => {
    await search(401, query, '');
    await search(403, query, resources().bob);
    for (const value of ['*', 'alice,*', 'alice,,bob', 'alice,alice', 'alice,unknown', 'employee:alice', '']) {
      configure({ [prefix + 'OWNERS']: value });
      await search(403);
    }
    provider = undefined;
    await search(403);
    const { httpOrigin, alice } = resources();
    expect((await fetch(httpOrigin + '/api/web/approval3d/projects', { headers: { cookie: alice } })).status).toBe(200);
  });

  it('отказывает, если сессию отозвали после первой проверки', async () => {
    const login = await resources().app.inject({
      method: 'POST', url: '/api/web/session', payload: { token: 'test-invite-alice' },
    });
    const cookie = login.cookies.map(({ name, value }) => name + '=' + value).join('; ');
    expect(cookie).not.toBe('');
    const original = WebStore.prototype.session;
    vi.spyOn(WebStore.prototype, 'session').mockImplementationOnce(async function (this: WebStore, hash) {
      const session = await original.call(this, hash);
      await this.deleteSession(hash);
      return session;
    });
    await search(401, query, cookie);
  });

  it('отклоняет посторонние параметры, неизвестные коды и неверные типы', async () => {
    for (const body of ['{"version":', '{"version":1,"width":200,"width":300}',
      '{"version":1,"doors":2.000000000000000001}', null, [], {}, { version: 2 },
      { version: 1, limit: 1 }, { ...query, limit: 9 },
      { ...query, width: '1200' }, { ...query, family: 'any' }, { ...query, mechanism: [] },
      { ...query, owner: 'employee:alice' }, { ...query, file }, { ...query, mode: 'pilot' },
      { ...query, sha256: digest(library) }, { ...query, source }]) await search(400, body);
    await search(400, query, resources().alice, '?owner=alice');
    await search(413, { ...query, data: 'x'.repeat(8192) });
  });

  it('отключает поиск при неверной конфигурации, повреждении или потере файла', async () => {
    await search(200);
    for (const [key, value] of [['FILE', 'sample-index.json'], ['SHA256', digest(library).toUpperCase()],
      ['MODE', 'all'], ['MODE', ''], ['SHA256', '']]) {
      configure({ [prefix + key]: value });
      await search(503);
    }
    configure();
    await writeFile(file, pilot);
    await search(503);
    await unlink(file);
    await search(503);
  });

  it('не смешивает режимы при смене набора и не ищет в рабочем при отказе пилотного', async () => {
    await search(200);
    configure({ [prefix + 'MODE']: 'pilot' });
    await search(503);
    await writeFile(file, pilot);
    configure({ [prefix + 'MODE']: 'pilot', [prefix + 'SHA256']: digest(pilot) });
    expect(await search(200)).toMatchObject({ total: 1, items: [{ id: pilotId }] });
    configure({ [prefix + 'SHA256']: digest(pilot) });
    await search(503);
  });

  it('сохраняет признак пилота даже при неполной настройке', async () => {
    provider = webConfig({ [prefix + 'MODE']: 'pilot' }, root, resources().httpOrigin).knowledge;
    expect(provider?.mode).toBe('pilot');
    await search(403);
    configure({ [prefix + 'MODE']: 'pilot', [prefix + 'FILE']: '' });
    expect(provider?.mode).toBe('pilot');
    await search(503);
  });

  it('отвергает потерю точности в зазорах и других замерах', async () => {
    await search(200, '{"version":1,"gap":0.000,"width":1200.50}');
    for (const fields of ['"gap":1e-500', '"gap":-1e-500', '"bottom":8.0000000000000001', '"width":12000.0000000000001'])
      await search(400, '{"version":1,' + fields + '}');
  });

  it('не читает файл из дерева сайта, шрифтов и хранилища или их общего родителя', async () => {
    for (const key of ['BAZIS_WEB_DIST', 'BAZIS_WEB_BRAND_FONTS_ROOT', 'BAZIS_CAD_OBJECT_ROOT']) {
      for (const path of [join(root, 'private'), join(root, 'private', 'nested')]) {
        configure({ [key]: path });
        await search(503);
      }
    }
  });

  it('перепроверяет ссылки на каталог и файл даже после успешного поиска', async () => {
    await search(200);
    const alias = join(root, 'alias.json');
    await link(file, alias);
    await search(503);
    await unlink(alias);
    await search(200);
    await mkdir(join(root, 'site'));
    await symlink(join(root, 'private'), join(root, 'site', 'assets'), 'junction');
    await search(503);
    await rm(join(root, 'site'), { recursive: true });
    await search(200);
    await rename(join(root, 'private'), join(root, 'moved'));
    await symlink(join(root, 'moved'), join(root, 'private'), 'junction');
    await search(503);
  });
});
