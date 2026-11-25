import { rotateY, yawMatrix } from '@bazis/geometry';
import type { z } from 'zod';
import { roundedRect } from './contours.js';
import type { FastPerception } from './fast-perception.js';
import { freeSolidSchema, material, type Vec3, type WebSpec } from './spec.js';
import type { storageCompositionSchema } from './storage-composition.js';

type Accessory = FastPerception['accessories'][number];
type Wall = NonNullable<z.input<typeof storageCompositionSchema>['wallPanels']>[number];
type Shape = { left: number; right: number; bottom: number; top: number };
type Owner = { id: string; x: number; y: number; z: number; yaw: 0 | 90 | 180 | 270; depth: number;
  visual: FastPerception['blocks'][number]; width: number; height: number };

export type PhotoNiche = { id: string; moduleId: string; body: Owner; inside: Shape; observed: Shape; clearFront: number; };

const round = (value: number) => Math.round(value * 1000) / 1000;
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const width = (shape: Shape) => shape.right - shape.left;
const height = (shape: Shape) => shape.top - shape.bottom;
const blend = (a: number, b: number) => (a + b) / 2;
function pose(body: Owner, point: Vec3) {
  const [dx, y, dz] = rotateY(point, yawMatrix(body.yaw));
  return { x: round(body.x + dx), y: round(body.y + y), z: round(body.z + dz) };
}
function shapeOnOwner(addon: Accessory, body: Owner): Shape {
  const box = body.visual.bbox, sx = body.width / (box[2] - box[0]), sy = body.height / (box[3] - box[1]);
  return { left: (addon.bbox[0] - box[0]) * sx, right: (addon.bbox[2] - box[0]) * sx,
    bottom: (box[3] - addon.bbox[3]) * sy, top: (box[3] - addon.bbox[1]) * sy };
}

export function furnishPhotoNiches(layout: FastPerception, niches: PhotoNiche[], options: {
  veneer?: string; board: string; back: string; metal: string; lightKelvin?: number; assumptions: Set<string>;
}) {
  const wallPanels: Wall[] = [], solids: NonNullable<WebSpec['solids']> = [];
  const consumed = new Map<string, string>(), groupOwners = new Map<string, string>();
  const byId = new Map(layout.accessories.map(addon => [addon.id, addon]));
  const bindings = new Map<PhotoNiche, Accessory[]>();
  for (const addon of layout.accessories) {
    let owner = addon.parentId;
    while (byId.has(owner)) owner = byId.get(owner)!.parentId;
    if (addon.kind === 'slats') continue;
    const candidates = niches.filter(niche => {
      if (niche.body.id !== owner) return false;
      const a = shapeOnOwner(addon, niche.body), b = niche.observed;
      const x = blend(a.left, a.right), y = blend(a.bottom, a.top);
      const inset = addon.kind === 'seat' ? Math.min(100, niche.body.height * .08) : 30;
      return x >= b.left && x <= b.right && y >= Math.min(b.bottom, niche.inside.bottom) - inset && y <= b.top + 30 &&
        Math.min(a.right, b.right) - Math.max(a.left, b.left) >= width(a) * .60;
    });
    if (candidates.length !== 1) continue;
    const niche = candidates[0], list = bindings.get(niche) ?? [];
    list.push(addon);
    bindings.set(niche, list);
  }
  const lightObserved = layout.accessories.some(addon => addon.kind === 'light');
  let lights = 0;
  for (const niche of niches) {
    const selected = bindings.get(niche) ?? [], inside = niche.inside, body = niche.body;
    // A literal LED requirement can be assigned without ambiguity when there is a single niche.
    const useDefaultLight = options.lightKelvin !== undefined && !lightObserved && niches.length === 1;
    if (!selected.length && !options.veneer && !useDefaultLight) continue;
    const wallMaterial = options.veneer ?? options.board;
    const t = material(wallMaterial).thickness;
    const wallZ = body.depth - material(options.back).thickness - t;
    const clearDepth = wallZ - niche.clearFront;
    if (clearDepth < 32 || width(inside) < 35 || height(inside) < 35) continue;
    const wall: Wall = { id: niche.id, name: 'Отделка открытой ниши', yaw: body.yaw, ...pose(body, [inside.left, inside.bottom, wallZ]),
      width: round(width(inside)), height: round(height(inside)), materialId: wallMaterial };
    const groupId = niche.id + '-panel-assembly';
    groupOwners.set(groupId, niche.moduleId);
    wallPanels.push(wall);
    const halfYaw = body.yaw * Math.PI / 360;
    const add = (id: string, name: string, role: string, materialId: string, x: number, y: number, depth: number, w: number, h: number, radius = 0) => {
      solids.push(freeSolidSchema.parse({ id, name, groupId, role, materialId,
        ...pose(body, [x, y, wallZ - depth]), rotation: [0, Math.sin(halfYaw), 0, Math.cos(halfYaw)],
        geometry: { kind: 'extrusion', height: round(depth), contours: [roundedRect(round(w), round(h), radius)] } }));
    };
    for (const addon of selected) {
      const shape = shapeOnOwner(addon, body);
      const l = clamp(shape.left, inside.left, inside.right - 12), r = clamp(shape.right, l + 12, inside.right);
      const w = r - l;
      const y = clamp(shape.bottom, inside.bottom, inside.top - 10);
      if (addon.kind === 'panel') {
        consumed.set(addon.id, body.id);
        continue;
      }
      if (addon.kind === 'hooks' && addon.count && w >= addon.count * 8) {
        const h = clamp(height(shape), 10, 70), hw = clamp(w / (addon.count * 2.4), 6, 20);
        const shift = clamp(y, inside.bottom, inside.top - h);
        (wall.hookRows ??= []).push({ count: addon.count, x: round(l - inside.left), y: round(shift - inside.bottom),
          width: round(w), hookWidth: round(hw), height: round(h), materialId: options.metal,
          ...(addon.count > 1 && { spacing: (round(w) - round(hw)) / (addon.count - 1) }) });
      } else if (addon.kind === 'shelf') {
        const depth = Math.min(addon.depthMm ?? Math.max(35, clearDepth * .48), clearDepth);
        const thick = addon.thicknessMm ?? t;
        if (thick > height(inside) - 5) continue;
        (wall.shelves ??= []).push({ id: addon.id, name: 'Полка открытой ниши', x: round(l - inside.left),
          y: round(clamp(y, inside.bottom, inside.top - thick) - inside.bottom), width: round(w), depth: round(depth),
          thickness: thick, materialId: wallMaterial });
        if (addon.depthMm === undefined) options.assumptions.add('Глубина полки открытой ниши принята по доступному проёму и требует сверки.');
      } else if (addon.kind === 'light') {
        const kelvin = options.lightKelvin ?? 3000;
        add(addon.id, `Встроенный LED ${kelvin} K`, 'lighting', 'component-light-diffuser', l,
          clamp(y, inside.bottom + 12, inside.top - 8), 12, w, 8);
        lights++;
      } else if (addon.kind === 'seat' && Math.abs(shape.bottom - inside.bottom) <= Math.min(120, body.height * .09)) {
        const h = clamp(addon.thicknessMm ?? height(shape), 18, Math.min(100, height(inside) / 4));
        const depth = clamp(addon.depthMm ?? clearDepth - 8, 24, clearDepth);
        add(addon.id, 'Мягкое сиденье', 'seat', 'component-upholstery-neutral', l, inside.bottom, depth, w, h, Math.min(h * .2, w / 5, 12));
        options.assumptions.add('Обивка, наполнение и монтаж мягкого сиденья требуют выбора перед изготовлением.');
      } else continue;
      consumed.set(addon.id, body.id);
    }
    if (useDefaultLight) {
      add(niche.id + '-light', `Встроенный LED ${options.lightKelvin} K`, 'lighting', 'component-light-diffuser', inside.left + 8,
        inside.top - 8, 12, width(inside) - 16, 8);
      lights++;
      options.assumptions.add('Линия света поставлена под верхней опорой ниши. Монтажная отметка требует сверки по месту.');
    }
  }
  if (lights && options.lightKelvin === undefined) options.assumptions.add('Для наблюдаемой подсветки показан тёплый свет 3000 K; цветовая температура уточняется.');
  return { wallPanels, solids, consumed, groupOwners, lights };
}
