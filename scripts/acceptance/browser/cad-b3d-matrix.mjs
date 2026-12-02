import { createHash } from 'node:crypto';
import { copyFile, mkdtemp, readFile, realpath, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { cadAcceptanceOrigin, fingerprintFile, runCadImport } from './cad-import.mjs';

const staging = 'https://cad-staging.peromebel.by';
const caseId = /^[a-z0-9][a-z0-9_-]{0,63}(?![\s\S])/u;
const sha256 = /^[a-f0-9]{64}(?![\s\S])/u;
const releaseSha = /^[a-f0-9]{40}(?![\s\S])/u;
const version = /^\d{1,4}(?:\.\d{1,8}){1,4}(?![\s\S])/u;
const warningCode = /^[A-Z][A-Z0-9_]{0,79}(?![\s\S])/u;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}(?![\s\S])/u;
const defaultToleranceMm = .02;
const depthToleranceMm = .001;
const closureToleranceMm = .00001;
const counts = {
  panels: 'панелей', solids: 'тел', groups: 'групп', nestedGroups: 'вложенных групп',
  bentPanels: 'гнутых панелей', holes: 'отверстий', milling: 'выборок',
};
const motionKeys = ['door', 'drawer', 'estimated'];
const detailKeys = ['partId', 'kind', 'holes', 'edges', 'milling', 'millingDepthMm', 'closedPathSegments', 'thicknessMm', 'groupId'];

class FixtureError extends Error {}

function requireFixture(condition, message) {
  if (!condition) throw new FixtureError(message);
}

const record = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const hasKeys = (value, keys) => record(value) && Object.keys(value).every(key => keys.includes(key));
const positive = value => Number.isFinite(value) && value > 0;
const count = value => Number.isSafeInteger(value) && value >= 0;
const numberVector = (value, size) => Array.isArray(value) && value.length === size && value.every(Number.isFinite);
const partId = value => typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f]/u.test(value);

function relativeFixture(value, extension) {
  return typeof value === 'string' && value.toLowerCase().endsWith(extension) && !/[\\:\u0000-\u001f]/u.test(value) &&
    value.split('/').every(part => part && part !== '.' && part !== '..');
}

function validateProvenance(value) {
  requireFixture(hasKeys(value, ['kind', 'appVersion', 'documentVersion', 'proof']) &&
    ['native', 'native-resave', 'synthetic'].includes(value.kind),
    'Укажите происхождение образца.');
  for (const key of ['appVersion', 'documentVersion']) {
    if (value[key] !== undefined) requireFixture(typeof value[key] === 'string' && version.test(value[key]),
      'Проверьте версию приложения или формата документа образца.');
  }
  if (value.kind === 'native') requireFixture(value.appVersion || value.documentVersion,
    'Укажите версию приложения или формата документа образца.');
  if (value.kind === 'native-resave') requireFixture(value.appVersion && value.proof,
    'Для пересохранённого образца укажите точную версию БАЗИС и приложите протокол.');
  if (value.proof !== undefined) requireFixture(hasKeys(value.proof, ['file', 'sha256']) &&
    relativeFixture(value.proof.file, '.json') && typeof value.proof.sha256 === 'string' && sha256.test(value.proof.sha256),
  'Проверьте файл и SHA-256 протокола образца.');
}

function validateDetails(details) {
  const ids = new Set();
  for (const detail of details) {
    requireFixture(hasKeys(detail, detailKeys) && partId(detail.partId) && ['panel', 'solid'].includes(detail.kind) &&
      !ids.has(detail.partId), 'Проверьте идентификаторы деталей образца.');
    ids.add(detail.partId);
    for (const key of ['holes', 'edges', 'milling', 'closedPathSegments']) {
      if (detail[key] !== undefined) requireFixture(count(detail[key]), 'Проверьте число элементов детали образца.');
    }
    for (const key of ['millingDepthMm', 'thicknessMm']) {
      if (detail[key] !== undefined) requireFixture(positive(detail[key]), 'Проверьте размеры детали образца.');
    }
    if (detail.groupId !== undefined) requireFixture(partId(detail.groupId), 'Проверьте группу детали образца.');
    if (detail.kind === 'solid') requireFixture(!detailKeys.slice(2, 8).some(key => detail[key] !== undefined),
      'Проверки панели требуют деталь типа panel.');
    if (detail.closedPathSegments !== undefined) requireFixture(detail.closedPathSegments >= 2,
      'Проверьте число участков замкнутой выборки.');
  }
}

function validateExpected(value) {
  requireFixture(hasKeys(value, ['parts', 'boundsMm', 'toleranceMm', ...Object.keys(counts), 'motions', 'warnings', 'details']) &&
    count(value.parts) && value.parts > 0 && numberVector(value.boundsMm, 3) && value.boundsMm.every(positive) &&
    (value.toleranceMm === undefined || positive(value.toleranceMm)), 'Проверьте ожидаемые детали и габариты образца.');
  for (const key of Object.keys(counts)) {
    if (value[key] !== undefined) requireFixture(count(value[key]), 'Проверьте ожидаемое количество элементов образца.');
  }
  if (value.motions !== undefined) requireFixture(hasKeys(value.motions, motionKeys) &&
    Object.values(value.motions).every(count), 'Проверьте ожидаемые движения образца.');
  if (value.warnings !== undefined) requireFixture(record(value.warnings) &&
    Object.entries(value.warnings).every(([code, total]) => warningCode.test(code) && count(total) && total > 0),
  'Проверьте ожидаемые предупреждения образца.');
  if (value.details !== undefined) {
    requireFixture(Array.isArray(value.details), 'Проверьте список свойств деталей образца.');
    validateDetails(value.details);
  }
}

export function parseB3dMatrix(manifest) {
  requireFixture(hasKeys(manifest, ['version', 'cases']) && manifest.version === 1 &&
    Array.isArray(manifest.cases) && manifest.cases.length > 0, 'Проверьте версию и состав матрицы.');
  const ids = new Set();
  for (const item of manifest.cases) {
    requireFixture(hasKeys(item, ['id', 'file', 'bytes', 'sha256', 'provenance', 'expected']) &&
      typeof item.id === 'string' && caseId.test(item.id) && relativeFixture(item.file, '.b3d') &&
      count(item.bytes) && item.bytes > 0 && typeof item.sha256 === 'string' && sha256.test(item.sha256),
    'Проверьте идентификатор, файл, размер и SHA-256 образца.');
    requireFixture(!ids.has(item.id), 'Обнаружен повтор идентификатора образца.');
    ids.add(item.id);
    validateProvenance(item.provenance);
    validateExpected(item.expected);
  }
  return manifest;
}

async function manifestFile(directory, name) {
  let actual;
  try { actual = await realpath(resolve(directory, name)); }
  catch { throw new FixtureError('Файл образца или протокола недоступен.'); }
  const path = relative(directory, actual);
  requireFixture(path && path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path) && (await stat(actual)).isFile(),
    'Файл образца и протокол должны находиться в каталоге манифеста.');
  return actual;
}

async function observeProvenance(root, item) {
  const { kind, appVersion, documentVersion, proof } = item.provenance;
  if (!proof) return { kind, appVersion, documentVersion, proofVerified: false };
  const path = await manifestFile(root, proof.file);
  const bytes = await readFile(path);
  requireFixture(createHash('sha256').update(bytes).digest('hex') === proof.sha256,
    'SHA-256 нативного протокола отличается от манифеста.');
  let observation;
  try { observation = JSON.parse(bytes.toString('utf8')); }
  catch { throw new FixtureError('Нативный протокол должен содержать JSON.'); }
  requireFixture(record(observation), 'Нативный протокол должен содержать объект JSON.');
  const { status, ok, sourceSha256, originalSha256, editedSha256 } = observation;
  const reportedVersion = observation.appVersion === undefined ? observation.version : observation.appVersion;
  const resaved = kind === 'native-resave';
  if (resaved) {
    const passed = status === 'passed';
    const succeeded = ok === true;
    requireFixture((passed || succeeded) && (status === undefined || passed) && (ok === undefined || succeeded),
      'Нативный протокол должен явно подтверждать успех пересохранения.');
  }
  const matchingFile = resaved ? (editedSha256 === undefined ? sourceSha256 : editedSha256) === item.sha256
    : [sourceSha256, originalSha256, editedSha256].includes(item.sha256);
  const matchingVersion = resaved ? reportedVersion === appVersion
    : appVersion === undefined || typeof reportedVersion !== 'string' || reportedVersion === appVersion;
  requireFixture(status !== 'failed' && ok !== false && matchingFile && matchingVersion &&
    (documentVersion === undefined || observation.documentVersion === undefined || observation.documentVersion === documentVersion),
  'Нативный протокол не подтверждает SHA-256 или версию образца.');
  return { kind, appVersion, documentVersion, proofVerified: true, proofSha256: proof.sha256 };
}

async function requireSource(path, expected) {
  const actual = await fingerprintFile(path);
  requireFixture(actual.bytes === expected.bytes && actual.sha256 === expected.sha256, 'Размер или SHA-256 исходника отличается от манифеста.');
}

export async function loadB3dMatrix(manifestPath) {
  let path, manifest;
  try {
    path = await realpath(manifestPath);
    manifest = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    throw new FixtureError('Не удалось прочитать манифест матрицы.');
  }
  const root = dirname(path);
  const cases = [];
  for (const item of parseB3dMatrix(manifest).cases) {
    try {
      const path = await manifestFile(root, item.file);
      await requireSource(path, item);
      const provenance = await observeProvenance(root, item);
      cases.push({ ...item, path, provenance });
    } catch (error) {
      const reason = error instanceof FixtureError ? error.message : 'Не удалось прочитать контрольный файл.';
      throw new FixtureError(`${item.id}. ${reason}`);
    }
  }
  return { version: manifest.version, cases };
}

function array(value) {
  return Array.isArray(value) ? value : [];
}

function warningCounts(scene) {
  const totals = new Map();
  for (const { code, count: operations } of array(scene.importWarnings)) {
    requireFixture(typeof code === 'string' && warningCode.test(code) && count(operations) && operations > 0,
      'Некорректное предупреждение в сохранённой сцене.');
    totals.set(code, (totals.get(code) ?? 0) + operations);
  }
  return Object.fromEntries([...totals].sort(([first], [second]) => first.localeCompare(second)));
}

function verifyMilling(cuts, detail) {
  if (detail.millingDepthMm !== undefined) requireFixture(cuts.length > 0 && cuts.every(cut => {
    const profile = array(cut.profile);
    return profile.length > 0 && profile.every(point => numberVector(point, 2)) &&
      Math.abs(Math.max(...profile.map(point => point[1])) - detail.millingDepthMm) <= depthToleranceMm;
  }), 'Глубина выборки контрольной детали изменилась.');
  if (detail.closedPathSegments !== undefined) requireFixture(cuts.length > 0 && cuts.every(cut => {
    const path = array(cut.path);
    return path.length === detail.closedPathSegments && path.every((segment, i) => {
      const next = path[(i + 1) % path.length];
      return segment?.type === 'line' && numberVector(segment.end, 2) && numberVector(next?.start, 2) &&
        Math.hypot(segment.end[0] - next.start[0], segment.end[1] - next.start[1]) <= closureToleranceMm;
    });
  }), 'Траектория профильной выборки должна быть замкнутой.');
}

function verifyDetails(panels, solids, details, tolerance) {
  for (const detail of details) {
    const parts = (detail.kind === 'panel' ? panels : solids).filter(part => part.id === detail.partId);
    requireFixture(parts.length === 1, 'Контрольная деталь должна присутствовать в сцене ровно один раз.');
    const part = parts[0];
    if (detail.groupId !== undefined) requireFixture(part.groupId === detail.groupId, 'У контрольной детали изменилась группа.');
    if (detail.edges !== undefined) requireFixture(array(part.edges).length === detail.edges, 'Число кромок контрольной детали изменилось.');
    if (detail.holes !== undefined) requireFixture(array(part.holes).length === detail.holes, 'Число отверстий контрольной детали изменилось.');
    const cuts = array(part.milling);
    if (detail.milling !== undefined) requireFixture(cuts.length === detail.milling, 'Число выборок контрольной детали изменилось.');
    if (detail.thicknessMm !== undefined) {
      const axis = { xy: 2, xz: 1, yz: 0 }[part.plane];
      const thickness = part.bend?.thickness ?? part.frame?.thickness ?? part.max?.[axis] - part.min?.[axis];
      requireFixture(Math.abs(thickness - detail.thicknessMm) <= tolerance, 'Толщина контрольной детали изменилась.');
    }
    verifyMilling(cuts, detail);
  }
}

export function verifyB3dCaseScene(scene, expected) {
  const tolerance = expected.toleranceMm ?? defaultToleranceMm;
  requireFixture(scene?.units === 'mm' && Array.isArray(scene.panels) && numberVector(scene.bounds?.min, 3) &&
    numberVector(scene.bounds?.max, 3), 'В сохранённой сцене недоступны детали или габариты в миллиметрах.');
  const { panels } = scene;
  const solids = array(scene.solids), groups = array(scene.groups), motions = array(scene.motions);
  const dimensions = scene.bounds.max.map((value, i) => value - scene.bounds.min[i]);
  const partCount = panels.length + solids.length + array(scene.previewParts).length;
  requireFixture(partCount === expected.parts, 'Число деталей отличается от контрольного.');
  requireFixture(dimensions.every((value, i) => Math.abs(value - expected.boundsMm[i]) <= tolerance),
    'Габариты отличаются от контрольных значений.');
  const actual = {
    panels: panels.length, solids: solids.length, groups: groups.length,
    nestedGroups: groups.filter(group => group.parentId).length, bentPanels: panels.filter(part => part.bend).length,
    holes: panels.reduce((total, part) => total + array(part.holes).length, 0),
    milling: panels.reduce((total, part) => total + array(part.milling).length, 0),
  };
  for (const [key, name] of Object.entries(counts)) if (expected[key] !== undefined) {
    requireFixture(actual[key] === expected[key], `Число ${name} отличается от контрольного.`);
  }
  const motionTotals = {
    door: motions.filter(motion => motion.kind === 'door').length, drawer: motions.filter(motion => motion.kind === 'drawer').length,
    estimated: array(scene.estimatedMotionIds).length,
  };
  for (const [key, total] of Object.entries(expected.motions ?? {})) {
    requireFixture(motionTotals[key] === total, 'Число движений отличается от контрольного.');
  }
  const warnings = warningCounts(scene);
  if (expected.warnings !== undefined) requireFixture(Object.keys(warnings).length === Object.keys(expected.warnings).length &&
    Object.entries(expected.warnings).every(([code, total]) => warnings[code] === total), 'Предупреждения отличаются от контрольных.');
  verifyDetails(panels, solids, expected.details ?? [], tolerance);
  return { partCount, dimensions, ...actual, motions: motionTotals, warnings, checkedDetails: expected.details?.length ?? 0 };
}

function declaredRelease(base, release) {
  if (base !== staging && release === undefined) return undefined;
  requireFixture(hasKeys(release, ['revision', 'digest']) && typeof release.revision === 'string' && releaseSha.test(release.revision) &&
    typeof release.digest === 'string' && release.digest.startsWith('sha256:') && sha256.test(release.digest.slice(7)),
  'Укажите точные SHA ревизии и digest образа staging.');
  return { revision: release.revision, digest: release.digest, verification: 'caller' };
}

async function runCase(base, item, runImport) {
  const directory = await mkdtemp(join(tmpdir(), 'pero-b3d-matrix-case-'));
  const file = join(directory, item.id + '.b3d');
  try {
    await copyFile(item.path, file);
    await requireSource(file, item);
    const result = await runImport({
      baseUrl: base, file, fixtureId: item.id, bytes: item.bytes, sha256: item.sha256,
      partCount: item.expected.parts, dimensions: item.expected.boundsMm, toleranceMm: item.expected.toleranceMm,
      inspectScene: scene => verifyB3dCaseScene(scene, item.expected),
    });
    requireFixture(result.status === 'passed' && result.sourceSha256 === item.sha256 && result.sourceBytes === item.bytes &&
      result.downloadedSha256 === item.sha256 && result.downloadedBytes === item.bytes && typeof result.glbSha256 === 'string' &&
      sha256.test(result.glbSha256) && uuid.test(result.project) && uuid.test(result.revision) && result.observed,
    'Отчёт браузера не подтвердил хеши или редакцию.');
    return {
      status: 'passed', project: result.project, revision: result.revision, downloadedSha256: result.downloadedSha256,
      downloadedBytes: result.downloadedBytes, glbSha256: result.glbSha256, observed: result.observed,
    };
  } finally {
    await unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
    await rmdir(directory);
  }
}

export async function runB3dMatrix({ matrix, baseUrl, release, runImport = runCadImport }) {
  const base = cadAcceptanceOrigin(baseUrl);
  const pinned = declaredRelease(base, release);
  const reports = [];
  for (const item of matrix.cases) {
    const sample = { id: item.id, sourceSha256: item.sha256, sourceBytes: item.bytes, provenance: item.provenance };
    try {
      reports.push({ ...sample, ...await runCase(base, item, runImport) });
    } catch (error) {
      reports.push({ ...sample, status: 'failed',
        reason: error instanceof FixtureError ? error.message : 'Сценарий импорта в браузере не завершился.' });
    }
  }
  return { scenario: 'cad-b3d-matrix', version: 1, base, release: pinned,
    status: reports.every(item => item.status === 'passed') ? 'passed' : 'failed', cases: reports };
}

async function main() {
  const { values } = parseArgs({ options: {
    'base-url': { type: 'string' }, manifest: { type: 'string' }, revision: { type: 'string' }, digest: { type: 'string' },
    out: { type: 'string' },
  } });
  requireFixture(values.manifest && values['base-url'], 'Укажите --manifest и --base-url.');
  const baseUrl = cadAcceptanceOrigin(values['base-url']);
  const release = values.revision === undefined && values.digest === undefined
    ? undefined : { revision: values.revision, digest: values.digest };
  declaredRelease(baseUrl, release);
  const result = await runB3dMatrix({ matrix: await loadB3dMatrix(values.manifest), baseUrl, release });
  if (values.out) await writeFile(values.out, JSON.stringify(result, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify(result));
  if (result.status !== 'passed') process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try { await main(); }
  catch (error) {
    console.error(error instanceof FixtureError ? error.message : 'Не удалось выполнить матрицу. Проверьте адрес стенда и доступ к файлам.');
    process.exitCode = 1;
  }
}
