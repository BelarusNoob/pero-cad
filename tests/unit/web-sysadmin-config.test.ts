import { describe, expect, it } from 'vitest';
import { webConfig } from '../../apps/api/src/web/config.js';

const invites = { BAZIS_WEB_INVITES: 'director:synthetic-director,employee:synthetic-employee' };
const origin = 'http://127.0.0.1:8787';

describe('настройка системного администратора PERO CAD', () => {
  it('выдаёт роль только указанному приглашению', () => {
    expect([...webConfig({ ...invites, BAZIS_WEB_SYSADMIN_HANDLES: ' director ' }, process.cwd(), origin).systemAdministratorOwners])
      .toEqual(['employee:director']);
  });

  it('не выводит роль из одного факта наличия приглашения', () => {
    expect(webConfig(invites, process.cwd(), origin).systemAdministratorOwners.size).toBe(0);
  });

  it('отклоняет неизвестный идентификатор администратора', () => {
    expect(() => webConfig({ ...invites, BAZIS_WEB_SYSADMIN_HANDLES: 'another' }, process.cwd(), origin))
      .toThrow('BAZIS_WEB_SYSADMIN_HANDLES');
  });
});
