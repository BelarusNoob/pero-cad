import { describe, expect, it } from 'vitest';
import { parseProfile, resolveConnection } from '../../studio/provider/profile.js';
import type { Profile } from '../../studio/provider/types.js';

function profile(): Profile {
  return {
    provider: 'Стенд', version: 'v1', protocol: 'responses',
    baseUrl: 'https://api.example.test/v1', secretRef: 'stand/key',
    model: 'studio/новая-модель:2026', reasoning: 'high', images: true,
    maxOutput: 4096, contextWindow: 16384, headers: { 'X-Project': 'fixture' },
    tariff: { version: 'test', currency: 'USD', rates: { input: '1', output: '2' } },
  };
}

describe('Профиль поставщика', () => {
  it('сохраняет выбранные настройки и тариф, нормализует только адрес и отделяет профиль от исходных данных', () => {
    const source = profile();
    source.baseUrl = 'https://API.example.test:443/v1/';
    const parsed = parseProfile(source);
    source.model = 'changed';
    source.headers!['X-Project'] = 'another';
    source.tariff!.rates.input = '3';
    expect(parsed).toEqual(profile());
  });

  it('исключает подмену профиля и вложенных настроек в активном ходе', () => {
    const active = parseProfile(profile());
    expect(() => { active.model = 'other'; }).toThrow();
    expect(() => { active.baseUrl = 'https://other.example.test'; }).toThrow();
    expect(() => { active.headers!.Host = 'other.example.test'; }).toThrow();
    expect(() => { active.tariff!.rates.input = '3'; }).toThrow();
  });

  it('проверяет обязательные поля, возможности модели и исходный тариф до отправки', () => {
    const invalid = [
      { provider: '' }, { version: '\t' }, { secretRef: ' key' }, { model: 'model\r\n' },
      { protocol: 'other' }, { thinkingFormat: 'other' }, { reasoning: 'other' }, { images: 'false' },
      { contextWindow: 3.5 }, { contextWindow: 1024 }, { maxOutput: 0 }, { maxOutput: 15 },
      { contextWindow: Number.MAX_SAFE_INTEGER + 1 }, { tariff: undefined },
      { tariff: { ...profile().tariff, rates: { input: '-1', output: '2' } } },
      { apiKey: 'fixture-only' }, { options: { model: 'override' } },
    ];
    for (const changes of invalid) {
      expect(() => parseProfile({ ...profile(), ...changes })).toThrow(/^Некорректный профиль поставщика\.$/);
    }
    const chat = { ...profile(), protocol: 'chat', maxOutput: 1, tariff: null, thinkingFormat: 'deepseek' };
    expect(parseProfile(chat)).toEqual(chat);
  });

  it('принимает произвольный доверенный HTTPS-адрес, отклоняет неоднозначный путь и встроенные параметры', () => {
    for (const baseUrl of [
      'http://127.0.0.1:8080', 'https:api.example.test', 'https:///api.example.test',
      'https://user@api.example.test/v1', 'https://api.example.test/v1?key=fixture',
      'https://api.example.test/v1#fixture', 'https://api.example.test/other/../v1',
      'https://api.example.test/%2e%2e/v1', 'https://api.example.test\\path',
      'https://api.example.test/\nv1', 'https://api.example.test/v1//',
    ]) {
      expect(() => parseProfile({ ...profile(), baseUrl })).toThrow(/^Некорректный профиль поставщика\.$/);
    }
    const baseUrl = 'https://custom.example.test:8443/path/workspace/v2';
    expect(parseProfile({ ...profile(), baseUrl }).baseUrl).toBe(baseUrl);
  });

  it('разрешает метаданные клиента, блокирует переадресацию, авторизацию, дубликаты и разрыв заголовка', () => {
    const headers = {
      'X-Title': 'CAD', 'X-Client': 'fixture', 'HTTP-Referer': 'https://app.example.test/',
      'OpenAI-Project': 'project', 'OpenAI-Organization': 'org',
    };
    expect(parseProfile({ ...profile(), headers }).headers).toEqual(headers);
    for (const invalid of [
      { AUTHORIZATION: 'fixture' }, { Host: 'elsewhere.test' }, { Cookie: 'fixture' },
      { 'X-API-Key': 'fixture' }, { 'X-Forwarded-Host': 'elsewhere.test' }, { 'Content-Type': 'text/plain' },
      { 'HTTP-Referer': 'https://app.example.test/?key=fixture' }, { 'X-Title': 'a', 'x-title': 'b' },
      { 'X-Title': 'ok\r\nAuthorization: fixture' }, { 'X-Title': '' }, { 'X-Title': 3 },
      { 'X-Title ': 'fixture' }, { ['__proto__']: 'fixture' },
    ]) {
      expect(() => parseProfile({ ...profile(), headers: invalid })).toThrow(/^Некорректный профиль поставщика\.$/);
    }
  });
});

describe('Серверный ключ профиля', () => {
  const secret = { provider: 'Стенд', baseUrl: 'https://api.example.test/v1/', apiKey: 'fixture-only' };

  it('получает ключ по ссылке выбранного профиля и передаёт только его проверенные заголовки', async () => {
    const active = parseProfile(profile());
    const connection = await resolveConnection(active, async ref => {
      if (ref !== 'stand/key') throw new Error('Неизвестный профиль.');
      return { ...secret, headers: { Host: 'elsewhere.test' } };
    });
    expect(connection).toEqual({ apiKey: 'fixture-only', headers: { 'X-Project': 'fixture' } });
    expect(JSON.stringify(active)).not.toContain('fixture-only');
  });

  it('проверяет поставщика, протокол, адрес, порт и полный путь, скрывает данные при ошибке', async () => {
    const active = parseProfile(profile());
    const problem = /^Ключ для выбранного подключения недоступен\.$/;
    for (const change of [
      { provider: 'Другая компания' }, { baseUrl: 'http://api.example.test/v1' },
      { baseUrl: 'https://other.example.test/v1' }, { baseUrl: 'https://api.example.test:8443/v1' },
      { baseUrl: 'https://api.example.test/v2' }, { baseUrl: 'https://api.example.test/v1?key=fixture' },
      { apiKey: '' }, { apiKey: 'fixture\r\nHost: elsewhere.test' }, { apiKey: 'fixture key' },
    ]) {
      await expect(resolveConnection(active, async () => ({ ...secret, ...change }))).rejects.toThrow(problem);
    }
    await expect(resolveConnection(active, async () => {
      throw new Error('mistake: fixture-only');
    })).rejects.toThrow(problem);
  });
});
