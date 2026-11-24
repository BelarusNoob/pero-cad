import { framePoint } from './frames.js';
import { compileScene } from './scene.js';
import type { SceneEdit } from './scene-edits-schema.js';
import { materialOptions, type WebSpec } from './spec.js';

type StoneDirection = { vertical?: 'up' | 'across'; horizontal?: 'along' | 'across' };
const travertineImage = 'light-travertine-grain';
const word = (alternatives: string) => new RegExp(`(?<![\\p{L}\\p{N}_])(?:${alternatives})(?![\\p{L}\\p{N}_])`, 'u');
const grain = word('рисунок|рисунка|рисунком|текстур\\p{L}*|фактур\\p{L}*|прожил\\p{L}*|волокн\\p{L}*|grain');
const travertine = word('травертин\\p{L}*|light-travertine-grain|travertine');
const otherMaterial = word('дуб\\p{L}*|ясен\\p{L}*|орех\\p{L}*|бук\\p{L}*|берез\\p{L}*|сосн\\p{L}*|шпон\\p{L}*|дерев\\p{L}*|мрамор\\p{L}*|гранит\\p{L}*|оникс\\p{L}*|бетон\\p{L}*|oak|wood|marble|granite');
const upright = word('вертикальн\\p{L}*\\s+(?:детал|панел|плит|поверхност|облицов|торц)\\p{L}*|фасад\\p{L}*|торц\\p{L}*|стенк\\p{L}*');
const flat = word('горизонтальн\\p{L}*\\s+(?:детал|панел|плит|поверхност|облицов)\\p{L}*|столешниц\\p{L}*|подоконник\\p{L}*');
const up = word('вверх|вертикально|вдоль\\s+высот\\p{L}*|по\\s+высот\\p{L}*');
const acrossHeight = word('горизонтально|поперек\\s+высот\\p{L}*|вдоль\\s+ширин\\p{L}*');
const across = word('поперек|поперечн\\p{L}*|по\\s+коротк\\p{L}*\\s+(?:сторон|ребр)\\p{L}*');
const along = word('(?:вдоль|по)\\s+(?:длинн\\p{L}*\\s+(?:сторон|ребр)\\p{L}*|длин[еуы])');
const negated = word('не|без\\s+(?:поворот\\p{L}*|изменени\\p{L}*|разворот\\p{L}*)');
const numericAngle = /[-+−]?\d+(?:[.,]\d+)?\s*(?:°|градус\p{L}*|deg(?:ree)?s?)|(?:rotationdeg|угол|поворот|поверн\p{L}*|разверн\p{L}*)[^.!?;\n\d]{0,20}[-+−]?\d+(?![\p{L}\p{N}])(?!(?:\s*(?:мм|см|mm|cm)(?!\p{L})))/u;
const partId = /(?<![\p{L}\p{N}_])(?:id|идентификатор)\s*[:=]?\s*[`«"]?[a-z0-9]|(?<![\p{L}\p{N}_])[a-z0-9][a-z0-9_.-]*[/~][a-z0-9_.~/-]+|(?:детал|панел)\p{L}*\s+[`«"]?[a-z0-9]+(?:[-_][a-z0-9]+)+/u;
const selectedPart = word('(?:на|у|для)\\s+(?:этой|данной|выбранной|указанной|одной|конкретной)\\s+(?:панел|детал|плит|столешниц|облицовк)\\p{L}*');
const wholeGroup = word('все(?:х|й)?\\s+(?:(?:вертикальн|горизонтальн)\\p{L}*\\s+)?(?:детал|панел|плит|поверхност|облицов|групп)\\p{L}*');
const movingPart = word('смест\\p{L}*|передвин\\p{L}*|перенес\\p{L}*|перемест\\p{L}*|подним\\p{L}*|опуст\\p{L}*|поверн\\p{L}*|разверн\\p{L}*');

export function kitchenStoneDirection(text: string): StoneDirection | undefined {
  const wording = text.normalize('NFKC').toLocaleLowerCase('ru').replaceAll('ё', 'е');
  if (numericAngle.test(wording)) return;
  const vertical = new Set<NonNullable<StoneDirection['vertical']>>();
  const horizontal = new Set<NonNullable<StoneDirection['horizontal']>>();
  let foreign = false;
  let local = false;
  let texture = false;
  for (const clause of wording.split(/[.!?;,\n]+|\s+(?:и|а)\s+(?=на\s+)/u)) {
    const foreignFinish = otherMaterial.test(clause);
    const targetFinish = travertine.test(clause);
    if (foreignFinish || targetFinish) foreign = foreignFinish;
    if (partId.test(clause) || selectedPart.test(clause)) local = true;
    else if (wholeGroup.test(clause)) local = false;
    const statedTexture = grain.test(clause);
    if (negated.test(clause)) {
      if (statedTexture || targetFinish) texture = false;
      continue;
    }
    if (statedTexture || targetFinish) texture = true;
    if (!texture || foreign || local || !statedTexture && movingPart.test(clause)) continue;
    const verticalParts = upright.test(clause);
    const horizontalParts = flat.test(clause);
    if (verticalParts || !horizontalParts) {
      if (up.test(clause)) vertical.add('up');
      if (acrossHeight.test(clause) || verticalParts && across.test(clause)) vertical.add('across');
    }
    if (horizontalParts) {
      if (along.test(clause)) horizontal.add('along');
      if (across.test(clause)) horizontal.add('across');
    }
  }
  const result: StoneDirection = {};
  if (vertical.size === 1) result.vertical = vertical.values().next().value;
  if (horizontal.size === 1) result.horizontal = horizontal.values().next().value;
  return result.vertical || result.horizontal ? result : undefined;
}

export function alignKitchenStoneDirection(spec: WebSpec, rule: StoneDirection): { spec: WebSpec; changed: number; matched: number } {
  if (!rule.vertical && !rule.horizontal) return { spec, changed: 0, matched: 0 };
  const scene = compileScene(spec);
  const materials = new Map([...materialOptions(), ...scene.materials].map(material => [material.id, material]));
  const edits: SceneEdit[] = [];
  let matched = 0;
  for (const panel of scene.panels) {
    if (panel.bend) continue;
    const finish = materials.get(panel.materialId);
    const texture = finish?.texture ?? (finish?.baseMaterialId ? materials.get(finish.baseMaterialId)?.texture : undefined);
    if (texture?.image !== travertineImage) continue;
    const heightNormal = panel.frame
      ? Math.abs(framePoint({ ...panel.frame, origin: [0, 0, 0] }, [0, 0, 1])[1])
      : panel.plane === 'xz' ? 1 : 0;
    const direction = heightNormal < 1e-6 ? rule.vertical : heightNormal > 1 - 1e-6 ? rule.horizontal : undefined;
    if (!direction) continue;
    matched++;
    const rotationDeg = direction === 'across' ? 90 : 0;
    if ((texture.rotationDeg ?? 0) === rotationDeg) continue;
    edits.push({ action: 'setAppearance', target: { kind: 'part', id: panel.id }, texture: { ...texture, rotationDeg } });
  }
  return edits.length ? { spec: { ...spec, objectEdits: [...(spec.objectEdits ?? []), ...edits] }, changed: edits.length, matched }
    : { spec, changed: 0, matched };
}
