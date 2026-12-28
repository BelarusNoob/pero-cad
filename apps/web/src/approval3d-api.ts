import type { ApprovalScene } from '../../../scripts/approval3d/geometry.mjs';
import type { ApprovalLayout } from '../../../scripts/approval3d/geometry-layout.mjs';
import { ApiError, json, request } from './api';
import { changedSupport } from './approval3d-support';
import type { SectionAxis, SectionAxisReport } from '../../../scripts/approval3d/section-axes.mjs';
import { changedAxes } from './approval3d-sections';

export type PhotoProject = { id: string; name: string; updatedAt: string; currentId: string };
export type PhotoRevision = { id: string; number: number; note: string; answer: string; createdAt: string; quick?: boolean };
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
  carcassThicknessMm?: number;
  deskSupport?: DeskSupport;
  sectionAxes?: SectionAxis[];
};
export type PhotoModel = PhotoProject & {
  revisions: PhotoRevision[];
  revision: PhotoRevision & {
    scene: ApprovalScene;
    canResize?: true;
    requirements?: PhotoRequirements;
    sectionAxes?: SectionAxisReport[];
    deskSupport?: DeskSupportReport;
    deskSupportBlocked?: true;
    carcass?: { thicknessMm: number; panelCount: number };
    layout?: ApprovalLayout;
    actual?: Required<Omit<PhotoMeasurements, 'drawerDirection'>> & {
      drawerDirection?: PhotoMeasurements['drawerDirection'] | 'mixed';
    };
    changes?: { added: number; removed: number; geometry: number; finish: number; motions: number };
  };
};

export function listModels(signal: AbortSignal) {
  return request<{ projects: PhotoProject[] }>('/approval3d/projects', { signal });
}

export function readModel(id: string, revision: string | undefined, signal: AbortSignal) {
  const query = revision ? '?revisionId=' + encodeURIComponent(revision) : '';
  return request<{ project: PhotoModel }>('/approval3d/projects/' + encodeURIComponent(id) + query, { signal });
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
    if (!cabinet && !desk) throw invalid;
    return { importRecipe: value };
  }
  if (!('parts' in value || 'cabinets' in value)) throw invalid;
  return { importSpec: value };
}

export async function makeTurn(project: PhotoModel | undefined, text: string, photos: File[], model?: File,
  quick = false, requirements?: PhotoRequirements) {
  const instruction = text.trim();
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
  const images = photos.length ? await Promise.all(photos.map(async file =>
    ({ name: file.name, mime: file.type, data: await imageData(file) }))) : undefined;
  return { ...task, images, projectId: project?.id, baseRevisionId: project?.revision.id, ...(quick && { quick: true }) };
}

export function approvalKey(key: string) {
  // useCadMutation сохраняет 16 случайных байтов на повтор запроса, в том числе в локальном HTTP.
  const variant = (8 | (Number.parseInt(key[16], 16) & 3)).toString(16);
  return [key.slice(0, 8), key.slice(8, 12), '4' + key.slice(13, 16), variant + key.slice(17, 20), key.slice(20)].join('-');
}

export function sendTurn(body: Awaited<ReturnType<typeof makeTurn>>, key: string, signal: AbortSignal) {
  return request<{ project: PhotoModel }>('/approval3d/turn', { ...json(body, approvalKey(key)), signal });
}
