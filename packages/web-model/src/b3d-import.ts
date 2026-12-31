import { createFastenerCatalog, readFastenerCatalogReference, type B3dCatalogEntry } from './b3d-fastener-catalog.js';
import { ApprovalImportTags, approvalSlide, readApprovalAnimations } from './b3d-approval-import.js';
import { readB3dBendSurface } from './b3d-bend-surface.js';
import { readB3dCamera } from './b3d-camera.js';
import { readB3dComplexExtrusion } from './b3d-extrusion-reference.js';
import { checkImportBounds, isUnconfirmedArcSweep, readPanelGeometry, readSolidGeometry, type GeometryBudget } from './b3d-import-geometry.js';
import { inferB3dDrawerMotions } from './b3d-import-motion.js';
import { readLinearAnimations } from './b3d-linear-import.js';
import { readEdgeColors } from './b3d-edge-colors.js';
import { RunnerBranches } from './b3d-runner-import.js';
import { mountedCatalogMesh } from './b3d-mount-edges.js';
import { readCatalogBody } from './b3d-catalog-body.js';
import { readNativeB3dMotions } from './b3d-native-motion.js';
import { readB3dReferenceCurves } from './b3d-reference-objects.js';
import { readB3dCatalogMeshGeometry, readB3dMeshGeometry, type B3dMeshBudget } from './b3d-triangle-mesh.js';
import type { B3dViewMesh } from './b3d-view-mesh.js';
import { framePoint, identity, multiplyRotation, unitQuaternion } from './frames.js';
import { maxImportedMotions } from './imported-motion.js';
import { badNative, nativeChild, nativeFrame, nativeProperties, nativeValue, readNativePreviewFile, readNativePreviewModel,
  type B3dImportProfile, type NativeNode } from './native-artifact.js';
import type { AuthoredDimension, Frame, Group, Material, PreviewPart, Scene, ScenePanel, Solid, Vec3 } from './spec.js';
import { getTextureAsset } from './texture-library.js';

const moduleId = 'b3d-model';
const knownMaterials: Record<string, Pick<Material, 'kind' | 'color'>> = {
  BAZIS_AUTO_DRAWER_OAK: { kind: 'front', color: '#92704a' },
  BAZIS_AUTO_DRAWER_PLYWOOD: { kind: 'board', color: '#1e1d1c' },
  BAZIS_AUTO_DRAWER_CONCRETE: { kind: 'component', color: '#b3b2ac' },
  BAZIS_AUTO_DRAWER_STEEL: { kind: 'metal', color: '#1b1b1c' },
  BAZIS_AUTO_DRAWER_PLASTIC: { kind: 'component', color: '#35393d' },
  BAZIS_AUTO_DRAWER_LEATHER: { kind: 'finish', color: '#1d1b19' },
};
const groupFields = ['Type', 'ID', 'Name', 'Trans', 'Params', 'Objs'];
const previewObjectFields = {
  1001: new Set(['Type', 'Name', 'ID', 'Vis', 'Color', 'Trans', 'Params', 'Width', 'Height', 'Depth', 'GridSize', 'LDistance', 'DatumMode']),
  1004: new Set(groupFields),
  1005: new Set([...groupFields, 'ArtPos', 'Des', 'BazisFlags', 'JointLength', 'Anim', 'DatumMode', 'FurnType', 'JointData',
    'SalonType', 'Symmetrize', 'Vis']),
  4001: new Set([...groupFields, 'Anim', 'BazisFlags']),
  4002: new Set(['Type', 'Name', 'ArtPos', 'Des', 'ID', 'Trans', 'Params', 'Mat', 'Thick', 'TexDir', 'Contour', 'Butts', 'Cuts',
    'TexAngle', 'MtWidth', 'Vis', 'Bent', 'BentContour', 'BentDirection', 'InterlayerThickness']),
  4004: new Set([...groupFields, 'Anim']),
  10001: new Set(['Type', 'ID', 'Trans', 'Params', 'Objs']),
};
type PreviewObjectType = keyof typeof previewObjectFields;
type PreviewGroupType = Exclude<PreviewObjectType, 1001 | 4002>;
const previewContainers = new Set(['Trans', 'Params', 'Objs', 'Butts', 'Cuts', 'Anim']);
const groupParents: Record<PreviewGroupType, readonly unknown[]> = {
  1004: [1004, 1005, 4001], 1005: [undefined, 1004, 1005, 4001], 4001: [1005, 4001], 4004: [1005], 10001: [undefined],
};
const groupChildTypes: Partial<Record<PreviewGroupType, readonly unknown[]>> = {
  1004: [1004, 1005, 2004], 4004: [3001], 10001: [10000],
};
const deferredObjectTypes: readonly unknown[] = [2001, 2002, 2004, 3001, 6000, 8100, 9000, 10000];
const emptyRootGroupFields = new Set([...groupFields, 'ArtPos', 'Des', 'BazisFlags', 'JointLength', 'Vis']);
const placementFields = ['Type', 'ID', 'Name', 'Trans'];
const anchorFields = new Set([...placementFields, 'Color']);
const anchorFieldsWithParams = new Set([...anchorFields, 'Params']);
const referenceContourFields = {
  2002: new Set([...placementFields, 'Params', 'Contour', 'Mat']),
  8100: new Set([...placementFields, 'Params', 'Contour', 'Color']),
};
const emptyPreviewParameters: Record<Exclude<PreviewObjectType, 4002>, readonly string[]> = {
  1001: ['ObjectNotes', 'CutSections'], 1004: [], 1005: ['ObjectNotes', 'CutSections', 'CuttingInfo'],
  4001: ['CutSections', 'User'], 4004: ['ObjectNotes', 'User'], 10001: ['User'],
};
const transformFields = new Set(['X', 'Y', 'Z', 'Rx', 'Ry', 'Rz', 'Rw']);
const metadataVectorFields = new Set(['x', 'y', 'z']);
const animationFields = new Set(['AxisStart', 'AxisEnd', 'AnimType', 'Duration', 'Limit', 'Shift']);
const elasticityFields = new Set(['AreaMin', 'AreaMax', 'AreaStep', 'Inverted', 'Scheme', 'Planes']);
const elasticityPlaneFields = new Set(['Axis', 'Pos', 'Weight']);
const dimensionFields = new Set(['Type', 'ID', 'Name', 'Color', 'Vis', 'Trans', 'Params', 'Size', 'Length', 'Value', 'TextOffset', 'SignOffset', 'TextSize']);
const meshFields = new Set(['Type', 'ID', 'Name', 'Mat', 'Trans', 'Params', 'TriData', 'Edges']);
const meshParameters = new Set(['MaterialAttendance', 'CutSections', 'ObjectNotes']);
const extrusionFields = new Set(['Type', 'ID', 'Name', 'Mat', 'Params', 'Trans', 'Contour', 'Thickness', 'ClipPlanes', 'ArtPos', 'Des', 'MtWidth', 'Color']);
const sweepFields = new Set(['Type', 'ID', 'Name', 'Mat', 'Params', 'Trans', 'Contour', 'Trajectory']);
const fastenerReferenceFields = new Set(['Type', 'Name', 'ID', 'Color', 'BazisFlags', 'Trans', 'Params', 'FastID', 'SalonType']);
const fastenerReferenceContainers = new Set(['Trans', 'Params']);
const fastenerCatalogFields = new Set(['Name', 'FastID', 'DatumMode', 'ParamType', 'ParamOffset', 'Color',
  'MinX', 'MinY', 'MinZ', 'MaxX', 'MaxY', 'MaxZ', 'Holes', 'RotHoleIndex', 'RotEdgeIndex']);
const fastenerCatalogContainers = new Set(['Holes']);
const catalogHoleFields = new Set(['X', 'Y', 'Z', 'DirX', 'DirY', 'DirZ', 'Radius', 'Depth', 'DrillMode']);
const axes = ['X', 'Y', 'Z'] as const;

type ReferenceContourType = keyof typeof referenceContourFields;
type NativeObject = {
  id?: number;
  path: string;
  node: NativeNode;
  type: 3001 | 4001 | 4002 | 2001 | 2004 | 10000 | ReferenceContourType;
  frame: Frame;
  properties: ReadonlyMap<string, string>;
  parent?: NativeObject;
  catalogEntry?: B3dCatalogEntry;
};

function label(value: unknown, fallback: string) {
  return (typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/gu, ' ').trim().slice(0, 180) : '') || fallback;
}

function readSourcePartNumber(node: NativeNode): string | undefined {
  const positions = node.children.filter(child => child.name === 'ArtPos');
  if (positions.length !== 1 || positions[0].children.length) return undefined;
  const value = positions[0].value;
  if (typeof value !== 'string' || value.length > 120 || /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value)) return undefined;
  return value.trim() || undefined;
}

function readMaterialId(value?: string) {
  return value && /^[A-Z0-9._~:/-]{1,200}$/iu.test(value) ? value : undefined;
}

function materialTexture(properties: ReadonlyMap<string, string>): Material['texture'] {
  const image = properties.get('PERO_TEXTURE_IMAGE');
  if (!image || !/^[a-z0-9][a-z0-9-]{0,80}$/iu.test(image)) return;
  const scaleMm = Number(properties.get('PERO_TEXTURE_SCALE_MM'));
  const scaleMmY = Number(properties.get('PERO_TEXTURE_SCALE_MM_Y'));
  const rotationDeg = Number(properties.get('PERO_TEXTURE_ROTATION_DEG'));
  return { image, scaleMm: scaleMm >= .001 && scaleMm <= 1_000_000 ? scaleMm : undefined,
    scaleMmY: scaleMmY >= .001 && scaleMmY <= 1_000_000 ? scaleMmY : undefined,
    rotationDeg: Number.isFinite(rotationDeg) ? rotationDeg % 360 : undefined };
}

function badObjectType(type: unknown): never {
  return badNative('неподдерживаемый тип объекта ' + (typeof type === 'number' ? type : 'без номера') + '.');
}

function validMaterialAttendance(item: NativeNode): boolean {
  const [list] = item.children;
  return item.value === undefined && item.children.length === 1 && list.name === 'List' &&
    list.value === undefined && !list.children.length;
}

function validPreviewParameters(params: NativeNode, panel: boolean): boolean {
  if (params.value !== undefined || new Set(params.children.map(item => item.name)).size !== params.children.length) return false;
  return params.children.every(item => {
    if (item.value !== undefined) return false;
    if (item.name === 'ObjectNotes' || item.name === 'CutSections') return panel && !item.children.length;
    if (item.name === 'MaterialAttendance') return validMaterialAttendance(item);
    return panel && item.name === 'User' && item.children.every(variable =>
      (variable.name === 'Var' || variable.name === 'Item') && variable.value === undefined && variable.children.length === 2 &&
      (['Name', 'Value'] as const).every(name => variable.children.some(field =>
        field.name === name && typeof field.value === 'string' && !field.children.length)));
  });
}

function exactFields(node: NativeNode | undefined, fields: ReadonlySet<string>, containers?: ReadonlySet<string>): node is NativeNode {
  if (!node || node.value !== undefined || node.children.length !== fields.size) return false;
  const seen = new Set<string>();
  return node.children.every(field => {
    if (!fields.has(field.name) || seen.has(field.name)) return false;
    seen.add(field.name);
    return containers?.has(field.name) ? field.value === undefined : !field.children.length;
  });
}

function measured(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 1_000_000;
}

function isByte(value: unknown): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 255;
}

function metadataFields(node: NativeNode, allowed: ReadonlySet<string>): boolean {
  return node.value === undefined && new Set(node.children.map(field => field.name)).size === node.children.length &&
    node.children.every(field => allowed.has(field.name));
}

function validMetadataVector(node: NativeNode | undefined): boolean {
  return exactFields(node, metadataVectorFields) && node.children.every(field => measured(field.value));
}

function validPreviewAnimation(animation: NativeNode): boolean {
  return metadataFields(animation, animationFields) && validMetadataVector(nativeChild(animation, 'AxisStart')) &&
    validMetadataVector(nativeChild(animation, 'AxisEnd')) && animation.children.every(field => {
      if (field.name === 'AxisStart' || field.name === 'AxisEnd') return true;
      return !field.children.length && (field.name === 'AnimType' ? isByte(field.value) : measured(field.value));
    });
}

function validPreviewElasticity(elasticity: NativeNode): boolean {
  const planes = nativeChild(elasticity, 'Planes');
  if (!metadataFields(elasticity, elasticityFields) || !planes || planes.value !== undefined) return false;
  if (!planes.children.every(plane => plane.name === 'Plane' && metadataFields(plane, elasticityPlaneFields) &&
    measured(nativeValue(plane, 'Pos')) && measured(nativeValue(plane, 'Weight')) && plane.children.every(field =>
      !field.children.length && (field.name !== 'Axis' || isByte(field.value))))) return false;
  return elasticity.children.every(field => {
    if (field.name === 'Planes') return true;
    if (field.name === 'AreaMin' || field.name === 'AreaMax' || field.name === 'AreaStep') return validMetadataVector(field);
    return !field.children.length && (field.name === 'Inverted' ? isByte(field.value) :
      typeof field.value === 'string' && field.value.length <= 16_384);
  });
}

function validStructuralParameters(params: NativeNode, type: Exclude<PreviewObjectType, 4002>): boolean {
  if (params.value !== undefined || new Set(params.children.map(item => item.name)).size !== params.children.length) return false;
  return params.children.every(item => {
    if (item.name === 'MaterialAttendance') return validMaterialAttendance(item);
    if (item.name === 'Elastic' && (type === 1005 || type === 4001)) return validPreviewElasticity(item);
    if (type === 1005 && !item.children.length) {
      if (item.name === 'CloudUID') return typeof item.value === 'string' && item.value.length <= 2048;
      if (item.name === 'AllowFurnIntersection') return typeof item.value === 'boolean';
    }
    return emptyPreviewParameters[type].includes(item.name) && item.value === undefined && !item.children.length;
  });
}

function positiveReferenceId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 0x7fffffff;
}

function nativeName(value: unknown): boolean {
  return typeof value === 'string' && Boolean(value.trim());
}

function validLineColor(color: unknown): boolean {
  return typeof color === 'number' && Number.isInteger(color) && color >= 0 && color <= 0xffffff;
}

function validateReferenceObject(node: NativeNode, type: ReferenceContourType | 6000, parentType: unknown): void {
  const invalid = () => badNative('неподдерживаемая структура вспомогательного объекта ' + type + '.');
  const params = nativeChild(node, 'Params'), trans = nativeChild(node, 'Trans');
  if (node.name !== 'Obj' || !positiveReferenceId(nativeValue(node, 'ID')) || !nativeName(nativeValue(node, 'Name')) ||
      !exactFields(trans, transformFields) || !trans.children.every(field => measured(field.value))) return invalid();
  if (type === 6000) {
    if (parentType !== undefined || !exactFields(node, params ? anchorFieldsWithParams : anchorFields, previewContainers) ||
      !validLineColor(nativeValue(node, 'Color')) || params?.children.length) return invalid();
    nativeFrame(node);
    return;
  }
  const expectedParams = type === 2002 ? ['MaterialAttendance', 'ObjectNotes'] : ['MaterialAttendance'];
  if (parentType !== (type === 2002 ? 4001 : 1005) ||
      !exactFields(node, referenceContourFields[type], previewContainers) || !Buffer.isBuffer(nativeValue(node, 'Contour')) ||
      (type === 2002 ? !nativeName(nativeValue(node, 'Mat')) : !validLineColor(nativeValue(node, 'Color'))) ||
      !params || params.children.length !== expectedParams.length || !expectedParams.every(name => nativeChild(params, name)) ||
      !validPreviewParameters(params, true)) return invalid();
}

function readCatalogFastenerId(list: NativeNode | undefined): number {
  const invalid = () => badNative('неподтверждённая структура каталога фурнитуры FurnList профиля 25.17.');
  if (!list || list.value !== undefined || list.children.length !== 1) return invalid();
  const [entry] = list.children;
  if (entry.children.some(field => field.name === 'TriData' || field.name === 'Edges'))
    return badNative('неподдерживаемая геометрия фурнитуры в FurnList профиля 25.17.');
  if (!exactFields(entry, fastenerCatalogFields, fastenerCatalogContainers)) return invalid();
  const id = nativeValue(entry, 'FastID'), offset = nativeValue(entry, 'ParamOffset');
  if (!positiveReferenceId(id) || entry.name !== 'F' + id || !nativeName(nativeValue(entry, 'Name')) ||
      nativeValue(entry, 'DatumMode') !== 1 || nativeValue(entry, 'ParamType') !== 6 ||
      !measured(offset) || offset <= 0 || nativeValue(entry, 'Color') !== 0 ||
      nativeValue(entry, 'RotHoleIndex') !== -1 || nativeValue(entry, 'RotEdgeIndex') !== -1) return invalid();
  for (const axis of axes) {
    const min = nativeValue(entry, 'Min' + axis), max = nativeValue(entry, 'Max' + axis);
    if (!measured(min) || !measured(max) || min >= max) return invalid();
  }
  const holes = nativeChild(entry, 'Holes')!;
  const [hole] = holes.children;
  if (holes.children.length !== 1 || !exactFields(hole, catalogHoleFields) || hole.name !== 'Hole') return invalid();
  const direction = axes.map(axis => nativeValue(hole, 'Dir' + axis));
  const radius = nativeValue(hole, 'Radius'), depth = nativeValue(hole, 'Depth');
  if (!axes.every(axis => measured(nativeValue(hole, axis))) ||
      !direction.every(measured) || Math.abs(Math.hypot(...direction) - 1) > 1e-6 ||
      !measured(radius) || radius <= 0 || !measured(depth) || depth <= 0 || nativeValue(hole, 'DrillMode') !== 2)
    return invalid();
  // Каталожное сверление характеризует ссылку и не подтверждает обработку какой-либо панели.
  return id;
}

function readFastenerReference(node: NativeNode, root: boolean): number {
  const invalid = () => badNative('неподдерживаемая структура объекта 3001 профиля 25.17.');
  if (!root || node.name !== 'Obj' || !exactFields(node, fastenerReferenceFields, fastenerReferenceContainers)) return invalid();
  const fastId = nativeValue(node, 'FastID');
  const trans = nativeChild(node, 'Trans');
  if (!nativeName(nativeValue(node, 'Name')) || !positiveReferenceId(nativeValue(node, 'ID')) ||
      !positiveReferenceId(fastId) || nativeValue(node, 'Color') !== 0 ||
      nativeValue(node, 'BazisFlags') !== 2 || nativeValue(node, 'SalonType') !== 0 ||
      nativeChild(node, 'Params')!.children.length || !exactFields(trans, transformFields) ||
      !trans.children.every(field => measured(field.value))) return invalid();
  nativeFrame(node);
  return fastId;
}

function isPreviewObjectType(type: unknown): type is PreviewObjectType {
  return typeof type === 'number' && Object.hasOwn(previewObjectFields, type);
}

function validEmptyRootGroup(node: NativeNode, params: NativeNode | undefined): boolean {
  // Общая проверка Params уже проверила структуру Elastic и конечность координат.
  const elastic = nativeChild(params, 'Elastic'), planes = nativeChild(elastic, 'Planes');
  const trans = nativeChild(node, 'Trans');
  return exactFields(node, emptyRootGroupFields, previewContainers) && positiveReferenceId(nativeValue(node, 'ID')) &&
    nativeName(nativeValue(node, 'Name')) && nativeValue(node, 'Vis') === true && nativeValue(node, 'BazisFlags') === 1 &&
    nativeValue(node, 'JointLength') === 0 && exactFields(trans, transformFields) && trans.children.every(field => measured(field.value)) &&
    params?.children.length === 3 && !!nativeChild(params, 'ObjectNotes') && !!nativeChild(params, 'MaterialAttendance') &&
    elastic?.children.length === 2 && !!nativeChild(elastic, 'AreaMin') && planes?.children.length === 3 &&
    planes.children.every((plane, index) => nativeValue(plane, 'Axis') === (index === 0 ? undefined : index) &&
      nativeValue(plane, 'Weight') === 1);
}

function validPreviewGroup(node: NativeNode, type: PreviewGroupType, parentType: unknown, names: ReadonlySet<string>): boolean {
  if (!groupParents[type].includes(parentType)) return false;
  if (type !== 1005 && (!names.has('ID') || !names.has('Params') || !names.has(type === 10001 ? 'Trans' : 'Name'))) return false;
  const children = nativeChild(node, 'Objs')?.children;
  if (!children?.length) return false;
  const allowedChildren = groupChildTypes[type];
  if (allowedChildren) {
    for (const child of children) {
      const childType = nativeValue(child, 'Type');
      if (!isPreviewObjectType(childType) && !deferredObjectTypes.includes(childType)) return badObjectType(childType);
      if (!allowedChildren.includes(childType)) return false;
    }
  }
  const animation = nativeChild(node, 'Anim');
  if (animation && !validPreviewAnimation(animation)) return false;
  if (names.has('BazisFlags') && !isByte(nativeValue(node, 'BazisFlags'))) return false;
  if (type !== 1005) return true;
  if (names.has('JointLength') && !measured(nativeValue(node, 'JointLength'))) return false;
  if (names.has('Symmetrize') && nativeValue(node, 'Symmetrize') !== false) return false;
  if (names.has('Vis') && nativeValue(node, 'Vis') !== true) return false;
  return ['DatumMode', 'SalonType'].every(name => !names.has(name) || isByte(nativeValue(node, name))) &&
    ['FurnType', 'JointData'].every(name => {
      const value = nativeValue(node, name);
      return !names.has(name) || (typeof value === 'string' && value.length <= 2048);
    });
}

function previewObjectType(node: NativeNode, type: unknown, parentType: unknown, profile: B3dImportProfile): 4001 | 4002 | undefined {
  if (!isPreviewObjectType(type)) return badObjectType(type);
  const invalid = () => badNative(`неподдерживаемая структура объекта ${type} профиля ${profile}.`);
  const names = new Set(node.children.map(field => field.name));
  if (node.name !== 'Obj' || node.value !== undefined || names.size !== node.children.length ||
      node.children.some(field => !previewObjectFields[type].has(field.name) ||
        (previewContainers.has(field.name) ? field.value !== undefined : field.children.length > 0))) return invalid();
  const trans = nativeChild(node, 'Trans');
  if (trans && (new Set(trans.children.map(field => field.name)).size !== trans.children.length ||
      trans.children.some(field => !transformFields.has(field.name) || field.children.length ||
        typeof field.value !== 'number' || !Number.isFinite(field.value)))) return invalid();
  const params = nativeChild(node, 'Params');
  if (params && !(type === 4002 ? validPreviewParameters(params, true) : validStructuralParameters(params, type))) return invalid();
  for (const name of ['Name', 'ArtPos', 'Des', 'Mat']) {
    if (names.has(name) && typeof nativeValue(node, name) !== 'string') return invalid();
  }
  const id = nativeValue(node, 'ID');
  if (names.has('ID') && (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0)) return invalid();

  if (type === 1001) {
    const root = parentType === undefined;
    const color = nativeValue(node, 'Color');
    const signedColor = profile === '23.15' && parentType === 1005 && color === -16_777_216;
    if ((!root && parentType !== 1005) || (names.has('Vis') && typeof nativeValue(node, 'Vis') !== 'boolean') ||
        (names.has('DatumMode') && !isByte(nativeValue(node, 'DatumMode'))) ||
        (names.has('Color') && !signedColor && !validLineColor(color))) {
      return invalid();
    }
    for (const name of ['Width', 'Height', 'Depth', 'GridSize', 'LDistance']) {
      const optional = name === 'GridSize' || name === 'LDistance';
      if (optional && !names.has(name)) continue;
      const size = nativeValue(node, name);
      if (!measured(size) || size < 0 || (root && !optional && size === 0)) {
        return invalid();
      }
    }
    nativeFrame(node);
    return undefined;
  }
  if (type === 1005 && profile === '23.15' && parentType === undefined && nativeChild(node, 'Objs')?.children.length === 0)
    return validEmptyRootGroup(node, params) ? 4001 : invalid();
  if (type !== 4002) return validPreviewGroup(node, type, parentType, names) ? 4001 : invalid();
  const textureDirection = nativeValue(node, 'TexDir');
  if (names.has('TexDir') && (typeof textureDirection !== 'number' || !Number.isSafeInteger(textureDirection) || textureDirection < 0)) {
    return invalid();
  }
  const stockWidth = nativeValue(node, 'MtWidth');
  if ((names.has('TexAngle') && !measured(nativeValue(node, 'TexAngle'))) ||
      (names.has('MtWidth') && (!measured(stockWidth) || stockWidth < 0)) ||
      (names.has('Vis') && nativeValue(node, 'Vis') !== true)) return invalid();
  if (['Bent', 'BentContour', 'BentDirection', 'InterlayerThickness'].some(field => names.has(field))) {
    const direction = nativeValue(node, 'BentDirection');
    if (nativeValue(node, 'Bent') !== false || !Buffer.isBuffer(nativeValue(node, 'BentContour')) ||
        nativeValue(node, 'InterlayerThickness') !== 0 || (direction !== undefined && direction !== 1)) return invalid();
  }
  return 4002;
}

type DimensionGeometry = Omit<AuthoredDimension, 'id'>;

export function readAuthoredB3dDimension(node: NativeNode, frame: Frame): DimensionGeometry | undefined {
  const invalid = () => badNative('некорректная запись авторского размера 9000.');
  const names = new Set(node.children.map(field => field.name));
  if (node.name !== 'Obj' || node.value !== undefined || nativeValue(node, 'Type') !== 9000 || names.size !== node.children.length ||
      node.children.some(field => !dimensionFields.has(field.name) ||
        (previewContainers.has(field.name) ? field.value !== undefined : field.children.length > 0))) return invalid();
  const trans = nativeChild(node, 'Trans');
  if (!exactFields(trans, transformFields) || !trans.children.every(field => measured(field.value))) return invalid();
  const params = nativeChild(node, 'Params');
  if (params && !validPreviewParameters(params, false)) return invalid();
  const name = nativeValue(node, 'Name');
  const color = nativeValue(node, 'Color');
  const visible = nativeValue(node, 'Vis');
  const size = nativeValue(node, 'Size');
  const offset = nativeValue(node, 'Length');
  const value = nativeValue(node, 'Value');
  const textSize = nativeValue(node, 'TextSize');
  if (!positiveReferenceId(nativeValue(node, 'ID')) || (names.has('Name') && typeof name !== 'string') ||
      (names.has('Color') && (typeof color !== 'number' || !Number.isInteger(color) || color < 0 || color > 0xffffff)) ||
      (names.has('Vis') && typeof visible !== 'boolean') || !measured(size) || size <= 0 ||
      !measured(offset) || !measured(value) || !measured(nativeValue(node, 'TextOffset')) || !measured(nativeValue(node, 'SignOffset')) ||
      (names.has('TextSize') && (!measured(textSize) || (textSize !== -1 && textSize <= 0)))) return invalid();

  // TSize3D задаёт длину по X, вынос по Y, а значение надписи хранится отдельно.
  const start = frame.origin;
  const end = framePoint(frame, [size, 0, 0]);
  const lineStart = framePoint(frame, [0, offset, 0]);
  const lineEnd = framePoint(frame, [size, offset, 0]);
  if (![start, end, lineStart, lineEnd].every(point => point.every(measured))) return invalid();
  if (visible === false) return;
  return { source: 'b3d', kind: 'linear', start, end, lineStart, lineEnd, valueMm: value };
}

function validateMeshObject(node: NativeNode, parentType: unknown) {
  const invalid = () => badNative('неподдерживаемая структура сетки объекта 10000.');
  const names = new Set(node.children.map(field => field.name));
  if ((parentType !== 1005 && parentType !== 4001 && parentType !== 10001) || node.name !== 'Obj' || node.value !== undefined ||
      names.size !== node.children.length || node.children.some(field => !meshFields.has(field.name) ||
        (previewContainers.has(field.name) ? field.value !== undefined : field.children.length > 0))) return invalid();
  if (!positiveReferenceId(nativeValue(node, 'ID')) || !nativeName(nativeValue(node, 'Mat')) ||
      (names.has('Name') && typeof nativeValue(node, 'Name') !== 'string')) return invalid();
  const frame = nativeChild(node, 'Trans');
  if (!exactFields(frame, transformFields) || !frame.children.every(field => measured(field.value))) return invalid();
  const params = nativeChild(node, 'Params');
  if (!params || !params.children.some(field => field.name === 'MaterialAttendance') ||
      new Set(params.children.map(field => field.name)).size !== params.children.length ||
      params.children.some(field => !meshParameters.has(field.name) || (field.name === 'MaterialAttendance'
        ? !validMaterialAttendance(field) : field.value !== undefined || field.children.length > 0))) return invalid();
}

function validateModernBody(node: NativeNode, type: 2001 | 2004) {
  const invalid = () => badNative(`неподдерживаемая структура тела ${type}.`);
  const names = new Set(node.children.map(field => field.name));
  const allowed = type === 2004 ? extrusionFields : sweepFields;
  if (node.name !== 'Obj' || node.value !== undefined || names.size !== node.children.length ||
      node.children.some(field => !allowed.has(field.name) ||
        ((previewContainers.has(field.name) || field.name === 'ClipPlanes') ? field.value !== undefined : field.children.length > 0))) return invalid();
  const trans = nativeChild(node, 'Trans'), params = nativeChild(node, 'Params');
  if (!positiveReferenceId(nativeValue(node, 'ID')) || !nativeName(nativeValue(node, 'Mat')) || !nativeName(nativeValue(node, 'Name')) ||
      !exactFields(trans, transformFields) || !trans.children.every(field => measured(field.value)) ||
      !params || !validPreviewParameters(params, true) || !Buffer.isBuffer(nativeValue(node, 'Contour'))) return invalid();
  if (type === 2001) {
    if (!Buffer.isBuffer(nativeValue(node, 'Trajectory'))) return invalid();
  } else {
    const stockWidth = nativeValue(node, 'MtWidth'), color = nativeValue(node, 'Color');
    if (!measured(nativeValue(node, 'Thickness')) || !nativeChild(node, 'ClipPlanes') ||
      (names.has('MtWidth') && (!measured(stockWidth) || stockWidth < 0)) ||
      (names.has('Color') && (typeof color !== 'number' || !Number.isInteger(color) || color < 0 || color > 0xffffff)) ||
      ['ArtPos', 'Des'].some(field => names.has(field) && typeof nativeValue(node, field) !== 'string')) return invalid();
  }
}

function collectObjects(model: NativeNode, profile: B3dImportProfile, tags: ApprovalImportTags, furnitureList?: NativeNode) {
  const objects: NativeObject[] = [], idCounts = new Map<number, number>();
  const dimensions: (Pick<NativeObject, 'id' | 'path'> & { geometry: DimensionGeometry })[] = [];
  const rootFrame: Frame = { origin: [0, 0, 0], rotation: identity };
  const modern = profile !== '10.13';
  const approval = modern ? undefined : readApprovalAnimations(model, tags, 'preview');
  if (!modern && tags.animations && !approval && nativeProperties(model.children[0]).get('PERO_MODULE_ID') === 'sketch')
    badNative('движение эскиза требует проверенной группы 1005.');
  if (approval && (tags.models !== 1 || tags.animations !== approval.animations.size))
    badNative('лишняя модель или движение вне группы эскиза.');
  const runners = new RunnerBranches(furnitureList);
  const linearAnimations = modern || approval ? 0 : readLinearAnimations(model, tags, runners);
  const objectLimit = modern ? 5000 : 3000;
  let visited = 0, unresolvedB3dFasteners = 0;
  let catalogId: number | undefined;
  let catalog: ReturnType<typeof createFastenerCatalog> | undefined;
  function collect(nodes: NativeNode[], frame: Frame, parent?: NativeObject) {
    for (const [index, node] of nodes.entries()) {
      if (visited++ === objectLimit) badNative('в модели слишком много объектов.');
      const sourceType = nativeValue(node, 'Type');
      if (runners.joints.has(node)) { unresolvedB3dFasteners++; continue; }
      const hardware = runners.leaves.has(node) || runners.mounts.leaves.has(node);
      let catalogEntry = runners.mounts.meshes.get(node);
      // Оси и контуры профиля уже сверены, в 3D выводятся его физические детали.
      if (hardware && sourceType !== 10000 && !catalogEntry) continue;
      if (profile === '25.17' && sourceType === 3001) {
        if (parent) badNative('каталогизированная фурнитура объекта 3001 внутри группы профиля 25.17 пока не поддерживается.');
        const fastId = readFastenerReference(node, parent === undefined);
        catalogId ??= readCatalogFastenerId(furnitureList);
        if (fastId !== catalogId) badNative('FastID объекта 3001 отсутствует в подтверждённом каталоге FurnList.');
        unresolvedB3dFasteners++;
        continue;
      }
      const parentType = nativeValue(parent?.node, 'Type');
      const placementOnly = profile === '23.15' && sourceType === 6000;
      const referenceContour = profile === '23.15' && (sourceType === 2002 || sourceType === 8100);
      if (placementOnly || referenceContour) validateReferenceObject(node, sourceType, parentType);
      if (placementOnly) continue;
      const catalogReference = sourceType === 3001 && (profile === '23.15' || (profile === '10.13' && !parent));
      if (catalogReference) {
        const fastId = readFastenerCatalogReference(node, parentType);
        catalog ??= createFastenerCatalog(furnitureList);
        catalogEntry = catalog(fastId);
        if (!catalogEntry.hasMesh) { unresolvedB3dFasteners++; continue; }
      }
      const body = modern && (sourceType === 2001 || sourceType === 2004);
      if (body) validateModernBody(node, sourceType);
      // Нормализуем лишь тип контейнера просмотра. Декодер движения читает исходный Type.
      const legacyType = (approval || linearAnimations) && sourceType === 1005 ? 4001 : sourceType;
      const type = modern && !catalogReference && !body && !referenceContour && sourceType !== 9000 && sourceType !== 10000
        ? previewObjectType(node, sourceType, parentType, profile) : legacyType;
      if (type === undefined && modern) continue;
      if (!(type === 3001 || type === 4001 || type === 4002 || type === 2001 || type === 2004 ||
        type === 9000 || type === 10000 || (referenceContour && (type === 2002 || type === 8100)))) return badObjectType(type);
      if (type === 3001 && !catalogEntry) return badObjectType(type);
      if (!modern && !hardware && (type === 9000 || type === 10000)) return badObjectType(type);
      if (type === 10000 && !hardware) validateMeshObject(node, parentType);
      const idValue = nativeValue(node, 'ID');
      const id = typeof idValue === 'number' && Number.isSafeInteger(idValue) && idValue > 0 ? idValue : undefined;
      if (id !== undefined) idCounts.set(id, (idCounts.get(id) ?? 0) + 1);
      const local = nativeFrame(node);
      const world: Frame = {
        origin: framePoint(frame, local.origin),
        rotation: unitQuaternion(multiplyRotation(frame.rotation, local.rotation), 'Поворот объекта B3D'),
      };
      if (world.origin.some(value => Math.abs(value) > 1_000_000))
        badNative('некорректное положение объекта.');
      const path = parent ? parent.path + '.' + index : String(index);
      if (type === 9000) {
        const geometry = readAuthoredB3dDimension(node, world);
        if (geometry) dimensions.push({ id, path, geometry });
        continue;
      }
      const object: NativeObject = { id, path, node, type, frame: world, properties: nativeProperties(node), parent, catalogEntry };
      objects.push(object);
      const children = nativeChild(node, 'Objs')?.children;
      if (!children?.length) continue;
      if (type !== 4001) badNative('деталь содержит неподдерживаемые вложенные объекты.');
      collect(children, world, object);
    }
  }
  collect(model.children, rootFrame);
  const objectId = ({ id, path }: Pick<NativeObject, 'id' | 'path'>) =>
    id !== undefined && idCounts.get(id) === 1 ? 'b3d-' + id : 'b3d-path-' + path;
  const authoredDimensions: AuthoredDimension[] = dimensions.map(dimension => ({ id: objectId(dimension), ...dimension.geometry }));
  return { objects, objectId, authoredDimensions, unresolvedB3dFasteners, approval, linearAnimations, runners };
}

/** Собирает сцену просмотра из нативных деталей подтверждённых профилей B3D. */
export function importB3d(bytes: Buffer, name: string): Scene {
  return importB3dWithNativeMeshes(bytes, name).scene;
}

export function importB3dWithNativeMeshes(bytes: Buffer, name: string): { scene: Scene; nativeMeshes: B3dViewMesh[] } {
  if (bytes.length > 250 * 1024 * 1024) badNative('файл превышает допустимый размер 250 МиБ.');
  const tags = new ApprovalImportTags();
  return assembleB3dImport(readNativePreviewModel(bytes, tags), name, tags);
}

export async function importB3dFileWithNativeMeshes(path: string, scratchFile: string, name: string) {
  const tags = new ApprovalImportTags();
  return assembleB3dImport(await readNativePreviewFile(path, scratchFile, tags), name, tags);
}

function assembleB3dImport({ model, profile, furnitureList, camera }: ReturnType<typeof readNativePreviewModel>, name: string,
  tags: ApprovalImportTags):
  { scene: Scene; nativeMeshes: B3dViewMesh[] } {
  const { objects, objectId, authoredDimensions, unresolvedB3dFasteners, approval, linearAnimations, runners } =
    collectObjects(model, profile, tags, furnitureList);
  const title = label(name, 'Импортированная модель');
  const materials = new Map<string, Material>();
  const checkedTextures = new Map<string, boolean>();
  let textureBytesRemaining = 16 * 1024 * 1024;
  const panels: ScenePanel[] = [], solids: Solid[] = [], groups: Group[] = [];
  const previewParts: PreviewPart[] = [], nativeMeshes: B3dViewMesh[] = [];
  const catalogMeshes = new Map<number, {
    geometry: ReturnType<typeof readB3dCatalogMeshGeometry>;
    variants: Map<string, B3dViewMesh['primitives']>;
    triangles: number;
    fallbackId?: string;
  }>();
  const importWarnings: NonNullable<Scene['importWarnings']> = [];
  const budget: GeometryBudget & B3dMeshBudget = { segments: 80_000, triangles: profile === '23.15' ? 1_000_000 : 800_000,
    holeChecks: 2_000_000, contourChecks: 4_000_000, edgeSegments: 120_000, bytes: 88 * 1024 * 1024 };
  let nativeFacesRemaining = 1_200_000;
  let unresolvedB3dBendThickness = 0;
  let unresolvedB3dSectionFill = 0;
  let unresolvedB3dSweepBodies = 0;
  const bounds: Scene['bounds'] = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
  const referenceBounds: Scene['bounds'] = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
  function extendBounds(min: Vec3, max: Vec3, target = bounds) {
    for (let i = 0; i < 3; i++) {
      target.min[i] = Math.min(target.min[i], min[i]);
      target.max[i] = Math.max(target.max[i], max[i]);
    }
  }
  function hasTexture(image: string) {
    if (image === 'none') return true;
    const cached = checkedTextures.get(image);
    if (cached !== undefined) return cached;
    if (checkedTextures.size >= 64) return false;
    const bytes = getTextureAsset(image)?.bytes.length;
    const available = bytes !== undefined && bytes <= textureBytesRemaining;
    if (available) textureBytesRemaining -= bytes;
    checkedTextures.set(image, available);
    return available;
  }
  function materialFor(node: NativeNode, fallback: Material['kind'], thickness: number, properties = nativeProperties(node),
    name = label(nativeValue(node, 'Mat'), 'Материал не задан'), doubleSided = false) {
    const baseMaterialId = readMaterialId(properties.get('PERO_MATERIAL_BASE_ID'));
    const exportedId = readMaterialId(properties.get('PERO_MATERIAL_ID'));
    const baseName=properties.get('PERO_MATERIAL_BASE_NAME');
    // Снимаем только проверенный служебный суффикс собственной выгрузки.
    if(baseMaterialId&&exportedId&&baseName&&nativeValue(node,'Mat')===baseName+' ['+exportedId+']')
      name=label(baseName,name);
    const known = Object.hasOwn(knownMaterials, name) ? knownMaterials[name] : undefined;
    const kind = fallback === 'edge' ? fallback : known?.kind ?? fallback;
    const sourceMaterialId = readMaterialId(properties.get('PERO_MATERIAL_ORIGIN_ID')) ?? exportedId;
    const nativeColor = properties.get('PERO_MATERIAL_COLOR');
    const sourceColor = nativeColor && /^#[a-f0-9]{6}$/iu.test(nativeColor) ? nativeColor.toLowerCase() : undefined;
    const color = sourceColor ?? known?.color;
    const sourceTexture = materialTexture(properties);
    const texture = sourceTexture && hasTexture(sourceTexture.image) ? sourceTexture : undefined;
    const appearanceEstimate = !sourceColor || properties.get('PERO_MATERIAL_APPEARANCE_ESTIMATED')==='true' ||
      Boolean(properties.get('PERO_TEXTURE_IMAGE') && !texture);
    const key = JSON.stringify([name, kind, color, thickness, texture, appearanceEstimate, sourceMaterialId, baseMaterialId, doubleSided]);
    const cached = materials.get(key);
    if (cached) return cached;
    const material: Material = {
      id: 'b3d-material-' + (materials.size + 1), name, kind, color: color ?? '#b9b6b1', thickness,
      appearanceEstimate, texture, sourceMaterialId, baseMaterialId,
      ...(doubleSided && { doubleSided: true }),
      unit: kind === 'edge' ? 'м' : kind === 'component' ? 'шт' : 'м²',
    };
    materials.set(key, material);
    return material;
  }
  function appendMesh(part: PreviewPart, mesh: B3dViewMesh, target = bounds) {
    previewParts.push(part);
    nativeMeshes.push(mesh);
    extendBounds(part.min, part.max, target);
  }
  function referenceMaterial(auxiliary: boolean) {
    const key = auxiliary ? 'reference-curves' : 'section-contours';
    const saved = materials.get(key);
    if (saved) return saved;
    const material: Material = { id: 'b3d-material-' + (materials.size + 1), kind: 'component', unit: 'шт', thickness: 0,
      name: auxiliary ? 'Вспомогательные линии' : 'Контуры сечений', color: auxiliary ? '#36584f' : '#855521' };
    materials.set(key, material);
    return material;
  }
  function useNativeFaces(count: number) {
    nativeFacesRemaining -= count;
    if (nativeFacesRemaining < 0) badNative('в модели слишком много треугольников нативных сеток.');
  }
  function mountedMaterial(node: NativeNode) {
    const finish = runners.mounts.appearances.get(node);
    if (!finish) return;
    const { name, color, quality } = finish;
    const key = JSON.stringify(['mount', name, color, quality]);
    const cached = materials.get(key);
    if (cached) return cached.id;
    const id = 'b3d-material-' + (materials.size + 1);
    materials.set(key, { id, name, color, kind: 'component', thickness: 0, unit: 'шт',
      appearanceEstimate: quality === 'estimated' });
    return id;
  }
  function catalogMesh(entry: B3dCatalogEntry, instance: NativeNode) {
    let saved = catalogMeshes.get(entry.fastId);
    if (!saved) {
      const mounted = runners.mounts.fasteners.has(entry.fastId);
      const geometry = mounted && !nativeChild(entry.node, 'Holes')?.children.length
        ? readCatalogBody(entry, budget, profile)
        : readB3dCatalogMeshGeometry(mounted ? mountedCatalogMesh(entry.node) : entry.node, budget, profile);
      saved = { geometry, variants: new Map(),
        triangles: geometry.primitives.reduce((sum, primitive) => sum + primitive.positions.length / 9, 0) };
      catalogMeshes.set(entry.fastId, saved);
    }
    const materialId = mountedMaterial(instance) ??
      (saved.fallbackId ??= materialFor(entry.node, 'component', 0, undefined, label(entry.name, 'Каталожный крепёж')).id);
    // GLB объединяет повторные вхождения по массиву примитивов. Для каждой
    // отделки свой массив, а сами вершины, нормали, UV и рёбра общие.
    let primitives = saved.variants.get(materialId);
    if (!primitives) {
      primitives = saved.geometry.primitives.map(primitive => ({ ...primitive, materialId }));
      saved.variants.set(materialId, primitives);
    }
    return { primitives, edges: saved.geometry.edges, materialId, triangles: saved.triangles };
  }
  for (const object of objects) {
    const { node, type, frame, properties, parent } = object;
    const id = objectId(object);
    const name = label(nativeValue(node, 'Name'), type === 4001 ? 'Группа' : 'Деталь');
    const groupId = parent && objectId(parent);
    if (type === 4001) {
      // Переносим только идентификаторы и роли, необходимые для повторной проверки хода.
      const tags:Record<string,string>={};
      const module=readMaterialId(properties.get('PERO_MODULE_ID'));
      const group=readMaterialId(properties.get('PERO_ORIGIN_GROUP_ID'))??readMaterialId(properties.get('PERO_GROUP_ID'));
      if(module)tags.PERO_MODULE_ID=module;
      if(group)tags.PERO_ORIGIN_GROUP_ID=group;
      if(group&&properties.get('BAZIS_AUTO_ROLE')==='drawer')tags.BAZIS_AUTO_ROLE='drawer';
      if(group&&properties.get('BAZIS_AUTO_REPRESENTATION')==='parametric_proxy')tags.BAZIS_AUTO_REPRESENTATION='parametric_proxy';
      groups.push({ id, name, moduleId, parentId: groupId,...(Object.keys(tags).length&&{properties:tags}) });
      continue;
    }
    const auxiliary = type === 2002 || type === 8100;
    const extrusion = type === 2004 && profile !== '10.13' ? readB3dComplexExtrusion(node, frame, budget, profile) : undefined;
    const lines = auxiliary ? readB3dReferenceCurves(node, frame, budget)
      : extrusion?.kind === 'lines' ? extrusion : undefined;
    if (lines) {
      const { edges, boundsMm } = lines;
      const { id: materialId } = referenceMaterial(auxiliary);
      appendMesh({ id, name, moduleId, groupId, materialId, role: 'component', source: 'b3d', primitive: 'lines',
        appearanceEditable: false, ...boundsMm }, { id, frame, primitives: [], edges, lineMaterialId: materialId },
      auxiliary ? referenceBounds : bounds);
      if (type === 2004) unresolvedB3dSectionFill++;
      continue;
    }
    const bendSurface = profile !== '10.13' && type === 4002 && Boolean(nativeChild(node, 'BentContour'));
    if (type === 10000 || bendSurface) {
      const { primitives, edges, boundsMm } = bendSurface ? readB3dBendSurface(node, frame, budget) : readB3dMeshGeometry(node, frame, budget);
      useNativeFaces(primitives.reduce((sum, primitive) => sum + primitive.positions.length / 9, 0));
      const materialId = mountedMaterial(node) ?? materialFor(node, 'component', 0, properties, undefined, bendSurface).id;
      appendMesh({ id, name, moduleId, groupId, materialId, role: 'component', source: 'b3d', appearanceEditable: false, ...boundsMm },
        { id, frame, primitives: primitives.map(primitive => ({ ...primitive, materialId })), edges });
      if (bendSurface) unresolvedB3dBendThickness++;
      continue;
    }
    if (type === 3001) {
      const entry = object.catalogEntry;
      if (!entry) badNative('ссылка FastID не связана с записью FurnList.');
      const { primitives, edges, materialId, triangles } = catalogMesh(entry, node);
      useNativeFaces(triangles);
      const min: Vec3 = [Infinity, Infinity, Infinity], max: Vec3 = [-Infinity, -Infinity, -Infinity];
      for (const { positions } of primitives) {
        for (let i = 0; i < positions.length; i += 3) {
          const point = framePoint(frame, [positions[i] * 1000, positions[i + 1] * 1000, positions[i + 2] * 1000]);
          for (let axis = 0; axis < 3; axis++) {
            min[axis] = Math.min(min[axis], point[axis]);
            max[axis] = Math.max(max[axis], point[axis]);
          }
        }
      }
      appendMesh({ id, name, moduleId, groupId, materialId, role: 'fastener', source: 'b3d', appearanceEditable: false, min, max },
        { id, frame, primitives, edges });
      continue;
    }
    if (profile !== '10.13' && type === 2001 && isUnconfirmedArcSweep(node, budget)) {
      unresolvedB3dSweepBodies++;
      continue;
    }
    let part: ScenePanel | Solid;
    if (type === 4002) {
      const bandColors=readEdgeColors(node,properties);
      const { shape, unsupportedCuts, unsupportedEdges } = readPanelGeometry(node, frame, budget,
        (edge, thickness) => {
          const color=bandColors?.get(Number(nativeValue(edge,'Elem')));
          const finish=color?new Map([['PERO_MATERIAL_COLOR',color]]):undefined;
          return materialFor(edge,'edge',thickness,finish).id;
        }, profile);
      if (unsupportedCuts) importWarnings.push({ partId: id, code: 'UNSUPPORTED_B3D_MACHINING', count: unsupportedCuts });
      if (unsupportedEdges) importWarnings.push({ partId: id, code: 'UNSUPPORTED_B3D_EDGE_TREATMENTS', count: unsupportedEdges });
      const material = materialFor(node, 'board', shape.frame?.thickness ?? shape.bend!.thickness, properties);
      part = { id, name, moduleId, groupId, materialId: material.id, role: material.kind === 'front' ? 'front' : 'loose', ...shape };
      panels.push(part);
    } else {
      const shape = extrusion?.kind === 'solid' ? extrusion.shape : readSolidGeometry(node, type, frame, budget, profile);
      const material = materialFor(node, 'component', 0, properties);
      part = { id, name, moduleId, groupId, materialId: material.id, ...shape };
      solids.push(part);
    }
    const sourcePartNumber = readSourcePartNumber(node);
    if (sourcePartNumber !== undefined) part.sourcePartNumber = sourcePartNumber;
    const sourcePartId=readMaterialId(properties.get('PERO_ORIGIN_PART_ID'))??
      readMaterialId(properties.get('PERO_PANEL_ID')??properties.get('PERO_SOLID_ID'));
    if(sourcePartId)part.sourcePartId=sourcePartId;
    extendBounds(part.min, part.max);
  }
  if (!panels.length && !solids.length && !previewParts.length) badNative('в модели нет деталей для просмотра.');
  const sceneBounds = bounds.min[0] === Infinity ? referenceBounds : bounds;
  if (sceneBounds === bounds) checkImportBounds(bounds);
  const referenceView = readB3dCamera(camera);
  const scene: Scene = { name: title, units: 'mm', bounds: sceneBounds, modules: [{ id: moduleId, name: title }],
    materials: [...materials.values()], groups, panels, solids, ...(importWarnings.length && { importWarnings }),
    ...(referenceView && { referenceView }),
    ...(authoredDimensions.length && { authoredDimensions }),
    ...(previewParts.length && { previewParts }),
    ...(unresolvedB3dBendThickness && { unresolvedB3dBendThickness }),
    ...(unresolvedB3dSectionFill && { unresolvedB3dSectionFill }),
    ...(unresolvedB3dSweepBodies && { unresolvedB3dSweepBodies }),
    ...(unresolvedB3dFasteners && { unresolvedB3dFasteners }) };
  const motionSources = objects.map(object => ({ id: objectId(object), parentId: object.parent && objectId(object.parent),
    approvalDelta: approval && approvalSlide(object.node, approval.animations),
    intermediate: runners.middle.has(object.node) || runners.mounts.intermediate.has(object.node),
    properties: object.properties, node: object.node, frame: object.frame }));
  const nativeMotions = profile === '23.15' || approval || linearAnimations ? readNativeB3dMotions(scene, motionSources) : [];
  if (approval && nativeMotions.length !== approval.animations.size)
    badNative('не все движения эскиза укладываются в ограничения импорта.');
  if (linearAnimations && nativeMotions.length !== linearAnimations)
    badNative('не все линейные движения укладываются в ограничения импорта.');
  const moving = new Set(nativeMotions.flatMap(motion => motion.tracks.flatMap(track => track.partIds)));
  const estimates = inferB3dDrawerMotions(scene, motionSources)
    .filter(motion => !motion.tracks.some(track => track.partIds.some(id => moving.has(id))))
    .slice(0, maxImportedMotions - nativeMotions.length);
  const motions = [...nativeMotions, ...estimates];
  // Ось и угол старого эскиза известны, но точный перенос двери в БАЗИСе неизвестен.
  const estimatedMotionIds = [...(approval?.legacyHinges ? nativeMotions.filter(m => m.tracks[0].type === 'hinge') : []),
    ...estimates].map(m => m.id);
  return { scene: motions.length ? { ...scene, motions,
    ...(estimatedMotionIds.length && { estimatedMotionIds }) } : scene, nativeMeshes };
}
