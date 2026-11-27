import { expect, it } from 'vitest';
import { emptyDimensionSources, prepareCaseworkDimensions, reviewedCaseworkInput } from '../src/dimension-casework.js';
import type { FastPerception } from '../src/fast-perception.js';
import type { PhotoDimensionPerception } from '../src/photo-dimension-perception.js';
import { seatedCaseworkDepth } from '../src/seated-casework-depth.js';

const brief='Шкаф для верхней одежды с сиденьем, высота 2350 мм. Остальные размеры оцени по фото.';
const layout:FastPerception={visualImage:1,sources:[{image:1,role:'appearance'}],blocks:[{id:'case',kind:'cabinet',
  bbox:[30,35,930,976],dimensions:{depthMm:390},faces:[
    {kind:'door',bbox:[35,40,575,973],count:2,repeat:'x'},
    {kind:'open',bbox:[580,45,920,827]},
    {kind:'drawer',bbox:[580,825,920,973]},
  ],pockets:[{id:'pocket',shape:'inset',opening:[591,601,906,721],back:[613,621,888,711],evidence:'visual'}]}],accessories:[
    {id:'seat',parentId:'case',kind:'seat',bbox:[580,773,920,828]},
    {id:'hooks',parentId:'case',kind:'hooks',bbox:[591,251,900,405],count:3},
]};
const observation:Extract<PhotoDimensionPerception,{kind:'cabinet'}>={kind:'cabinet',subject:'Шкаф',sources:layout.sources,
  overview:{image:1,pose:'front',framing:'full',quad:[[20,30],[530,30],[530,660],[20,660]]}};
const sources={...emptyDimensionSources(),sizes:[{width:580,height:700}]};
const depth=(draft:ReturnType<typeof prepareCaseworkDimensions>)=>draft.groups[0].dimensions.find(row=>row.id==='depth')!;

it('предлагает глубину по месту для сиденья и кармана, когда фото дало лишь неподтверждённую подсказку',()=>{
  const estimated=depth(prepareCaseworkDimensions(layout,brief,sources,observation));
  expect(estimated.source).toBe('assumed');
  expect(estimated.valueMm).toBeGreaterThanOrEqual(480);
  expect(estimated.basis).toContain('сиденья 360 мм');
  expect(estimated.basis).toContain('кармана');
  const legible=structuredClone(layout);
  legible.blocks[0].pockets=[];
  expect(seatedCaseworkDepth(legible,legible.blocks[0],brief,[])).toBeUndefined();
});

it('учитывает оптически проверенный проём с подсветкой без выдуманной задней плоскости или полки', () => {
  const photographed = structuredClone(layout);
  const block = photographed.blocks[0], pocket = block.pockets![0];
  delete pocket.back;
  photographed.accessories.push({ id: 'strip', parentId: block.id, pocketId: pocket.id, kind: 'light', bbox: [591, 601, 906, 606] });
  expect(seatedCaseworkDepth(photographed, block, brief, [])).toBeUndefined();
  pocket.verifiedOpening = true;
  const estimate = depth(prepareCaseworkDimensions(photographed, brief, sources, observation));
  expect(estimate).toMatchObject({ source: 'assumed', basis: expect.stringContaining('полезной глубине сиденья') });
  expect(estimate.valueMm).toBeGreaterThanOrEqual(480);
  expect(depth(prepareCaseworkDimensions(photographed, brief + ' Глубина шкафа 455 мм.', sources, observation)))
    .toMatchObject({ source: 'user', valueMm: 455 });
});

it('сохраняет указанную и ранее подтверждённую глубину при одинаковой конструкции сиденья',()=>{
  const exact=prepareCaseworkDimensions(layout,brief+' Глубина шкафа 400 мм.',sources,observation);
  expect(depth(exact)).toMatchObject({source:'user',valueMm:400});
  const approximate=prepareCaseworkDimensions(layout,brief+' Примерная глубина шкафа 400 мм.',sources,observation);
  expect(depth(approximate)).toMatchObject({source:'estimated',valueMm:400});
  const saved=prepareCaseworkDimensions(layout,brief,sources,observation);
  const oldRow=depth(saved);
  Object.assign(oldRow,{valueMm:400,source:'assumed',basis:'Принята для эскизной сборки.'});
  expect(reviewedCaseworkInput(saved).layout.blocks[0].dimensions?.depthMm).toBe(400);
  expect(layout.blocks[0].dimensions?.depthMm).toBe(390);
});

it('сохраняет короткое сиденье и учитывает длину указанного ящика отдельно от кармана',()=>{
  const short=seatedCaseworkDepth(layout,layout.blocks[0],brief+' Глубина сиденья 260 мм.',[])!;
  expect(short.valueMm).toBeLessThan(420);
  expect(short.basis).toContain('260 мм');
  const long=seatedCaseworkDepth(layout,layout.blocks[0],brief+' Направляющие BOYARD СТАРТ DB8181Zn/500.',[])!;
  expect(long.valueMm).toBeGreaterThanOrEqual(535);
  expect(long.basis).toContain('направляющих 500 мм');
});

it('сохраняет оценку глубины по видимому ребру с масштабом от указанной высоты',()=>{
  const angled:typeof observation={...observation,overview:{...observation.overview,pose:'oblique'},productEdges:[
    {axis:'height',from:[20,30],to:[20,660],projection:'front-parallel',image:1,valueMm:2350,quote:'2350 мм'},
    {axis:'depth',from:[440,635],to:[548,608],projection:'front-parallel',image:1},
  ]};
  const measured=depth(prepareCaseworkDimensions(layout,brief,sources,angled));
  expect(measured).toMatchObject({source:'estimated',scale:{anchorId:'height'}});
  expect(measured.valueMm).toBeGreaterThan(395);
  expect(measured.valueMm).toBeLessThan(430);
});

it('не масштабирует ширину фронта как глубину и сохраняет подписанный размер изделия',()=>{
  const mistaken:typeof observation={...observation,productEdges:[
    {axis:'height',from:[20,30],to:[20,660],projection:'front-parallel',image:1,valueMm:2350,quote:'2350 мм'},
    {axis:'depth',from:[20,614],to:[572,614],projection:'front-parallel',image:1,axisInferred:true,
      valueMm:550,quote:'Глубина 550 мм'},
  ]};
  const guessed=prepareCaseworkDimensions(layout,brief,sources,mistaken);
  expect(depth(guessed)).toMatchObject({source:'assumed',basis:expect.stringContaining('глубине сиденья')});
  expect(guessed.snapshot.kind==='casework'&&guessed.snapshot.perception?.productEdges?.map(edge=>edge.axis)).toEqual(['height']);
  expect(depth(prepareCaseworkDimensions(layout,brief+' Глубина шкафа 550 мм.',sources,mistaken))).toMatchObject({
    source:'user',valueMm:550,
  });
  const shortSeat=depth(prepareCaseworkDimensions(layout,brief+' Глубина сиденья 260 мм.',sources,mistaken));
  expect(shortSeat).toMatchObject({source:'assumed',basis:expect.stringContaining('сиденья 260 мм')});
  expect(shortSeat.valueMm).toBeGreaterThan(260);
  const angled={...mistaken,overview:{...mistaken.overview,pose:'oblique' as const}};
  expect(depth(prepareCaseworkDimensions(layout,brief,sources,angled)).source).toBe('assumed');
});
