import { expect, it } from 'vitest';
import { offlineAssemblerIdentity, restoreOfflineAssembler } from '../../apps/web/src/offline-session.js';
import type { Session } from '../../apps/web/src/types.js';

const organization = { id: 'assembly-team', name: 'Проверочная бригада' };
const key = '8a'.repeat(32);
const signed: Session = { authenticated: true, demoAvailable: false, role: 'assembler', organization, offlineAssemblerKey: key };

it('запоминает только проверенного сборщика с отдельным ключом хранилища', () => {
  expect(offlineAssemblerIdentity(signed)).toEqual({ key, organization });
  expect(offlineAssemblerIdentity({ ...signed, role: 'master' })).toBeUndefined();
  expect(offlineAssemblerIdentity({ ...signed, mustChangePassword: true })).toBeUndefined();
  expect(offlineAssemblerIdentity({ ...signed, authenticated: false })).toBeUndefined();
  expect(offlineAssemblerIdentity({ ...signed, demoSession: true })).toBeUndefined();
  expect(offlineAssemblerIdentity({ ...signed, offlineAssemblerKey: 'ключ' })).toBeUndefined();
  expect(offlineAssemblerIdentity({ ...signed, organization: undefined })).toBeUndefined();
});

it('создаёт локальный контекст для сохранённого сборщика без данных входа', () => {
  expect(restoreOfflineAssembler({ key, organization })).toEqual(signed);
});
