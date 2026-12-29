import multipart from '@fastify/multipart';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { calculateProductionChecks, calculateProductionSheet, defaultDecorCatalog } from '@bazis/web-model';
import { applyImportedMotion, importedMotionChangeSchema } from '../../../../packages/web-model/src/imported-motion.js';
import { accountPassword, canonicalEmail, createAuthThrottle, hashAccountPassword, verifyAccountPassword } from './account-auth.js';
import { AccountStore, accountOwnerKey } from './account-store.js';
import { ActivityFeed } from './activity.js';
import { streamActivity } from './activity-stream.js';
import { registerApproval3dEngineeringRoutes } from './approval3d-engineering-routes.js';
import { registerApproval3dAssemblyRoutes } from './approval3d-assembly-routes.js';
import { registerApproval3dProductionRoutes } from './approval3d-production-routes.js';
import { registerRunnerRoutes } from './approval3d-runner-routes.js';
import { registerRunnerAssemblyRoutes } from './approval3d-runner-assembly-routes.js';
import { createApprovalExportGate } from './approval3d-export-gate.js';
import { Approval3dEngineeringStore } from './approval3d-engineering-store.js';
import { registerApproval3dRoutes } from './approval3d-routes.js';
import { createApprovalModels } from './approval3d-model-runtime.js';
import { registerApproval3dShareRoutes } from './approval3d-share-routes.js';
import { Approval3dShareStore } from './approval3d-share-store.js';
import { Approval3dStore } from './approval3d-store.js';
import { buildBazisPackage } from './bazis-package.js';
import { renderBazisOpenModelScript } from './bazis-export-open-script.js';
import { registerAssemblyDocumentRoutes } from './cad-assembly-document-routes.js';
import { registerCadAssemblyFeedbackRoutes } from './cad-assembly-feedback-routes.js';
import { CadAssemblyFeedbackStore } from './cad-assembly-feedback-store.js';
import { registerCadAssemblyPushRoutes } from './cad-assembly-push-routes.js';
import { CadAssemblyPushStore } from './cad-assembly-push-store.js';
import { createCadAssemblyPushWorker } from './cad-assembly-push-worker.js';
import { registerCadAssemblyRoutes } from './cad-assembly-routes.js';
import { CadAssemblyStore } from './cad-assembly-store.js';
import { compressGlbOnSend } from './cad-asset-encoding.js';
import { registerCadCuttingRoutes } from './cad-cutting-routes.js';
import { CadCuttingStore } from './cad-cutting-store.js';
import { createCadNativeCameraReader } from './cad-import-process.js';
import { createCadImportGate, createCadImportWorker } from './cad-import-worker.js';
import { registerCadLabelRoutes } from './cad-label-routes.js';
import { CadLabelStore } from './cad-label-store.js';
import { registerCadLibraryRoutes } from './cad-library-routes.js';
import { CadLibraryStore } from './cad-library-store.js';
import { CadObjects } from './cad-objects.js';
import { ownerAppearanceChanges, ownerAppearanceImageHash, prepareImportedOwnerAppearance } from './cad-owner-appearance.js';
import { registerCadPartDrawingRoutes } from './cad-part-drawing-routes.js';
import { registerCadPlannerRoutes } from './cad-planner-routes.js';
import { CadPlannerSources } from './cad-planner-sources.js';
import { CadPlannerStore } from './cad-planner-store.js';
import { CadReviewEvents } from './cad-review-events.js';
import { registerCadReviewStageRoutes } from './cad-review-stage-routes.js';
import { CadReviewStageStore } from './cad-review-stage-store.js';
import { CadReviewStore, type CadGuestReview, type CadReviewCommentView, type ReviewAudience, type ReviewOwnerAccess } from './cad-review-store.js';
import { registerCadSketchRoutes } from './cad-sketch-routes.js';
import { CadSketchStore } from './cad-sketch-store.js';
import { CAD_UPLOAD_LIMIT, CadStore, type CadSourceFormat } from './cad-store.js';
import { registerCadTextureFolderRoutes } from './cad-texture-folder.js';
import { registerCadUploadRoutes } from './cad-upload-routes.js';
import { CadUploadStore } from './cad-upload-store.js';
import { assertCadObjectRoot, type WebOptions } from './config.js';
import { registerDecorsRoutes } from './decors-route.js';
import { registerReleaseRetentionRoute } from './release-retention.js';
import { digest, LEGACY_DEMO_OWNER, PUBLIC_DEMO_OWNER, WebStore } from './storage.js';
import type { Session } from './storage.js';
import { LEGACY_GLM_MODEL, WebError } from './types.js';
import type { DimensionReviewCommand, ImageMime, ReferenceMode, Scene, Upload } from './types.js';
import { createWebWorker } from './worker.js';
import { cadUploadSourceName, disposition, id, requestKey, stringValue } from './web-input.js';

const SESSION_COOKIE = 'pero_web_session';
const DEMO_COOKIE = 'pero_web_demo';
const SESSION_SECONDS = 7 * 24 * 60 * 60;
const DEMO_SESSION_SECONDS = 24 * 60 * 60;
const IMAGE_LIMIT = 8 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const PNG_END = Buffer.from([0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130]);
const JPEG_END = Buffer.from([0xff, 0xd9]);
const PUBLIC_DEMO: Session = { kind: 'demo', owner_key: PUBLIC_DEMO_OWNER };
const legacyDemo = new RegExp(LEGACY_DEMO_OWNER);

function cookie(request: FastifyRequest, name: string): string | undefined {
  const entry = request.headers.cookie?.split(';').map((part) => part.trim())
    .find((part) => part.startsWith(`${name}=`));
  return entry?.slice(name.length + 1);
}

function cookieHash(request: FastifyRequest): string | undefined {
  const token = cookie(request, SESSION_COOKIE);
  return token && /^[A-Za-z0-9_-]{43}$/.test(token) ? digest(token) : undefined;
}

function sessionCookie(reply: FastifyReply, name: string, token: string, maxAge: number, secure: boolean) {
  reply.header('Set-Cookie', `${name}=${token}; Path=/api/web; Max-Age=${maxAge}; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`);
}

function imageType(bytes: Buffer): ImageMime | null {
  if (bytes.length >= 45 && bytes.subarray(0, 8).equals(PNG_SIGNATURE) && bytes.subarray(-12).equals(PNG_END) &&
      bytes.readUInt32BE(8) === 13 && bytes.toString('ascii', 12, 16) === 'IHDR' &&
      bytes.readUInt32BE(16) > 0 && bytes.readUInt32BE(20) > 0) return 'image/png';
  if (bytes.length >= 12 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff &&
      bytes.lastIndexOf(JPEG_END) > 3) return 'image/jpeg';
  return null;
}

function chatPreferences(modelId: unknown, mode: unknown): { modelId?: string; referenceMode: ReferenceMode } {
  if (mode !== undefined && mode !== 'text-only' && mode !== 'with-references') {
    throw new WebError(400, 'Выберите режим «Только текст» или «С референсами».');
  }
  return {
    modelId: modelId === undefined ? undefined : stringValue(modelId, 'модель для сообщения', 180),
    referenceMode: mode ?? 'with-references',
  };
}

function dimensionReview(fields: { reviewId?: unknown; reviewVersion?: unknown; reviewAction?: unknown }): DimensionReviewCommand | undefined {
  const { reviewId, reviewVersion, reviewAction } = fields;
  if (reviewId === undefined && reviewVersion === undefined && reviewAction === undefined) return;
  if (reviewAction !== 'confirm' && reviewAction !== 'decline' && reviewAction !== 'revise' && reviewAction !== 'prepare')
    throw new WebError(400, 'Укажите действие согласования размеров.');
  const version = typeof reviewVersion === 'string' && /^\d+$/u.test(reviewVersion) ? Number(reviewVersion) : reviewVersion;
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version > 2_147_483_647 ||
      (reviewAction === 'prepare' ? version !== 0 : version < 1)) throw new WebError(400, 'Укажите версию предложения размеров.');
  return { action: reviewAction, id: id(stringValue(reviewId, 'предложение размеров', 36), 'Предложение размеров не найдено.'), version };
}

const reviewMessage = { confirm: 'Подтверждаю размеры.', decline: 'Нужно уточнить размеры.', prepare: 'Подготовить согласование размеров.' } as const;
function messageText(input: unknown, images: readonly Upload[], review?: DimensionReviewCommand) {
  const blank = input === undefined || typeof input === 'string' && input.trim() === '';
  if (!review || review.action === 'revise') return blank && images.length ? '' : stringValue(input, 'текст сообщения', 8_000);
  if (images.length) throw new WebError(400, 'Для новых изображений выберите уточнение размеров.');
  if (blank) return reviewMessage[review.action];
  const value = stringValue(input, 'текст сообщения', 8_000);
  if (review.action === 'confirm' && !/^(?:да(?:\s*,?\s+(?:построить|подтверждаю))?|подтверждаю(?:\s+размеры)?|(?:строй|построй)\s+по\s+этим\s+размерам)[.!?]*$/iu.test(value))
    throw new WebError(400, 'Отправьте поправку отдельным сообщением и подтвердите обновлённые размеры.');
  if (review.action !== 'confirm' && value !== reviewMessage[review.action])
    throw new WebError(400, 'Отправьте текст поправки как уточнение размеров.');
  return value;
}

async function chatInput(request: FastifyRequest, staging?: string) {
  if (!staging) {
    const body = request.body as { text?: unknown; modelId?: unknown; referenceMode?: unknown;
      reviewId?: unknown; reviewVersion?: unknown; reviewAction?: unknown } | undefined;
    const review = dimensionReview(body ?? {});
    return {
      text: messageText(body?.text, [], review), images: [], review,
      ...chatPreferences(body?.modelId, body?.referenceMode),
    };
  }
  const fields = new Map<string, unknown>();
  const images: Upload[] = [];
  for await (const part of request.parts()) {
    if (part.type === 'field') {
      if (!['text', 'modelId', 'referenceMode', 'reviewId', 'reviewVersion', 'reviewAction'].includes(part.fieldname) || fields.has(part.fieldname)) {
        throw new WebError(400, 'Проверьте поля сообщения. Каждое поле передаётся один раз.');
      }
      if (part.valueTruncated) throw new WebError(413, 'Поле сообщения слишком длинное.');
      fields.set(part.fieldname, part.value);
      continue;
    }
    // toBuffer() retains every part on the multipart request until it finishes.
    const bytes = await buffer(part.file);
    if (part.file.truncated || bytes.length > IMAGE_LIMIT) {
      throw new WebError(413, 'Размер изображения не должен превышать 8 МиБ.');
    }
    const mimeType = imageType(bytes);
    if (part.fieldname !== 'images' || !mimeType || mimeType !== part.mimetype.toLowerCase()) {
      throw new WebError(400, 'Прикрепите изображения JPEG или PNG.');
    }
    const fileName = part.filename?.split(/[\\/]/).at(-1)?.replace(/[\u0000-\u001F]/g, '').trim();
    const name = (fileName || (mimeType === 'image/png' ? 'эскиз.png' : 'фото.jpg')).slice(0, 160);
    const path = join(staging, String(images.length));
    await writeFile(path, bytes, { flag: 'wx', mode: 0o600 });
    images.push({ mimeType, path, hash: digest(bytes), name });
  }
  const review = dimensionReview({ reviewId: fields.get('reviewId'), reviewVersion: fields.get('reviewVersion'), reviewAction: fields.get('reviewAction') });
  const selection = chatPreferences(fields.get('modelId'), fields.get('referenceMode'));
  return { text: messageText(fields.get('text'), images, review), images, review, ...selection };
}

async function cadUpload(request: FastifyRequest, append: boolean) {
  if (!request.isMultipart()) throw new WebError(400, 'Выберите файл B3D или SKP.');
  let file: { source: Buffer; sourceName: string; sourceFormat: CadSourceFormat } | undefined;
  let baseRevisionId: string | undefined;
  for await (const part of request.parts({
    limits: { fileSize: CAD_UPLOAD_LIMIT + 1, parts: 3, files: 1, fields: 1, fieldSize: 128, headerPairs: 30 },
  })) {
    if (part.type === 'field') {
      if (!append || part.fieldname !== 'baseRevisionId' || baseRevisionId !== undefined || part.valueTruncated) {
        throw new WebError(400, 'Проверьте редакцию проекта.');
      }
      baseRevisionId = id(stringValue(part.value, 'редакцию проекта', 36), 'Редакция не найдена.');
      continue;
    }
    const source = await buffer(part.file);
    if (part.file.truncated || source.length > CAD_UPLOAD_LIMIT) throw new WebError(413, 'Размер CAD-файла не должен превышать 32 МиБ.');
    if (part.fieldname !== 'file' || file) throw new WebError(400, 'Выберите один файл B3D или SKP.');
    const identity = cadUploadSourceName(part.filename);
    if (!source.length) throw new WebError(400, 'В выбранном файле нет данных.');
    file = { source, ...identity };
  }
  if (!file) throw new WebError(400, 'Выберите файл B3D или SKP.');
  return { ...file, baseRevisionId };
}

function reviewToken(request: FastifyRequest, reply: FastifyReply) {
  reply.header('Referrer-Policy', 'no-referrer');
  reply.header('X-Robots-Tag', 'noindex, nofollow');
  const match = /^Bearer ([A-Za-z0-9_-]{43})$/iu.exec(request.headers.authorization ?? '');
  if (!match) throw new WebError(404, 'Ссылка на обзор недоступна.');
  return match[1];
}

function expectedReviewId(request: FastifyRequest, required: true): string;
function expectedReviewId(request: FastifyRequest): string | undefined;
function expectedReviewId(request: FastifyRequest, required = false): string | undefined {
  const value = request.headers['x-pero-review-id'];
  if (value === undefined) {
    if (required) throw new WebError(428, 'Укажите публикацию обзора.');
    return undefined;
  }
  if (typeof value !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(value)) {
    throw new WebError(400, 'Не удалось определить публикацию обзора.');
  }
  return value.toLowerCase();
}

function commentView(value: unknown): CadReviewCommentView {
  const invalid = () => new WebError(400, 'Не удалось сохранить ракурс комментария.');
  function vector(input: unknown): [number, number, number] {
    if (!Array.isArray(input) || input.length !== 3 ||
        !input.every(number => typeof number === 'number' && Number.isFinite(number) && Math.abs(number) <= 10_000)) {
      throw invalid();
    }
    return [input[0], input[1], input[2]];
  }
  if (!value || typeof value !== 'object') throw invalid();
  const data = value as { position?: unknown; target?: unknown; up?: unknown; zoom?: unknown;
    projection?: unknown; openMotionIds?: unknown };
  const position = vector(data.position);
  const target = vector(data.target);
  const up = vector(data.up);
  const { zoom, projection } = data;
  if ((projection !== undefined && projection !== 'perspective') ||
      typeof zoom !== 'number' || !Number.isFinite(zoom) || zoom < .0001 || zoom > 10_000 ||
      Math.hypot(...position.map((point, index) => point - target[index])) < .000001 || Math.hypot(...up) < .000001) {
    throw invalid();
  }
  const view: CadReviewCommentView = { position, target, up, zoom };
  if (projection === 'perspective') view.projection = projection;
  const pose = data.openMotionIds;
  if (pose === undefined) return view;
  if (!Array.isArray(pose) || pose.length > 512 || pose.some((entry: unknown) =>
    typeof entry !== 'string' || entry.length < 1 || entry.length > 248 || entry.trim() !== entry ||
    /[\u0000-\u001f]/u.test(entry)) || new Set(pose).size !== pose.length) {
    throw new WebError(400, 'Не удалось сохранить положение дверец и ящиков.');
  }
  return { ...view, openMotionIds: [...pose].sort() };
}

export async function registerWebRoutes(app: FastifyInstance, pool: Pool, options: WebOptions) {
  let objects: CadObjects | undefined;
  if (options.cadObjectRoot !== undefined) {
    await assertCadObjectRoot(options.cadObjectRoot, options.staticRoot);
    objects = new CadObjects(options.cadObjectRoot);
    await objects.prepare();
    await assertCadObjectRoot(options.cadObjectRoot, options.staticRoot);
  }
  const store = new WebStore(pool);
  const accounts = new AccountStore(pool);
  const throttle = createAuthThrottle();
  const { publicOrigin, sendConfirmation } = options;
  const activity = new ActivityFeed();
  const worker = createWebWorker(store, options.runtime, activity);
  await app.register(multipart, {
    limits: { files: Infinity, parts: Infinity, fileSize: IMAGE_LIMIT + 1, fields: 6, fieldSize: 32_000, headerPairs: 30 },
  });

  app.addHook('onRoute', (route) => {
    route.config = { ...route.config, webEndpoint: true };
  });
  app.addHook('onSend', compressGlbOnSend);
  let sessionCleanup: NodeJS.Timeout | undefined;
  const pruneSessions = () => Promise.all([store.pruneExpiredSessions(), accounts.pruneExpiredRegistrations()]).catch(() => {
    console.error('Сайт: очистка истёкших сессий и подтверждений не завершена.');
  });
  app.addHook('onReady', async () => {
    worker.start();
    await pruneSessions();
    sessionCleanup = setInterval(() => void pruneSessions(), 60 * 60_000).unref();
  });
  app.addHook('onClose', async () => {
    clearInterval(sessionCleanup);
    await worker.stop();
  });
  app.addHook('preClose', async () => activity.shutdown());
  app.addHook('onRequest', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Cross-Origin-Resource-Policy', 'same-origin');
    const changing = request.method === 'POST' || request.method === 'DELETE';
    if (!changing) return;
    const fetchSite = request.headers['sec-fetch-site'];
    const origin = request.headers.origin;
    const directOrigin = `${request.protocol}://${request.host}`;
    if (fetchSite === 'cross-site' || fetchSite === 'same-site' ||
        (origin && origin !== directOrigin && origin !== options.publicOrigin)) {
      throw new WebError(403, 'Откройте сайт по его основному адресу и повторите действие.');
    }
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof WebError) return reply.code(error.statusCode).send({ error: error.message });
    const status = (error as { statusCode?: number }).statusCode;
    if (status === 413) {
      const message = request.routeOptions.url?.endsWith('/messages')
        ? 'Проверьте размер каждого изображения (до 8 МиБ) и длину полей сообщения.'
        : 'Размер запроса превышает допустимый.';
      return reply.code(413).send({ error: message });
    }
    if (status && status >= 400 && status < 500) {
      return reply.code(status).send({ error: 'Проверьте формат и поля запроса.' });
    }
    console.error('Ошибка API сайта:', request.method, request.routeOptions.url);
    return reply.code(500).send({ error: 'Сайт временно не может выполнить запрос.' });
  });
  registerReleaseRetentionRoute(app);
  registerDecorsRoutes(app, { requireSession: async request => (await requireSession(request)) });

  async function currentSession(request: FastifyRequest): Promise<Session | null> {
    const hash = cookieHash(request);
    if (hash) {
      const session = await store.session(hash);
      if (session) {
        if (session.kind === 'account') return session;
        if (session.kind === 'demo') {
          if (options.demoEnabled && legacyDemo.test(session.owner_key)) return session;
        } else if (options.invites.get(session.owner_key) === session.invite_hash) {
          return session;
        }
      }
    }
    return options.demoEnabled && cookie(request, DEMO_COOKIE) === '1' ? PUBLIC_DEMO : null;
  }

  if (options.studio) {
    const { registerStudioRoutes } = await import('./studio-routes.js');
    await registerStudioRoutes(app, pool, options, currentSession);
  }

  const canUsePlanner = (ownerKey: string) => options.systemAdministratorOwners?.has(ownerKey) === true;

  function requireDesigner(session: Session) {
    if (session.kind !== 'invite' || !canUsePlanner(session.owner_key)) {
      throw new WebError(403, 'Конструктор доступен системному администратору.');
    }
  }

  function requireArchive(session: Session) {
    if (session.kind === 'account') throw new WebError(403, 'Архив проектов доступен по прежнему приглашению.');
  }

  async function requireSession(request: FastifyRequest, access: 'read' | 'write' | 'archive' | 'design' = 'read'): Promise<string> {
    const session = await currentSession(request);
    if (!session) throw new WebError(401, 'Войдите в PERO CAD.');
    if (session.kind === 'account' && session.account.role === 'assembler') {
      const message = session.account.mustChangePassword ? 'Сначала смените временный пароль.' : 'Сборщику доступны назначенные модели.';
      throw new WebError(403, message);
    }
    if (access === 'design') requireDesigner(session);
    if (access === 'archive') requireArchive(session);
    if (access === 'write' && session.kind === 'demo') {
      throw new WebError(403, 'Войдите в PERO CAD для изменения проекта.');
    }
    return session.owner_key;
  }

  async function reviewOwner(request: FastifyRequest): Promise<ReviewOwnerAccess> {
    const ownerKey = await requireSession(request, 'write');
    return { ownerKey, canUsePlanner: canUsePlanner(ownerKey) };
  }

  async function establishSession(request: FastifyRequest, reply: FastifyReply, session: Session) {
    const token = randomBytes(32).toString('base64url');
    const replaced = cookieHash(request);
    if (!await store.createSession(digest(token), session, SESSION_SECONDS, replaced)) {
      throw new WebError(401, 'Неверный email или пароль.');
    }
    if (replaced) activity.disconnectSession(replaced);
    sessionCookie(reply, SESSION_COOKIE, token, SESSION_SECONDS, options.secureCookies);
    if (cookie(request, DEMO_COOKIE)) sessionCookie(reply, DEMO_COOKIE, '', 0, options.secureCookies);
  }

  const engineering = new Approval3dEngineeringStore(pool);
  const claimExport = createApprovalExportGate();
  registerApproval3dEngineeringRoutes(app, engineering, request => requireSession(request, 'write'));
  registerApproval3dAssemblyRoutes(app, engineering, request => requireSession(request, 'write'), options.runtime.exportB3d, claimExport);
  registerApproval3dProductionRoutes(app, engineering, request => requireSession(request, 'write'),
    options.runtime.exportB3d, claimExport, options.productionKit);
  const approvalStore = new Approval3dStore(pool, options.knowledge);
  registerRunnerRoutes(app, approvalStore, request => requireSession(request, 'write'), options);
  registerRunnerAssemblyRoutes(app, engineering, request => requireSession(request, 'write'), claimExport, options);
  registerApproval3dRoutes(app, approvalStore, request => requireSession(request, 'write'),
    options.callPlannerModel, options.runtime.exportB3d, claimExport, createApprovalModels(pool, options.approvalProfiles),
    options.knowledge);
  registerApproval3dShareRoutes(app, new Approval3dShareStore(pool), request => requireSession(request, 'write'));

  if (options.convertCadImport) {
    const convertCadImport = options.convertCadImport;
    const readCadNativeCamera = options.readCadNativeCamera ?? createCadNativeCameraReader();
    const importGate = createCadImportGate();
    registerCadPlannerRoutes(app, new CadPlannerStore(pool), request => requireSession(request, 'design'),
      options.runtime.exportB3d, new CadPlannerSources(pool), options.callPlannerModel);
    const cad = new CadStore(pool, objects);
    const assembly = new CadAssemblyStore(pool, objects);
    const cutting = new CadCuttingStore(pool);
    registerCadAssemblyRoutes(app, { store: assembly, cad, requireMaster, requireAssembler });
    registerCadAssemblyFeedbackRoutes(app, { store: new CadAssemblyFeedbackStore(pool), requireMaster, requireAssembler });
    const pushStore = new CadAssemblyPushStore(pool);
    registerCadAssemblyPushRoutes(app, { store: pushStore, config: options.assemblyPush, requireAssembler });
    if (options.assemblyPush) {
      const pushWorker = createCadAssemblyPushWorker(pushStore, options.assemblyPush);
      app.addHook('onReady', async () => { pushWorker.start(); });
      app.addHook('onClose', async () => { await pushWorker.stop(); });
    }
    registerCadLibraryRoutes(app, { store: new CadLibraryStore(pool, cad), requireOwner: request => requireSession(request, 'write') });
    registerCadSketchRoutes(app, { cad, store: new CadSketchStore(pool), requireOwner: request => requireSession(request, 'write') });
    registerCadCuttingRoutes(app, { cad, store: cutting, requireOwner: request => requireSession(request, 'write') });
    registerCadLabelRoutes(app, {
      cad, cutting, assembly, labels: new CadLabelStore(pool), requireOwner: request => requireSession(request, 'write'),
      requireReader: async request => {
        const session = await currentSession(request);
        if (session?.kind === 'account' && session.account.role === 'assembler') {
          return { kind: 'assembler', sessionHash: await requireAssembler(request) };
        }
        return { kind: 'owner', ownerKey: await requireSession(request, 'write') };
      },
    });
    registerCadTextureFolderRoutes(app, { cad, requireOwner: request => requireSession(request, 'write') });
    const importWorker = createCadImportWorker(cad, convertCadImport, importGate);
    app.addHook('onReady', async () => { importWorker.start(); });
    app.addHook('onClose', async () => { await importWorker.stop(); });
    if (objects && options.cadObjectRoot) {
      const uploads = new CadUploadStore(pool, cad, objects, options.cadObjectRoot);
      registerCadUploadRoutes(app, {
        store: uploads, requireOwner: request => requireSession(request, 'write'), wake: importWorker.wake,
      });
    } else {
      app.post('/cad/uploads', { bodyLimit: 4096 }, async request => {
        await requireSession(request, 'write');
        throw new WebError(501, 'Возобновляемая загрузка недоступна на этом стенде.');
      });
    }

    const reviews = new CadReviewStore(pool, objects);
    const reviewEvents = new CadReviewEvents();
    registerCadReviewStageRoutes(app, {
      store: new CadReviewStageStore(pool), requireOwner: reviewOwner, guestToken: reviewToken,
      expectedReview: request => expectedReviewId(request, true), refresh: reviewId => reviewEvents.refresh(reviewId),
    });
    app.addHook('preClose', async () => { reviewEvents.shutdown(); });

    function registerReviewViewer(path: string, audience: ReviewAudience) {
      async function resolve(token: string, expectedId?: string): Promise<{ review: CadGuestReview; embedId?: string }> {
        if (audience === 'embed') return reviews.embedded(token, expectedId);
        return { review: await reviews.guest(token, expectedId) };
      }

      async function readRevision<T>(request: FastifyRequest, reply: FastifyReply,
        read: (reviewId: string, revisionId: string, embedId?: string) => Promise<T>): Promise<T> {
        const token = reviewToken(request, reply);
        const { review, embedId } = await resolve(token, expectedReviewId(request));
        try {
          return await read(review.id, review.revisionId, embedId);
        } catch (error) {
          // Отзыв или новая публикация могли пройти между проверкой токена и чтением отделки.
          if (error instanceof WebError && error.statusCode === 404) await resolve(token, review.id);
          throw error;
        }
      }

      app.get(path, async (request, reply) => {
        const { review } = await resolve(reviewToken(request, reply));
        return { review };
      });
      app.get(`${path}/base-appearance`, async (request, reply) => ({
        overrides: await readRevision(request, reply, (id, revisionId, embedId) =>
          cad.getReviewedOwnerAppearance(id, revisionId, embedId)),
      }));
      app.get<{ Params: { sha256: string } }>(`${path}/base-appearance/images/:sha256`, async (request, reply) => {
        const texture = await readRevision(request, reply, (id, revisionId, embedId) =>
          cad.getReviewedOwnerAppearanceImage(id, revisionId, ownerAppearanceImageHash(request.params.sha256), embedId));
        return reply.type(texture.mimeType).send(texture.bytes);
      });
      app.get(`${path}/scene`, async (request, reply) =>
        reviews.asset(reviewToken(request, reply), 'scene', expectedReviewId(request), audience));
      app.get(`${path}/glb`, async (request, reply) => {
        const data = await reviews.asset(reviewToken(request, reply), 'glb', expectedReviewId(request), audience);
        return reply.type('model/gltf-binary').send(data);
      });
      app.get(`${path}/events`, { exposeHeadRoute: false }, async (request, reply) => {
        const token = reviewToken(request, reply);
        const { review, embedId } = await resolve(token, expectedReviewId(request));
        await reviewEvents.stream(reply, review.id, () => reviews.watchState(token, undefined, audience), embedId);
      });
    }

    registerReviewViewer('/cad/review', 'guest');
    registerReviewViewer('/cad/embed', 'embed');

    app.get<{ Params: { projectId: string } }>('/cad/projects/:projectId/review', async request => ({
      review: await reviews.active(await reviewOwner(request), id(request.params.projectId, 'Проект не найден.')),
    }));
    app.post<{ Params: { projectId: string }; Body: { revisionId?: unknown; allowAppearance?: unknown; allowComments?: unknown } }>(
      '/cad/projects/:projectId/review', { bodyLimit: 1024 }, async (request, reply) => {
        const owner = await reviewOwner(request);
        const projectId = id(request.params.projectId, 'Проект не найден.');
        const revisionId = id(stringValue(request.body?.revisionId, 'редакцию', 36), 'Редакция не найдена.');
        const allowAppearance = request.body?.allowAppearance;
        if (allowAppearance !== undefined && typeof allowAppearance !== 'boolean') {
          throw new WebError(400, 'Укажите право на смену декора.');
        }
        const allowComments = request.body?.allowComments;
        if (allowComments !== undefined && typeof allowComments !== 'boolean') {
          throw new WebError(400, 'Укажите право оставлять комментарии.');
        }
        return reply.code(201).send(await reviews.publish(owner, projectId, revisionId, allowAppearance, allowComments));
      },
    );
    app.post<{ Params: { projectId: string; reviewId: string }; Body: { revisionId?: unknown } }>(
      '/cad/projects/:projectId/review/:reviewId/publish', { bodyLimit: 1024 }, async request => {
        const owner = await reviewOwner(request);
        const projectId = id(request.params.projectId, 'Проект не найден.');
        const reviewId = id(request.params.reviewId, 'Обзор не найден.');
        const revisionId = id(stringValue(request.body?.revisionId, 'редакцию', 36), 'Редакция не найдена.');
        const { review, replaced } = await reviews.republish(owner, projectId, reviewId, revisionId);
        if (replaced) reviewEvents.refreshPublication(reviewId);
        return { review };
      },
    );
    app.post<{ Params: { projectId: string; reviewId: string }; Body: { allowOriginal?: unknown; allowDrawings?: unknown } }>(
      '/cad/projects/:projectId/review/:reviewId/permissions', { bodyLimit: 1024 }, async request => {
        const owner = await reviewOwner(request);
        const projectId = id(request.params.projectId, 'Проект не найден.');
        const reviewId = id(request.params.reviewId, 'Обзор не найден.');
        const { allowOriginal, allowDrawings } = request.body ?? {};
        if (typeof allowOriginal !== 'boolean' || typeof allowDrawings !== 'boolean') {
          throw new WebError(400, 'Укажите разрешения на скачивание исходника и чертежей.');
        }
        const review = await reviews.setDocumentPermissions(owner, projectId, reviewId, { allowOriginal, allowDrawings });
        reviewEvents.refresh(review.id);
        return { review };
      },
    );
    const embedPath = '/cad/projects/:projectId/review/:reviewId/embed';
    app.get<{ Params: { projectId: string; reviewId: string } }>(embedPath, async request => ({
      embed: await reviews.activeEmbed(await reviewOwner(request), id(request.params.projectId, 'Проект не найден.'),
        id(request.params.reviewId, 'Обзор не найден.')),
    }));
    app.post<{ Params: { projectId: string; reviewId: string } }>(embedPath, { bodyLimit: 1024 }, async (request, reply) => {
      const owner = await reviewOwner(request);
      const projectId = id(request.params.projectId, 'Проект не найден.');
      const reviewId = id(request.params.reviewId, 'Обзор не найден.');
      return reply.code(201).send(await reviews.issueEmbed(owner, projectId, reviewId));
    });
    app.delete<{ Params: { projectId: string; reviewId: string; embedId: string } }>(
      `${embedPath}/:embedId`, async (request, reply) => {
        const owner = await reviewOwner(request);
        const projectId = id(request.params.projectId, 'Проект не найден.');
        const reviewId = id(request.params.reviewId, 'Обзор не найден.');
        const embedId = id(request.params.embedId, 'Ключ встраивания не найден.');
        if (await reviews.revokeEmbed(owner, projectId, reviewId, embedId)) reviewEvents.revokeEmbed(embedId);
        return reply.code(204).send();
      },
    );
    app.delete<{ Params: { projectId: string; reviewId: string } }>(
      '/cad/projects/:projectId/review/:reviewId', async (request, reply) => {
        const owner = await reviewOwner(request);
        const projectId = id(request.params.projectId, 'Проект не найден.');
        const reviewId = id(request.params.reviewId, 'Обзор не найден.');
        if (await reviews.revoke(owner, projectId, reviewId)) reviewEvents.revoke(reviewId);
        return reply.code(204).send();
      },
    );

    app.get('/cad/review/source', async (request, reply) => {
      const source = await reviews.openOriginal(reviewToken(request, reply), expectedReviewId(request, true));
      return reply.header('Content-Disposition', disposition(source.sourceName, source.number))
        .header('Content-Length', source.size).type('application/octet-stream').send(source.data);
    });
    registerCadPartDrawingRoutes(app, '/cad/review/drawings', async (request, reply) =>
      reviews.drawingScene(reviewToken(request, reply), expectedReviewId(request, true)));
    registerAssemblyDocumentRoutes(app, '/cad/review/assembly-documents', async (request, reply) => {
      const token = reviewToken(request, reply);
      const expected = expectedReviewId(request, true);
      const source = await reviews.drawingScene(token, expected);
      return { ...source,
        async assertCurrent() {
          const review = await reviews.guest(token, expected);
          if (!review.allowDrawings) throw new WebError(403, 'В этом обзоре доступ к чертежам отключён.');
          if (review.revisionId !== source.revisionId) throw new WebError(412, 'Публикация изменилась.');
        },
        async readGlb() {
          const { revisionId, data } = await reviews.drawingGlb(token, expected);
          if (revisionId !== source.revisionId) throw new WebError(412, 'Публикация изменилась.');
          return data;
        },
      };
    });
    const catalog = defaultDecorCatalog();
    registerDecorsRoutes(app, {
      path: '/cad/review/decors', privateAssets: true, catalog,
      requireSession: async (request, reply) => {
        const { allowAppearance } = await reviews.guest(reviewToken(request, reply), expectedReviewId(request));
        if (!allowAppearance) throw new WebError(403, 'В этом обзоре смена декора отключена.');
      },
    });
    app.get('/cad/review/appearance', async (request, reply) => reviews.appearance(reviewToken(request, reply), expectedReviewId(request)));
    app.post<{ Body: { partId?: unknown; decorId?: unknown } }>(
      '/cad/review/appearance', { bodyLimit: 1024 }, async (request, reply) => {
        const token = reviewToken(request, reply);
        const reviewId = expectedReviewId(request, true);
        const partId = stringValue(request.body?.partId, 'деталь', 200);
        const decorId = request.body?.decorId === null ? null : stringValue(request.body?.decorId, 'декор', 64);
        const review = await reviews.guest(token, reviewId);
        if (!review.allowAppearance) throw new WebError(403, 'В этом обзоре смена декора отключена.');
        if (decorId !== null && !catalog.find(decorId)) throw new WebError(422, 'Декор не найден.');
        const appearance = await reviews.saveAppearance(token, partId, decorId, reviewId);
        reviewEvents.refresh(reviewId);
        return appearance;
      },
    );
    app.get('/cad/review/comments', async (request, reply) => reviews.comments(reviewToken(request, reply), expectedReviewId(request)));
    app.post<{ Body: { partId?: unknown; text?: unknown; view?: unknown } }>(
      '/cad/review/comments', { bodyLimit: 128 * 1024 }, async (request, reply) => {
        const token = reviewToken(request, reply);
        const reviewId = expectedReviewId(request, true);
        const review = await reviews.guest(token, reviewId);
        if (!review.allowComments) throw new WebError(403, 'В этом обзоре комментарии отключены.');
        const partId = stringValue(request.body?.partId, 'деталь', 200);
        const text = stringValue(request.body?.text, 'комментарий', 2_000);
        const view = commentView(request.body?.view);
        const comments = await reviews.addComment(token, { partId, text, view, requestKey: requestKey(request) }, reviewId);
        reviewEvents.refresh(reviewId);
        return comments;
      },
    );
    app.get<{ Params: { projectId: string; revisionId: string } }>(
      '/cad/projects/:projectId/revisions/:revisionId/comments', async request => ({
        comments: await reviews.ownerComments(
          await reviewOwner(request),
          id(request.params.projectId, 'Проект не найден.'),
          id(request.params.revisionId, 'Редакция не найдена.'),
        ),
      }),
    );
    app.get('/cad/projects', async request => ({
      projects: await cad.list(await requireSession(request, 'write')),
    }));
    app.get('/cad/bazis/open-model-script', async (request, reply) => {
      await requireSession(request, 'write');
      return reply.header('X-Robots-Tag', 'noindex, nofollow')
        .header('Content-Disposition', 'attachment; filename="pero-bazis-export.js"')
        .type('application/javascript; charset=utf-8').send(renderBazisOpenModelScript());
    });
    app.get('/cad/bazis/packager', async (request, reply) => {
      await requireSession(request, 'write');
      const packager = await readFile(new URL('../../../../scripts/cad-pack-bazis.mjs', import.meta.url));
      return reply.header('X-Robots-Tag', 'noindex, nofollow')
        .header('Content-Disposition', 'attachment; filename="cad-pack-bazis.mjs"')
        .type('application/javascript; charset=utf-8').send(packager);
    });

    async function queueCadImport(request: FastifyRequest, reply: FastifyReply, projectId?: string) {
      const owner = await requireSession(request, 'write');
      const key = requestKey(request);
      const input = await cadUpload(request, projectId !== undefined);
      const project = await cad.queueImport(owner, { ...input, projectId, requestKey: key });
      importWorker.wake();
      return reply.code(202).send({ project });
    }

    const importLimit = { bodyLimit: CAD_UPLOAD_LIMIT + 32 * 1024 };
    app.post('/cad/imports', importLimit, async (request, reply) => queueCadImport(request, reply));
    app.post<{ Params: { projectId: string } }>('/cad/projects/:projectId/imports', importLimit, async (request, reply) =>
      queueCadImport(request, reply, id(request.params.projectId, 'Проект не найден.')));

    app.get<{ Params: { projectId: string } }>('/cad/projects/:projectId', async request => ({
      project: await cad.project(
        await requireSession(request, 'write'), id(request.params.projectId, 'Проект не найден.'),
      ),
    }));

    app.post<{ Params: { projectId: string }; Body: { baseRevisionId?: unknown; changes?: unknown } }>(
      '/cad/projects/:projectId/appearance', { bodyLimit: 32_768 }, async (request, reply) => {
        const owner = await requireSession(request, 'write');
        const projectId = id(request.params.projectId, 'Проект не найден.');
        const baseRevisionId = id(stringValue(request.body?.baseRevisionId, 'базовую редакцию', 36), 'Редакция не найдена.');
        const changes = ownerAppearanceChanges(request.body?.changes);
        const project = await cad.setImportedAppearance(owner, projectId, baseRevisionId, requestKey(request),
          changes, prepareImportedOwnerAppearance);
        return reply.code(201).send({ project });
      },
    );
    app.post<{ Params: { projectId: string }; Body: { baseRevisionId?: unknown; targetId?: unknown; motion?: unknown } }>(
      '/cad/projects/:projectId/motions', { bodyLimit: 2048 }, async (request, reply) => {
        const owner = await requireSession(request, 'write');
        const projectId = id(request.params.projectId, 'Проект не найден.');
        const baseRevisionId = id(stringValue(request.body?.baseRevisionId, 'базовую редакцию', 36), 'Редакция не найдена.');
        const change = importedMotionChangeSchema.safeParse({ targetId: request.body?.targetId, motion: request.body?.motion });
        if (!change.success) throw new WebError(400, 'Проверьте параметры движения.');
        const project = await cad.setImportedMotion(owner, projectId, baseRevisionId, requestKey(request), change.data, scene => {
          try {
            return applyImportedMotion(scene, change.data);
          } catch (failure) {
            throw new WebError(422, failure instanceof Error ? failure.message : 'Не удалось настроить движение детали.');
          }
        });
        return reply.code(201).send({ project });
      },
    );
    app.post<{ Params: { projectId: string }; Body: { baseRevisionId?: unknown } }>(
      '/cad/projects/:projectId/native-motions', { bodyLimit: 1024 }, async request => {
        const owner = await requireSession(request, 'write');
        const projectId = id(request.params.projectId, 'Проект не найден.');
        const baseRevisionId = id(stringValue(request.body?.baseRevisionId, 'базовую редакцию', 36), 'Редакция не найдена.');
        const project = await cad.readNativeMotions(owner, projectId, baseRevisionId, convertCadImport, read => {
          const pending = importGate.queue(read);
          if (!pending) throw new WebError(503, 'Сейчас обрабатываются другие модели. Повторите чтение движений позже.');
          return pending;
        });
        return { project };
      },
    );
    app.post<{ Params: { projectId: string }; Body: { baseRevisionId?: unknown } }>(
      '/cad/projects/:projectId/native-camera', { bodyLimit: 1024 }, async request => {
        const owner = await requireSession(request, 'write');
        const sessionHash = cookieHash(request);
        if (!sessionHash) throw new WebError(401, 'Войдите в PERO CAD.');
        const projectId = id(request.params.projectId, 'Проект не найден.');
        const baseRevisionId = id(stringValue(request.body?.baseRevisionId, 'базовую редакцию', 36), 'Редакция не найдена.');
        const confirmOwner = async () => {
          if (await requireSession(request, 'write') !== owner) throw new WebError(403, 'Доступ к проекту изменился.');
        };
        const project = await cad.readNativeCamera(owner, projectId, baseRevisionId, sessionHash, readCadNativeCamera, read => {
          const pending = importGate.queue(async () => {
            await confirmOwner();
            const decoded = await read();
            await confirmOwner();
            return decoded;
          });
          if (!pending) throw new WebError(503, 'Сейчас обрабатываются другие модели. Повторите чтение ракурса позже.');
          return pending;
        });
        await confirmOwner();
        return { project };
      },
    );
    app.get<{ Params: { projectId: string; revisionId: string } }>(
      '/cad/projects/:projectId/revisions/:revisionId/appearance', async request => ({
        overrides: await cad.getOwnerAppearance(await requireSession(request, 'write'),
          id(request.params.projectId, 'Проект не найден.'), id(request.params.revisionId, 'Редакция не найдена.')),
      }),
    );
    app.get<{ Params: { projectId: string; revisionId: string; sha256: string } }>(
      '/cad/projects/:projectId/revisions/:revisionId/appearance/images/:sha256', async (request, reply) => {
        const texture = await cad.getOwnerAppearanceImage(await requireSession(request, 'write'),
          id(request.params.projectId, 'Проект не найден.'), id(request.params.revisionId, 'Редакция не найдена.'),
          ownerAppearanceImageHash(request.params.sha256));
        return reply.header('Cache-Control', 'private, no-store').type(texture.mimeType).send(texture.bytes);
      },
    );

    app.get<{ Params: { projectId: string; revisionId: string } }>(
      '/cad/projects/:projectId/revisions/:revisionId/production-sheet', async request => {
        const owner = await requireSession(request, 'write');
        const projectId = id(request.params.projectId, 'Проект не найден.');
        const revisionId = id(request.params.revisionId, 'Редакция не найдена.');
        const { data } = await cad.revisionAsset(owner, projectId, revisionId, 'scene');
        return { revisionId, sheet: calculateProductionSheet(data as Scene) };
      },
    );
    app.get<{ Params: { projectId: string; revisionId: string } }>(
      '/cad/projects/:projectId/revisions/:revisionId/production-checks', async request => {
        const owner = await requireSession(request, 'write');
        const projectId = id(request.params.projectId, 'Проект не найден.');
        const revisionId = id(request.params.revisionId, 'Редакция не найдена.');
        const [scene, glb] = await Promise.all([
          cad.revisionAsset(owner, projectId, revisionId, 'scene'),
          cad.revisionAsset(owner, projectId, revisionId, 'glb'),
        ]);
        if (Buffer.isBuffer(scene.data) || !Buffer.isBuffer(glb.data)) throw new WebError(422, 'Не удалось прочитать геометрию редакции.');
        return { revisionId, result: calculateProductionChecks(scene.data, glb.data) };
      },
    );
    registerCadPartDrawingRoutes(app, '/cad/projects/:projectId/revisions/:revisionId/drawings', async request => {
      const owner = await requireSession(request, 'write');
      const projectId = id(request.params.projectId ?? '', 'Проект не найден.');
      const revisionId = id(request.params.revisionId ?? '', 'Редакция не найдена.');
      return cad.ownedDrawingScene(owner, projectId, revisionId);
    });
    registerAssemblyDocumentRoutes(app, '/cad/projects/:projectId/revisions/:revisionId/assembly-documents', async request => {
      const owner = await requireSession(request, 'write');
      const projectId = id(request.params.projectId ?? '', 'Проект не найден.');
      const revisionId = id(request.params.revisionId ?? '', 'Редакция не найдена.');
      const source = await cad.ownedDrawingScene(owner, projectId, revisionId);
      return { ...source,
        async assertCurrent() {
          const currentOwner = await requireSession(request, 'write');
          const project = await cad.project(currentOwner, projectId);
          if (currentOwner !== owner || !project.revisions.some(revision => revision.id === revisionId))
            throw new WebError(404, 'Редакция не найдена.');
        },
        async readGlb() {
          const { data } = await cad.revisionAsset(owner, projectId, revisionId, 'glb');
          if (!Buffer.isBuffer(data)) throw new WebError(422, 'Не удалось прочитать геометрию редакции.');
          return data;
        },
      };
    });
    app.get<{ Params: { projectId: string; revisionId: string; asset: string } }>(
      '/cad/projects/:projectId/revisions/:revisionId/:asset', async (request, reply) => {
        const owner = await requireSession(request, 'write');
        const { projectId, revisionId, asset } = request.params;
        if (asset !== 'scene' && asset !== 'glb' && asset !== 'source') {
          throw new WebError(404, 'Файл редакции не найден.');
        }
        const project = id(projectId, 'Проект не найден.');
        const revision = id(revisionId, 'Редакция не найдена.');
        if (asset === 'source') {
          const source = await cad.openOriginal(owner, project, revision);
          return reply.type('application/octet-stream').header('Content-Length', source.size)
            .header('Content-Disposition', disposition(source.sourceName, 1)).send(source.data);
        }
        const { data } = await cad.revisionAsset(owner, project, revision, asset);
        return asset === 'scene' ? reply.send(data) : reply.type('model/gltf-binary').send(data);
      },
    );
  }

  function publicSession(session: Session | null) {
    const assembler = session?.kind === 'account' && session.account.role === 'assembler' ? session.account : undefined;
    return {
      authenticated: Boolean(session), demoAvailable: options.demoEnabled, demoSession: session?.kind === 'demo',
      ...(sendConfirmation && publicOrigin ? { registrationAvailable: true } : {}),
      ...(session?.kind === 'invite' && canUsePlanner(session.owner_key) ? { role: 'sysadmin' } : {}),
      ...(session?.kind === 'account' ? { role: session.account.role, organization: session.account.organization } : {}),
      ...(assembler && { mustChangePassword: assembler.mustChangePassword }),
      ...(assembler && !assembler.mustChangePassword && {
        offlineAssemblerKey: digest(`pero-offline-assembler-v1\0${assembler.id}\0${assembler.organization.id}`),
      }),
    };
  }

  app.get('/session', async request => publicSession(await currentSession(request)));

  app.post('/registration', { bodyLimit: 4_096 }, async (request, reply) => {
    if (!sendConfirmation || !publicOrigin) throw new WebError(503, 'Регистрация временно недоступна.');
    throttle(`registration:${request.ip}`, 12, 60_000);
    const body = request.body as { email?: unknown; organizationName?: unknown } | undefined;
    const email = canonicalEmail(body?.email);
    if (!email) throw new WebError(400, 'Проверьте адрес электронной почты.');
    const organization = stringValue(body?.organizationName, 'название организации', 120);
    const token = randomBytes(32).toString('base64url');
    const tokenHash = digest(token);
    if (await accounts.requestRegistration(email, organization, tokenHash)) {
      const address = new URL('/', publicOrigin);
      address.hash = new URLSearchParams({ 'confirm-email': token }).toString();
      try {
        await sendConfirmation(email, address.href, tokenHash);
      } catch {
        throw new WebError(503, 'Не удалось отправить письмо. Повторите через минуту.');
      }
    }
    return reply.code(202).send({ accepted: true });
  });

  app.post('/registration/confirm', { bodyLimit: 4_096 }, async request => {
    throttle(`confirmation:${request.ip}`, 24, 60_000);
    const body = request.body as { token?: unknown; password?: unknown } | undefined;
    const password = accountPassword(body?.password);
    if (!password) throw new WebError(400, 'Задайте пароль длиной от 12 до 128 символов.');
    const token = typeof body?.token === 'string' && /^[A-Za-z0-9_-]{43}$/u.test(body.token) ? body.token : '';
    const tokenHash = digest(token);
    if (!token || !await accounts.hasPendingRegistration(tokenHash) ||
      !await accounts.confirmRegistration(tokenHash, await hashAccountPassword(password))) {
      throw new WebError(400, 'Ссылка недействительна или срок её действия истёк.');
    }
    return { confirmed: true };
  });

  app.post('/session', { bodyLimit: 4_096 }, async (request, reply) => {
    const body = request.body as { token?: unknown; email?: unknown; password?: unknown } | undefined;
    if (body?.token === undefined) {
      throttle(`sign-in:${request.ip}`, 60, 60_000);
      const email = canonicalEmail(body?.email);
      const password = accountPassword(body?.password);
      const invalid = 'Неверный email или пароль.';
      if (!email || !password) throw new WebError(401, invalid);
      throttle(`sign-in-email:${digest(email)}`, 8, 15 * 60_000);
      const match = await accounts.credentials(email);
      const verified = await verifyAccountPassword(password, match?.passwordHash);
      if (!match || !verified) throw new WebError(401, invalid);
      const session: Session = { kind: 'account', owner_key: accountOwnerKey(match.account), account: match.account };
      await establishSession(request, reply, session);
      return publicSession(session);
    }
    const token = stringValue(body?.token, 'ключ приглашения', 256);
    const hash = digest(token);
    const candidate = Buffer.from(hash, 'hex');
    let owner: string | undefined;
    for (const [key, stored] of options.invites) {
      if (timingSafeEqual(Buffer.from(stored, 'hex'), candidate)) owner = key;
    }
    if (!owner) throw new WebError(401, 'Ключ приглашения не распознан.');
    const session: Session = { kind: 'invite', owner_key: owner, invite_hash: hash };
    await establishSession(request, reply, session);
    return publicSession(session);
  });

  app.delete('/session', async (request, reply) => {
    const hash = cookieHash(request);
    if (hash) {
      await store.deleteSession(hash);
      activity.disconnectSession(hash);
    }
    sessionCookie(reply, SESSION_COOKIE, '', 0, options.secureCookies);
    sessionCookie(reply, DEMO_COOKIE, '', 0, options.secureCookies);
    return publicSession(null);
  });

  async function requireMaster(request: FastifyRequest): Promise<string> {
    const session = await currentSession(request);
    if (!session) throw new WebError(401, 'Войдите в PERO CAD.');
    if (session.kind !== 'account' || session.account.role !== 'master') throw new WebError(403, 'Сборщиков ведёт мастер организации.');
    return session.account.organization.id;
  }

  async function requireAssembler(request: FastifyRequest): Promise<string> {
    const session = await currentSession(request);
    if (!session) throw new WebError(401, 'Войдите в PERO CAD.');
    if (session.kind !== 'account' || session.account.role !== 'assembler') {
      throw new WebError(403, 'Рабочее место доступно сборщику.');
    }
    if (session.account.mustChangePassword) throw new WebError(403, 'Сначала смените временный пароль.');
    return cookieHash(request)!;
  }

  function temporaryPassword(input: unknown): string {
    const password = accountPassword(input);
    if (!password) throw new WebError(400, 'Задайте временный пароль длиной от 12 до 128 символов.');
    return password;
  }

  app.get('/assemblers', async request => ({ assemblers: await accounts.listAssemblers(await requireMaster(request)) }));

  app.post('/assemblers', { bodyLimit: 4_096 }, async (request, reply) => {
    const organization = await requireMaster(request);
    throttle(`assembler-management:${organization}`, 24, 60_000);
    const body = request.body as { email?: unknown; temporaryPassword?: unknown } | undefined;
    const email = canonicalEmail(body?.email);
    if (!email) throw new WebError(400, 'Проверьте адрес электронной почты сборщика.');
    const password = temporaryPassword(body?.temporaryPassword);
    const assembler = await accounts.addAssembler(organization, email, await hashAccountPassword(password));
    if (!assembler) throw new WebError(409, 'Этот адрес нельзя использовать для сборщика.');
    return reply.code(201).send({ assembler });
  });

  app.post<{ Params: { id: string }; Body: { temporaryPassword?: unknown } }>('/assemblers/:id/temporary-password',
    { bodyLimit: 4_096 }, async request => {
      const organization = await requireMaster(request);
      throttle(`assembler-management:${organization}`, 24, 60_000);
      const assemblerId = id(request.params.id, 'Сборщик не найден.');
      const password = temporaryPassword(request.body?.temporaryPassword);
      const updated = await accounts.resetAssembler(organization, assemblerId, await hashAccountPassword(password));
      if (!updated) throw new WebError(404, 'Сборщик не найден.');
      for (const hash of updated.revoked) activity.disconnectSession(hash);
      return { assembler: updated.assembler };
    });

  app.post('/account/password', { bodyLimit: 4_096 }, async (request, reply) => {
    const session = await currentSession(request);
    const hash = cookieHash(request);
    if (!session || !hash) throw new WebError(401, 'Войдите в PERO CAD.');
    if (session.kind !== 'account' || session.account.role !== 'assembler') throw new WebError(403, 'Смена пароля доступна сборщику.');
    throttle(`assembler-password:${session.account.id}`, 8, 15 * 60_000);
    const body = request.body as { currentPassword?: unknown; newPassword?: unknown } | undefined;
    const current = accountPassword(body?.currentPassword);
    const next = accountPassword(body?.newPassword);
    if (!next) throw new WebError(400, 'Задайте новый пароль длиной от 12 до 128 символов.');
    if (!current) throw new WebError(401, 'Текущий пароль не подходит.');
    if (next === current) throw new WebError(400, 'Новый пароль должен отличаться от текущего.');
    const passwordHash = await accounts.assemblerPassword(session.account);
    if (!await verifyAccountPassword(current, passwordHash)) throw new WebError(401, 'Текущий пароль не подходит.');
    const updated = await accounts.changeAssemblerPassword(session.account, hash, await hashAccountPassword(next));
    if (!updated) throw new WebError(401, 'Сессия завершена. Войдите в PERO CAD.');
    for (const revoked of updated.revoked) activity.disconnectSession(revoked);
    sessionCookie(reply, SESSION_COOKIE, '', 0, options.secureCookies);
    sessionCookie(reply, DEMO_COOKIE, '', 0, options.secureCookies);
    return publicSession(null);
  });

  app.post('/demo', async (request, reply) => {
    if (!options.demoEnabled) throw new WebError(404, 'Демонстрационный проект недоступен.');
    const session = await currentSession(request) ?? PUBLIC_DEMO;
    requireArchive(session);
    if (session.kind === 'demo') sessionCookie(reply, DEMO_COOKIE, '1', DEMO_SESSION_SECONDS, options.secureCookies);
    const projectId = await store.createDemo(session.owner_key, options.runtime.demo(), options.demoRecipeVersion);
    worker.wake();
    const project = await store.project(session.owner_key, projectId);
    return reply.code(project.status === 'pending' ? 202 : 200).send({ project });
  });

  app.get('/materials', async (request) => {
    await requireSession(request);
    return { materials: await options.runtime.materials() };
  });

  app.get('/models', async () => {
    const catalog = await options.runtime.listModels();
    return { defaultId: catalog.defaultId, models: catalog.models.filter((model) => model.vision && model.chat !== false) };
  });

  app.get('/provider-status', async (request) => {
    const session = await currentSession(request);
    if (!session) throw new WebError(401, 'Войдите в PERO CAD.');
    requireDesigner(session);
    return store.lastProviderOutcomes(session.owner_key);
  });

  app.get('/generation-metrics',async request=>{
    const session=await currentSession(request);
    if(!session)throw new WebError(401,'Войдите в PERO CAD.');
    requireDesigner(session);
    return {firstRequests:await store.firstRequestMetrics(session.owner_key)};
  });

  app.get('/projects', async (request) => {
    const owner = await requireSession(request, 'archive');
    return { projects: await store.listProjects(owner) };
  });

  app.post('/projects', { bodyLimit: 4_096 }, async (request, reply) => {
    const owner = await requireSession(request, 'design');
    const body = request.body as { name?: unknown } | undefined;
    const projectId = await store.createProject(owner, stringValue(body?.name, 'название проекта', 120));
    return reply.code(201).send({ project: await store.project(owner, projectId) });
  });

  app.get<{ Params: { id: string } }>('/projects/:id', async (request) => {
    const owner = await requireSession(request, 'archive');
    return { project: await store.project(owner, id(request.params.id, 'Проект не найден.')) };
  });

  app.get<{ Params: { id: string; turnId: string } }>('/projects/:id/turns/:turnId/activity', async (request, reply) => {
    const session = await currentSession(request);
    if (!session) throw new WebError(401, 'Войдите в PERO CAD.');
    requireArchive(session);
    const projectId = id(request.params.id, 'Задача не найдена.');
    const turnId = id(request.params.turnId, 'Задача не найдена.');
    const owner = session.owner_key;
    const initial = await store.activityTurn(owner, projectId, turnId);
    if (!initial) throw new WebError(404, 'Задача не найдена.');
    await streamActivity(reply, activity, initial, async () => {
      const current = await currentSession(request);
      return current?.owner_key === owner ? store.activityTurn(owner, projectId, turnId) : null;
    }, cookieHash(request), session.expires_at?.valueOf());
  });

  app.get<{ Params: { id: string; turnId: string } }>('/projects/:id/turns/:turnId/receipt', async (request) => {
    const owner = await requireSession(request, 'archive');
    const receipt = await store.providerReceipt(owner, id(request.params.id, 'Задача не найдена.'),
      id(request.params.turnId, 'Задача не найдена.'));
    if (!receipt) throw new WebError(404, 'Задача не найдена.');
    return receipt;
  });

  app.post<{ Params: { id: string } }>('/projects/:id/messages', async (request, reply) => {
    const owner = await requireSession(request, 'design');
    const projectId = id(request.params.id, 'Проект не найден.');
    const key = requestKey(request);
    const staging = request.isMultipart() ? await mkdtemp(join(tmpdir(), 'pero-cad-upload-')) : undefined;
    try {
      const { text, images, modelId, referenceMode, review } = await chatInput(request, staging);
      const local = review?.action === 'confirm' || review?.action === 'decline';
      const turn = await store.enqueue(owner, projectId, key, {
        kind: 'chat', text, modelId: local ? undefined : modelId, referenceMode: review?.action === 'prepare' ? 'with-references' : referenceMode,
        ...(review && { dimensionReview: review }),
      }, images, async () => {
        const catalog = await options.runtime.listModels().catch(() => undefined);
        const chosen = modelId ?? catalog?.defaultId ?? LEGACY_GLM_MODEL.id;
        return { id: chosen, model: catalog ? catalog.models.find(model => model.id === chosen) ?? null : undefined };
      });
      worker.wake();
      return reply.code(turn.status === 'pending' ? 202 : 200).send({ project: await store.project(owner, projectId), turn });
    } finally {
      if (staging) await rm(staging, { recursive: true, force: true });
    }
  });

  app.post<{ Params: { id: string; turnId: string } }>('/projects/:id/turns/:turnId/retry', { bodyLimit: 1_024 }, async (request, reply) => {
    const owner = await requireSession(request, 'design');
    const projectId = id(request.params.id, 'Проект не найден.');
    const turnId = id(request.params.turnId, 'Задача не найдена.');
    const generation = (request.body as { generation?: unknown } | undefined)?.generation;
    if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 0 || generation >= 2_147_483_647)
      throw new WebError(400, 'Обновите проект и повторите запрос.');
    const turn = await store.retry(owner, projectId, turnId, generation);
    if (turn.status === 'pending') worker.wake();
    return reply.code(turn.status === 'pending' ? 202 : 200).send({ project: await store.project(owner, projectId), turn });
  });

  app.post<{ Params: { id: string } }>('/projects/:id/materials', { bodyLimit: 4_096 }, async (request, reply) => {
    const owner = await requireSession(request, 'design');
    const projectId = id(request.params.id, 'Проект не найден.');
    const key = requestKey(request);
    const body = request.body as { baseRevisionId?: unknown; fromId?: unknown; toId?: unknown } | undefined;
    const baseRevisionId = id(stringValue(body?.baseRevisionId, 'редакцию проекта', 36), 'Редакция не найдена.');
    const fromId = stringValue(body?.fromId, 'исходный материал', 120);
    const toId = stringValue(body?.toId, 'новый материал', 120);
    if (fromId === toId) throw new WebError(400, 'Выберите другой материал.');
    const materials = await options.runtime.materials();
    const target = materials.find((material) => material.id === toId);
    if (!target) throw new WebError(400, 'Выберите материал из каталога.');
    const turn = await store.enqueue(owner, projectId, key, {
      kind: 'material', text: `Замените материал на «${target.name}».`, baseRevisionId, fromId, toId,
    });
    worker.wake();
    return reply.code(turn.status === 'pending' ? 202 : 200).send({ project: await store.project(owner, projectId), turn });
  });

  app.post<{ Params: { id: string } }>('/projects/:id/appearance', { bodyLimit: 4_096 }, async (request, reply) => {
    const owner = await requireSession(request, 'design');
    const projectId = id(request.params.id, 'Проект не найден.');
    const key = requestKey(request);
    const body = request.body as { baseRevisionId?: unknown; partIds?: unknown; decorId?: unknown } | undefined;
    const baseRevisionId = id(stringValue(body?.baseRevisionId, 'редакцию проекта', 36), 'Редакция не найдена.');
    const rawParts = Array.isArray(body?.partIds) ? body?.partIds : [];
    const partIds = [...new Set(rawParts.map(part => typeof part === 'string' ? part.trim() : '').filter(Boolean))];
    if (!partIds.length || partIds.length > 64) throw new WebError(400, 'Укажите детали модели (от одной до шестидесяти четырёх).');
    // Идентификаторы деталей — не UUID, а имена узлов сцены («шкаф/панель»).
    for (const part of partIds) {
      if (!/^[A-Za-z0-9_.~:/-]{1,200}$/.test(part)) throw new WebError(400, 'Некорректный идентификатор детали.');
    }
    const decorId = body?.decorId === null ? null : stringValue(body?.decorId, 'декор', 64);
    if (decorId !== null && !/^facade-[a-z0-9-]{1,56}$/.test(decorId)) throw new WebError(400, 'Выберите декор из каталога фасадов.');
    const turn = await store.enqueue(owner, projectId, key, {
      kind: 'appearance', text: 'Замените материал выбранных деталей.', baseRevisionId, partIds, decorId,
    });
    worker.wake();
    return reply.code(turn.status === 'pending' ? 202 : 200).send({ project: await store.project(owner, projectId), turn });
  });

  app.get<{ Params: { id: string; attachmentId: string } }>('/projects/:id/attachments/:attachmentId', async (request, reply) => {
    const owner = await requireSession(request, 'archive');
    const image = await store.attachment(owner, id(request.params.id, 'Проект не найден.'), id(request.params.attachmentId, 'Вложение не найдено.'));
    return reply.type(image.mime_type).send(image.bytes);
  });

  app.get<{ Params: { id: string; revisionId: string } }>('/projects/:id/revisions/:revisionId/bazis-package', async (request, reply) => {
    const owner = await requireSession(request, 'archive');
    const projectId = id(request.params.id, 'Проект не найден.');
    const revisionId = id(request.params.revisionId, 'Редакция не найдена.');
    const source = await store.bazisPackageSource(owner, projectId, revisionId);
    const archive = buildBazisPackage(source);
    return reply.header('Content-Disposition', disposition(source.fileName, source.revision))
      .type('application/zip').send(archive);
  });

  app.get<{ Params: { id: string; revisionId: string; asset: string } }>('/projects/:id/revisions/:revisionId/:asset', async (request, reply) => {
    const owner = await requireSession(request, 'archive');
    const kind = request.params.asset;
    if (kind !== 'scene' && kind !== 'estimate' && kind !== 'glb' && kind !== 'bazis') {
      throw new WebError(404, 'Артефакт редакции не найден.');
    }
    const artifact = await store.artifact(owner, id(request.params.id, 'Проект не найден.'), id(request.params.revisionId, 'Редакция не найдена.'), kind);
    if (kind === 'bazis') reply.header('Content-Disposition', disposition(artifact.name, artifact.number));
    if (kind === 'glb' && Buffer.isBuffer(artifact.data)) {
      const etag = `"${digest(artifact.data)}"`;
      reply.header('ETag', etag).header('Cache-Control', 'private, no-cache').header('Vary', 'Cookie');
      const previous = request.headers['if-none-match'];
      if (previous?.split(',').some(value => value.trim() === '*' || value.trim().replace(/^W\//u, '') === etag))
        return reply.code(304).send();
    }
    return reply.type(artifact.contentType).send(artifact.data);
  });

  app.post<{ Params: { id: string; revisionId: string } }>('/projects/:id/revisions/:revisionId/rebuild', async (request, reply) => {
    const owner = await requireSession(request, 'design');
    const projectId = id(request.params.id, 'Проект не найден.');
    const baseRevisionId = id(request.params.revisionId, 'Редакция не найдена.');
    const turn = await store.enqueue(owner, projectId, requestKey(request), {
      kind: 'rebuild', baseRevisionId, text: 'Пересборка редакции',
    });
    worker.wake();
    return reply.code(turn.status === 'pending' ? 202 : 200).send({ project: await store.project(owner, projectId), turn });
  });

  // B3D, GLB и ведомость публикуются вместе. Повторный выпуск этой редакции
  // возвращает уже сохранённую выгрузку через ту же ссылку.
  app.post<{ Params: { id: string; revisionId: string } }>('/projects/:id/revisions/:revisionId/bazis', async (request) => {
    const owner = await requireSession(request, 'archive');
    const project = await store.project(owner, id(request.params.id, 'Проект не найден.'));
    const revisionId = id(request.params.revisionId, 'Редакция не найдена.');
    if (!project.revisions.some((revision) => revision.id === revisionId)) throw new WebError(404, 'Редакция не найдена.');
    return { project };
  });
}
