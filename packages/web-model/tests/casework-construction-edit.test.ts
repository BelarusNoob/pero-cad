import { describe, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import { editCaseworkConstruction, needsCaseworkSource } from '../src/casework-construction-edit.js';
import { verifyCaseworkConstruction } from '../src/casework-construction-check.js';
import { compileFastCasework, type CaseworkInput } from '../src/fast-casework.js';
import { buildReviewedCasework, emptyDimensionSources, prepareCaseworkDimensions } from '../src/dimension-casework.js';
import { designWebFurniture } from '../src/design-web-furniture.js';
import { compileScene } from '../src/scene.js';

const edit =
  'У всех ящиков ручки сделаны выборкой материала по верхней кромке. Переход от фасада к боковинам радиусный с обоих боков, радиус 24 мм.';
function chest(count = 3): CaseworkInput {
  return {
    brief: 'Комод. Габариты изделия 700 × 890 × 450 мм. Фасады — шпон дуба.',
    requestText: 'Габариты изделия 700 × 890 × 450 мм.',
    layout: {
      visualImage: 1,
      sources: [{ image: 1, role: 'appearance' }],
      blocks: [
        {
          id: 'case',
          name: 'Комод',
          kind: 'cabinet',
          bbox: [90, 80, 910, 920],
          faces: [{ kind: 'drawer', bbox: [147, 110, 853, 888], count, repeat: 'y', pull: { kind: 'edge' } }],
        },
      ],
      accessories: [],
    },
  };
}
describe('правки конструктивных особенностей корпусной мебели', () => {
  it('распознаёт функциональную жалобу и относительное скругление в обычной речи',()=>{
    for(const text of ['Конструкция ручек не годится. Нужна выемка, в которую входят пальцы, чтобы потянуть ящик.',
      'За верхнюю кромку ящика невозможно зацепиться рукой.', 'Скругление должно быть гораздо больше. На фото радиусный элемент занимает много места.',
      'Скругление не похоже на референс.']) expect(needsCaseworkSource(text)).toBe(true);
    for(const text of ['Как открыть такой ящик рукой?','Объясни, почему выемка меньше на фото.','Покажи список ящиков.'])
      expect(needsCaseworkSource(text)).toBe(false);
  });

  it('связывает просьбу о хвате и широкой щеке с сохранённой сборкой и фото без повторного планирования',async()=>{
    const source=chest(4),block=source.layout.blocks[0];
    block.faces[0].bbox=[173,110,827,888];
    block.frontCorners={kind:'front-to-side',round:true,radiusMm:28,evidence:'visual',sides:['left','right']};
    const width=500,height=600,data=Buffer.alloc(width*height*3,225);
    const fill=(x1:number,y1:number,x2:number,y2:number,tone:number)=>{
      for(let y=y1; y<y2; y++)data.fill(tone,(y*width+x1)*3,(y*width+x2)*3);
    };
    fill(50,36,450,558,100);fill(86,66,414,532,147);
    fill(85,66,87,532,65);fill(413,66,415,532,65);
    const raster=await sharp(data,{raw:{width,height,channels:3}}).png().toBuffer();
    const read=vi.fn(()=>{throw Error('Потребовалось лишнее обращение к модели');});
    const current=compileFastCasework(source).spec;
    const input={text:'Конструкция ручек не подходит. Должна быть выемка, в которую могут войти пальцы, чтобы потянуть ящик. Скругление должно быть гораздо больше. На референсе радиусный элемент занимает много места.',
      current,caseworkSource:source,images:[{source:'project' as const,mimeType:'image/png' as const,data:raster.toString('base64')}],history:[]};
    const result=await editCaseworkConstruction(input,read);
    if(result?.kind!=='propose'||!result.caseworkSource)throw Error(result?.text);
    expect(read).not.toHaveBeenCalled();
    expect(result.execution).toBe('local-parameters');
    expect(result.spec.modules[0].frontCorners!.radiusMm).toBeGreaterThan(50);
    const scene=compileScene(result.spec);
    expect(scene.motions?.filter(m=>m.kind==='drawer')).toHaveLength(4);
    expect(scene.panels.filter(p=>p.role==='drawer-front').every(p=>p.milling?.some(m=>m.face==='max'&&m.boundary==='edge-open'))).toBe(true);
    for(const [axis,expected] of [700,890,450].entries())expect(scene.bounds.max[axis]).toBeCloseTo(expected,4);
    const again=await editCaseworkConstruction({...input,text:'Увеличь скругление ещё больше, как на фото.',
      current:result.spec,caseworkSource:result.caseworkSource},read);
    expect(again?.kind).toBe('clarify');
    expect(read).not.toHaveBeenCalled();
    expect(source.layout.blocks[0].frontCorners?.radiusMm).toBe(28);
  });

  it('применяет указанную прибавку к текущему радиусу без нового фото',async()=>{
    const source=chest(4);
    source.layout.blocks[0].frontCorners={kind:'front-to-side',round:true,radiusMm:24};
    const read=vi.fn(),current=compileFastCasework(source).spec;
    for(const [text,radius] of [['Увеличь радиус перехода вдвое.',48],['Сделай скругление больше на 10 мм.',34],
      ['Уменьши радиус на 25%.',18]] as const){
      const r=await editCaseworkConstruction({text,current,caseworkSource:source,images:[],history:[]},read);
      expect(r?.kind==='propose'&&r.spec.modules[0].frontCorners?.radiusMm).toBe(radius);
    }
    expect(read).not.toHaveBeenCalled();
  });
  it('создаёт физические выборки и скругление на сохранённой компоновке, не расходуя токены на заданные операции', async () => {
    const base = chest(),
      current = compileFastCasework(base).spec,
      read = vi.fn();
    const result = await editCaseworkConstruction(
      { text: edit, current, caseworkSource: base, history: [], images: [] },
      read,
    );
    expect(result?.kind).toBe('propose');
    if (result?.kind !== 'propose') throw Error(result?.text);
    expect(read).not.toHaveBeenCalled();
    expect(result).toMatchObject({ preservedEnvelope: true, execution: 'local-parameters' });
    const scene = compileScene(result.spec);
    const movers = scene.panels.filter((p) => p.role === 'drawer-front');
    expect(movers).toHaveLength(3);
    expect(movers.every((p) => p.milling?.some((c) => c.boundary === 'edge-open'))).toBe(true);
    expect(scene.solids?.some((p) => p.role === 'handle')).toBe(false);
    expect(result.spec.modules[0].frontCorners?.radiusMm).toBe(24);
    expect(() =>
      verifyCaseworkConstruction(result.caseworkSource!.layout, edit, current, compileScene(current)),
    ).toThrow(/выборка|переход/u);
    const next = await editCaseworkConstruction(
      {
        text: 'Измени радиус перехода до 19 мм.',
        current: result.spec,
        caseworkSource: result.caseworkSource!,
        history: [],
        images: [],
      },
      read,
    );
    expect(next?.kind === 'propose' && next.spec.modules[0].frontCorners?.radiusMm).toBe(19);
    expect(
      next?.kind === 'propose' &&
        compileScene(next.spec)
          .panels.filter((p) => p.role === 'drawer-front')
          .every((p) => p.milling?.some((c) => c.boundary === 'edge-open')),
    ).toBe(true);
    if (next?.kind !== 'propose') throw Error(next?.text);
    const resized = await editCaseworkConstruction(
      {
        text: 'Увеличь ширину до 830 мм.',
        current: next.spec,
        caseworkSource: next.caseworkSource,
        images: [],
        history: [],
      },
      read,
    );
    expect(resized?.kind === 'propose' && resized.spec.modules[0]).toMatchObject({
      width: 830,
      frontCorners: { radiusMm: 19 },
    });
    expect(read).toHaveBeenCalledTimes(0);
  });

  it('сохраняет измеренную длину захвата, когда новое наблюдение сообщает только вид выборки', async () => {
    const base = chest(),
      block = base.layout.blocks[0];
    block.name = 'Пенал';
    block.faces = [
      {
        kind: 'door',
        count: 2,
        repeat: 'x',
        bbox: [100, 100, 900, 900],
        pull: { kind: 'recessed', bbox: [480, 590, 500, 880] },
      },
    ];
    base.brief = 'Пенал, ручки фрезерованные. Габариты изделия 700 × 1800 × 450 мм.';
    base.requestText = 'Габариты изделия 700 × 1800 × 450 мм.';
    const observation = structuredClone(base.layout);
    observation.blocks[0].faces[0].pull = { kind: 'recessed', milling: 'edge-open', openEdge: 'free' };
    const image = await sharp({ create: { width: 80, height: 150, channels: 3, background: '#ece5cf' } })
      .png()
      .toBuffer();
    const result = await editCaseworkConstruction(
      {
        text: 'Сверь по фото. На двух дверцах ручки сделаны фрезеровкой у смежных краёв.',
        caseworkSource: base,
        current: compileFastCasework(base).spec,
        history: [],
        images: [{ source: 'project', data: image.toString('base64'), mimeType: 'image/png' }],
      },
      async () => observation,
    );
    if (result?.kind !== 'propose') throw Error(result?.text);
    const faces = compileScene(result.spec).panels.filter((p) => p.role === 'front');
    expect(faces).toHaveLength(2);
    expect(
      faces.every((p) => p.milling?.[0].path.some((s) => s.type === 'line' && Math.abs(s.end[1] - s.start[1]) > 500)),
    ).toBe(true);
  });

  it('сопоставляет наблюдение с прежними деталями и игнорирует непрошенное изменение отделки и числа ящиков', async () => {
    const base = chest(4),
      current = compileFastCasework(base).spec;
    const observed = structuredClone(chest(2).layout);
    observed.blocks[0].id = 'other-id';
    observed.blocks[0].bbox = [25, 30, 980, 950];
    observed.finishes = { front: 'МДФ графит 18 мм' };
    observed.blocks[0].frontCorners = { round: true, kind: 'front-to-side' };
    const read = vi.fn().mockResolvedValue(observed);
    const result = await editCaseworkConstruction(
      {
        text: 'Исправь по референсу. ' + edit,
        current,
        history: [],
        caseworkSource: base,
        images: [{ data: 'already-loaded', mimeType: 'image/png', source: 'project' }],
      },
      read,
    );
    expect(read).toHaveBeenCalledTimes(1);
    if (result?.kind !== 'propose') throw Error(result?.text);
    expect(result.caseworkSource?.layout.blocks[0].id).toBe('case');
    const scene = compileScene(result.spec),
      before = compileScene(current);
    expect(scene.motions?.filter((m) => m.kind === 'drawer')).toHaveLength(4);
    expect(scene.panels.find((p) => p.role === 'drawer-front')?.materialId).toBe(
      before.panels.find((p) => p.role === 'drawer-front')?.materialId,
    );
  });

  it('правка к открытой карточке меняет конструкцию и сохраняет её для локального подтверждения', async () => {
    const source = chest();
    const pending = prepareCaseworkDimensions(source.layout, source.brief, emptyDimensionSources());
    const result = await designWebFurniture({
      text: edit,
      current: null,
      images: [],
      history: [],
      dimensionReview: { action: 'revise', draft: pending },
    });
    expect(result.kind).toBe('clarify');
    if (result.kind !== 'clarify' || !result.dimensionReview) throw Error(result.text);
    expect(result.dimensionReview.groups).toEqual(pending.groups);
    const accepted = buildReviewedCasework(result.dimensionReview);
    expect(accepted.spec.modules[0].frontCorners?.radiusMm).toBe(24);
    expect(
      compileScene(accepted.spec)
        .panels.filter((p) => p.role === 'drawer-front')
        .every((p) => p.milling?.[0].boundary === 'edge-open'),
    ).toBe(true);
  });

  it('сверяет спорный фото-проём с уже определённым отсеком без повторного запроса к модели', async () => {
    const source: CaseworkInput = {
      brief: 'Шкаф с открытой секцией под шпон дуба. LED 3000 К.',
      requestText: 'Габариты изделия 1200 × 2000 × 420 мм.',
      layout: {
        visualImage: 1, sources: [{image: 1, role: 'appearance'}],
        blocks: [{id: 'hall', name: 'Шкаф', kind: 'cabinet', bbox: [50,50,950,950], faces: [
          {kind:'door',bbox:[50,50,600,950]}, {kind:'open',bbox:[600,50,950,780]},
          {kind:'drawer',bbox:[600,790,950,950],pull:{kind:'push'}},
        ], pockets:[{id:'p',shape:'inset',opening:[625,390,925,530]}]}],
        accessories:[
          {id:'lamp',parentId:'hall',kind:'light',bbox:[628,389,925,397],pocketId:'p'},
          {id:'pad',parentId:'hall',kind:'seat',bbox:[610,730,940,778],projection:'flush'},
        ],
      },
    };
    const observed=structuredClone(source.layout);
    observed.blocks[0].pockets=[{id:'bad1',shape:'inset',opening:[100,120,350,300]},
      {id:'bad2',shape:'inset',opening:[240,140,480,330]}];
    const read=vi.fn().mockResolvedValue(observed);
    const result=await editCaseworkConstruction({caseworkSource:source,current:compileFastCasework(source).spec,history:[],
      images:[{source:'project',mimeType:'image/png',data:''}],
      text:'Исправь по исходному фото. Шкаф подвесной, без цоколя. Ниша утоплена в двойной стенке, сиденье доходит до её передней плоскости.'},read);
    expect(read).toHaveBeenCalledTimes(1);
    if(result?.kind!=='propose')throw Error(result?.text);
    const scene=compileScene(result.spec);
    expect(scene.bounds.min[1]).toBeGreaterThan(0);
    expect(scene.panels.some(p=>p.name==='Передняя стенка кармана')).toBe(true);
    expect(scene.panels.some(p=>p.name==='Нижний откос кармана')).toBe(true);
    expect(scene.bounds.max[2]-scene.bounds.min[2]).toBeCloseTo(420,2);
  });

  it.each(['', ' Сохрани габариты, крючки и подсветку.'])('сохраняет крепления при изменении кармана и типа опоры%s', async keep => {
    const source: CaseworkInput = {
      brief: 'Шкаф с открытой секцией под шпон дуба. LED 3000 К.',
      requestText: 'Габариты изделия 1200 × 2000 × 540 мм.',
      layout: { visualImage: 1, sources: [{ image: 1, role: 'appearance' }], blocks: [{
        id:'hall', name:'Шкаф', kind:'cabinet', bbox:[50,50,950,950],
        mounting:{support:'unknown',evidence:'visual',floorBand:[50,950,950,991]},
        faces:[{kind:'door',bbox:[50,50,600,950],count:2,repeat:'x'},{kind:'open',bbox:[600,50,950,780]},
          {kind:'drawer',bbox:[600,790,950,950],pull:{kind:'push'}}],
        pockets:[{id:'p',shape:'inset',opening:[625,390,925,530]}],
      }], accessories:[
        {id:'lamp',parentId:'hall',kind:'light',bbox:[628,389,925,397],pocketId:'p'},
        {id:'pad',parentId:'hall',kind:'seat',bbox:[610,730,940,778],projection:'flush'},
        {id:'row',parentId:'hall',kind:'hooks',count:2,bbox:[685,195,880,224]},
      ] },
    };
    const observed = structuredClone(source.layout);
    observed.blocks[0].mounting = {support:'wall',gap:[50,950,950,999],evidence:'visual'};
    observed.blocks[0].pockets![0].opening = [625,375,925,527];
    const row = observed.accessories.find(item => item.kind === 'hooks')!;
    Object.assign(row, { count:3, bbox:[668,198,895,228] });
    const current = compileFastCasework(source).spec, before = compileScene(current);
    const read = vi.fn().mockResolvedValue(observed);
    const outcome = await editCaseworkConstruction({caseworkSource:source,current,previousScene:before,history:[],
      images:[{source:'project',mimeType:'image/png',data:''}],
      text:'Исправь по фото. Шкаф подвесной, без цоколя. Ниша в двойной стенке. На двух дверцах ручки образованы фрезеровкой у смежных краёв створок. Убери выступающую полку.'+keep},read);
    if(outcome?.kind!=='propose') throw Error(outcome?.text);
    const positions = (spec: typeof current) => compileScene(spec).solids?.filter(item => item.name.startsWith('Крючок '))
      .map(({ id,min,max })=>({ id,min,max }));
    expect(positions(current)).toHaveLength(2);
    expect(positions(outcome.spec)).toEqual(positions(current));
    expect(outcome.caseworkSource?.layout.accessories.find(item => item.id === 'row')).toEqual(source.layout.accessories.at(-1));
    expect(outcome.caseworkSource?.layout.blocks[0].mounting?.support).toBe('wall');
    expect(outcome.caseworkSource?.layout.blocks[0].pockets?.[0]).toMatchObject({ shape: 'inset', wallLayers: 2 });
  });
});
