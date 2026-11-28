import { describe, expect, it } from 'vitest';
import { compileCompoundAssembly } from '../src/compound-geometry.js';
import { lowerPhotoCasework } from '../src/compound-photo-casework.js';
import { compoundCameraMatrix, type CompoundCamera } from '../src/compound-photo-camera.js';
import { calibrateCompoundPhoto } from '../src/compound-photo-optics.js';
import { compoundAnchorAxis, literalCaseworkPhotoAnchors, literalCompoundCaseworkDimensions, literalCompoundDeskDimensions, literalCompoundPanelDimensions,
  literalCompoundSupportDimensions, normalizeCompoundPhotoAssembly, signedCompoundPhotoAnchor,
  type CompoundPhotoNode, type CompoundPhotoPerception, type CompoundPhotoPlane } from '../src/compound-photo-perception.js';
import { readPhotoDimensions } from '../src/photo-dimension-perception.js';
import { literalPanelDimensions, namedReferenceDimensions } from '../src/reference-measurements.js';
import type { Vec2, Vec3 } from '../src/spec.js';

const camera: CompoundCamera = {
  axes: [[.8, 0, .6], [0, -1, 0], [.6, 0, -.8]],
  origin: [280, 1120, 3600], center: [620, 100], focal: 950,
};
const matrix = compoundCameraMatrix(camera);
const project = ([x, y, z]: Vec3): Vec2 => {
  const [u, v, w] = matrix.map(row => row[0] * x + row[1] * y + row[2] * z + row[3]);
  return [u / w, v / w];
};
const quad = (points: [Vec3, Vec3, Vec3, Vec3]) => points.map(project) as CompoundPhotoPlane['quad'];
function worktop(id = 'desktop', name = 'Столешница', x = 0): CompoundPhotoNode {
  const left: Vec3 = [x,700,0], right: Vec3 = [x+1400,700,0];
  return { id, name, kind: 'worktop', finish: { kind: 'wood' }, planes: [
    { face: 'top', quad: quad([left,right,[x+1400,700,-620],[x,700,-620]]) },
    { face: 'front', quad: quad([left,right,[x+1400,680,0],[x,680,0]]) },
  ] };
}

function support(id: string, x: number, z: number): CompoundPhotoNode {
  return { id, name: 'Ножка', kind: 'support', finish: { kind: 'metal' }, planes: [],
    cylinder: { top: project([x,680,z]), bottom: project([x,0,z]), topDiameter: [project([x-22,680,z]),project([x+22,680,z])] } };
}
function casework(id: string, name: string, x = 0): CompoundPhotoNode {
  return { id, name, kind: 'casework', finish: { kind: 'board' },
    planes: [{ face: 'front', quad: quad([[x,2700,0],[x+700,2700,0],[x+700,0,0],[x,0,0]]) }] };
}
function observe(nodes: CompoundPhotoNode[], relations: CompoundPhotoPerception['assembly']['relations'] = []): CompoundPhotoPerception {
  return { kind: 'compound', subject: 'Композиция', sources: [{image:1, role:'appearance'}], assembly: {image:1, nodes, relations} };
}

describe('signed dimensions in compound photo references', () => {
  it('uses the sole original for a missing or mistaken main frame number and a provisional detail role', () => {
    const size = { width: 1280, height: 788 };
    const original = observe([worktop(), support('leg', 120, -80)]);
    const read = (wire: object, sizes = [size]) => readPhotoDimensions({ role: 'assistant', content: JSON.stringify(wire) }, sizes, 'json');
    const expected = read(original);
    for (const image of [undefined, 0, 2]) {
      const wire = { ...original, assembly: { ...original.assembly, image } };
      expect(read(wire)).toEqual(expected);
    }
    const detail = [{ image: 1, role: 'detail' }];
    expect(read({ ...original, sources: detail })).toEqual(expected);
    expect(() => read({ ...original, sources: [{ image: 2, role: 'layout' }] })).toThrow();
    expect(() => read({ ...original, sources: [{ image: 1, role: 'specification' }] })).toThrow();
    expect(() => read({ ...original, sources: [...original.sources, ...detail] })).toThrow();
    expect(() => read({ ...original, sources: detail, detail: { image: 1, bbox: [200, 200, 400, 400] } })).toThrow();
    const nodes = [{ ...original.assembly.nodes[0], regions: [{ image: 2, polygon: original.assembly.nodes[0].planes[0].quad }] },
      original.assembly.nodes[1]];
    expect(() => read({ ...original, assembly: { ...original.assembly, nodes } })).toThrow();
    expect(() => read({ ...original, sources: detail }, [size, size])).toThrow();
    expect(() => read({ ...original, assembly: { ...original.assembly, image: 0 } }, [size, size])).toThrow();
    expect(read({ ...original, assembly: { ...original.assembly, image: 2 }, sources: [{ image: 2, role: 'appearance' }] }, [size, size]))
      .toMatchObject({ assembly: { image: 2 }, sources: [{ image: 1, role: 'other' }, { image: 2, role: 'appearance' }] });
  });

  it('keeps the two supports when their IDs are repeated and the proposed scale edge is hidden', () => {
    const top = worktop('Столешница сверху');
    const a = support('Опора', 120, -80), b = support('Опора', 1260, -450);
    top.planes[0].hidden = [0];
    const brief = 'Столешница 1400 × 620 × 20 мм.';
    const raw = { image:1,nodes:[top,a,b],relations:[
      {kind:'ground',nodeId:a.id,points:[a.cylinder!.bottom,b.cylinder!.bottom]},
      {kind:'contact',lowerId:a.id,upperId:top.id},
    ],anchor:{nodeId:top.id,face:'top',edge:0,lengthMm:1400,quote:brief} };
    const assembly = normalizeCompoundPhotoAssembly(raw,'pixels',[{width:1280,height:788}]);
    const [owner, left, right] = assembly.nodes;
    expect(new Set(assembly.nodes.map(node => node.id)).size).toBe(3);
    expect(assembly.anchor).toBeUndefined();
    expect(assembly.relations).toEqual(expect.arrayContaining([
      {kind:'ground',nodeId:left.id,points:[a.cylinder!.bottom]},
      {kind:'ground',nodeId:right.id,points:[b.cylinder!.bottom]},
      {kind:'contact',lowerId:left.id,upperId:owner.id,axis:'y'},
      {kind:'contact',lowerId:right.id,upperId:owner.id,axis:'y'},
    ]));
    expect(literalCompoundPanelDimensions({kind:'compound',subject:'Стол',sources:[{image:1,role:'appearance'}],assembly},brief))
      .toContainEqual({nodeId:owner.id,axis:'length',valueMm:1400,quote:brief.slice(0,-1)});
  });

  it('keeps facade geometry and shelf ownership when the provider emits malformed or duplicate IDs', () => {
    const field = (left: number, right: number) => [[left,200],[right,200],[right,460],[left,460]];
    const cabinet = { id: 'cabinet', name: 'Корпус', kind: 'casework', finish: 'board',
      planes: [{ face: 'front', quad: field(200,650) }], facades: [
        { id: 'Ниша', kind: 'open', quad: field(200,350) },
        { id: 'facade-1', kind: 'drawer', quad: field(350,500) },
        { id: 'facade-1', kind: 'door', quad: field(500,650) },
      ], shelves: [{faceId:'Ниша',edge:[[204,328],[344,328]]},{edge:[[204,369],[344,369]]}] };
    const observed = normalizeCompoundPhotoAssembly({ image: 1, nodes: [worktop(), cabinet], relations: [] },
      'pixels', [{ width: 1280, height: 788 }]);
    const native = observed.nodes[1], facades = native.facades!;
    expect(facades.map(facade => facade.kind)).toEqual(['open','drawer','door']);
    expect(facades[1].id).toBe('facade-1');
    expect(new Set(facades.map(facade => facade.id)).size).toBe(3);
    expect(native.shelves?.map(shelf => shelf.faceId)).toEqual([facades[0].id,facades[0].id]);
  });

  it('reads plate triplets in the plate convention and honors authored axis orders', () => {
    const expected = { length: 1400, depth: 600, thickness: 34 };
    expect(literalPanelDimensions('Столешница 1400 × 600 × 34 мм')).toEqual(expected);
    expect(literalPanelDimensions('Столешница 600 × 34 × 1400 мм (Г×Т×Д)')).toEqual(expected);
    expect(literalPanelDimensions('Столешница Т34 × Д1400 × Г600 мм')).toEqual(expected);
    expect(literalPanelDimensions('Столешница 1400 мм длиной, 600 мм шириной и 34 мм толщиной')).toEqual(expected);
    expect(literalPanelDimensions('Столешница примерно 1400 × 600 × 34 мм')).toEqual({});
  });

  it('does not mistake a written panel thickness for a perspective depth edge', () => {
    const owner = worktop(), quote = 'Столешница 1400 × 600 × 34 мм';
    const depth = { nodeId: owner.id, face: 'top', edge: 1, lengthMm: 600, quote } as const;
    expect(signedCompoundPhotoAnchor(depth, owner, quote)).toBe(true);
    expect(signedCompoundPhotoAnchor({ ...depth, lengthMm: 34 }, owner, quote)).toBe(false);
  });

  it('attributes two qualified plates separately and leaves a shorthand unassigned when two plates are shown', () => {
    const a = worktop('a', 'Левая столешница'), b = worktop('b', 'Правая столешница', 1600);
    const specification = 'Левая столешница 1400 × 600 × 34 мм, правая столешница 900 × 450 × 25 мм.';
    const rows = literalCompoundPanelDimensions(observe([a,b]), specification);
    expect(rows.map(({nodeId,axis,valueMm}) => [nodeId,axis,valueMm])).toEqual([
      ['a','length',1400], ['a','depth',600], ['a','thickness',34], ['b','length',900], ['b','depth',450], ['b','thickness',25],
    ]);
    const quote = 'Размер столешницы 1800 мм используй для масштаба';
    expect(literalCompoundPanelDimensions(observe([a,b]), quote)).toEqual([]);
    expect(literalCompoundPanelDimensions(observe([a,support('leg',100,-100)]), quote)).toEqual([
      {nodeId:'a',axis:'length',valueMm:1800,quote},
    ]);
  });

  it('binds natural cabinet measurements to the cabinet rather than the tabletop', () => {
    const front = quad([[50,700,-350],[410,700,-350],[410,0,-350],[50,0,-350]]);
    const casework: CompoundPhotoNode = { id:'cabinet', name:'Тумба', kind:'casework', finish:{kind:'board'},
      planes: [{face:'front',quad:front},{face:'right',quad:quad([[410,700,-350],[410,700,230],[410,0,230],[410,0,-350]])}],
      facades: [{id:'door',kind:'door',quad:front}] };
    const quote = 'тумба 360 мм шириной, 700 мм высотой и 580 мм глубиной';
    expect(namedReferenceDimensions(quote, casework.name)).toEqual({width:360,height:700,depth:580});
    const anchors = literalCaseworkPhotoAnchors(observe([casework,worktop()]), quote);
    expect(anchors.map(a => [a.nodeId,compoundAnchorAxis(a),a.lengthMm])).toEqual([
      ['cabinet','width',360], ['cabinet','height',700], ['cabinet','depth',580],
    ]);
    const prior = anchors.map(source => ({ source, from:[0,0,-350] as Vec3, to:[0,0,-350] as Vec3, axis:0 as const }));
    const built = lowerPhotoCasework(casework, camera, prior, 0, true, []);
    expect(built?.block).toMatchObject({width:360,height:700,depth:580});
  });

  it('applies an authored height to both selected cabinet bodies with distinct observed labels', () => {
    const left = casework('left', 'Корпус с открытой нишей'), right = casework('right', 'Платяной шкаф', 950);
    const nodes = [left, worktop(), right], capture = observe(nodes);
    const quote = 'высота шкафов - 2700мм';
    const brief = 'Создай модель этих двух шкафов, размеры считай относительно других элементов, ' + quote;
    const rows = literalCompoundCaseworkDimensions(capture, brief);
    expect(rows).toEqual([left, right].map(({ id }) => ({ nodeId: id, axis: 'height', valueMm: 2700, quote })));
    const anchors = literalCaseworkPhotoAnchors(capture, brief);
    expect(anchors.map(anchor => [anchor.nodeId, compoundAnchorAxis(anchor), anchor.lengthMm])).toEqual([
      ['left', 'height', 2700], ['right', 'height', 2700],
    ]);
    for (const owner of [left, right]) {
      const anchor = { nodeId: owner.id, face: 'front', edge: 3, lengthMm: 2700, quote } as const;
      expect(signedCompoundPhotoAnchor(anchor, owner, brief, nodes)).toBe(true);
      expect(signedCompoundPhotoAnchor(anchor, owner, brief + ', глубина 600 мм', nodes)).toBe(true);
      expect(signedCompoundPhotoAnchor(anchor, owner, brief)).toBe(false);
      expect(signedCompoundPhotoAnchor({ ...anchor, edge: 0 }, owner, brief, nodes)).toBe(false);
      expect(signedCompoundPhotoAnchor({ ...anchor, lengthMm: 2800 }, owner, brief, nodes)).toBe(false);
    }
  });

  it('recognizes the written bottom-to-top span when the next sentence assigns it to both cabinets', () => {
    const left = casework('left', 'Прихожая'), right = casework('right', 'Шкаф', 950);
    const nodes = [left, right], capture = observe(nodes);
    const quote = '2700мм - это расстояние от нижней точки шкафа до верхней точки шкафа';
    const brief = quote + '. Оба шкафа одной высоты.';
    expect(literalCompoundCaseworkDimensions(capture, brief)).toEqual(
      nodes.map(({ id }) => ({ nodeId: id, axis: 'height', valueMm: 2700, quote })));
    expect(signedCompoundPhotoAnchor({ nodeId: left.id, face: 'front', edge: 3, lengthMm: 2700, quote }, left, brief, nodes)).toBe(true);
    expect(literalCompoundCaseworkDimensions(capture, quote)).toEqual([]);
    expect(literalCompoundCaseworkDimensions(capture, '2700 мм от нижней до верхней точки дверцы. Оба шкафа одной высоты.')).toEqual([]);
    expect(literalCompoundCaseworkDimensions(capture, 'Оба шкафа от нижней до верхней точки 270 см.'))
      .toMatchObject(nodes.map(({ id }) => ({ nodeId: id, axis: 'height', valueMm: 2700 })));
  });

  it('requires an unambiguous shared number and cabinet group, and keeps individually written widths', () => {
    const left = casework('left', 'Левый шкаф'), right = casework('right', 'Правый шкаф', 950);
    const capture = observe([left, right]);
    expect(literalCompoundCaseworkDimensions(capture, 'Высота 2 шкафов — 2,7 м, глубина 60 см. Ширина правого шкафа — 900 мм.'))
      .toMatchObject([
        { nodeId: 'left', axis: 'height', valueMm: 2700 },
        { nodeId: 'right', axis: 'height', valueMm: 2700 },
        { nodeId: 'right', axis: 'width', valueMm: 900 },
      ]);
    for (const quote of [
      'Высота обоих шкафов примерно 2700 мм',
      'Примерная высота шкафов 2700 мм',
      'Высота обоих шкафов 2700–2800 мм',
      'Высота обоих шкафов 2700 мм и 2800 мм',
      'Общая высота обоих шкафов 2700 мм',
      'Высота шкафов справа 2700 мм',
    ]) {
      expect(literalCompoundCaseworkDimensions(capture, quote)).toEqual([]);
      expect(signedCompoundPhotoAnchor({ nodeId: left.id, face: 'front', edge: 3, lengthMm: 2700, quote }, left, quote, [left, right])).toBe(false);
    }
    const shared = 'Высота обоих шкафов — 2700 мм';
    expect(literalCompoundCaseworkDimensions(observe([left, right, casework('third', 'Третий шкаф', 1900)]), shared)).toEqual([]);
    expect(literalCompoundCaseworkDimensions(observe([right, casework('sideboard', 'Тумба')]), shared)).toEqual([]);
    expect(literalCompoundCaseworkDimensions(observe([right, worktop()]), shared)).toEqual([]);
    expect(literalCompoundCaseworkDimensions(capture, 'Высота левого шкафа — 2300 мм'))
      .toMatchObject([{ nodeId: 'left', axis: 'height', valueMm: 2300 }]);
  });

  it('uses the stated panel quantities in the compiled assembly and retains the literal source', async () => {
    const top = worktop(), a = support('front',120,-70), b = support('rear',1270,-500);
    const capture = observe([top,a,b],[{kind:'ground',nodeId:a.id},{kind:'ground',nodeId:b.id},
      {kind:'contact',lowerId:a.id,upperId:top.id},{kind:'contact',lowerId:b.id,upperId:top.id}]);
    const phrase = 'Столешница 1400 × 600 × 34 мм';
    const solution = await calibrateCompoundPhoto(capture, {brief:phrase,images:[{data:'c291cmNl',mimeType:'image/jpeg'}],imageSizes:[{width:1280,height:788}]});
    expect(solution?.input.nodes[0]).toMatchObject({kind:'panel',panel:{uSize:1400,vSize:600,thickness:34}});
    expect(solution?.evidence.panelDimensions?.map(row => [row.axis,row.valueMm,row.quote])).toEqual([
      ['length',1400,phrase], ['depth',600,phrase], ['thickness',34,phrase],
    ]);
    expect(compileCompoundAssembly(solution?.input).anchor?.lengthMm).toBe(1400);
  });

  it('keeps the complete desk height separate from sheet thickness and selects the main worktop', () => {
    const host = worktop('desk','Столешница рабочего стола'), cover = worktop('cover','Столешница тумбы');
    const quote = 'Размеры стола 1780 × 740 × 815 мм';
    const capture = observe([host,cover]);
    expect(literalCompoundPanelDimensions(capture,quote)).toEqual([]);
    expect(literalCompoundDeskDimensions(capture,quote)).toEqual([
      {nodeId:'desk',axis:'length',valueMm:1780,quote}, {nodeId:'desk',axis:'height',valueMm:740,quote},
      {nodeId:'desk',axis:'depth',valueMm:815,quote},
    ]);
  });

  it('constructs both photographed steel cylinders from the written group height and diameter', async () => {
    const host=worktop(), a=support('front',120,-70), b=support('rear',1270,-500);
    const capture = observe([host,a,b],[{kind:'ground',nodeId:a.id},{kind:'ground',nodeId:b.id},
      {kind:'contact',lowerId:a.id,upperId:host.id},{kind:'contact',lowerId:b.id,upperId:host.id}]);
    const quote='Стальные опоры высотой 700 мм, диаметр 40 мм';
    expect(literalCompoundSupportDimensions(capture,quote).map(x=>[x.nodeId,x.axis,x.valueMm])).toEqual([
      ['front','height',700],['front','diameter',40],['rear','height',700],['rear','diameter',40],
    ]);
    const result=await calibrateCompoundPhoto(capture,{brief:'Столешница 1400 × 600 × 34 мм. '+quote,
      images:[{data:'c291cmNl',mimeType:'image/jpeg'}],imageSizes:[{width:1280,height:788}]});
    const compiled=compileCompoundAssembly(result?.input);
    expect(compiled.scene.panels[0].max[1]).toBeCloseTo(734);
    expect(compiled.scene.solids?.map(item=>item.geometry)).toEqual(Array.from({length:2},()=>({
      kind:'revolution',height:700,bottomRadius:20,topRadius:20,
    })));
  });
});
