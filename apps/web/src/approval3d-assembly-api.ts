import type { MeasuredControlDimension } from '../../../scripts/approval3d/geometry-controls.mjs';
import type { PhotoModel } from './approval3d-api';
import type { Decision } from './approval3d-engineering-api';
import { ApiError } from './api';
import { supportWarning } from './approval3d-support';
import { referenceHash, ReferenceFileError } from './approval3d-engineering-files';
import { boundedBody } from './approval3d-sketch';
import { checkedAssemblyReport } from './approval3d-assembly-verify';

type Vec3 = [number, number, number];
type Box = { min: Vec3; max: Vec3 };
type Target = { cabinetId: string; faceId: string; edgeId: string };
type Plates = { faceUid: number; edgeUid: number };
type Joint = Plates & { ownerUid: number };
type Materials = { faceMaterial: string; edgeMaterial: string };
export type AssemblyPair = Target & Plates & Materials & {
  faceRole: 'left' | 'right'; edgeRole: 'base' | 'top'; lengthMm: number;
};
export type AssemblySample = Joint & Materials & {
  fastId: number; entry: Vec3; hasMesh: boolean; faceMm: number; edgeMm: number; throughDiameterMm: number;
  edgeDiameterMm: number; edgeDepthMm: number; secondaryStart: 'face' | 'edge';
};
type Segment = { entry: Vec3; exit: Vec3; diameterMm: number; depthMm: number; thicknessMm: number };
type Measurement = {
  entry: Vec3; direction: Vec3; face: Segment; edge: Segment; secondaryStart: 'face' | 'edge';
};
type MaterialMatch = 'same' | 'different' | 'unknown';
type Placed = Joint & { sample: Joint };
type Failure = 'different' | 'incomplete';
type Check = Placed & ({ status: Failure; message: string } | {
  status: 'matched'; measurement: Measurement; hasMesh: boolean;
  materialNames: { face: MaterialMatch; edge: MaterialMatch };
});
type Safety = {
  referenceSha256: string; revisionId: string; decisionId: string;
  releaseAllowed: false; physicalDrillingVerified: false; connectionsVerified: false; materialCompatibilityVerified: false;
};
export type AssemblyReport = Safety & {
  version: 1; kind: 'approval-assembly'; status: 'review' | Failure;
  sketchSha256: string; planSha256?: string; candidateSha256?: string;
  dimensions: { width: number; height: number; depth: number };
  controlDimensions?: Omit<MeasuredControlDimension, 'id' | 'label'>[];
  parts: number; motions: number; carcassThicknessMm: number;
  samples: AssemblySample[]; pairs: AssemblyPair[]; placements: (Placed & { entry: Vec3 })[];
  issues: string[]; limitations: string[];
  joints?: Safety & {
    status: 'matched' | Failure; message: string; candidateSha256: string; checked: number; expected: number;
    placements: Check[]; uncheckedContacts: Plates[];
  };
  bounds?: {
    sketch: Box; body: Box; handles?: Box; assembly: Box;
    parts: (Box & { uid: number; partId: string; handle: boolean; motionId?: string })[];
    mounts: (Box & { uid: number; fastId: number; frame: { origin: Vec3; rotation: [number, number, number, number] } })[];
  };
};
type Revision = Pick<PhotoModel['revision'],
  'id' | 'number' | 'scene' | 'actual' | 'requirements' | 'carcass' | 'deskSupport' | 'deskSupportBlocked'>;
export type AssemblyContext = { projectId: string; revision: Revision; decision: Decision };
export type AssemblySource = { file: File; hash: string };
export type AssemblySelection = {
  choices: AssemblyReport; sample: AssemblySample; pairs: AssemblyPair[];
  offsets: { startMm: number; endMm?: number };
};

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const limit = 32 * 1024 ** 2;
const axes = ['width', 'height', 'depth'] as const;

export function assemblyBlock(revision: Revision, current?: Decision | null) {
  const { requirements, actual, carcass, scene } = revision;
  const labels = { width: 'ширину', height: 'высоту', depth: 'глубину с ручками', carcassThicknessMm: 'толщину корпуса' };
  const missing = [...axes, 'carcassThicknessMm' as const].filter(key => !(Number(requirements?.[key]) > 0));
  const steps: string[] = [];
  const warning = supportWarning(revision);
  if (revision.deskSupportBlocked) return warning + ' Проверочная сборка с крепежом недоступна.';
  if (warning) steps.push(warning + (revision.deskSupport?.kind === 'wall' && revision.deskSupport.status === 'confirmed'
    ? 'Для этой редакции доступен только эскиз B3D.' : 'Уточните опору в «Параметрах» и отправьте правку.'));
  if (missing.length) steps.push('В «Параметрах» укажите ' + missing.map(key => labels[key]).join(', ') +
    ' и сохраните редакцию.');
  if (actual && axes.some((key, i) => scene.size[i] > actual[key] + .001))
    steps.push('Детали занимают только часть заявленного габарита. Уточните размеры в сохранённой редакции.');
  if (!carcass?.panelCount || (requirements?.carcassThicknessMm && carcass.thicknessMm !== requirements.carcassThicknessMm))
    steps.push('Нужен прямоугольный корпус с подтверждённой толщиной плит. Проверьте модель и рецепт.');
  const measured = current?.measurements;
  if (!current?.confirmed || current.revisionId !== revision.id || !actual || !measured ||
      axes.some(key => actual[key] !== measured[key] ||
        (requirements?.[key] && Math.abs(actual[key] - requirements[key]) > .001)) ||
      actual.doors !== measured.doors || actual.drawers !== measured.drawers ||
      actual.drawerDirection !== measured.drawerDirection || actual.doors + actual.drawers !== scene.motions.length)
    steps.push('Сверьте замеры и открывание, затем подтвердите решение для этой редакции.');
  if (current?.confirmed && current.material)
    steps.push('Замену материала панели эталона нельзя проверить по эскизу. Используйте локальную сверку или измените решение.');
  return steps.join(' ');
}

// Сравнение десятичных цифр исключает округление при переводе в Number, включая запись с экспонентой.
export function assemblyOffset(text: string) {
  const input = text.trim().replace(',', '.');
  if (input.length > 64 || !/^\d*\.?(?:\d+)$/u.test(input)) return;
  const value = Number(input);
  if (!(value > 0 && value <= 1_000_000)) return;
  const [whole, fraction = ''] = input.split('.');
  const plain = (whole || '0').replace(/^0+(?=\d)/u, '') + (fraction ? '.' + fraction : '');
  const [mantissa, exponent] = String(value).split('e-');
  const canonical = exponent ? '0.' + '0'.repeat(Number(exponent) - 1) + mantissa.replace('.', '') : mantissa;
  if ((fraction ? plain.replace(/0+$/u, '').replace(/\.$/u, '') : plain) === canonical) return value;
}

export async function assemblySample(file: File): Promise<AssemblySource> {
  if (!file.name.toLowerCase().endsWith('.b3d') || !file.size || file.size > limit)
    throw new ApiError(400, 'Выберите непустой образец B3D до 32 МиБ.');
  try {
    return { file, hash: await referenceHash(file) };
  } catch (reason) {
    throw new ApiError(400, reason instanceof ReferenceFileError ? reason.message :
      'Не удалось прочитать образец. Выберите его заново.');
  }
}

async function jsonBody(response: Response) {
  const invalid = new ApiError(422, 'Не удалось прочитать отчёт. Повторите проверку образца.');
  if (response.headers.get('Content-Type')?.split(';')[0] !== 'application/json') throw invalid;
  const chunks = await boundedBody(response, 4 * 1024 ** 2, invalid, new ApiError(413, 'Отчёт превышает 4 МиБ.'));
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(await new Blob(chunks).arrayBuffer());
    return JSON.parse(text) as unknown;
  } catch { throw invalid; }
}

async function send(ctx: AssemblyContext, source: AssemblySource, signal: AbortSignal,
    selection?: AssemblySelection, confirmation?: { planSha256: string }) {
  const { projectId, revision, decision } = ctx;
  const block = assemblyBlock(revision, decision);
  if (block || ![projectId, revision.id, decision.id].every(id => uuid.test(id)) ||
      !Number.isSafeInteger(revision.number) || revision.number < 1)
    throw new ApiError(400, block || 'Выберите сохранённую редакцию и подтвердите решение.');
  const { file, hash } = await assemblySample(source.file);
  signal.throwIfAborted();
  if (hash !== source.hash) throw new ApiError(422, 'Образец изменился. Выберите его заново.');
  const command = {
    version: 1, revisionId: revision.id, decisionId: decision.id, referenceSha256: hash,
    ...(selection && {
      sketchSha256: selection.choices.sketchSha256,
      sample: { ownerUid: selection.sample.ownerUid, faceUid: selection.sample.faceUid, edgeUid: selection.sample.edgeUid },
      targets: selection.pairs.map(({ cabinetId, faceId, edgeId }) => ({ cabinetId, faceId, edgeId })),
      offsets: selection.offsets,
    }),
    ...(confirmation && { ...confirmation, confirmed: true, materialConfirmed: true }),
  };
  const form = new FormData();
  form.append('command', JSON.stringify(command));
  form.append('reference', file.slice(0, file.size, 'application/octet-stream'), 'sample.b3d');
  const base = `/api/web/approval3d/projects/${projectId}/revisions/${revision.id}/engineering/${decision.id}/assembly/`;
  const response = await fetch(base + (confirmation ? 'copy.b3d' : 'preview'), {
    method: 'POST', mode: 'same-origin', cache: 'no-store', redirect: 'error', body: form, signal,
  });
  const { status, headers } = response;
  if ([401, 403, 404, 410].includes(status)) throw new ApiError(status, 'Нет доступа к этой редакции.');
  if (!response.ok) {
    const data = await jsonBody(response).catch(() => null);
    const message = data && typeof data === 'object' && 'error' in data && typeof data.error === 'string' &&
      data.error.trim() && data.error.length <= 500 ? data.error : 'Сервис временно недоступен. Повторите попытку.';
    throw new ApiError(status, message);
  }
  if (status !== 200 || response.redirected ||
      !headers.get('Cache-Control')?.split(',').some(v => v.trim().toLowerCase() === 'no-store'))
    throw new ApiError(422, 'Ответ сервера не прошёл проверку. Повторите расчёт.');
  return response;
}

export async function previewAssembly(ctx: AssemblyContext, source: AssemblySource, signal: AbortSignal,
    selection?: AssemblySelection) {
  const value = await jsonBody(await send(ctx, source, signal, selection));
  signal.throwIfAborted();
  return checkedAssemblyReport(value, ctx, source.hash, selection);
}

export async function downloadAssembly(ctx: AssemblyContext, source: AssemblySource, signal: AbortSignal,
    selection: AssemblySelection, report: AssemblyReport) {
  checkedAssemblyReport(report, ctx, source.hash, selection);
  const invalid = new ApiError(422, 'Файл не соответствует проверенному плану. Повторите расчёт.');
  if (report.status !== 'review' || !report.planSha256 || !report.candidateSha256) throw invalid;
  const response = await send(ctx, source, signal, selection, { planSha256: report.planSha256 });
  const { number, id } = ctx.revision;
  const name = `ПРОВЕРКА-редакция-${number}.b3d`;
  const disposition = `attachment; filename="ASSEMBLY-CHECK-rev-${number}.b3d"; filename*=UTF-8''${encodeURIComponent(name)}`;
  const { headers } = response;
  const get = (key: string) => headers.get('X-Pero-Assembly-' + key);
  if (headers.get('Content-Type') !== 'application/octet-stream' || headers.get('Content-Disposition') !== disposition ||
      get('Kind') !== report.kind || get('Revision') !== id || get('Decision') !== ctx.decision.id ||
      get('Release') !== 'blocked' || get('Plan') !== report.planSha256 ||
      get('Count') !== String(report.placements.length) || get('Sha256') !== report.candidateSha256) throw invalid;
  const chunks = await boundedBody(response, limit, invalid, new ApiError(413, 'Сборка превышает 32 МиБ.'));
  const file = new File(chunks, name, { type: 'application/octet-stream' });
  if (await referenceHash(file).catch(() => null) !== report.candidateSha256) throw invalid;
  signal.throwIfAborted();
  return file;
}
