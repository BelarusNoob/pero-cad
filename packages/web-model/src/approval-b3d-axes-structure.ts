import { coordinate, groupTypes, supported } from './approval-b3d-bounds.js';
import { nativeChild, type NativeNode } from './native-artifact.js';

// Одинаковые имена в разных разделах B3D не взаимозаменяемы. Раскрываем
// только известные контейнеры, у скалярных полей не должно быть потомков.
type Rule = (node: NativeNode) => boolean;
const scalar = (test: (v: NativeNode['value']) => boolean): Rule =>
  node => !node.children.length && test(node.value);
const section = (fields: Record<string, Rule>, required: string[] = []): Rule =>
  node => node.value === undefined && required.every(key => nativeChild(node, key)) &&
    node.children.every(child => Object.hasOwn(fields, child.name) && fields[child.name](child));
const empty = section({});
const bool = scalar(v => typeof v === 'boolean');
const text = scalar(v => typeof v === 'string');
const number = scalar(Number.isFinite);
const measured = scalar(coordinate);
const binary = scalar(v => Buffer.isBuffer(v) && v.length >= 4);
const zero = scalar(v => v === 0);
const vector = section({ x: measured, y: measured, z: measured }, ['x', 'y', 'z']);
const plane = section({ Pos: measured, Weight: measured, Axis: number }, ['Pos', 'Weight']);
const params = {
  MaterialAttendance: section({ List: empty }, ['List']),
  ObjectNotes: empty, CutSections: empty,
  User: section({ Var: section({ Name: text, Value: text }, ['Name', 'Value']) }),
};
const groupParams = section({
  ...params,
  Elastic: section({ AreaMin: vector, AreaMax: vector, AreaStep: vector, Planes: section({ Plane: plane }) }, ['Planes']),
  CreateDrawings: section({ MakeAssembly: bool, MakeSchemeAssembly: bool }),
  Mtr: section({ Scheme: number }),
});

// Объекты, определения отверстий и положения проверяются при сопоставлении
// с соответствующими строками снимка. Здесь проверяем допустимость их места.
const container: Rule = node => node.value === undefined;
const common = {
  ID: number, Type: number, Name: text, ArtPos: text, Des: text, Color: number, Vis: bool,
  Trans: container, Params: section(params),
};
const group = section({
  ...common, Objs: container, Params: groupParams, JointLength: zero, DatumMode: number,
  FurnType: text, Symmetrize: bool, BazisFlags: number,
}, ['Objs']);
const fitting = section({
  ...common, FastID: number, SalonType: number, BazisFlags: number, ForEstimate: bool, Symmetrize: bool, Symmetrized: bool,
  Holes: container,
});
const clips = section({ '': section({ x: measured, y: measured, z: measured, d: measured }, ['x', 'y', 'z', 'd']) });
const body = section({
  ...common, Mat: text, Thickness: measured, MatThick: measured, MtWidth: measured, ClipPlanes: clips, Contour: binary,
}, ['Contour']);
const mesh = section({ ...common, Mat: text, TriData: binary, Edges: binary }, ['TriData']);
const sweep = section({ ...common, Mat: text, Contour: binary, Trajectory: binary }, ['Contour', 'Trajectory']);

const butt = section({
  Elem: number, Mat: text, Clip: bool, Sign: text, Cut: number, Allowance: measured, Overhung: measured, Thick: measured, Width: measured,
});
const cut = section({
  Elem: number, Type: number, Name: text, Front: bool, Sign: text, Thickness: measured, Contour: binary, Trajectory: binary,
  Params: section({ angle: number, depth: measured, name: text, offset2: measured, offset: measured,
    radius: measured, sign: text, typ: number, width: measured }),
});
const panel = section({
  ...common, Mat: text, Thick: measured, Contour: binary, Kind: number, TexDir: number, TexAngle: measured, MtWidth: measured,
  Butts: section({ Butt: butt }), Cuts: section({ Cut: cut }), Plastics: section({ Plastic: section({
    Mat: text, Thick: measured, TexDir: number, TexAngle: measured, Front: bool,
  }) }), Holes: container, Bent: bool,
});

const objects = new Map<number, Rule>([
  [4002, panel], [3001, fitting], [2004, body], [999, body], [10000, mesh], [2001, sweep],
]);
export function validNativeMember(node: NativeNode, type: number, animations?: ReadonlySet<NativeNode>) {
  if (type === 1005 && nativeChild(node, 'Anim')) return supported(node, type, animations);
  if (groupTypes.has(type)) return group(node);
  return objects.get(type)?.(node) ?? supported(node, type);
}

const hole = section({
  X: measured, Y: measured, Z: measured, DirX: measured, DirY: measured, DirZ: measured,
  Depth: measured, Radius: measured, DrillMode: number, Tag: number,
}, ['X', 'Y', 'Z', 'DirX', 'DirY', 'DirZ', 'Depth', 'Radius', 'DrillMode']);
export const validNativeEntry = section({
  FastID: number, Name: text, DatumMode: number, ParamType: number, ParamOffset: number, Color: number,
  MinX: measured, MinY: measured, MinZ: measured, MaxX: measured, MaxY: measured, MaxZ: measured,
  RotEdgeIndex: number, RotHoleIndex: number, RotTriIndex: number, Symmetrize: scalar(v => v === false),
  ParData: section({ Elements: section({ '': text }) }), LAngle: measured, 'LAngle.Min': measured, 'LAngle.Max': measured,
  SalonType: number, TriData: binary, Edges: binary, Holes: section({ Hole: hole }), ForEstimate: bool, Vis: bool,
});
