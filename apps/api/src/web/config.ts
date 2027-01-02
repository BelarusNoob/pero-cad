import { isIP } from 'node:net';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { studioSite, type SiteWorkspace } from '../../../../studio/server/site.js';
import { assignment } from '../../../../studio/server/providers.js';
import type { callModel } from '../../../../packages/web-model/src/go.js';
import { approvalProfileConfig, type ApprovalProfileConfig } from './approval3d-model-profiles.js';
import { productionKitConfig, type ProductionKitProvider } from './approval3d-production-catalog.js';
import { runnerConfig, type RunnerProvider } from './approval3d-runner-catalog.js';
import { knowledgeConfig, type KnowledgeProvider } from './approval3d-knowledge-config.js';
import { configureAssemblyPush, type AssemblyPushOptions } from './cad-assembly-push-transport.js';
import type { CadImportConvert, CadNativeCameraReader } from './cad-import-process.js';
import { resolvedPath } from './cad-objects.js';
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
  brandFontsRoot?: string;
  cadObjectRoot?: string;
  studio?: { workspaceId: SiteWorkspace; staticRoot: string; exporter: string; skpConverter?: string;
    profileFor: ReturnType<typeof assignment> };
  convertCadImport?: CadImportConvert;
  readCadNativeCamera?: CadNativeCameraReader;
  assemblyPush?: AssemblyPushOptions;
  callPlannerModel?: typeof callModel;
  approvalProfiles?: ApprovalProfileConfig;
  productionKit?: ProductionKitProvider;
  runners?: RunnerProvider;
  knowledge?: KnowledgeProvider;
  sendConfirmation?: SendConfirmation;
  runtime: WebRuntime;
}

function includesPath(parent: string, child: string) {
  const path = relative(parent, child);
  return path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

function checkCadObjectPaths(cadObjectRoot: string, staticRoot: string) {
  if (!isAbsolute(cadObjectRoot)) throw new Error('BAZIS_CAD_OBJECT_ROOT: нужен абсолютный путь.');
  if (includesPath(staticRoot, cadObjectRoot) || includesPath(cadObjectRoot, staticRoot)) {
    throw new Error('BAZIS_CAD_OBJECT_ROOT: каталог хранилища должен быть отделён от статики сайта.');
  }
}

export async function assertCadObjectRoot(cadObjectRoot: string, staticRoot: string) {
  checkCadObjectPaths(cadObjectRoot, staticRoot);
  const [objects, site, assets] = await Promise.all([
    resolvedPath(cadObjectRoot), resolvedPath(staticRoot), resolvedPath(resolve(staticRoot, 'assets')),
  ]);
  checkCadObjectPaths(objects, site);
  checkCadObjectPaths(objects, assets);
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
  const command = env.BAZIS_B3D_EXPORTER || 'pero-b3d-export';
  const exporter = command.includes('/') || command.includes('\\') ? resolve(root, command) : command;
  const staticRoot = resolve(root, env.BAZIS_WEB_DIST || 'apps/web/dist');
  const configuredBrandFontsRoot = env.BAZIS_WEB_BRAND_FONTS_ROOT?.trim();
  const configuredObjectRoot = env.BAZIS_CAD_OBJECT_ROOT?.trim();
  if (configuredObjectRoot !== undefined) checkCadObjectPaths(configuredObjectRoot, staticRoot);
  const brandFontsRoot = configuredBrandFontsRoot ? resolve(root, configuredBrandFontsRoot) : undefined;
  const cadObjectRoot = configuredObjectRoot === undefined ? undefined : resolve(configuredObjectRoot);
  const local = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/.test(publicOrigin);
  const workspaceId = local ? 'pero-staging' : studioSite(publicUrl)?.workspaceId;
  const approvalProfiles=approvalProfileConfig(env,invites);
  const studio: WebOptions['studio'] = env.PERO_STUDIO_ENABLED === '1' && workspaceId && cadObjectRoot
    ? { workspaceId, staticRoot: resolve(root, 'apps/frontend/dist'), exporter, skpConverter: env.BAZIS_SKP_IMPORTER || undefined,
      profileFor:assignment(env.PERO_STUDIO_ASTRA_OWNERS,invites,approvalProfiles) }
    : undefined;
  if (studio && cadObjectRoot) checkCadObjectPaths(cadObjectRoot, studio.staticRoot);
  const roots = { staticRoot, brandFontsRoot, cadObjectRoot };
  const productionKit = productionKitConfig(env, invites, roots);
  return {
    invites, systemAdministratorOwners, publicOrigin, secureCookies, trustedProxyIp,
    sendConfirmation: registrationMailer(env),
    assemblyPush: configureAssemblyPush(env),
    approvalProfiles,
    productionKit, runners: runnerConfig(env, invites, roots, productionKit),
    knowledge: knowledgeConfig(env, invites, roots),
    demoEnabled: (env.WEB_DEMO_ENABLED ?? env.BAZIS_WEB_DEMO) === '1',
    staticRoot, brandFontsRoot, cadObjectRoot, exporter, studio,
  };
}
