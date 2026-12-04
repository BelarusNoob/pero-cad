import { LoaderCircle } from 'lucide-react';
import { useRef, useState } from 'react';
import { errorText } from './api';
import { Dialog } from './Dialog';
import { millimetres } from './format';
import { groupHierarchy, sceneParts } from './geometry';
import type { Motion, Part, Scene, Vec3 } from './types';

export type ImportMotionSetting = { kind: 'drawer'; offset: Vec3 } |
  { kind: 'door'; axis: Vec3; pivot: Vec3; angleDegrees: number };

type VectorFields = [string, string, string];
type MotionDraft = {
  kind: Motion['kind']; direction: string; vector: VectorFields; travel: string;
  axis: VectorFields; pivot: VectorFields; angle: string;
};

const directions: { id: string; label: string; vector: Vec3 }[] = [
  { id: '+x', label: '+X', vector: [1, 0, 0] }, { id: '-x', label: '−X', vector: [-1, 0, 0] },
  { id: '+y', label: '+Y', vector: [0, 1, 0] }, { id: '-y', label: '−Y', vector: [0, -1, 0] },
  { id: '+z', label: '+Z', vector: [0, 0, 1] }, { id: '-z', label: '−Z', vector: [0, 0, -1] },
];
const axes = ['X', 'Y', 'Z'];
const motionPrefix = 'import-motion-';
const targetMotionId = (targetId: string) => motionPrefix + targetId;

function motionDraft(part: Part, motion?: Motion): MotionDraft {
  const track = motion?.tracks[0];
  const travel = track?.type === 'slide' ? Math.hypot(...track.offset) : undefined;
  const direction = track?.type === 'slide' && travel ? track.offset.map(value => value / travel) as Vec3 : [0, 0, -1];
  const hinge = track?.type === 'hinge' ? track : undefined;
  const pivot = hinge?.pivot ?? [part.min[0], part.min[1], (part.min[2] + part.max[2]) / 2];
  return {
    kind: motion?.kind ?? (part.role === 'door' ? 'door' : 'drawer'),
    direction: directions.find(option => option.vector.every((value, index) => value === direction[index]))?.id ?? 'custom',
    vector: direction.map(String) as VectorFields, travel: travel === undefined ? '' : String(travel),
    axis: (hinge?.axis ?? [0, 1, 0]).map(String) as VectorFields, pivot: pivot.map(String) as VectorFields,
    angle: String(hinge?.angleDegrees ?? 90),
  };
}

function readNumber(text: string) {
  const value = Number(text);
  return text.trim() && Number.isFinite(value) ? value : NaN;
}

function parseMotion(draft: MotionDraft): ImportMotionSetting | string {
  if (draft.kind === 'drawer') {
    const vector = directions.find(option => option.id === draft.direction)?.vector ?? draft.vector.map(readNumber) as Vec3;
    const length = Math.hypot(...vector);
    if (!Number.isFinite(length) || !length) return 'Укажите ненулевой вектор направления.';
    const travel = readNumber(draft.travel);
    if (!(travel >= .01 && travel <= 12_000)) return 'Ход выдвижения должен быть от 0,01 до 12 000 мм.';
    return { kind: 'drawer', offset: vector.map(component => component / length * travel) as Vec3 };
  }
  const axis = draft.axis.map(readNumber) as Vec3;
  const length = Math.hypot(...axis);
  if (!Number.isFinite(length) || !length) return 'Укажите ненулевой вектор оси вращения.';
  const pivot = draft.pivot.map(readNumber) as Vec3;
  if (!pivot.every(value => Number.isFinite(value) && Math.abs(value) <= 1_000_000)) return 'Проверьте координаты точки петли.';
  const angleDegrees = readNumber(draft.angle);
  if (!(Math.abs(angleDegrees) >= .1 && Math.abs(angleDegrees) <= 360)) return 'Введите угол от 0,1° до 360° по модулю.';
  return { kind: 'door', axis, pivot, angleDegrees };
}

function CoordinateFields({ label, legend, value, disabled, onChange }: {
  label: string; legend: string; value: VectorFields; disabled: boolean; onChange: (value: VectorFields) => void;
}) {
  return <fieldset className="motion-vector-fields" disabled={disabled}>
    <legend>{legend}</legend>
    {axes.map((axis, index) => <label key={axis}>{label} {axis}
      <input type="number" step="any" value={value[index]} onChange={event => {
        const next: VectorFields = [...value];
        next[index] = event.target.value;
        onChange(next);
      }} />
    </label>)}
  </fieldset>;
}

export function MotionSettings({ part, motionId, scene, busy, onClose, onSave }: {
  part: Part; motionId?: string; scene: Scene; busy: boolean;
  onClose: () => void; onSave: (id: string, setting: ImportMotionSetting | null) => Promise<boolean>;
}) {
  const groups = new Map(scene.groups?.map(group => [group.id, group]));
  const parents = new Map(scene.groups?.map(group => [group.id, group.parentId]));
  const targets = [{ id: part.id, label: `Деталь «${part.name}»` }, ...groupHierarchy(parents, part.groupId).flatMap(id => {
    const group = groups.get(id);
    return group && group.id !== part.id ? [{ id, label: `Группа «${group.name}»` }] : [];
  })];
  const knownMotion = motionId?.startsWith(motionPrefix) ? scene.motions?.find(motion => motion.id === motionId &&
    motion.tracks.some(track => track.partIds.includes(part.id))) : undefined;
  const knownTarget = knownMotion?.id.slice(motionPrefix.length);
  if (knownTarget && !targets.some(item => item.id === knownTarget)) {
    // Подвижная направляющая может принадлежать соседней группе ящика.
    const group = groups.get(knownTarget);
    const leaf = !group && sceneParts(scene).find(item => item.id === knownTarget);
    if (group?.moduleId === part.moduleId) targets.push({ id: group.id, label: `Группа «${group.name}»` });
    if (leaf && leaf.moduleId === part.moduleId) targets.push({ id: leaf.id, label: `Деталь «${leaf.name}»` });
  }
  const getMotion = (id: string) => scene.motions?.find(motion => motion.id === targetMotionId(id));
  const [targetId, setTargetId] = useState(() => (targets.find(item => item.id === knownTarget) ??
    targets.find(item => getMotion(item.id)) ?? targets[0]).id);
  const [draft, setDraft] = useState(() => motionDraft(part, getMotion(targetId)));
  const [error, setError] = useState('');
  const saving = useRef(false);
  const motion = getMotion(targetId);
  const track = motion?.tracks[0];
  const estimated = !!scene.estimatedMotionIds?.includes(targetMotionId(targetId));
  const close = () => { if (!saving.current && !busy) onClose(); };

  async function save(reset = false) {
    if (busy || saving.current) return;
    const change = reset ? null : parseMotion(draft);
    if (typeof change === 'string') { setError(change); return; }
    saving.current = true;
    setError('');
    try { if (await onSave(targetId, change)) onClose(); }
    catch (failure) { setError(errorText(failure)); }
    finally { saving.current = false; }
  }

  return <Dialog title="Настроить движение" onClose={close}>
    <form className="stack-form motion-settings" noValidate onSubmit={event => { event.preventDefault(); void save(); }}>
      <label>Объект движения<select disabled={busy} value={targetId} onChange={event => {
        const id = event.target.value;
        setTargetId(id);
        setDraft(motionDraft(part, getMotion(id)));
        setError('');
      }}>{targets.map(target => <option key={target.id} value={target.id}>{target.label}</option>)}</select></label>
      <label>Тип движения<select disabled={busy} value={draft.kind} onChange={event => {
        setDraft({ ...draft, kind: event.target.value === 'door' ? 'door' : 'drawer' });
        setError('');
      }}><option value="drawer">Выдвижной ящик</option><option value="door">Распашная дверца</option></select></label>
      {estimated && <p className="muted" role="status">{track?.type === 'slide' ?
        `Ход ${millimetres(Math.hypot(...track.offset))} мм оценён по геометрии. Укажите рабочий ход.` :
        'Ось и угол открывания оценены по геометрии.'}</p>}
      {draft.kind === 'drawer' ? <>
        <label>Направление выдвижения<select disabled={busy} value={draft.direction}
          onChange={event => setDraft({ ...draft, direction: event.target.value })}>
          {directions.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
          <option value="custom">По заданному вектору</option>
        </select></label>
        {draft.direction === 'custom' && <CoordinateFields label="Направление" legend="Вектор направления" disabled={busy}
          value={draft.vector} onChange={vector => setDraft({ ...draft, vector })} />}
        <label>Ход выдвижения<input type="number" step="any" disabled={busy} value={draft.travel}
          onChange={event => setDraft({ ...draft, travel: event.target.value })} /></label>
      </> : <>
        <CoordinateFields label="Ось" legend="Вектор оси вращения" disabled={busy} value={draft.axis}
          onChange={axis => setDraft({ ...draft, axis })} />
        <CoordinateFields label="Точка петли" legend="Точка петли в миллиметрах" disabled={busy} value={draft.pivot}
          onChange={pivot => setDraft({ ...draft, pivot })} />
        <label>Угол открывания<input type="number" step="any" disabled={busy} value={draft.angle}
          onChange={event => setDraft({ ...draft, angle: event.target.value })} /></label>
      </>}
      <p className="muted">{draft.kind === 'drawer' ? 'Введите ход в миллиметрах.' : 'Введите угол в градусах.'} Движение сохранится в новой редакции.{motion && ' Сброс отключит движение.'}</p>
      <p className="muted">Настройка задаёт движение в 3D-обзоре. Траекторию можно проверить, открыв деталь.</p>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="cad-actions">
        {motion && <button className="button secondary" type="button" title="Отключить движение" disabled={busy}
          onClick={() => void save(true)}>Сбросить движение</button>}
        <button className="button primary" type="submit" disabled={busy}>
          {busy && <LoaderCircle size={15} className="spin" aria-hidden="true" />}Сохранить движение
        </button>
      </div>
    </form>
  </Dialog>;
}
