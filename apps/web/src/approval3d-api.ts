import type { ApprovalScene } from '../../../scripts/approval3d/geometry.mjs';
import type { ApprovalLayout, MeasuredLayout } from '../../../scripts/approval3d/geometry-layout.mjs';
import { drawerBoxSchema, type DrawerBox } from '../../../scripts/approval3d/drawer-box.mjs';
import { isKnowledgeBrief, type KnowledgeBrief } from '../../../scripts/approval3d/knowledge-brief.js';
import {
  approvalProfiles, checkedApprovalInference, isReasoningEffort,
  type ApprovalInference, type ApprovalProfile, type ApprovalProfileId, type ReasoningEffort,
} from '../../../scripts/approval3d/model-profiles.js';
import { ApiError, json, request } from './api';
import { changedSupport } from './approval3d-support';
import type { SectionAxis, SectionAxisReport } from '../../../scripts/approval3d/section-axes.mjs';
import { changedAxes } from './approval3d-sections';
import { changedBox } from './approval3d-drawer-box';

export type PhotoProject = { id: string; name: string; updatedAt: string; currentId: string };
export type { ApprovalInference, ApprovalProfile, ApprovalProfileId, ReasoningEffort };
export type PhotoRevision = {
  id: string; number: number; note: string; answer: string; createdAt: string; quick?: boolean;
  inference?: ApprovalInference;
  reasoningEffort?: ReasoningEffort;
};
type PhotoMeasurements = {
  width?: number; depth?: number; height?: number;
  drawers?: number; doors?: number; drawerDirection?: 'front' | 'left' | 'right';
};
type DeskSide = 'left' | 'right' | 'both';
export type DeskSupport = { kind: 'panel' | 'legs' | 'metal' | 'splayed' | 'pedestals' | 'wall'; side?: DeskSide };
export type DeskSupportReport = {
  status: 'unresolved' | 'proposed' | 'confirmed'; kind?: DeskSupport['kind']; side: DeskSide;
  pedestal: DeskSide | 'none'; question?: string;
};
export type PhotoRequirements = PhotoMeasurements & ApprovalLayout & {
  drawerBox?: DrawerBox;
  carcassThicknessMm?: number;
  deskSupport?: DeskSupport;
  sectionAxes?: SectionAxis[];
};
export type PhotoModel = PhotoProject & {
  revisions: PhotoRevision[];
  revision: PhotoRevision & {
    scene: ApprovalScene;
    knowledge?: KnowledgeBrief;
    canResize?: true;
    canEditDrawerBox?: true;
    requirements?: PhotoRequirements;
    sectionAxes?: SectionAxisReport[];
    deskSupport?: DeskSupportReport;
    deskSupportBlocked?: true;
    carcass?: { thicknessMm: number; panelCount: number };
    cabinetCount?: number;
    freeMotionCount?: number;
    layout?: MeasuredLayout;
    actual?: Required<Omit<PhotoMeasurements, 'drawerDirection'>> & {
      drawerDirection?: PhotoMeasurements['drawerDirection'] | 'mixed';
    };
    changes?: { added: number; removed: number; geometry: number; finish: number; motions: number };
  };
};

export function listModels(signal: AbortSignal) {
  return request<{ projects: PhotoProject[] }>('/approval3d/projects', { signal });
}

export async function listApprovalProfiles(signal: AbortSignal): Promise<ApprovalProfile[]> {
  const { profiles } = await request<{ profiles: ApprovalProfile[] }>('/approval3d/models', { signal });
  const invalid = new ApiError(502, 'Не удалось проверить список моделей ИИ.');
  if (!Array.isArray(profiles) || profiles.length > approvalProfiles.length) throw invalid;
  const result: ApprovalProfile[] = [];
  for (const profile of profiles) {
    const item = approvalProfiles.find(entry => entry.id === profile?.id);
    if (!item || item.provider !== profile.provider || item.label !== profile.label || item.effort !== profile.effort
      || result.includes(item)) throw invalid;
    result.push(item);
  }
  return result;
}

export type ApprovalModelLimit = {
  id: ApprovalProfileId; maxOutputTokens: number; efforts: readonly ReasoningEffort[];
};

export async function listApprovalModelLimits(signal: AbortSignal): Promise<ApprovalModelLimit[]> {
  const { version, items } = await request<{ version: number; items: ApprovalModelLimit[] }>(
    '/approval3d/model-limits', { signal },
  );
  const invalid = new ApiError(502, 'Не удалось проверить максимум ответа модели.');
  if (version !== 1 || !Array.isArray(items) || items.length > approvalProfiles.length) throw invalid;
  const result: ApprovalModelLimit[] = [];
  for (const entry of items) {
    if (!approvalProfiles.some(model => model.id === entry?.id) || result.some(item => item.id === entry.id)) throw invalid;
    const { id, maxOutputTokens, efforts } = entry;
    if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens <= 0 ||
      !Array.isArray(efforts) || !efforts.length || efforts.length > 3 || !efforts.every(isReasoningEffort) ||
      new Set(efforts).size !== efforts.length) throw invalid;
    result.push({ id, maxOutputTokens, efforts });
  }
  return result;
}

function validRevision(item: PhotoRevision) {
  return typeof item?.id === 'string' && !!item.id.trim() && Number.isSafeInteger(item.number) && item.number > 0
    && typeof item.note === 'string' && typeof item.answer === 'string'
    && (item.quick === undefined || typeof item.quick === 'boolean')
    && (item.inference === undefined || !!checkedApprovalInference(item.inference))
    && (item.reasoningEffort === undefined || (!!item.inference?.profileId && isReasoningEffort(item.reasoningEffort)));
}

function validProject(project: PhotoModel) {
  if (typeof project?.id !== 'string' || !project.id.trim() || typeof project.name !== 'string'
    || !Array.isArray(project.revisions) || !validRevision(project.revision)) return false;
  const { revisions, revision } = project;
  const { scene } = revision;
  if (revision.canEditDrawerBox !== undefined && revision.canEditDrawerBox !== true) return false;
  if (revision.requirements?.drawerBox !== undefined && !drawerBoxSchema.safeParse(revision.requirements.drawerBox).success) return false;
  if (!Array.isArray(scene?.size) || scene.size.length !== 3 || !scene.size.every(n => Number.isFinite(n) && n > 0)
    || !Array.isArray(scene.parts) || !Array.isArray(scene.motions) || !scene.materials) return false;
  const ids = new Set<string>();
  const numbers = new Set<number>();
  for (const item of revisions) {
    if (!validRevision(item) || ids.has(item.id) || numbers.has(item.number)) return false;
    ids.add(item.id);
    numbers.add(item.number);
  }
  const listed = revisions.find(item => item.id === revision.id);
  return ids.has(project.currentId) && listed?.number === revision.number
    && listed.note === revision.note && listed.answer === revision.answer && !!listed.quick === !!revision.quick
    && listed.inference?.execution === revision.inference?.execution
    && listed.reasoningEffort === revision.reasoningEffort
    && listed.inference?.profileId === revision.inference?.profileId;
}

// Неисправная подсказка не мешает открыть саму модель. Сводка принадлежит
// только запрошенной редакции и никогда не восстанавливается из списка.
function checkedKnowledge(project: PhotoModel) {
  const { revision, revisions } = project;
  for (const item of revisions) {
    if ('knowledge' in item) delete item.knowledge;
  }
  const execution = revision.inference?.execution;
  if (execution === 'local' || execution === 'import' || !isKnowledgeBrief(revision.knowledge)) {
    delete revision.knowledge;
  }
  return project;
}

export async function readModel(id: string, revision: string | undefined, signal: AbortSignal) {
  const query = revision ? '?revisionId=' + encodeURIComponent(revision) : '';
  const { project } = await request<{ project: PhotoModel }>('/approval3d/projects/' + encodeURIComponent(id) + query, { signal });
  if (!validProject(project) || project.id !== id || project.revision.id !== (revision ?? project.currentId)) {
    throw new ApiError(200, 'Не удалось подтвердить выбранную редакцию.');
  }
  return { project: checkedKnowledge(project) };
}

export const photoTypes = ['image/jpeg', 'image/png', 'image/webp'];

function imageData(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new ApiError(400, 'Не удалось прочитать изображение. Выберите его заново.'));
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.readAsDataURL(file);
  });
}

async function readImport(file: File) {
  const invalid = new ApiError(400, 'Не удалось прочитать модель. Выберите файл spec.json или recipe.json.');
  let value: unknown;
  try {
    value = JSON.parse(await file.text());
  } catch {
    throw invalid;
  }
  if (!value || typeof value !== 'object' || !('size' in value) || !Array.isArray(value.size)
    || Object.keys(value).some(key => key.startsWith('_approval') || key === 'recipe')) throw invalid;
  // Определяем формат по содержимому. Полностью проверяет модель сервер.
  if ('kind' in value) {
    if ('parts' in value || 'cabinets' in value) throw invalid;
    const cabinet = value.kind === 'case' && 'bands' in value && Array.isArray(value.bands);
    const desk = value.kind === 'desk' && 'desk' in value && value.desk && typeof value.desk === 'object' && !Array.isArray(value.desk);
    const round = value.kind === 'round' && 'drawerCount' in value && Number.isInteger(value.drawerCount)
      && !('bands' in value || 'desk' in value);
    if (!cabinet && !desk && !round) throw invalid;
    return { importRecipe: value };
  }
  if (!('parts' in value || 'cabinets' in value)) throw invalid;
  return { importSpec: value };
}

export async function makeTurn(project: PhotoModel | undefined, text: string, photos: File[], model?: File,
  quick = false, requirements?: PhotoRequirements, profileId?: ApprovalProfileId, reasoningEffort?: ReasoningEffort) {
  const instruction = text.trim();
  if (requirements?.drawerBox && !changedBox(requirements.drawerBox, project?.revision.requirements?.drawerBox)) {
    const { drawerBox, ...measurements } = requirements;
    requirements = measurements;
  }
  if (requirements?.drawerBox && !project?.revision.canEditDrawerBox) {
    throw new ApiError(400, 'Выберите редакцию с доступными параметрами коробов.');
  }
  // Не дублируем прежний выбор при замене опоры командой в чате.
  if (requirements?.deskSupport && !changedSupport(requirements.deskSupport, project?.revision.requirements?.deskSupport)) {
    const { deskSupport, ...measurements } = requirements;
    requirements = measurements;
  }
  if (requirements?.sectionAxes) {
    const { sectionAxes, ...measurements } = requirements;
    const patch = changedAxes(sectionAxes, project?.revision.requirements?.sectionAxes);
    requirements = patch.length ? { ...measurements, sectionAxes: patch } : measurements;
  }
  const task = requirements && Object.keys(requirements).length ? { instruction, requirements } : { instruction };
  if (model) {
    if (project || photos.length) throw new ApiError(400, 'Откройте модель для нового изделия без фото.');
    return { ...task, ...await readImport(model) };
  }
  if (reasoningEffort !== undefined && (!approvalProfiles.some(item => item.id === profileId) || !isReasoningEffort(reasoningEffort))) {
    throw new ApiError(400, 'Проверьте модель и уровень рассуждения.');
  }
  const images = photos.length ? await Promise.all(photos.map(async file =>
    ({ name: file.name, mime: file.type, data: await imageData(file) }))) : undefined;
  return { ...task, images, projectId: project?.id, baseRevisionId: project?.revision.id,
    ...((profileId || quick) && { quick }), ...(profileId && { profileId }), ...(reasoningEffort && { reasoningEffort }) };
}

export function approvalKey(key: string) {
  // useCadMutation сохраняет 16 случайных байтов на повтор запроса, в том числе в локальном HTTP.
  const variant = (8 | (Number.parseInt(key[16], 16) & 3)).toString(16);
  return [key.slice(0, 8), key.slice(8, 12), '4' + key.slice(13, 16), variant + key.slice(17, 20), key.slice(20)].join('-');
}

export async function sendTurn(body: Awaited<ReturnType<typeof makeTurn>>, key: string, signal: AbortSignal,
  previous?: ApprovalProfileId, previousReasoningEffort?: ReasoningEffort) {
  const { project } = await request<{ project: PhotoModel }>('/approval3d/turn', { ...json(body, approvalKey(key)), signal });
  // Успех HTTP без подтверждения оставляет прежний ключ для безопасного повтора.
  const invalid = new ApiError(200, 'Не удалось подтвердить редакцию и модель ИИ. Проверьте проект.');
  if (!validProject(project)) throw invalid;
  const { revision, revisions } = project;
  if (body.requirements?.drawerBox && changedBox(body.requirements.drawerBox, revision.requirements?.drawerBox)) {
    throw new ApiError(200, 'Не удалось подтвердить замеры коробов. Проверьте сохранённую редакцию.');
  }
  if ('projectId' in body && body.projectId) {
    // При повторе запроса сервер может вернуть редакцию, которая уже не последняя.
    const base = revisions.find(item => item.id === body.baseRevisionId);
    if (project.id !== body.projectId || !base || base.number >= revision.number) throw invalid;
  } else if (revision.number !== 1) throw invalid;
  const imported = 'importSpec' in body || 'importRecipe' in body;
  const selected = 'profileId' in body ? body.profileId : undefined;
  const effort = 'profileId' in body && body.profileId ? body.reasoningEffort : previousReasoningEffort;
  const source = revision.inference;
  if (!!revision.quick !== ('quick' in body && !!body.quick) || source?.profileId !== (selected ?? previous)
    || revision.reasoningEffort !== effort
    || (source && (source.execution === 'import') !== imported)
    || (revision.number === 1 && !imported && selected && source?.execution !== 'provider')
    || (source?.execution === 'provider' && source.actual !== selected)) throw invalid;
  return { project: checkedKnowledge(project) };
}
