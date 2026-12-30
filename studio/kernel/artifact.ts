import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { importB3dWithNativeMeshes } from '../../packages/web-model/src/b3d-import.js';
import { makeGlb } from '../../packages/web-model/src/glb.js';
import { importedMotionId } from '../../packages/web-model/src/imported-motion.js';
import { badNative, nativeValue, readNativeArtifact } from '../../packages/web-model/src/native-artifact.js';
import type { Scene } from '../../packages/web-model/src/spec.js';
import { verifyGlbParts } from '../../packages/web-model/src/verify-glb.js';
import { readbackB3d } from './readback.js';
import {explicitRotation} from './explicit-rotation.js';
import {setNativeGrain} from './native-grain.js';
import {storeEdgeColors} from './native-edge-colors.js';
import {resolveDecor,type ResolvedDecor} from '../library/finishes.js';
import { parseKernelResult, type KernelScene } from './runtime/result.js';

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const near = (a: number[], b: number[], tolerance: number) =>
  a.length === b.length && a.every((value, i) => Math.abs(value - b[i]) <= tolerance);

const importReasons = {
  identity: (id: string) => `Не подтверждён идентификатор детали «${id}» после импорта.`,
  name: (id: string) => `Изменилось название детали «${id}» после импорта.`,
  bounds: (id: string) => `Изменились тип или габариты детали «${id}» после импорта.`,
  group: (id: string) => `Изменилась привязка детали «${id}» к модулю или группе.`,
  material: (id: string) => `Изменилась привязка материала детали «${id}».`,
};

export class ImportPartError extends Error {
  constructor(readonly partId: string, readonly reason: keyof typeof importReasons) {
    super('Проверка B3D — ' + importReasons[reason](partId));
    this.name = 'ImportPartError';
  }

  // Диагностика для модели строится заново, без текста и стека исключения экспортёра.
  static diagnostic(error: unknown, scene: KernelScene): string | undefined {
    if (!(error instanceof ImportPartError) || !Object.hasOwn(importReasons, error.reason)) return;
    const belongs = (part: {id: string}) => part.id === error.partId;
    if (!scene.panels.some(belongs) && !scene.solids?.some(belongs)) return;
    return 'Проверка B3D — ' + importReasons[error.reason](error.partId);
  }
}

function checkImport(bytes: Buffer, source: KernelScene, scene: Scene, readback: ReturnType<typeof readbackB3d>) {
  const native = readNativeArtifact(bytes);
  const parts = [...scene.panels, ...(scene.solids ?? [])];
  const bySource = new Map(parts.map(p => [p.sourcePartId, p]));
  const groups = new Map(scene.groups?.map(g => [g.id, g]));
  const materials = new Map(scene.materials.map(m => [m.id, m]));
  const requested = new Map(source.materials.map(m => [m.id, m]));
  for (const original of [...source.panels, ...(source.solids ?? [])]) {
    const part = bySource.get(original.id), record = native.get(original.id);
    if (!part || !record || part.id !== 'b3d-' + nativeValue(record.node, 'ID'))
      throw new ImportPartError(original.id, 'identity');
    if (original.name !== part.name || original.name !== nativeValue(record.node, 'Name'))
      throw new ImportPartError(original.id, 'name');
    if (('geometry' in original) !== ('geometry' in part) ||
        !near(original.min, part.min, 0.002) || !near(original.max, part.max, 0.002))
      throw new ImportPartError(original.id, 'bounds');
    const owner = part.groupId ? groups.get(part.groupId) : undefined;
    const module = owner?.parentId ? groups.get(owner.parentId) : owner;
    if (module?.properties?.PERO_MODULE_ID !== original.moduleId ||
        owner?.properties?.PERO_ORIGIN_GROUP_ID !== original.groupId)
      throw new ImportPartError(original.id, 'group');
    const actual=materials.get(part.materialId);
    if (!actual||actual.sourceMaterialId !== original.materialId)
      throw new ImportPartError(original.id, 'material');
    const decor=requested.get(original.materialId)?.decor;
    if(decor&&(!actual.texture||actual.texture.image!==decor.id||
      actual.texture.rotationDeg!==decor.rotationDeg||actual.texture.scaleMm!==decor.scaleMm||
      actual.texture.scaleMmY!==decor.scaleMmY))
      throw new ImportPartError(original.id, 'material');
  }
  if (parts.length !== native.size || bySource.size !== parts.length || scene.previewParts?.length)
    badNative('При импорте изменился состав деталей.');
  if (scene.importWarnings?.length) badNative('При импорте пропущены обработки или кромки.');

  // Веб-просмотр может разбить одно движение на несколько дорожек. Каждая
  // деталь из нативной группы должна встретиться ровно один раз с тем же движением.
  const movements = [...readback.slides, ...readback.rotations];
  if ((scene.motions?.length ?? 0) !== movements.length || scene.estimatedMotionIds?.length)
    badNative('Не подтверждены все движения импортированной модели.');
  for (const measured of movements) {
    const {id,movingIds} = measured;
    // Импортёр приводит ось поворота к единичному направлению. В B3D и в
    // измерениях сохраняется исходное расстояние между двумя точками оси.
    const direction = 'axis' in measured
      ? measured.axis.map(value => value / Math.hypot(...measured.axis)) : undefined;
    const group = scene.groups?.find(g => g.properties?.PERO_ORIGIN_GROUP_ID === id);
    const motion = group && scene.motions?.find(m => m.id === importedMotionId(group.id));
    const remaining = new Set(movingIds.map(key => bySource.get(key)!.id));
    if (!motion || motion.kind !== (direction ? 'door' : 'drawer') || motion.base !== 0 ||
        group?.name !== source.groups?.find(g => g.id === id)?.name)
      badNative(`Не подтверждено движение группы «${id}» после импорта.`);
    for (const track of motion.tracks) {
      if ('axis' in measured) {
        if (track.type !== 'hinge' || !near(track.pivot,measured.origin,1e-6) ||
            !near(track.axis,direction!,1e-6) || track.angleDegrees !== measured.angleDegrees)
          badNative(`Изменились ось или угол поворота группы «${id}» после импорта.`);
      } else if (track.type !== 'slide' || !near(track.offset,measured.delta,1e-6)) {
        badNative(`Изменился ход группы «${id}» после импорта.`);
      }
      for (const key of track.partIds)
        if (!remaining.delete(key)) badNative(`Лишняя деталь в движении группы «${id}».`);
    }
    if (remaining.size) badNative(`Не все детали группы «${id}» движутся в 3D.`);
  }
}

// Виртуальная машина передаёт только ID карточки и проекцию. Поля товара
// берутся из каталога сервера. Параметры SDK не включаются в пакет Rust.
function exportScene(source:KernelScene){
  const cards=new Map<string,ResolvedDecor>();
  const materials=source.materials.map(({decor,...m})=>{
    if(!decor)return m;
    const key=JSON.stringify(decor);
    const resolved=cards.get(key)??resolveDecor(decor);
    cards.set(key,resolved);
    if(resolved.name!==m.name||resolved.color!==m.color)throw new ImportPartError(m.id,'material');
    return {...m,...resolved};
  });
  const panels=source.panels.map(({grain:_,...p})=>p);
  return {...source,materials,panels};
}

async function writeB3d(source: KernelScene, exporterPath: string, signal?: AbortSignal) {
  const dir = await mkdtemp(join(tmpdir(), 'pero-kernel-'));
  const file = join(dir, 'model.b3d');
  try {
    signal?.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const child = spawn(exporterPath, [file], {
        cwd: dir, windowsHide: true, signal, timeout: 45_000, killSignal: 'SIGKILL',
        stdio: ['pipe', 'ignore', 'ignore'],
      });
      // Дожидаемся закрытия файла и при отмене, до удаления рабочего каталога.
      let failed = false;
      child.once('error', () => { failed = true; });
      child.stdin.once('error', () => { failed = true; });
      child.once('close', code => {
        if (signal?.aborted) reject(signal.reason);
        else if (failed || code !== 0) reject(new Error('Не удалось записать B3D по заданной геометрии.'));
        else resolve();
      });
      child.stdin.end(JSON.stringify(source));
    });
    const output = await stat(file);
    if (!output.isFile() || output.size <= 4 || output.size > 32 * 1024 * 1024)
      throw new Error('Недопустимый размер файла B3D.');
    return await readFile(file, { signal });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Сверка файла и его предпросмотра. Путь берётся из конфигурации хоста, вне программы построения. */
export async function makeArtifact(scene: KernelScene, exporterPath: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (!isAbsolute(exporterPath)) throw new Error('Не задан абсолютный путь к экспортёру B3D.');
  const source = parseKernelResult(Buffer.from(JSON.stringify({ ok: true, scene }))).scene;
  const packet=exportScene(source);
  const raw=await writeB3d(packet,exporterPath,signal);
  const oriented=source.groups?.some(group=>group.rotationMotion)?explicitRotation(raw):raw;
  const grain=new Map(source.panels.flatMap(p=>p.grain?[[p.id,p.grain] as const]:[]));
  const b3d=storeEdgeColors(setNativeGrain(oriented,grain),source);
  signal?.throwIfAborted();
  // Сверка использует проверенные поля геометрии, материалов и групп. У задания нет
  // веб-ролей и единиц сметы. Полную Scene для 3D получаем только из записанных байтов.
  const readback = readbackB3d(b3d, packet as KernelScene & Scene);
  const { scene: imported, nativeMeshes } = importB3dWithNativeMeshes(b3d, source.name);
  checkImport(b3d, source, imported, readback);
  const issues = new Set(readback.limitations);
  for (const part of readback.parts) {
    if (part.edges.some(edge => edge.width === null))
      issues.add(`Для детали «${part.id}» ширина кромки в 3D принята равной толщине панели.`);
  }
  // В старом профиле у самой ленты есть только имя. Сохранённый оттенок PERO
  // относится к отображению, реальный материал в БАЗИСе зависит от его базы.
  const bandIds = new Set(source.panels.flatMap(p => p.edges.map(edge => edge.materialId)));
  const colors = new Map<string, Set<string>>();
  for (const material of source.materials) {
    if (!bandIds.has(material.id)) continue;
    const values = colors.get(material.name) ?? new Set<string>();
    values.add(material.color);
    colors.set(material.name, values);
  }
  for (const material of imported.materials) {
    if (!material.appearanceEstimate) {
      if(material.kind==='edge'){
        const expected=colors.get(material.name);
        if(!expected||expected.size!==1||Array.from(expected)[0].toLowerCase()!==material.color.toLowerCase())
          badNative('При обратном чтении изменился оттенок кромки.');
        // Встроенное значение в профиле PERO не означает наличие ленты
        // в справочнике БАЗИСа на другом компьютере.
        issues.add(`В 3D цвет кромки «${material.name}» взят из задания и записан в свойства PERO.`);
      }
      continue;
    }
    const values = colors.get(material.name);
    if (material.kind === 'edge' && values?.size === 1) {
      material.color = Array.from(values)[0];
      issues.add(`В 3D цвет кромки «${material.name}» взят из задания. В файле сохранено её название.`);
      continue;
    }
    const what = material.kind === 'edge' ? 'кромки' : 'материала';
    issues.add(`В 3D цвет ${what} «${material.name}» показан приблизительно.`);
  }
  const glb = makeGlb(imported, undefined, nativeMeshes);
  verifyGlbParts(glb, imported);
  return {
    b3d, glb, scene: imported, readback, issues: [...issues],
    hashes: { b3d: sha256(b3d), glb: sha256(glb), scene: sha256(JSON.stringify(imported)) },
  };
}
