import sharp from 'sharp';
import { expect, it } from 'vitest';
import { applyConstructionInstructions } from '../src/construction-evidence.js';
import { refineConstructionDetails, refineConstructionPulls, refineFacadeLayout } from '../src/fast-appearance.js';
import { compileFastCasework } from '../src/fast-casework.js';
import type { FastPerception } from '../src/fast-perception.js';
import { compileWebModel } from '../src/index.js';
import { child, exportB3dForTest, hasB3dExporter } from './b3d-test-helper.js';

type Box = FastPerception['blocks'][number]['bbox'];
const normalize = (box: Box) => box.map((value, axis) => Math.round(value * 1000 / (axis % 2 ? 500 : 480))) as Box;

async function photograph(style: 'continuous' | 'separate' | 'seam' | 'bar' | 'flat' | 'one-sided' | 'two-channels',
  endsAt = 468, mateBrightness = 165, horizontal: 'none' | 'continuous' | 'short' = 'none', feature?: 'inner' | 'outer' | 'third') {
  const raw = Buffer.alloc(480 * 500 * 3, 219);
  function fill([left, top, right, bottom]: Box, brightness: number) {
    for (let y = top; y < bottom; y++) raw.fill(brightness, (y * 480 + left) * 3, (y * 480 + right) * 3);
  }
  fill([65, 30, 239, 468], 171);
  fill([241, 30, 411, 468], mateBrightness);
  fill([65, 468, 411, 482], 105);
  fill([239, 30, 241, 468], style === 'flat' ? 167 : 77);
  if (style === 'continuous') {
    fill([231, 340, 250, endsAt], 103);
    fill([239, 340, 241, endsAt], 62);
  } else if (style === 'separate') {
    fill([222, 340, 234, endsAt], 91);
    fill([247, 340, 259, endsAt], 90);
  } else if (style === 'bar') {
    fill([226, 340, 238, endsAt], 64);
    fill([226, 340, 235, endsAt - 4], 196);
  } else if (style === 'one-sided') {
    fill([226, 340, 239, endsAt], 106);
  } else if (style === 'two-channels') {
    for (const [start,end] of [[155,225],[335,410]]) {
      fill([231,start,250,end],103);
      fill([239,start,241,end],62);
    }
  }
  if (feature === 'inner') fill([105,320,117,412],69);
  if (feature === 'outer') fill([67,320,79,412],69);
  if (feature === 'third') {
    fill([411,30,413,468],77);
    fill([413,30,469,468],171);
  }
  if (horizontal !== 'none') fill([65, 248, horizontal === 'continuous' ? 411 : 120, 251], 76);
  return sharp(raw, { raw: { width: 480, height: 500, channels: 3 } }).png().toBuffer();
}

function observation(repeat: boolean): FastPerception {
  const shortHint = normalize([236, 228, 244, 254]);
  const pull = { kind: 'recessed' as const, milling: 'uncertain' as const, bbox: shortHint };
  return { visualImage: 1, sources: [{ image: 1, role: 'appearance' }], accessories: [], blocks: [{ id: 'cabinet', kind: 'cabinet',
    bbox: normalize([65, 30, 411, 468]), faces: repeat ? [{ kind: 'door', count: 2, repeat: 'x', bbox: normalize([65, 30, 411, 468]), pull }] : [
      { kind: 'door', bbox: normalize([65, 30, 240, 468]), pull: { ...pull } },
      { kind: 'door', bbox: normalize([240, 30, 411, 468]), pull: { ...pull } },
    ] }] };
}

function oneLeafInPair() {
  const raw = observation(true);
  const block = raw.blocks[0];
  block.bbox = normalize([65, 30, 469, 468]);
  block.dimensions = { widthMm: 1200, heightMm: 2000, depthMm: 475 };
  block.faces[0].bbox = normalize([65, 30, 240, 468]);
  block.faces.push({ kind: 'open', bbox: normalize([411, 30, 469, 468]) });
  return raw;
}

it('проверяет смежные кромки при общем упоминании двух способов открывания и сохраняет явно назначенное нажатие', async()=>{
  const raw=observation(false),[left,right]=raw.blocks[0].faces;
  left.pull={kind:'recessed',milling:'uncertain',form:'recess'};
  right.pull={kind:'push',evidence:'brief'};
  const image=await photograph('continuous');
  const brief='Ручки фрезерованные и без них, от нажатия.';
  const checked=await refineFacadeLayout(raw,image,[],[],brief);
  expect(checked.blocks[0].faces.map(f=>f.pull?.openEdge)).toEqual(['right','left']);
  const signed=await refineFacadeLayout(raw,image,[],[],'Правая створка открывается от нажатия. Левая с фрезеровкой.');
  expect(signed.blocks[0].faces[1].pull?.kind).toBe('push');
  const unproven=await refineFacadeLayout(raw,await photograph('seam'),[],[],brief);
  expect(unproven.blocks[0].faces.every(face=>face.pull?.milling!=='edge-open')).toBe(true);
});

const directBrief = 'У дверей фрезерованные захваты.';
const mixedBrief = 'У дверей ручки фрезерованные или открывание от нажатия.';

it('восстанавливает стык двух неравномерно размеченных створок по единственной общей выборке', async () => {
  const raw=observation(false), [left,right]=raw.blocks[0].faces;
  left.bbox=normalize([65,30,325,468]);
  right.bbox=normalize([325,30,411,468]);
  left.pull=right.pull={kind:'bar',form:'projecting',bbox:normalize([319,340,330,468])};
  const actual=await refineFacadeLayout(raw,await photograph('continuous'),[],[],mixedBrief);
  const [l,r]=actual.blocks[0].faces;
  expect(Math.abs(l.bbox[2]-500)).toBeLessThan(8);
  expect(r.bbox[0]).toBe(l.bbox[2]);
  expect([l.pull?.openEdge,r.pull?.openEdge]).toEqual(['right','left']);
  const unsupported=await refineFacadeLayout(raw,await photograph('seam'),[],[],mixedBrief);
  expect(unsupported.blocks[0].faces.every(face=>face.pull?.milling!=='edge-open')).toBe(true);
});

it.each([directBrief,mixedBrief])('измеряет стык даже после исчезновения противоречивого обозначения: %s', async brief => {
  const raw=observation(false),[left,right]=raw.blocks[0].faces;
  left.pull={kind:'push'};
  right.pull={kind:'recessed',form:'projecting',milling:'uncertain',bbox:normalize([231,337,250,465])};
  const observed=applyConstructionInstructions(raw,brief,{strictProjection:true});
  expect(observed.blocks[0].faces[1].pull).toBeUndefined();
  if (brief===mixedBrief) expect(observed.blocks[0].faces[0].pull?.kind).toBe('push');
  const image=await photograph('continuous');
  for (const result of [await refineFacadeLayout(raw,image,[],[],brief),
    await refineConstructionDetails(observed,image,{brief,pulls:true})]) {
    const stable=applyConstructionInstructions(result,brief,{checkPhotographedDoorPulls:true});
    expect(stable.blocks[0].faces.map(f=>[f.pull?.milling,f.pull?.openEdge])).toEqual([
      ['edge-open','right'],['edge-open','left'],
    ]);
  }
});

it('сохраняет конкретно назначенное открывание нажатием без метки evidence', async () => {
  const raw=observation(false);
  raw.blocks[0].faces[0].pull={kind:'push'};
  delete raw.blocks[0].faces[1].pull;
  const brief=directBrief+' Левая дверца открывается от нажатия.';
  const normalized=applyConstructionInstructions(raw,brief,{strictProjection:true});
  const result=await refineFacadeLayout(normalized,await photograph('continuous'),[],[],brief);
  expect(result.blocks[0].faces.map(face=>face.pull?.kind)).toEqual(['push',undefined]);
});

it.each(['скоба','лицевой паз','отдельная левая кромка'] as const)('сохраняет подтверждённый отдельный элемент при общем ТЗ: %s', async kind => {
  const raw=observation(false);
  const separate=normalize(kind==='отдельная левая кромка'?[67,320,79,412]:[105,320,117,412]);
  const [left,right]=raw.blocks[0].faces;
  left.pull=kind==='скоба' ? {kind:'bar',form:'projecting',bbox:separate} :
    {kind:'recessed',form:'recess',bbox:separate,milling:kind==='лицевой паз'?'face-groove':'edge-open',
      ...(kind==='отдельная левая кромка'&&{openEdge:'left' as const})};
  delete right.pull;
  const image=await photograph('continuous',468,165,'none',kind==='отдельная левая кромка'?'outer':'inner');
  const normalized=applyConstructionInstructions(raw,directBrief,{strictProjection:true});
  const result=await refineFacadeLayout(normalized,image,[],[],directBrief);
  const stable=applyConstructionInstructions(result,directBrief,{checkPhotographedDoorPulls:true});
  expect(stable.blocks[0].faces.map(face=>face.pull)).toEqual([left.pull,undefined]);
});

it('две отдельные выборки вдоль стыка не сливаются по подсказке модели', async () => {
  const raw=observation(false);
  raw.blocks[0].dimensions={widthMm:920,heightMm:2000,depthMm:450};
  raw.blocks[0].faces[0].pull={kind:'recessed',milling:'uncertain',bbox:normalize([232,165,248,212])};
  delete raw.blocks[0].faces[1].pull;
  const result=await refineFacadeLayout(raw,await photograph('two-channels'),[],[],directBrief);
  expect(result.blocks[0].faces.every(face=>face.pull?.milling!=='edge-open')).toBe(true);
  expect(()=>compileFastCasework({layout:result,brief:directBrief})).toThrow(/физическая выборка.*0 из 2/u);
  const {spec}=compileFastCasework({layout:result,brief:mixedBrief});
  expect(compileWebModel(spec).scene.panels.filter(panel=>panel.role==='front').every(panel=>!panel.milling?.length)).toBe(true);
});

it('проверяет оба стыка трёх дверей и меняет только единственную подтверждённую пару', async () => {
  const raw=observation(false), block=raw.blocks[0];
  block.bbox=normalize([65,30,469,468]);
  block.faces.push({kind:'door',bbox:normalize([411,30,469,468])});
  for (const face of block.faces) delete face.pull;
  const result=await refineFacadeLayout(raw,await photograph('continuous',468,165,'none','third'),[],[],directBrief);
  expect(result.blocks[0].faces.map(face=>face.pull?.openEdge)).toEqual(['right','left',undefined]);
});

it.each(['x','y'] as const)('достраивает пару до границы ниши и экспортирует две реальные выборки при входном repeat=%s', async repeat => {
  const image = await photograph('continuous');
  const raw = oneLeafInPair();
  raw.blocks[0].faces[0].repeat = repeat;
  const layout = await refineConstructionPulls(raw, image);
  const expected = observation(true).blocks[0].faces[0].bbox;
  const [pair, niche] = layout.blocks[0].faces;
  expect(pair).toMatchObject({ bbox: expected, count: 2, repeat: 'x',
    pull: { kind: 'recessed', openEdge: 'free', milling: 'edge-open' } });
  expect(niche).toEqual(raw.blocks[0].faces[1]);
  expect(layout.blocks[0]).toMatchObject({ bbox: raw.blocks[0].bbox, dimensions: raw.blocks[0].dimensions });
  expect(raw.blocks[0].faces[0].bbox).toEqual(normalize([65, 30, 240, 468]));
  expect(raw.blocks[0].faces[0].repeat).toBe(repeat);
  const full = await refineFacadeLayout(raw, image, [], []);
  expect(full.blocks[0].faces[0]).toMatchObject({ bbox: expected, count: 2, repeat: 'x', pull: { openEdge: 'free' } });
  const { spec } = compileFastCasework({ layout, brief: 'Шкаф 1200 × 2000 × 475 мм с открытым отсеком.' });
  const { scene, glb } = compileWebModel(spec);
  const doors = scene.panels.filter(part => part.role === 'front');
  expect(scene.bounds).toEqual({ min: [0, 0, 0], max: [1200, 2000, 475] });
  expect(doors).toHaveLength(2);
  expect(doors.every(leaf => leaf.milling?.[0].boundary === 'edge-open')).toBe(true);
  expect(scene.motions?.filter(motion => motion.kind === 'door')).toHaveLength(2);
  expect(glb.toString('ascii', 0, 4)).toBe('glTF');
  if (hasB3dExporter) {
    const pieces = exportB3dForTest(scene);
    const nativeDoors = pieces.filter(piece => child(piece, 'Type')?.value === 4002 &&
      doors.some(door => door.name === child(piece, 'Name')?.value));
    expect(nativeDoors).toHaveLength(2);
    for (const door of nativeDoors) {
      const cuts = child(door, 'Cuts').children;
      expect(cuts).toHaveLength(1);
      expect(child(cuts[0], 'Sign').value).toMatch(/^PERO_MILLING_V1:finger-pull/u);
    }
  }
});

it('проверяет направление и для целиком размеченной пары, не меняя её границы', async () => {
  const raw = observation(true);
  const first = raw.blocks[0].faces[0];
  first.repeat='y';
  const layout = await refineConstructionPulls(raw, await photograph('continuous',468,165,'short'));
  expect(layout.blocks[0].faces[0]).toMatchObject({bbox:first.bbox,count:2,repeat:'x',pull:{milling:'edge-open'}});
});

it.each(['x','y'] as const)('сквозной поперечный шов подтверждает два яруса при входном repeat=%s', async repeat => {
  const raw = oneLeafInPair();
  const first=raw.blocks[0].faces[0];
  first.repeat=repeat;
  const image = await photograph('continuous',468,113,'continuous');
  const layout = await refineConstructionPulls(raw,image);
  expect(layout.blocks[0].faces[0]).toMatchObject({bbox:first.bbox,count:2,repeat:'y',pull:{milling:'uncertain'}});
});

it('сохраняет явно заданный порядок створок при противоречивом изображении', async () => {
  const raw = oneLeafInPair();
  const first=raw.blocks[0].faces[0];
  first.repeat='y';
  const layout = await refineFacadeLayout(raw,await photograph('continuous'),[],[],'Две створки одна над другой.');
  expect(layout.blocks[0].faces[0]).toMatchObject({bbox:first.bbox,count:2,repeat:'y',pull:{milling:'uncertain'}});
});

it.each(['continuous','seam','one-sided','separate'] as const)('при общем ТЗ без разметки ручек использует только двустороннюю выборку: %s', async style => {
  const raw = oneLeafInPair();
  const first=raw.blocks[0].faces[0];
  first.repeat='y';
  delete first.pull;
  const image = await photograph(style);
  const brief = 'Ручки фрезерованные и без них (от нажатия). Фурнитура: выдвижные ящики.';
  const layout = await refineFacadeLayout(raw,image,[],[],brief);
  const pull=layout.blocks[0].faces[0].pull;
  if (style==='continuous') expect(pull).toMatchObject({kind:'recessed',milling:'edge-open',openEdge:'free'});
  else expect(pull).toBeUndefined();
});

it.each(['', 'Двери без фрезеровки.', 'Для выдвижных ящиков фрезерованные захваты.'] as const)('двойной канал без разрешения на фрезеровку дверей не становится выборкой: %s', async brief => {
  const raw=observation(true);
  delete raw.blocks[0].faces[0].pull;
  const layout=await refineFacadeLayout(raw,await photograph('continuous'),[],[],brief);
  expect(layout.blocks[0].faces[0].pull).toBeUndefined();
});

it.each(['шов исчез', 'поверхность несхожа', 'проём уже занят'] as const)('сохраняет неполную разметку при неоднозначности: %s', async reason => {
  const raw = oneLeafInPair();
  if (reason === 'проём уже занят') raw.blocks[0].faces[1].bbox[0] = raw.blocks[0].faces[0].bbox[2];
  const source = await photograph(reason === 'шов исчез' ? 'flat' : 'continuous', 468, reason === 'поверхность несхожа' ? 113 : 165);
  const result = await refineConstructionPulls(raw, source);
  expect(result.blocks[0].faces).toEqual(raw.blocks[0].faces);
});

it('находит левую створку, если указан был охват правой', async () => {
  const raw = oneLeafInPair();
  raw.blocks[0].faces[0].bbox[0] = normalize([240, 30, 411, 468])[0];
  raw.blocks[0].faces[0].bbox[2] = raw.blocks[0].faces[1].bbox[0];
  const layout = await refineConstructionPulls(raw, await photograph('continuous'));
  expect(layout.blocks[0].faces[0]).toMatchObject({ bbox: normalize([65, 30, 411, 468]), count: 2,
    pull: { openEdge: 'free' } });
});

it.each(['одна створка в общей рамке', 'вторая рядом', 'обе в общей рамке'] as const)('считает каждую створку однажды: %s', async example => {
  const raw = oneLeafInPair();
  const [left, right] = observation(false).blocks[0].faces;
  if (example !== 'вторая рядом') raw.blocks[0].faces[0].bbox = normalize([65, 30, 411, 468]);
  if (example === 'обе в общей рамке') raw.blocks[0].faces.push(left);
  raw.blocks[0].faces.push(right);
  const result = await refineConstructionPulls(raw, await photograph('continuous'));
  const doors = result.blocks[0].faces.filter(face => face.kind === 'door');
  expect(doors.map(face => face.count ?? 1)).toEqual([1, 1]);
  expect(doors.map(face => face.bbox).sort((a, b) => a[0] - b[0])).toEqual([left.bbox, right.bbox]);
  expect(doors.every(face => face.pull?.milling === 'edge-open')).toBe(true);
});

it('сохраняет обозначенные наружные ручки при оптическом уточнении охвата пары', async () => {
  const raw = oneLeafInPair();
  raw.blocks[0].faces[0].pull = { kind: 'bar', form: 'projecting', bbox: normalize([226, 340, 238, 468]) };
  const result = await refineFacadeLayout(raw, await photograph('bar'), [], []);
  expect(result.blocks[0].faces[0]).toMatchObject({
    bbox: normalize([65, 30, 411, 468]), count: 2, pull: { kind: 'bar', form: 'projecting' },
  });
  expect(result.blocks[0].faces[0].pull?.milling).toBeUndefined();
});

it('при исключении дубля переносит скобу только на ту створку, где она наблюдалась', async () => {
  const raw = oneLeafInPair();
  const [left] = observation(false).blocks[0].faces;
  delete left.pull;
  raw.blocks[0].faces[0] = { kind: 'door', count: 2, repeat: 'x', bbox: normalize([65, 30, 411, 468]),
    pull: { kind: 'bar', form: 'projecting', bbox: normalize([226, 340, 238, 468]) } };
  raw.blocks[0].faces.push(left);
  const layout = await refineFacadeLayout(raw, await photograph('bar'), [], []);
  const doors = layout.blocks[0].faces.filter(face => face.kind === 'door').sort((a, b) => a.bbox[0] - b.bbox[0]);
  expect(doors.map(door => door.count ?? 1)).toEqual([1, 1]);
  expect(doors.map(door => door.pull?.kind)).toEqual(['bar', undefined]);
});

it.each([true, false])('измеряет расширение вдоль нижней грани при repeat=%s и исправляет старый короткий диапазон', async repeat => {
  const image = await photograph('continuous');
  const raw = observation(repeat);
  for (const layout of [await refineConstructionPulls(raw, image), await refineFacadeLayout(raw, image, [], [])]) {
    for (const face of layout.blocks[0].faces) {
      const pull = face.pull;
      expect(pull).toMatchObject({ kind: 'recessed', openEdge: 'free', milling: 'edge-open' });
      expect(pull?.basis).toMatch(/Эскиз/u);
      expect(pull?.evidence).toBeUndefined();
      expect(Math.abs(pull!.bbox![1] - 680)).toBeLessThan(6);
      expect(Math.abs(pull!.bbox![3] - 936)).toBeLessThan(6);
      const perLeafWidthPx=(pull!.bbox![2]-pull!.bbox![0])*480/1000;
      // 19 px across both cuts, including the 2 px unmachined joint.
      expect(Math.abs(2*perLeafWidthPx+2-19)).toBeLessThan(4);
    }
  }
  expect(raw.blocks[0].faces[0].pull?.milling).toBe('uncertain');
  if (repeat) expect((await refineConstructionPulls(raw, image)).blocks[0].faces[0].bbox).toEqual(raw.blocks[0].faces[0].bbox);
});

it('возвращает два видимых конца и сохраняет точное требование пользователя к сечению', async () => {
  const raw = observation(true);
  raw.blocks[0].faces[0].pull = { kind: 'recessed', milling: 'edge-open', openEdge: 'free', evidence: 'brief' };
  const result = await refineConstructionPulls(raw, await photograph('continuous', 439));
  const pull = result.blocks[0].faces[0].pull;
  expect(pull).toMatchObject({ evidence: 'brief', milling: 'edge-open', openEdge: 'free' });
  expect(Math.abs(pull!.bbox![1] - 680)).toBeLessThan(6);
  expect(Math.abs(pull!.bbox![3] - 878)).toBeLessThan(6);
});

it.each([true, false])('проверяет видимый стык даже при распознанном нижнем выходе: repeat=%s', async repeat => {
  const raw = observation(repeat);
  for (const face of raw.blocks[0].faces) face.pull = { kind: 'recessed', form: 'recess', milling: 'edge-open',
    openEdge: 'bottom', bbox: normalize([231, 340, 250, 468]) };
  const result = await refineConstructionPulls(raw, await photograph('continuous'));
  expect(result.blocks[0].faces.every(face => face.pull?.openEdge === 'free' && face.pull.bbox?.[3] === 936)).toBe(true);
  const justSeam = await refineConstructionPulls(raw, await photograph('seam'));
  expect(justSeam.blocks[0].faces.every(face => face.pull?.openEdge === 'bottom')).toBe(true);
  raw.blocks[0].faces[0].pull!.evidence = 'brief';
  const signed = await refineConstructionPulls(raw, await photograph('continuous'));
  expect(signed.blocks[0].faces[0].pull?.openEdge).toBe('bottom');
});

it.each(['separate', 'seam'] as const)('сохраняет прежнюю разметку без связанного расширения: %s', async style => {
  const raw = observation(false);
  if (style === 'separate') for (const face of raw.blocks[0].faces) face.pull!.milling = 'face-groove';
  const image = await photograph(style);
  const pulls = (layout: FastPerception) => layout.blocks[0].faces.map(face => face.pull);
  expect(pulls(await refineConstructionPulls(raw, image))).toEqual(pulls(raw));
  expect(pulls(await refineFacadeLayout(raw, image, [], []))).toEqual(pulls(raw));
});

it('сохраняет наружную скобу и запрещает менять явно заданный лицевой паз', async () => {
  const raw = observation(false);
  raw.blocks[0].faces[0].pull = { kind: 'bar', form: 'projecting', bbox: normalize([226, 340, 238, 468]) };
  const bar = await refineFacadeLayout(raw, await photograph('bar'), [], []);
  expect(bar.blocks[0].faces[0].pull).toMatchObject({ kind: 'bar', form: 'projecting' });
  expect(bar.blocks[0].faces[1].pull?.milling).not.toBe('edge-open');
  raw.blocks[0].faces[0].pull = { kind: 'recessed', milling: 'face-groove', evidence: 'brief', bbox: normalize([222, 341, 233, 467]) };
  const groove = await refineConstructionPulls(raw, await photograph('continuous'));
  expect(groove.blocks[0].faces[0].pull).toEqual(raw.blocks[0].faces[0].pull);
});
