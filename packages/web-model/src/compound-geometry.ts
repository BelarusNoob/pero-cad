import { z } from 'zod';
import { verifyCaseworkStile } from './compound-casework-stile.js';
import { coordinate, id, size, title } from './geometry-schema.js';
import { makeGlb } from './glb.js';
import { compileScene } from './scene.js';
import { sceneEditTextureSchema } from './scene-edits-schema.js';
import { freePanelSchema, freeSolidSchema, modelError, webSpecSchema, type Scene, type WebSpec } from './spec.js';
import { buildStorageComposition, storageCompositionSchema } from './storage-composition.js';
import { readCompoundGeometry } from './compound-geometry-mesh.js';

const appearance = z.object({
  color: z.string().regex(/^#[0-9a-f]{6}$/iu).optional(),
  texture: sceneEditTextureSchema.optional(),
}).strict().refine(value => value.color || value.texture, 'Укажите цвет или текстуру.');
const node = { id, name: title, appearance: appearance.optional() };
const local = { id: true, name: true, groupId: true } as const;
const storageBlock = storageCompositionSchema.shape.blocks.element;
const axis = z.enum(['x', 'y', 'z']);
const contactArea = z.number().finite().positive().max(144_000_000).default(.05);
const contactParts = z.array(z.string().regex(/^[A-Za-z0-9_.~:/-]{1,256}$/)).min(1).max(80).optional();

/** Parts are authored in world millimetres with their contour in its own local frame. */
export const compoundAssemblySchema = z.object({
  name: title,
  nodes: z.array(z.discriminatedUnion('kind', [
    z.object({ ...node, kind: z.literal('panel'), panel: freePanelSchema.omit(local) }).strict(),
    z.object({ ...node, kind: z.literal('solid'), solid: freeSolidSchema.omit(local) }).strict(),
    z.object({ ...node, kind: z.literal('casework'), block: storageBlock.omit({ id: true, name: true }).extend({
      x: coordinate.min(-24000).max(24000),
    }) }).strict(),
  ])).min(1).max(80),
  relations: z.array(z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('contact'), lowerId: id, upperId: id, axis: axis.default('y'), minAreaMm2: contactArea,
      lowerPartIds: contactParts, upperPartIds: contactParts }).strict(),
    z.object({ kind: z.literal('ground'), nodeId: id, y: coordinate.default(0), minAreaMm2: contactArea,
      minPatches: z.number().int().min(1).max(24).default(1) }).strict(),
    z.object({ kind: z.literal('clearance'), firstId: id, secondId: id, axis: axis.optional(), minMm: size.default(.2) }).strict(),
  ])).max(240).default([]),
  anchor: z.object({ nodeId: id, segmentIndex: z.number().int().nonnegative(), lengthMm: size }).strict().optional(),
  assumptions: z.array(z.string().trim().min(1).max(300)).max(18).default([]),
}).strict();

export type CompoundAssemblyInput = z.input<typeof compoundAssemblySchema>;
export type CompoundAssembly = z.output<typeof compoundAssemblySchema>;

function validateAssembly(input: unknown): CompoundAssembly {
  const assembly = compoundAssemblySchema.parse(input);
  const nodes = new Set(assembly.nodes.map(node => node.id));
  if (nodes.size !== assembly.nodes.length)
    throw modelError('MODEL_INVALID', 'Повторяется идентификатор узла сборки.');
  const pairs = new Set<string>();
  for (const relation of assembly.relations) {
    const ids = relation.kind === 'ground' ? [relation.nodeId] : relation.kind === 'contact' ?
      [relation.lowerId, relation.upperId] : [relation.firstId, relation.secondId];
    if (new Set(ids).size !== ids.length || ids.some(id => !nodes.has(id)))
      throw modelError('MODEL_INVALID', 'У связи сборки неизвестный или повторяющийся узел.');
    const key = JSON.stringify([relation.kind, [...ids].sort(), relation.kind === 'ground' ? 'y' : relation.axis]);
    if (pairs.has(key)) throw modelError('MODEL_INVALID', 'Повторяется связь узлов сборки.');
    pairs.add(key);
  }
  if (assembly.anchor && !assembly.nodes.some(node => node.id === assembly.anchor?.nodeId && node.kind === 'panel'))
    throw modelError('MODEL_INVALID', 'Размерное ребро сборки должно относиться к её панели.');
  return assembly;
}

function lower(assembly: CompoundAssembly): WebSpec {
  const blocks = assembly.nodes.flatMap(node => node.kind === 'casework' ? [{ ...node.block, id: node.id, name: node.name }] : []);
  const storage = blocks.length ? buildStorageComposition({ name: assembly.name, blocks, assumptions: assembly.assumptions }).spec : undefined;
  const panels = assembly.nodes.flatMap(node => node.kind === 'panel' ? [{ ...node.panel, id: node.id, name: node.name }] : []);
  const solids = assembly.nodes.flatMap(node => node.kind === 'solid' ? [{ ...node.solid, id: node.id, name: node.name }] : []);
  const appearance: NonNullable<WebSpec['objectEdits']> = assembly.nodes.flatMap(node => node.appearance ? [{
    action: 'setAppearance' as const, target: { kind: 'module' as const, id: node.id }, ...node.appearance,
  }] : []);
  return webSpecSchema.parse({
    version: 1, name: assembly.name, ...storage,
    panels: [...(storage?.panels ?? []), ...panels], solids: [...(storage?.solids ?? []), ...solids],
    objectEdits: [...(storage?.objectEdits ?? []), ...appearance],
    assumptions: storage?.assumptions ?? assembly.assumptions,
  });
}

/** Lower an authoring draft. The caller must verify its final geometry before publishing. */
export function lowerCompoundAssembly(input: unknown): WebSpec {
  return lower(validateAssembly(input));
}

/** Prove authored relationships against the surfaces in an actual serialized viewer artifact. */
export function verifyCompoundAssemblyGeometry(input: unknown, scene: Scene, glb = makeGlb(scene)) {
  return verifyGeometry(validateAssembly(input), scene, glb);
}

function verifyGeometry(assembly: CompoundAssembly, scene: Scene, glb: Buffer) {
  const result = readCompoundGeometry(assembly, scene, glb);
  for (const node of assembly.nodes) if (node.kind === 'casework' && node.block.frontStile)
    verifyCaseworkStile(node, scene, glb);
  return result;
}

export function compileCompoundAssembly(input: unknown) {
  const assembly = validateAssembly(input);
  const spec = lower(assembly), scene = compileScene(spec);
  return { spec, scene, ...verifyGeometry(assembly, scene, makeGlb(scene)) };
}
