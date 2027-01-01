import type { ViewFrame } from '../../../../studio/agent/screen-types.js';
import type { ArtifactViewProps } from '../artifacts.js';
import type { CaptureView, LiveArtifact } from '../live/types.js';

export type CaptureSlot = { current: CaptureView | undefined };
type Visibility = Pick<ArtifactViewProps, 'selected'|'inspection'|'grid'|'xray'|'dimensions'|'hiddenIds'|'transparentIds'>;

type PartState = { hiddenIds: Set<string>; transparentIds: Set<string>; measuredIds: Set<string> };

// Идентификаторы БАЗИСа локальны для файла. Установки и сетки без собственного
// ID программы не должны наследовать видимость прежних деталей с тем же номером.
export function transferPartState(before: LiveArtifact, after: LiveArtifact, state: PartState): PartState {
  if (before.sha256 === after.sha256) return state;
  function unique(parts: LiveArtifact['parts']) {
    const nativeIds = new Set(parts.map(p => p.id));
    const bySource = new Map<string, string | undefined>();
    for (const { id, sourceId } of parts) {
      const ambiguous = !sourceId || nativeIds.has(sourceId) || bySource.has(sourceId);
      bySource.set(sourceId, ambiguous ? undefined : id);
    }
    return bySource;
  }
  const next = unique(after.parts);
  const hiddenIds = new Set<string>(), transparentIds = new Set<string>();
  for (const [source, oldId] of unique(before.parts)) {
    const id = next.get(source);
    if (!oldId || !id) continue;
    if (state.hiddenIds.has(oldId)) hiddenIds.add(id);
    if (state.transparentIds.has(oldId)) transparentIds.add(id);
  }
  return { hiddenIds, transparentIds, measuredIds: new Set<string>() };
}

// Включаем только ID объектов текущего файла. У фурнитуры есть собственный ID
// в B3D, но может не быть устойчивого идентификатора в программе изделия.
export function viewDetails(artifact: LiveArtifact, state: Visibility,
  fractions?: ReadonlyMap<string, number>): ViewFrame {
  const { grid, xray, dimensions } = state;
  const frame: ViewFrame = { grid, xray, dimensions };
  const part = artifact.parts.find(p => p.id === state.selected);
  if (part) {
    const { id, name, sourceId } = part;
    frame.selected = { id, name };
    if (sourceId && sourceId !== id && !artifact.parts.some(p => p !== part && p.sourceId === sourceId))
      frame.selected.sourceId = sourceId;
  }
  const pair=state.inspection?.partIds;
  if(pair&&pair[0]===frame.selected?.id&&pair[0]!==pair[1]&&
     pair.every(id=>artifact.parts.filter(p=>p.id===id).length===1))frame.inspectionPair=[...pair];
  const visibleIds = (ids?: ReadonlySet<string>) => ids?.size
    ? artifact.parts.filter(p => ids.has(p.id)).map(p => p.id) : [];
  const hidden = visibleIds(state.hiddenIds), transparent = visibleIds(state.transparentIds);
  if (hidden.length) frame.hidden = hidden;
  if (transparent.length) frame.transparent = transparent;
  if (fractions && artifact.motions.length) {
    const motions = artifact.motions.flatMap(({ id }) => {
      const open = fractions.get(id);
      return open !== undefined && open >= 0 && open <= 1 ? [{ id, open }] : [];
    });
    if (motions.length) frame.motions = motions;
  }
  return frame;
}

// Копируем только два холста экземпляра 3D в том же такте, что и отрисовка.
// Браузер может уже очистить WebGL после показа предыдущего кадра.
export function captureJpeg(canvas: HTMLCanvasElement, labels: HTMLCanvasElement | undefined,
  context: Pick<WebGL2RenderingContext, 'isContextLost'>, draw: () => void) {
  try {
    if (!canvas.isConnected || !canvas.clientWidth || !canvas.clientHeight ||
        !canvas.width || !canvas.height || context.isContextLost()) return;
    const doc = canvas.ownerDocument;
    const result = doc.createElement('canvas');
    const scale = Math.min(1, 1280 / Math.max(canvas.width, canvas.height));
    const w = result.width = Math.max(1, Math.round(canvas.width * scale));
    const h = result.height = Math.max(1, Math.round(canvas.height * scale));
    const ctx = result.getContext('2d', { alpha: false });
    if (!ctx) return;
    ctx.fillStyle = doc.defaultView?.getComputedStyle(canvas).getPropertyValue('--stage').trim() || '#f4f3ef';
    ctx.fillRect(0, 0, w, h);
    draw();
    if (context.isContextLost()) return;
    ctx.drawImage(canvas, 0, 0, w, h);
    if (labels?.isConnected && !labels.hidden) ctx.drawImage(labels, 0, 0, w, h);
    const prefix = 'data:image/jpeg;base64,';
    const url = result.toDataURL('image/jpeg', .88);
    if (url.startsWith(prefix) && url.length > prefix.length && url.length <= prefix.length + 1_400_000)
      return url.slice(prefix.length);
  } catch {
    // Потеря контекста или отказ кодировщика не должны блокировать сообщение.
  }
}

// На узком экране чат скрывает 3D. Сохраняем один вид перед открытием чата.
// Ссылка на сам объект нужна даже при совпадении хешей разных ответов.
export function sceneCapture(artifact: LiveArtifact) {
  let saved: { reader: CaptureView; frame: ViewFrame } | undefined;
  const slot = {
    current: undefined as CaptureView | undefined,
    remember() {
      const reader = slot.current;
      const frame = reader?.(artifact);
      saved = reader && frame ? { reader, frame } : undefined;
    },
    resume() { saved = undefined; },
    bind(target: CaptureSlot) {
      const read: CaptureView = source => {
        if (target.current !== read || source !== artifact || !slot.current) return;
        return saved?.reader === slot.current ? saved.frame : slot.current(source);
      };
      target.current = read;
      return () => {
        saved = undefined;
        if (target.current === read) target.current = undefined;
      };
    },
  };
  return slot;
}
