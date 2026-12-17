import { readPanelGeometry, type GeometryBudget } from './b3d-import-geometry.js';
import { framePoint, identity, multiplyRotation, unitQuaternion } from './frames.js';
import { nativeChild, nativeContour, nativeFrame, nativeValue, readNativeInventoryFile, type B3dImportProfile, type NativeNode } from './native-artifact.js';
import { readB3dMeshGeometry } from './b3d-triangle-mesh.js';
import type { Frame } from './spec.js';

type Document = { model: NativeNode; profile: B3dImportProfile; furnitureList?: NativeNode; oversized?: number };
type Part = {path:string; group?:string; nativeId?:number; code?:number; name?:string; material?:string};
type Located = Part & {frame:Frame; fastId?:number; catalogName?:string; bounds?:ReturnType<typeof readB3dMeshGeometry>['boundsMm']};
const label = (value:unknown) => typeof value === 'string' ? value.replace(/[\u0000-\u001f]/gu, ' ').trim().slice(0,200) : undefined;
const number = (value:unknown) => typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined;
const diagnostic = (e:unknown) => e instanceof Error ? e.message.slice(0,200) : 'Неизвестный объект B3D';
const unique = (node:NativeNode) => new Set(node.children.map(f=>f.name)).size === node.children.length;
const coordinates = new Set(['X','Y','Z','Rx','Ry','Rz','Rw']);

function catalogHoles(node:NativeNode) {
  const source = nativeChild(node,'Holes')?.children ?? [];
  const holes = source.flatMap(hole => {
    if (hole.name !== 'Hole' || !unique(hole)) return [];
    const values = ['X','Y','Z','DirX','DirY','DirZ','Radius','Depth'].map(k => nativeValue(hole,k));
    if (!values.every((v): v is number => typeof v === 'number' && Number.isFinite(v))) return [];
    const direction = values.slice(3,6);
    if (Math.abs(Math.hypot(...direction)-1)>1e-6 || values[6]<=0 || values[7]<=0) return [];
    return [{origin:values.slice(0,3),direction,diameter:values[6]*2,depth:values[7],mode:number(nativeValue(hole,'DrillMode'))}];
  });
  return {holes, totalHoles:source.length, readHoles:holes.length, skippedHoles:source.length-holes.length,
    ...(holes.length !== source.length && {warning:'Часть отверстий крепежа не удалось прочитать.'})};
}

function cutPath(cut:NativeNode, field:string) {
  if (!nativeChild(cut,field)) return {status:'absent' as const};
  const raw = nativeValue(cut,field);
  if (Buffer.isBuffer(raw) && raw.length === 4 && raw.readUInt32LE() === 0) return {status:'empty' as const};
  try { return {status:'read' as const,segments:nativeContour(cut,field,4096)}; }
  catch { return {status:'unreadable' as const}; }
}

// Даже когда профиль не распознан, сохраняем исходный контур отдельно от проверенной операции.
function sourceCuts(node:NativeNode) {
  return (nativeChild(node,'Cuts')?.children ?? []).slice(0,1024).map(cut => {
    if (!unique(cut)) return {unreadable:true};
    return { contour:cutPath(cut,'Contour'), trajectory:cutPath(cut,'Trajectory'),
      element:number(nativeValue(cut,'Elem')), name:label(nativeValue(cut,'Name')) };
  });
}

function panelFacts(node: NativeNode, frame: Frame, profile: B3dImportProfile, budget: GeometryBudget) {
  // Упрощать можно состав неподдержанных операций. Контур, толщина, гиб и положение неизменны.
  const omissions = [[], ['Butts'], ['Cuts'], ['Butts', 'Cuts']];
  const present = new Set(node.children.map(child => child.name));
  let failure: unknown;
  for (const skip of omissions) {
    if (skip.some(field => !present.has(field))) continue;
    const source = skip.length ? { ...node, children: node.children.filter(child => !skip.includes(child.name)) } : node;
    const edgeMaterials: {key:string;material?:string;thickness:number}[] = [];
    try {
      const result = readPanelGeometry(source, frame, budget, (edge, thickness) => {
        const key = 'edge-' + edgeMaterials.length;
        edgeMaterials.push({key,material:label(nativeValue(edge,'Mat')),thickness});
        return key;
      }, profile);
      const lost = (field:string) => skip.includes(field) ? Math.max(1, nativeChild(node,field)?.children.length ?? 0) : 0;
      return { shape:result.shape, edgeMaterials, sourceCuts:sourceCuts(node), unsupportedEdges:result.unsupportedEdges + lost('Butts'),
        unsupportedCuts:result.unsupportedCuts + lost('Cuts'), ...(skip.length && { warning: diagnostic(failure) }) };
    } catch (e) { failure ??= e; }
  }
  throw failure;
}

/** Положение и грани читаем по нативным полям. Имя крепежа не подтверждает геометрию его присадки. */
export function extractConstruction({model,profile,furnitureList,oversized=0}: Document, limit = 60_000) {
  const groups: Located[] = [], objects: Located[] = [], skipped: (Part & {reason:string})[] = [];
  const panels: (Part & ReturnType<typeof panelFacts>)[] = [];
  const entries = new Map<number, NativeNode | undefined>();
  for (const node of furnitureList?.children ?? []) {
    const id = number(nativeValue(node, 'FastID'));
    if (id !== undefined && node.name === 'F' + id)
      entries.set(id, entries.has(id) || !unique(node) ? undefined : node);
  }
  const catalog = Array.from(entries).flatMap(([fastId,node]) => node ? [{
    fastId,name:label(nativeValue(node,'Name')),...catalogHoles(node),
  }] : []);
  const names = new Map(catalog.map(entry => [entry.fastId,entry.name]));
  let count = 0;
  let truncated = false;
  const budget = { segments:500_000, triangles:5_000_000, holeChecks:10_000_000, contourChecks:20_000_000,
    edgeSegments:1_000_000, bytes:256*1024*1024 };
  function visit(children: NativeNode[], parent: Frame, group?: string) {
    for (const [index, node] of children.entries()) {
      if (++count > Math.min(60_000,limit)) { truncated = true; return; }
      const path = group ? group + '.' + index : String(index);
      const code = number(nativeValue(node,'Type'));
      const part = {path,group,code,nativeId:number(nativeValue(node,'ID')),name:label(nativeValue(node,'Name')),
        material:label(nativeValue(node,'Mat'))};
      const nested = nativeChild(node,'Objs')?.children;
      let frame: Frame;
      try {
        const transform = nativeChild(node,'Trans');
        if (!unique(node) || transform && (transform.value !== undefined || !unique(transform) ||
            transform.children.some(field => !coordinates.has(field.name) || field.children.length || typeof field.value !== 'number')))
          throw Error('Неоднозначные поля или преобразование объекта.');
        const local = nativeFrame(node);
        frame = { origin:framePoint(parent,local.origin), rotation:unitQuaternion(multiplyRotation(parent.rotation,local.rotation),'Поворот') };
        if (frame.origin.some(n => !Number.isFinite(n) || Math.abs(n)>1_000_000)) throw Error('Положение вне границ модели.');
      } catch (error) {
        skipped.push({...part,reason:diagnostic(error)});
        continue;
      }
      if (code === 4002) {
        try { panels.push({ ...part, ...panelFacts(node,frame,profile,budget) }); }
        catch (error) { skipped.push({...part,reason:diagnostic(error)}); }
      } else if (nested?.length) groups.push({...part,frame});
      else if (code === 10000) {
        try { objects.push({...part,frame,bounds:readB3dMeshGeometry(node,frame,budget).boundsMm}); }
        catch { objects.push({...part,frame}); }
      } else {
        const fastId = code === 3001 ? number(nativeValue(node,'FastID')) : undefined;
        objects.push({...part,frame,fastId,catalogName:fastId !== undefined ? names.get(fastId) : undefined});
      }
      if (nested?.length) visit(nested,frame,path);
      if (truncated) return;
    }
  }
  visit(model.children, { origin:[0,0,0], rotation:identity });
  const partial = truncated || skipped.length || oversized || objects.length || panels.some(p=>p.unsupportedEdges || p.unsupportedCuts);
  const coverage = !panels.length ? 'unavailable' : partial ? 'partial' : 'panels';
  return {profile,panels,groups,objects,catalog,skipped,oversized,coverage,truncated};
}

export async function readConstructionFile(path: string, scratchFile: string) {
  return extractConstruction(await readNativeInventoryFile(path, scratchFile));
}
