import { isIP } from 'node:net';
import { resolve } from 'node:path';
import type { callModel } from '../../../../packages/web-model/src/go.js';
import type { CadImportConvert } from './cad-import-process.js';
import { registrationMailer, type SendConfirmation } from './registration-mail.js';
import { digest } from './storage.js';
import type { WebRuntime } from './types.js';

export interface WebOptions {
  demoEnabled: boolean;
  demoRecipeVersion: number;
  invites: ReadonlyMap<string, string>;
  systemAdministratorOwners?: ReadonlySet<string>;
  publicOrigin?: string;
  trustedProxyIp?: string;
  secureCookies: boolean;
  staticRoot: string;
  convertCadImport?: CadImportConvert;
  callPlannerModel?: typeof callModel;
  sendConfirmation?: SendConfirmation;
  runtime: WebRuntime;
}

export function webConfig(env: Record<string, string>, root: string, publicUrl: string) {
  const invites = new Map<string, string>();
  const hashes = new Set<string>();
  for (const entry of (env.BAZIS_WEB_INVITES ?? '').split(',').map((value) => value.trim()).filter(Boolean)) {
    const separator = entry.indexOf(':');
    const handle = entry.slice(0, separator).trim();
    const secret = entry.slice(separator + 1).trim();
    const owner = `employee:${handle}`;
    if (separator < 1 || !/^[\p{L}\p{N}_.-]{1,80}$/u.test(handle) || !secret || secret.length > 256) {
      throw new Error('BAZIS_WEB_INVITES: ожидается список идентификатор:ключ через запятую.');
    }
    const hash = digest(secret);
    if (invites.has(owner) || hashes.has(hash)) {
      throw new Error('BAZIS_WEB_INVITES: идентификаторы и ключи должны быть уникальны.');
    }
    invites.set(owner, hash);
    hashes.add(hash);
  }
  const systemAdministratorOwners = new Set<string>();
  for (const handle of (env.BAZIS_WEB_SYSADMIN_HANDLES ?? '').split(',').map(value => value.trim()).filter(Boolean)) {
    const owner = `employee:${handle}`;
    if (!invites.has(owner)) throw new Error('BAZIS_WEB_SYSADMIN_HANDLES: у каждого администратора должно быть настроенное приглашение.');
    systemAdministratorOwners.add(owner);
  }
  const publicOrigin = new URL(publicUrl).origin;
  const proxyIp = env.BAZIS_WEB_PROXY_IP?.trim();
  const trustedProxyIp = proxyIp && isIP(proxyIp) ? proxyIp : undefined;
  if (proxyIp && !trustedProxyIp) console.warn('Сайт: BAZIS_WEB_PROXY_IP должен содержать один IP-адрес.');
  const secureCookies = env.BAZIS_WEB_SESSION_SECURE
    ? env.BAZIS_WEB_SESSION_SECURE === '1'
    : new URL(publicOrigin).protocol === 'https:';
  const exporter = env.BAZIS_B3D_EXPORTER || 'pero-b3d-export';
  return {
    invites, systemAdministratorOwners, publicOrigin, secureCookies, trustedProxyIp,
    sendConfirmation: registrationMailer(env),
    demoEnabled: (env.WEB_DEMO_ENABLED ?? env.BAZIS_WEB_DEMO) === '1',
    staticRoot: resolve(root, env.BAZIS_WEB_DIST || 'apps/web/dist'),
    exporter: exporter.includes('/') || exporter.includes('\\') ? resolve(root, exporter) : exporter,
  };
}
