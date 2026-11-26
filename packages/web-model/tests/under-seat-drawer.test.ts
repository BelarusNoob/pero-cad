import sharp from 'sharp';
import { expect, it } from 'vitest';
import { refineFacadeLayout } from '../src/fast-appearance.js';
import { reconcilePhotoCaseworkLayout, underSeatDrawerAssumptions } from '../src/fast-casework-observation.js';
import { compileFastCasework } from '../src/fast-casework.js';
import { fastPerceptionSchema, type FastPerception } from '../src/fast-perception.js';
import { compileScene } from '../src/scene.js';
import type { SourceNote } from '../src/reference-context.js';

const brief = 'Фасады под эмаль RAL. Открытая часть — шпон дуба. Выдвижные ящики: 1 шт — BOYARD СТАРТ.';

function illustration(): FastPerception {
  return { visualImage: 1, sources: [{ image: 1, role: 'appearance' }],
    blocks: [{ id: 'hall', name: 'Прихожая', kind: 'cabinet', bbox: [70, 90, 910, 910],
      dimensions: { widthMm: 1260, heightMm: 2190, depthMm: 455 },
      faces: [
        { kind: 'door', bbox: [70, 90, 600, 910], count: 2, repeat: 'x', finish: 'front-enamel-ivory' },
        { kind: 'open', bbox: [602, 90, 910, 475], finish: 'front-oak-veneer-19' },
        { kind: 'open', bbox: [602, 475, 910, 762], finish: 'front-oak-veneer-19' },
      ],
    }], accessories: [
      { id: 'pad', parentId: 'hall', kind: 'seat', bbox: [597, 706, 906, 752] },
      { id: 'ledge', parentId: 'hall', kind: 'shelf', bbox: [609, 595, 900, 607] },
    ],
  };
}

it('строит один заказанный ящик в свободном проёме под видимым сиденьем, сохраняя отсек и материал', () => {
  const authored = illustration();
  const planned = reconcilePhotoCaseworkLayout(authored, brief);
  const block = planned.blocks[0], [doors, upper, lower, added] = block.faces;
  expect(doors).toEqual(authored.blocks[0].faces[0]);
  expect(upper).toEqual(authored.blocks[0].faces[1]);
  expect(lower.bbox).toEqual([602, 475, 910, 752]);
  expect(added).toEqual({ kind: 'drawer', bbox: [602, 752, 910, 910], finish: 'front-oak-veneer-19', proposal: { kind: 'under-seat', seatId: 'pad' } });
  expect(authored.blocks[0].faces).toHaveLength(3);
  expect(planned.accessories).toEqual(authored.accessories);
  expect(fastPerceptionSchema.parse(planned)).toEqual(planned);
  expect(reconcilePhotoCaseworkLayout(planned, brief)).toEqual(planned);
  expect(underSeatDrawerAssumptions(planned)).toEqual([expect.stringContaining('для эскиза')]);

  const { spec } = compileFastCasework({ layout: planned, brief });
  const scene = compileScene(spec);
  const drawers = scene.panels.filter(part => part.role === 'drawer-front');
  expect(drawers).toHaveLength(1);
  expect(drawers[0].materialId).toBe('front-oak-veneer-19');
  expect(scene.motions?.filter(motion => motion.kind === 'drawer')).toHaveLength(1);
  expect(scene.panels.filter(part => part.role === 'front').every(part => part.max[0] < drawers[0].min[0])).toBe(true);
});

it.each(['под сиденьем есть закрытый фасад', 'под сиденьем есть открытая полка', 'нижняя грань непроверяема', 'проём ниже минимальной высоты', 'корпус слишком мелкий'])(
  'пропускает автоматическую конструкцию, если %s', obstruction => {
    const layout = illustration();
    const block = layout.blocks[0];
    if (obstruction === 'под сиденьем есть закрытый фасад') block.faces.push({ kind: 'flap', bbox: [603, 754, 906, 900] });
    if (obstruction === 'под сиденьем есть открытая полка') layout.accessories.push({ kind: 'shelf', id: 'low', parentId: 'hall', bbox: [603, 800, 902, 820] });
    if (obstruction === 'нижняя грань непроверяема') block.faces[0].bbox[3] = 760;
    if (obstruction === 'проём ниже минимальной высоты') block.observedClosureBottom = 765;
    if (obstruction === 'корпус слишком мелкий') block.dimensions!.depthMm = 63;
    expect(() => reconcilePhotoCaseworkLayout(layout, brief)).toThrow(/в ТЗ 1 выдвижных ящиков, на разметке 0/iu);
  });

it('оставляет настоящий ящик и отклоняет неопределённое место среди двух сидений', () => {
  const actual = illustration();
  actual.blocks[0].faces.push({ kind: 'drawer', bbox: [602, 752, 910, 910], finish: 'front-oak-veneer-19' });
  const retained = reconcilePhotoCaseworkLayout(actual, brief);
  expect(retained.blocks[0].faces.filter(face => face.kind === 'drawer')).toHaveLength(1);
  expect(underSeatDrawerAssumptions(retained)).toEqual([]);

  const ambiguous = illustration();
  ambiguous.accessories.push({ ...ambiguous.accessories[0], id: 'second-seat' });
  expect(() => reconcilePhotoCaseworkLayout(ambiguous, brief)).toThrow(/на разметке 0/u);
});

it('запрашивает выбор между двумя отдельными подходящими отделениями с сиденьем', () => {
  const flat=illustration();
  const base=flat.blocks[0], parts=flat.accessories;
  const segment=(offset:number,box:typeof base.bbox):typeof base.bbox=>[
    Math.round(box[0]*.47+offset),box[1],Math.round(box[2]*.47+offset),box[3]];
  flat.blocks=[0,1].map(index=>{
    const offset=index*510;
    return {...structuredClone(base),id:'bench-'+index,bbox:segment(offset,base.bbox),
      faces:base.faces.map(face=>({...face,bbox:segment(offset,face.bbox)}))};
  });
  flat.accessories=flat.blocks.flatMap((block,index)=>parts.map(part=>({...part,id:part.id+'-'+index,
    parentId:block.id,bbox:segment(index*510,part.bbox)})));
  expect(()=>reconcilePhotoCaseworkLayout(flat,brief)).toThrow(/на разметке 0/u);
});

it('различает наружный ящик, внутренний ящик и явно указанный другой модуль', () => {
  const layout = illustration();
  const note: SourceNote = { image: 2, role: 'specification', subject: 'Комплектация', requirements: ['Ящик за дверью, внутри шкафа.'],
    measured: [], layout: [], uncertainty: [], transcribed: true };
  expect(reconcilePhotoCaseworkLayout(layout, brief, [note]).blocks[0].faces.some(face => face.kind === 'drawer')).toBe(false);
  expect(() => reconcilePhotoCaseworkLayout(layout, brief + ' Ящик расположен в левом модуле.')).toThrow(/на разметке 0/u);
  expect(underSeatDrawerAssumptions(reconcilePhotoCaseworkLayout(layout, brief + ' Ящик расположен в правой секции.'))).toHaveLength(1);
  const adjoining = illustration();
  adjoining.blocks.push({ id: 'cab', name: 'Отдельная тумба', kind: 'cabinet', bbox: [2, 500, 65, 900], faces: [] });
  expect(() => reconcilePhotoCaseworkLayout(adjoining, brief + ' Ящик предусмотрен в модуле cab.')).toThrow(/на разметке 0/u);
});

it('проверяет положение принятого эскиза повторно при проставлении физических размеров', () => {
  const unscaled = illustration();
  delete unscaled.blocks[0].dimensions;
  const pending = reconcilePhotoCaseworkLayout(unscaled, brief);
  expect(underSeatDrawerAssumptions(pending)).toHaveLength(1);
  pending.blocks[0].dimensions = { widthMm: 240, heightMm: 600, depthMm: 350 };
  expect(() => reconcilePhotoCaseworkLayout(pending, brief)).toThrow(/на разметке 0/u);
});

it.each(['open до низа', 'open до верха сиденья', 'нижняя пустая секция', 'короткий ошибочный drawer'] as const)(
  'дополняет свободное нижнее место без наложения фасадов: %s', variant => {
    const layout = illustration(), block = layout.blocks[0], opening = block.faces[2];
    if (variant === 'open до низа' || variant === 'короткий ошибочный drawer') opening.bbox[3] = 910;
    if (variant === 'open до верха сиденья' || variant === 'нижняя пустая секция') opening.bbox[3] = 706;
    if (variant === 'нижняя пустая секция') block.faces.push({ kind: 'open', bbox: [602, 753, 910, 910] });
    if (variant === 'короткий ошибочный drawer') block.faces.push({ kind: 'drawer', bbox: [602, 727, 910, 777] });
    const proposed = reconcilePhotoCaseworkLayout(layout, brief), [body] = proposed.blocks;
    expect(body.faces.find(face => face.kind === 'drawer')).toMatchObject({ bbox: [602, 752, 910, 910],
      proposal: { kind: 'under-seat', seatId: 'pad' } });
    expect(underSeatDrawerAssumptions(proposed)).toHaveLength(1);
    expect(reconcilePhotoCaseworkLayout(proposed, brief)).toEqual(proposed);
    const { spec } = compileFastCasework({ layout: proposed, brief });
    const scene = compileScene(spec);
    expect(scene.motions?.filter(motion => motion.kind === 'drawer')).toHaveLength(1);
    expect(scene.panels.filter(part => part.role === 'drawer-front')).toHaveLength(1);
  });

it('сохраняет заданную полку и приоритет размерного вида для того же корпуса', () => {
  const layout = illustration();
  const drawing = { bounds: { left: 10, top: 10, right: 120, bottom: 200 }, widthMm: 1260, heightMm: 2190,
    columns: [{ leftMm: 810, rightMm: 1244, clearWidthMm: 434, bottomMm: 0, topMm: 2190, shelfLevelsMm: [230] }] };
  expect(() => reconcilePhotoCaseworkLayout(layout, brief, [], { views: [drawing] })).toThrow(/на разметке 0/u);
  layout.blocks[0].faces.push({ kind: 'open', bbox: [602, 752, 910, 910], finish: 'Открытая полка под сиденьем' });
  expect(() => reconcilePhotoCaseworkLayout(layout, brief)).toThrow(/на разметке 0/u);
});

it.each(['open','fixed'] as const)('измеряет низ подушки и фасада отдельно при широких ошибочных полях фото: %s', async kind => {
  const width = 600, height = 550, rgb = Buffer.alloc(width * height * 3, 206);
  const x = (n: number) => Math.round(n * 1000 / width), y = (n: number) => Math.round(n * 1000 / height);
  const box = (left: number, top: number, right: number, bottom: number): [number, number, number, number] =>
    [x(left), y(top), x(right), y(bottom)];
  function stock(left: number, top: number, right: number, bottom: number, tone: [number, number, number]) {
    for (let row = top; row < bottom; row++) for (let col = left; col < right; col++) rgb.set(tone, 3 * (row * width + col));
  }
  stock(50, 49, 360, 483, [167, 151, 132]);
  stock(360, 49, 545, 383, [86, 63, 47]);
  stock(360, 383, 545, 410, [107, 96, 92]);
  stock(360, 410, 545, 412, [35, 22, 13]);
  stock(360, 412, 545, 483, [132, 85, 52]);
  stock(50, 483, 545, 500, [183, 131, 88]);
  const image = await sharp(rgb, { raw: { width, height, channels: 3 } }).png().toBuffer();
  const layout = illustration(), body = layout.blocks[0];
  body.bbox = box(50, 49, 545, 500);
  body.faces = [{ kind: 'door', bbox: box(50, 49, 360, 483), count: 2, repeat: 'x' },
    { kind: 'open', bbox: box(360, 49, 545, kind==='open'?500:392) }];
  if(kind==='fixed')body.faces.push({kind,bbox:box(360,411,545,483)});
  layout.accessories = [{ kind: 'seat', id: 'pad', parentId: body.id, bbox: box(360, 383, 545, 492) }];
  const refined = await refineFacadeLayout(layout, image, [], [], brief);
  expect(Math.abs(refined.accessories[0].bbox[3] * height / 1000 - 411)).toBeLessThan(3);
  expect(Math.abs(refined.blocks[0].observedClosureBottom! * height / 1000 - 483)).toBeLessThan(3);
  const planned = reconcilePhotoCaseworkLayout(refined, brief);
  expect(planned.blocks[0].faces.find(face => face.kind === 'drawer')?.proposal?.seatId).toBe('pad');
  expect(compileScene(compileFastCasework({ layout: planned, brief }).spec).motions?.filter(motion => motion.kind === 'drawer')).toHaveLength(1);
});
