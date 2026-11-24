import { isKitchenAssembly, kitchenRevisionRows, type RowKind } from './kitchen-revision-inventory.js';
import type { WebTurnInput } from './planner.js';
import { resolveRetry } from './reference-context.js';
import { compileScene } from './scene.js';
import type { Scene, ScenePanel, WebSpec } from './spec.js';

type Publication = { number: number; publishedAt: string };
type MaterialEvidence = { id: string; name: string; parts: number };
export type KitchenRevisionEvidence = {
  source: 'published-cad';
  publication?: Publication;
  rows: {
    id: string;
    name: string;
    kind: RowKind;
    moduleIds: string[];
    opaqueFronts: number;
    glazedFronts: number;
    milledFronts: number;
    appliedHandleFronts: number;
    milledModuleIds: string[];
    handleModuleIds: string[];
    frontMaterials: MaterialEvidence[];
    bodyMaterials: MaterialEvidence[];
    worktopMaterials: MaterialEvidence[];
    mechanisms: {
      ordinaryDrawers: number;
      cargo: number;
      appliancePullouts: number;
      slidingShelves: number;
      liftFronts: number;
      fixedShelves: number;
    };
  }[];
};

const frontRoles = new Set(['front', 'facade', 'door', 'drawer-front']);
const caseRoles = new Set(['side', 'side-l', 'side-r', 'top', 'bottom', 'back', 'partition', 'shelf']);
const cabinetFront = /\/(?:door-\d+|drawer-\d+-front)$/u;
const mountedBar = /^(.*)-handle\/bar$/u;

/** The archive is selected only when the effective user request explicitly cites its number. */
export function requestedKitchenEvidenceRevision(text: string, history?: WebTurnInput['history']): number | undefined {
  const request = history ? resolveRetry({ text, history, current: null, images: [] }).text : text;
  const wording = request.replaceAll('№', '#').normalize('NFKC').toLocaleLowerCase('ru').replaceAll('ё', 'е');
  const numbers = new Set<number>();
  for (const clause of wording.split(/[!?;\n]+|(?<!\d)[.,]|[.,](?!\d)|\s+(?:а|но)\s+/u)) {
    const reference = /(?<![\p{L}\p{N}_])(?:из|как\s+в)\s+редакции\s*(?:#\s*)?(?:[rр]\s*)?(\d{1,10})(?![\p{L}\p{N}_-]|[.,–—]\s*(?:[rр]\s*)?\d)/gu;
    for (const match of clause.matchAll(reference)) {
      const before = clause.slice(0, match.index);
      const after = clause.slice(match.index + match[0].length);
      if (/(?<!\p{L})(?:не|без)\s+(?:\p{L}+\s+){0,5}$/u.test(before) || /^\s+не(?!\p{L})/u.test(after)) continue;
      const number = Number(match[1]);
      if (number > 0 && number <= 2_147_483_647) numbers.add(number);
    }
  }
  return numbers.size === 1 ? numbers.values().next().value : undefined;
}

/** Summarize published geometry independently from the photos selected for the current request. */
export function kitchenRevisionEvidence(spec: WebSpec, scene?: Scene, publication?: Publication): KitchenRevisionEvidence {
  const evidence: KitchenRevisionEvidence = { source: 'published-cad', ...(publication && { publication }), rows: [] };
  if (!isKitchenAssembly(spec)) return evidence;
  const actual = scene ?? compileScene(spec);
  const materials = new Map(actual.materials.map(material => [material.id, material]));
  const modules = new Map(spec.modules.map(module => [module.id, module]));
  const parts = new Map([...actual.panels, ...(actual.solids ?? [])].map(part => [part.id, part]));
  const applied = new Map((actual.solids ?? []).flatMap(part => {
    const match = mountedBar.exec(part.id);
    return match && ['handle', 'hardware'].includes(part.role ?? '') ? [[match[1], part.moduleId] as const] : [];
  }));
  const motions = actual.motions ?? spec.motions ?? [];
  const slidingPartIds = new Set<string>();
  for (const motion of motions) for (const track of motion.tracks) {
    if (track.type === 'slide') track.partIds.forEach(id => slidingPartIds.add(id));
  }

  function materialFacts(panels: ScenePanel[]): MaterialEvidence[] {
    const found = new Map<string, MaterialEvidence>();
    for (const panel of panels) {
      const id = panel.materialId;
      const entry = found.get(id) ?? { id, name: materials.get(id)?.name ?? id, parts: 0 };
      entry.parts++;
      found.set(id, entry);
    }
    return [...found.values()].sort((a, b) => a.id.localeCompare(b.id));
  }
  for (const row of kitchenRevisionRows(spec, actual)) {
    const own = new Set(row.moduleIds);
    const tops = new Set(row.worktops);
    const panels = actual.panels.filter(part => own.has(part.moduleId));
    const fronts = panels.filter(part => frontRoles.has(part.role));
    const opaque = fronts.filter(part => {
      const material = materials.get(part.materialId);
      return !/glass|glazing|стекл|зеркал/iu.test([part.materialId, material?.baseMaterialId, material?.name].join(' '));
    });
    const milled = opaque.filter(part => {
      const module = modules.get(part.moduleId);
      const generated = Boolean(module && cabinetFront.test(part.id));
      const outside = module?.yaw === 180 || module?.yaw === 270 ? 'max' : 'min';
      return part.milling?.some(operation => !generated || operation.face === outside);
    });
    const handled = fronts.filter(part => applied.get(part.id) === part.moduleId);
    const liftFronts = new Set<string>();
    const cargo = new Set<string>(), appliancePullouts = new Set<string>(), slidingShelves = new Set<string>();
    for (const motion of motions) {
      const slideParts = motion.tracks.flatMap(track => track.type === 'slide' ? track.partIds : [])
        .flatMap(id => {
          const part = parts.get(id);
          return part && own.has(part.moduleId) ? [part] : [];
        });
      if (motion.kind === 'drawer' && slideParts.some(part => part.role === 'shelf') &&
          !slideParts.some(part => part.role === 'drawer-front')) {
        if (slideParts.some(part => part.role === 'appliance-envelope')) appliancePullouts.add(motion.id);
        else if (slideParts.some(part => part.role && frontRoles.has(part.role))) cargo.add(motion.id);
        else slidingShelves.add(motion.id);
      }
      if (motion.kind !== 'door') continue;
      for (const track of motion.tracks) if (track.type === 'hinge' &&
        Math.hypot(track.axis[0], track.axis[2]) > 0 && Math.abs(track.axis[1]) < 0.05 * Math.hypot(...track.axis)) {
        for (const id of track.partIds) {
          const part = parts.get(id);
          if (part && own.has(part.moduleId) && part.role && frontRoles.has(part.role)) liftFronts.add(id);
        }
      }
    }
    evidence.rows.push({
      id: row.id, name: row.name, kind: row.kind, moduleIds: row.moduleIds,
      opaqueFronts: opaque.length, glazedFronts: fronts.length - opaque.length,
      milledFronts: milled.length, appliedHandleFronts: handled.length,
      milledModuleIds: [...new Set(milled.map(part => part.moduleId))],
      handleModuleIds: [...new Set(handled.map(part => part.moduleId))],
      frontMaterials: materialFacts(fronts),
      bodyMaterials: materialFacts(panels.filter(part => caseRoles.has(part.role))),
      worktopMaterials: materialFacts(actual.panels.filter(part => tops.has(part.id))),
      mechanisms: {
        ordinaryDrawers: fronts.filter(part => part.role === 'drawer-front').length,
        cargo: cargo.size, appliancePullouts: appliancePullouts.size, slidingShelves: slidingShelves.size,
        liftFronts: liftFronts.size, fixedShelves: panels.filter(part => part.role === 'shelf' && !slidingPartIds.has(part.id)).length,
      },
    });
  }
  return evidence;
}
