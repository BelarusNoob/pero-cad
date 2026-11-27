import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { emptyDimensionSources, prepareCaseworkDimensions } from '../src/dimension-casework.js';
import { refineConstructionDetails, refineFacadeLayout } from '../src/fast-appearance.js';
import { compileFastCasework } from '../src/fast-casework.js';
import { reconcilePhotoCaseworkLayout, underSeatDrawerAssumptions } from '../src/fast-casework-observation.js';
import { fastPerceptionSchema } from '../src/fast-perception.js';
import { measuredDoorJoint } from '../src/photo-seated-cabinet.js';
import { compileScene } from '../src/scene.js';

const imageSize = { width: 620, height: 760 };
const box = (...points: [number, number, number, number]) => points.map((point, i) =>
  Math.round(1000 * point / (i % 2 ? imageSize.height : imageSize.width))) as typeof points;
const drawing = (lit = false, staggered = false, upholstery = true, cropped = false, pocketReturn?: 'lining' | 'different', separateFacing = false) =>
  sharp(Buffer.from('<svg viewBox="0 0 620 760" width="620" height="760">' +
  '<path d="M0 0H620V760H0Z" fill="#dfd8ce"/><path d="M0 712H620V760H0Z" fill="#ada397"/>' +
  `<path d="M580 30H620V740H580Z" fill="#292622"/><path d="M${cropped?0:38} 25H399V676H${cropped?0:38}Z" fill="#aaa093"/>` +
  '<path d="M217 25H220V676H217Z" fill="#555045"/><path d="M399 44H533V675H399Z" fill="#825e43"/>' +
  `<path d="M399 580H551V620H399Z" fill="${upholstery ? '#c0b6ae' : '#876046'}"/><path d="M399 620H551V676H399Z" fill="#876046"/>` +
  '<path d="M38 676H530V712H38Z" fill="#6b4731"/>' +
  (staggered ? '<path d="M416 168h6v29h-6zm39 0h6v29h-6zm39 0h6v29h-6zm-59 85h6v29h-6zm40 0h6v29h-6z" fill="#e6b986"/>' :
    '<path d="M421 171H427V195H421ZM489 171H495V195H489Z" fill="#c4996c"/>') +
  (lit ? '<path d="M399 433H533V453H399Z" fill="#dfad73"/>' : '') +
  (pocketReturn ? '<defs><linearGradient id="pocket" x2="0" y2="1" gradientUnits="objectBoundingBox">' +
    '<stop stop-color="#deaf79"/><stop offset="1" stop-color="#79553e"/></linearGradient></defs>' +
    '<path d="M399 434H533V491H399Z" fill="url(#pocket)"/><path d="M399 491H533V496H399Z" fill="#cd9b6d"/>' +
    (pocketReturn === 'different' ? '<path d="M399 496H533V580H399Z" fill="#839098"/>' : '') : '') +
  (separateFacing ? '<path d="M399 315H533V431H399Z" fill="#3d2e27"/>' : '') +
  '</svg>')).png().toBuffer();

const labels = (distinctDoor = false) => fastPerceptionSchema.parse({ visualImage: 1,
  sources: [{ image: 1, role: 'appearance' }], blocks: [{ id: 'case', kind: 'cabinet', name: 'Шкаф с сиденьем',
    bbox: box(33, 20, 585, 709), mounting: { support: 'plinth' }, faces: [
      { kind: 'door', bbox: box(37, 29, 224, 662) }, { kind: 'door', bbox: box(220, 28, 410, 693) },
      { kind: distinctDoor ? 'door' : 'fixed', bbox: box(401, 46, 537, 412), basis: distinctDoor ? 'Закрытая дверца' : 'Задняя панель с крючками' },
      { kind: 'open', bbox: box(402, 404, 533, 574) }, { kind: 'open', bbox: box(402, 529, 549, 638) },
      { kind: 'drawer', bbox: box(403, 620, 552, 669) },
    ] }], accessories: [
      { id: 'seat', kind: 'seat', parentId: 'case', bbox: box(401, 577, 552, 619) },
      { id: 'hooks', kind: 'hooks', parentId: 'case', bbox: box(416, 162, 504, 205), count: 2 },
      { id: 'floor-band', kind: 'panel', parentId: 'case', bbox: box(38, 676, 531, 713) },
    ] });

describe('Наблюдаемая передняя плоскость шкафа с сиденьем', () => {
  it('отделяет проём от перекрывающихся аннотаций и измеряет корпус по двум передним границам', async () => {
    const layout = await refineFacadeLayout(labels(), await drawing(), [], [], 'Шкаф 2400 мм в высоту.');
    const [block] = layout.blocks;
    expect(block.photoFrontAspect).toBeCloseTo((551 - 38) / (676 - 25), 2);
    expect(block.faces.filter(face => face.kind === 'open')).toHaveLength(1);
    expect(block.faces.some(face => face.kind === 'fixed')).toBe(false);
    expect(block.mounting).toMatchObject({ support: 'unknown' });
    expect(layout.accessories.some(item => item.id === 'floor-band')).toBe(false);
    expect(layout.accessories.find(item => item.id === 'hooks')?.count).toBe(2);
    const sources = { ...emptyDimensionSources(), sizes: [imageSize] };
    const inferred = prepareCaseworkDimensions(layout, 'Шкаф 2400 мм в высоту.', sources);
    const proposed = inferred.groups[0].dimensions.find(row => row.id === 'width');
    expect(proposed).toMatchObject({ source: 'estimated', scale: { anchorId: 'height' } });
    expect(proposed!.valueMm).toBeGreaterThan(1830);
    const authored = prepareCaseworkDimensions(layout, 'Размер 1760 × 2400 × 520 мм.', sources);
    expect(authored.groups[0].dimensions.find(row => row.id === 'width')).toMatchObject({ valueMm: 1760, source: 'user' });
  });

  it('сохраняет общий шов и границы двух створок после независимого измерения тёмной полосы',async()=>{
    const registered=await refineFacadeLayout(labels(),await drawing(),[],[]);
    const [body]=registered.blocks, [left,right]=body.faces.filter(face=>face.kind==='door');
    expect(body.photoFrontAspect).toBeDefined();
    expect(left.bbox[2]).toBe(right.bbox[0]);
    expect(Math.abs(left.bbox[2]*imageSize.width/1000-218.5)).toBeLessThan(.4);
    for(const leaf of [left,right])expect([leaf.bbox[1],leaf.bbox[3]]).toEqual([body.bbox[1],body.bbox[3]]);
  });

  it('уточняет наружный край только при совпадении трёх полос и видимой смене поверхности',()=>{
    const width=80,height=150;
    const raster=(kind:'joint'|'shadow'|'solid'|'sloped')=>{
      const data=Buffer.alloc(width*height*3);
      for(let y=0;y<height;y++){
        const edge=kind==='sloped'?(y<55?34:y<96?37:40):37;
        for(let x=0;x<width;x++){
          const shade=kind!=='solid'&&x===edge?72:kind==='shadow'||x>=edge?148:213;
          const offset=(y*width+x)*3;
          data.fill(shade,offset,offset+3);
        }
      }
      return {data,width,height};
    };
    const halfDepth=36.5+(213-(148+72)/2)/(213-72);
    expect(measuredDoorJoint(raster('joint'),35,12,137,'left')).toBeCloseTo(halfDepth,4);
    expect(measuredDoorJoint(raster('joint'),38,12,137,'left')).toBeCloseTo(halfDepth,4);
    expect(measuredDoorJoint(raster('shadow'),35,12,137)).toBeCloseTo(37.5,4);
    for(const kind of ['shadow','solid','sloped'] as const)
      expect(measuredDoorJoint(raster(kind),35,12,137,'left'),kind).toBe(35);
  });

  it('отделяет потолочную отметку от измеренной спинки, сохраняя её круглый светильник, ленту и крючки', async () => {
    const input = labels();
    input.accessories.push({ id: 'upper-spot', kind: 'light', fixture: 'round-flush', parentId: 'case',
      bbox: box(458, 27, 480, 41), basis: 'Светильник в потолке' },
    { id: 'back-spot', kind: 'light', fixture: 'round-flush', parentId: 'case',
      bbox: box(458, 115, 480, 137), basis: 'Круглая линза на вертикальной облицовке' },
    { id: 'strip', kind: 'light', parentId: 'case', bbox: box(400, 433, 533, 444) });
    const photo = await drawing(true);
    const brief = 'Шкаф 1830 × 2400 × 510 мм. LED 3000 К.';
    const registered = await refineFacadeLayout(input, photo, [], [], brief);
    expect(registered.blocks[0].photoFrontAspect).toBeDefined();
    expect(registered.accessories.filter(item => item.kind === 'light').map(item => item.id)).toEqual(['back-spot', 'strip']);
    expect(registered.accessories.filter(item => item.kind === 'hooks').map(item => item.count)).toEqual([2]);
    const scene = compileScene(compileFastCasework({ layout: registered, brief }).spec);
    expect(scene.solids!.filter(part => part.role === 'lighting').map(part => part.id).sort()).toEqual(['back-spot/solid', 'strip/solid']);
    expect(scene.solids!.filter(part => part.role === 'light-cover')).toHaveLength(1);
    expect(scene.solids!.filter(part => part.name.startsWith('Крючок '))).toHaveLength(2);

    const reread=structuredClone(registered);
    reread.accessories.push({...input.accessories.find(item=>item.id==='upper-spot')!,
      bbox:box(458,27,480,47),basis:'Светлая линза у верхней грани шкафа',pocketId:'opening'});
    const applied=await refineConstructionDetails(reread,photo,{lighting:true,brief});
    expect(applied.accessories).toEqual(registered.accessories);

    const specified = await refineFacadeLayout(input, photo, [], [], brief + ' Нужен круглый встроенный светильник в потолке ниши.');
    expect(specified.accessories.some(item => item.id === 'upper-spot')).toBe(true);
  });

  it('сохраняет действительно распознанную самостоятельную створку и точный видимый цоколь', async () => {
    const original = await drawing();
    const separate = await refineFacadeLayout(labels(true), original, [], []);
    expect(separate.blocks[0].photoFrontAspect).toBeUndefined();
    expect(separate.blocks[0].faces.filter(face => face.kind === 'door')).toHaveLength(3);
    const measured = labels();
    measured.blocks[0].dimensions = { plinthMm: 85 };
    const explicit = await refineFacadeLayout(measured, original, [], []);
    expect(explicit.blocks[0].photoFrontAspect).toBeUndefined();
    expect(explicit.blocks[0].dimensions?.plinthMm).toBe(85);
  });

  it('восстанавливает боковую кромку внутри кадра при ошибочной кадрировке до самого края',async()=>{
    const original=labels(), [body]=original.blocks;
    body.bbox[0]=0;
    body.faces[0].bbox[0]=0;
    const found=await refineFacadeLayout(original,await drawing(),[],[]);
    expect(found.blocks[0].bbox[0]).toBeCloseTo(box(38,0,0,0)[0],-1);
    expect(found.blocks[0].photoFrontAspect).toBeCloseTo((551-38)/(676-25),2);
    const cropped=await refineFacadeLayout(original,await drawing(false,false,true,true),[],[]);
    expect(cropped.blocks[0].photoFrontAspect).toBeUndefined();
  });

  it('привязывает крючки к облицовке после чтения ткани внутри общей рамки сиденья и фасада', async () => {
    const original = labels();
    original.accessories.find(item => item.kind === 'seat')!.bbox = box(401, 577, 552, 675);
    const projected = await refineFacadeLayout(original, await drawing(), [], []);
    const [block] = projected.blocks;
    const seat = projected.accessories.find(item => item.kind === 'seat')!;
    const hooks = projected.accessories.find(item => item.kind === 'hooks')!;
    const open = block.faces.find(face => face.kind === 'open')!;
    expect(block.photoFrontAspect).toBeDefined();
    expect(seat.bbox[3]).toBeCloseTo(box(0, 0, 0, 620)[3], -1);
    expect(open.bbox[1]).toBeLessThan(hooks.bbox[1]);
    expect(open.bbox[3]).toBeGreaterThan(hooks.bbox[3]);
    expect(block.faces.some(face => face.kind === 'fixed')).toBe(false);

    const uncertain = await refineFacadeLayout(original, await drawing(false, false, false), [], []);
    expect(uncertain.blocks[0].photoFrontAspect).toBeUndefined();
    expect(uncertain.blocks[0].faces.some(face => face.kind === 'fixed')).toBe(true);
  });

  it('восстанавливает положение ткани у единственного ящика при смещённой метке сиденья', async () => {
    const original=labels();
    original.accessories.find(item=>item.kind==='seat')!.bbox=box(401,516,552,559);
    original.blocks[0].faces.find(face=>face.kind==='drawer')!.bbox=box(403,522,552,669);
    const registered=await refineFacadeLayout(original,await drawing(),[],[]);
    expect(registered.blocks[0].photoFrontAspect).toBeDefined();
    const seat=registered.accessories.find(item=>item.kind==='seat')!;
    expect(Math.abs(seat.bbox[1]*imageSize.height/1000-580)).toBeLessThan(4);
    expect(Math.abs(seat.bbox[3]*imageSize.height/1000-620)).toBeLessThan(4);
  });

  it('объединяет фрагмент одной облицовки ниже крючков и сохраняет независимый нижний фасад', async () => {
    const original = labels();
    const [block] = original.blocks;
    block.faces[2].bbox = box(401, 240, 537, 420);
    block.faces[2].basis = 'Нижняя панель той же открытой секции';
    block.faces.push({ kind: 'open', bbox: box(401, 44, 537, 240) });
    const refined = await refineFacadeLayout(original, await drawing(), [], []);
    expect(refined.blocks[0].photoFrontAspect).toBeDefined();
    expect(refined.blocks[0].faces.map(face => face.kind)).toEqual(['door', 'door', 'open', 'drawer']);
    expect(refined.accessories.some(item => item.kind === 'seat')).toBe(true);
  });

  it('разрешает двойную аннотацию сплошной панели только при видимой подсветке и сиденье в том же проёме', async () => {
    const original = labels();
    const [block] = original.blocks;
    block.faces[2] = { kind: 'fixed', bbox: box(401, 419, 537, 660) };
    block.faces.splice(3, 2, { kind: 'open', bbox: box(401, 45, 537, 619) });
    original.accessories.push({ id: 'aperture-led', kind: 'light', parentId: 'case', bbox: box(401, 429, 537, 448) });
    const seen = await refineFacadeLayout(original, await drawing(true), [], []);
    expect(seen.blocks[0].photoFrontAspect).toBeDefined();
    expect(seen.blocks[0].faces.some(face => face.kind === 'fixed')).toBe(false);
    const uncertain = await refineFacadeLayout(original, await drawing(), [], []);
    expect(uncertain.blocks[0].faces.some(face => face.kind === 'fixed')).toBe(true);
  });

  it('отделяет фасад от непрерывной облицовки между крючками и подтверждённым освещённым проёмом', async () => {
    const input = labels(), [block] = input.blocks;
    block.faces.splice(2, 3,
      { kind: 'open', bbox: box(401, 44, 537, 315) },
      { kind: 'fixed', bbox: box(401, 315, 537, 425) },
      { kind: 'open', bbox: box(401, 425, 537, 619) });
    block.pockets = [{ id: 'inset', shape: 'uncertain', opening: box(401, 432, 537, 497) }];
    input.accessories.push({ id: 'light', parentId: block.id, pocketId: 'inset', kind: 'light', bbox: box(401, 431, 534, 442) },
      { id: 'sill', parentId: block.id, pocketId: 'inset', kind: 'shelf', projection: 'flush', bbox: box(401, 490, 534, 499) });
    const brief = 'Шкаф с сиденьем, высота 2400 мм. LED 3000 К.';
    const matched = await refineFacadeLayout(input, await drawing(false, false, true, false, 'lining'), [], [], brief);
    expect(matched.blocks[0].pockets).toEqual([expect.objectContaining({ verifiedOpening: true })]);
    expect(matched.blocks[0].photoFrontAspect).toBeDefined();
    expect(matched.blocks[0].faces.map(face => face.kind)).toEqual(['door', 'door', 'open', 'drawer']);

    const separate = await refineFacadeLayout(input, await drawing(false, false, true, false, 'lining', true), [], [], brief);
    expect(separate.blocks[0].faces.some(face => face.kind === 'fixed')).toBe(true);
    const authored = await refineFacadeLayout(input, await drawing(false, false, true, false, 'lining'), [], [],
      brief + ' Отдельная глухая панель над карманом.');
    expect(authored.blocks[0].faces.some(face => face.kind === 'fixed')).toBe(true);
  });

  it('совмещает обе части одной облицовки вокруг подтверждённого кармана и оставляет крючки внутри корпуса', async () => {
    const original = labels(), [block] = original.blocks;
    block.faces[2].bbox = box(401, 46, 537, 429);
    block.faces.splice(3, 2, { kind: 'open', bbox: box(401, 429, 537, 504) },
      { kind: 'fixed', bbox: box(401, 504, 537, 583), basis: 'Панель под проёмом' },
      { kind: 'open', bbox: box(401, 569, 549, 625) });
    original.accessories.push(
      { id: 'lining', parentId: 'case', kind: 'panel', bbox: box(400, 47, 535, 429), basis: 'Задняя облицовка' },
      { id: 'light', parentId: 'case', kind: 'light', bbox: box(400, 430, 534, 440) },
      { id: 'sill', parentId: 'case', kind: 'shelf', bbox: box(400, 490, 534, 499) },
    );
    const brief = 'Шкаф с открытой нишей. Открытая часть — шпон дуба. LED 3000 К.';
    const matching = await drawing(false, false, true, false, 'lining');
    const result = await refineFacadeLayout(original, matching, [], [], brief);
    expect(result.blocks[0].photoFrontAspect).toBeDefined();
    expect(result.blocks[0].pockets).toHaveLength(1);
    expect(result.blocks[0].faces.map(face => face.kind)).toEqual(['door', 'door', 'open', 'drawer']);
    result.blocks[0].dimensions = { widthMm: 1830, heightMm: 2400, depthMm: 510 };
    const { spec } = compileFastCasework({ layout: result, brief });
    const scene = compileScene(spec);
    expect(scene.bounds.max[2]).toBe(510);
    expect(scene.panels.some(part => part.name === 'Настенная панель')).toBe(false);
    const lining = scene.panels.filter(part => part.name === 'Передняя стенка кармана');
    expect(lining.length).toBeGreaterThanOrEqual(2);
    const hooks = scene.solids!.filter(part => part.name.startsWith('Крючок '));
    expect(hooks).toHaveLength(2);
    expect(hooks.every(part => part.moduleId === 'case' &&
      lining.some(panel => Math.abs(part.max[2] - panel.min[2]) < .01))).toBe(true);

    const different = await drawing(false, false, true, false, 'different');
    for (const [image, request] of [[different, brief], [matching, brief + ' Отдельная панель под карманом.']] as const) {
      const guarded = await refineFacadeLayout(original, image, [], [], request);
      expect(guarded.blocks[0].faces.some(face => face.kind === 'fixed' && face.basis === 'Панель под проёмом')).toBe(true);
    }
  });

  it('привязывает оба ряда к одной облицовке, когда её участки ошибочно записаны отдельными фасадами',async()=>{
    const input=labels(),[body]=input.blocks;
    body.faces.splice(2,3,
      {kind:'open',bbox:box(401,490,537,619),openingCell:true},
      {kind:'fixed',bbox:box(401,315,537,432)},
      {kind:'open',bbox:box(401,432,537,490),openingCell:true},
      {kind:'fixed',bbox:box(401,46,537,315)});
    body.dimensions={widthMm:1830,heightMm:2400,depthMm:510};
    const upper=input.accessories.find(item=>item.kind==='hooks')!;
    Object.assign(upper,{id:'a19',count:3,parentId:'p06',bbox:box(418,169,494,198)});
    input.accessories.unshift({id:'a02',kind:'hooks',parentId:'p06',count:2,bbox:box(437,252,483,282)});
    input.accessories.push({id:'p06',kind:'panel',parentId:body.id,bbox:box(403,47,535,431)},
      {id:'l18',kind:'light',parentId:body.id,bbox:box(401,430,534,440)},
      {id:'s21',kind:'shelf',parentId:body.id,bbox:box(401,490,534,499)});
    const before=structuredClone(input);
    const brief='Шкаф 1830 × 2400 × 510 мм. Открытая часть — шпон дуба. Ящики — 1 шт BOYARD СТАРТ. LED 3000 К. Крючков 5 шт.';
    const photo=await drawing(false,true,true,false,'lining');
    const layout=await refineFacadeLayout(input,photo,[],[],brief);
    expect(input).toEqual(before);
    expect(layout.blocks[0].dimensions).toEqual(body.dimensions);
    expect(layout.blocks[0].faces.map(face=>face.kind)).toEqual(['door','door','open','drawer']);
    const rows=layout.accessories.filter(item=>item.kind==='hooks').sort((a,b)=>a.bbox[1]-b.bbox[1]);
    expect(rows.map(row=>[row.count,row.parentId])).toEqual([[3,body.id],[2,body.id]]);
    const spec=compileFastCasework({layout,brief}).spec, scene=compileScene(spec);
    expect(scene.bounds.max.map((maximum,i)=>maximum-scene.bounds.min[i])).toEqual([1830,2400,510]);
    expect(scene.motions?.map(motion=>motion.kind).sort()).toEqual(['door','door','drawer']);
    const hooks=scene.solids!.filter(part=>part.name.startsWith('Крючок '));
    const cover=scene.panels.filter(part=>part.name==='Передняя стенка кармана');
    expect(hooks).toHaveLength(5);
    expect(hooks.every(hook=>cover.some(panel=>hook.moduleId===body.id&&Math.abs(hook.max[2]-panel.min[2])<.01&&
      hook.min[0]>=panel.min[0]&&hook.max[0]<=panel.max[0]&&hook.min[1]>=panel.min[1]&&hook.max[1]<=panel.max[1]))).toBe(true);
    expect(scene.panels.some(part=>part.name==='Планка вешалки'||part.name==='Настенная панель')).toBe(false);

    const obscured=await drawing(false,false,true,false,'lining');
    const split=await drawing(false,true,true,false,'lining',true);
    const separate=structuredClone(input);
    const wall={id:'p07',kind:'panel' as const,parentId:body.id,bbox:box(566,91,610,312)};
    const external={id:'a22',kind:'hooks' as const,parentId:wall.id,bbox:box(572,136,601,157),count:1};
    separate.accessories.push(wall,external);
    const withWall=await refineFacadeLayout(separate,photo,[],[],brief.replace('Крючков 5 шт.',''));
    expect(withWall.blocks[0].photoFrontAspect).toBeDefined();
    expect(withWall.accessories.find(part=>part.id===external.id)).toEqual(external);
    expect(withWall.accessories.find(part=>part.id===wall.id)).toEqual(wall);
    for(const [view,request] of [[obscured,brief],[split,brief],[photo,brief+' Отдельная глухая панель над карманом.']] as const){
      const preserved=await refineFacadeLayout(input,view,[],[],request);
      expect(preserved.blocks[0].faces.filter(face=>face.kind==='fixed')).toHaveLength(2);
      expect(preserved.accessories.filter(part=>part.kind==='hooks')).toEqual(input.accessories.filter(part=>part.kind==='hooks'));
    }
  });

  it.each(['фасады', 'панели и вспомогательный проём'] as const)('восстанавливает опору из фото при неполной разметке (%s)', async shape => {
    const input = labels(), [body] = input.blocks;
    body.faces = body.faces.filter(face => face.kind === 'door' || face.kind === 'drawer');
    const bands = [box(400, 44, 538, 315), box(400, 315, 538, 431)];
    if (shape === 'фасады') body.faces.push(...bands.map(bbox => ({kind:'fixed' as const,bbox})));
    else {
      body.faces.push({kind:'open',bbox:box(402,501,536,619)});
      input.accessories.push({kind:'panel',id:'rough-upper',parentId:body.id,bbox:bands[0]},
        {kind:'panel',id:'rough-lower',parentId:body.id,bbox:bands[1]});
    }
    const attached = shape === 'фасады' ? body.id : 'rough-upper';
    const upper = input.accessories.find(item => item.kind === 'hooks')!;
    Object.assign(upper, {id:'first-two',parentId:attached,count:2,bbox:box(412,167,466,198)});
    input.accessories.push({kind:'hooks',id:'a-third-single',parentId:attached,count:1,bbox:box(485,167,506,207)},
      {kind:'hooks',id:'second-row',parentId:attached,count:2,bbox:box(432,250,485,283)},
      {kind:'light',id:'header-light',parentId:body.id,pocketId:'upper-pocket',bbox:box(400,433,534,447)},
      {kind:'shelf',id:'sill',parentId:body.id,pocketId:'upper-pocket',bbox:box(400,489,534,497)});
    body.pockets = [{id:'upper-pocket',shape:'uncertain',opening:box(401,432,534,490)},
      {id:'lower-bay-marker',shape:'uncertain',opening:box(401,497,534,580)}];
    const brief = 'Шкаф 1830 × 2400 × 510 мм. Открытая часть — шпон дуба. Ящики — 1 шт BOYARD СТАРТ. LED 3000 К.';
    const original = structuredClone(input);
    const photo = await drawing(false,true,true,false,'lining');
    const registered = await refineFacadeLayout(input,photo,[],[],brief);
    expect(input).toEqual(original);
    expect(registered.blocks[0].faces.map(face=>face.kind)).toEqual(['door','door','open','drawer']);
    expect(registered.accessories.filter(part=>part.kind==='hooks').sort((a,b)=>a.bbox[1]-b.bbox[1])
      .map(part=>[part.count,part.parentId])).toEqual([[3,body.id],[2,body.id]]);
    expect(registered.accessories.some(part=>part.id.startsWith('rough-'))).toBe(false);
    const scene=compileScene(compileFastCasework({layout:registered,brief}).spec);
    const hooks=scene.solids!.filter(part=>part.name.startsWith('Крючок '));
    const visibleBack=scene.panels.filter(part=>part.name==='Передняя стенка кармана');
    expect(hooks).toHaveLength(5);
    expect(hooks.every(hook=>visibleBack.some(panel=>hook.moduleId===body.id&&Math.abs(hook.max[2]-panel.min[2])<.01&&
      hook.min[0]>=panel.min[0]&&hook.max[0]<=panel.max[0]&&hook.min[1]>=panel.min[1]&&hook.max[1]<=panel.max[1]))).toBe(true);

    const explicit=await refineFacadeLayout(input,photo,[],[],brief+' Здесь отдельная глухая панель.');
    expect(explicit.blocks[0].photoFrontAspect).toBeUndefined();
    const interrupted=await refineFacadeLayout(input,await drawing(false,true,true,false,'lining',true),[],[],brief);
    expect(interrupted.blocks[0].photoFrontAspect).toBeUndefined();
    const noFittings=await refineFacadeLayout(input,await drawing(false,false,true,false,'lining'),[],[],brief);
    expect(noFittings.blocks[0].photoFrontAspect).toBeUndefined();
  });

  it('крепит отдельный ряд к явно заданной доске перед спинкой и защищает проём кармана', async () => {
    const input=labels(), [block]=input.blocks;
    block.faces[2].bbox=box(401,46,537,429);
    block.faces.splice(3,2,{kind:'open',bbox:box(401,429,537,504)},
      {kind:'fixed',bbox:box(401,504,537,583),basis:'Панель под проёмом'},{kind:'open',bbox:box(401,569,549,625)});
    input.accessories.push({id:'backing',parentId:block.id,kind:'panel',bbox:box(400,47,535,429),basis:'Задняя облицовка'},
      {id:'header',parentId:block.id,kind:'light',bbox:box(400,430,534,440)},
      {id:'sill',parentId:block.id,kind:'shelf',bbox:box(400,490,534,499)});
    const brief='Шкаф 1830 × 2400 × 510 мм. Открытая часть — шпон дуба. LED 3000 К. Два крючка.';
    const layout=await refineFacadeLayout(input,await drawing(false,false,true,false,'lining'),[],[],brief);
    expect(layout.blocks[0].photoFrontAspect).toBeDefined();
    layout.blocks[0].dimensions={widthMm:1830,heightMm:2400,depthMm:510};
    const mount={id:'separate-rail',kind:'panel' as const,parentId:block.id,bbox:box(409,151,507,220),
      thicknessMm:12,projection:'projecting' as const,basis:'Отдельная монтажная доска'};
    layout.accessories.push(mount);
    layout.accessories.find(item=>item.id==='hooks')!.parentId=mount.id;
    const scene=compileScene(compileFastCasework({layout,brief}).spec);
    const board=scene.panels.find(part=>part.name==='Монтажная доска для крючков')!;
    const backing=scene.panels.find(part=>part.name==='Передняя стенка кармана'&&part.min[1]<=board.min[1]&&part.max[1]>=board.max[1])!;
    expect(board.max[2]-board.min[2]).toBe(12);
    expect(board.max[2]).toBeCloseTo(backing.min[2],3);
    const hooks=scene.solids!.filter(part=>part.name.startsWith('Крючок '));
    expect(hooks).toHaveLength(2);
    expect(hooks.every(part=>part.moduleId===block.id&&Math.abs(part.max[2]-board.min[2])<.01)).toBe(true);
    mount.bbox=box(409,151,507,470);
    expect(()=>compileFastCasework({layout,brief})).toThrow('отдельная доска с крючками относительно кармана');
  });

  it('не превращает повторно размеченную ткань в фасад поверх сиденья',async()=>{
    const input=labels();
    const duplicate={kind:'fixed' as const,bbox:box(400,581,550,620),basis:'Полоса перед сиденьем'};
    input.blocks[0].faces.push(duplicate);
    const visible=await refineFacadeLayout(input,await drawing(),[],[]);
    expect(visible.blocks[0].photoFrontAspect).toBeDefined();
    expect(visible.blocks[0].faces.some(face=>face.basis===duplicate.basis)).toBe(false);
    const obscure=await refineFacadeLayout(input,await drawing(false,false,false),[],[]);
    expect(obscure.blocks[0].faces.some(face=>face.basis===duplicate.basis)).toBe(true);
  });

  it('восстанавливает две физические створки и крепёж, отнесённый моделью к далёкому косяку', async () => {
    const original = labels();
    original.blocks[0].faces[0].count = 2;
    const hooks = original.accessories.find(item => item.kind === 'hooks')!;
    hooks.bbox = box(578, 120, 608, 151);
    hooks.count = 3;
    original.accessories.push({ ...hooks, id: 'other-row', bbox: box(578, 194, 608, 226), count: 2 }, {
      id: 'wood-lining', bbox: box(401, 49, 533, 355), parentId: 'case', kind: 'panel', basis: 'Дубовая панель с крючками',
    });
    original.blocks[0].faces.splice(2, 1);
    const found = await refineFacadeLayout(original, await drawing(false, true), [], []);
    expect(found.blocks[0].photoFrontAspect).toBeDefined();
    expect(found.blocks[0].faces.filter(face => face.kind === 'door').map(face => face.count)).toEqual([1, 1]);
    const rows = found.accessories.filter(item => item.kind === 'hooks');
    expect(rows.map(item => item.count)).toEqual([3, 2]);
    expect(rows.every(item => item.bbox[2] < box(0, 0, 535, 0)[2])).toBe(true);
    const unavailable = await refineFacadeLayout(original, await drawing(), [], []);
    expect(unavailable.accessories.filter(item => item.kind === 'hooks')).toEqual(original.accessories.filter(item => item.kind === 'hooks'));
  });

  it('восстанавливает заказанный ящик при общей разметке облицовки, подушки и нижнего корпуса',async()=>{
    const source=labels(), body=source.blocks[0];
    body.faces=[...body.faces.slice(0,2),{kind:'open',bbox:box(401,44,536,465)},
      {kind:'fixed',bbox:box(400,465,549,673),basis:'Деревянный нижний блок с сиденьем'}];
    const brief='Открытая часть — шпон дуба. Выдвижные ящики — 1 шт, BOYARD СТАРТ.';
    const original=await drawing();
    const refined=await refineFacadeLayout(source,original,[],[],brief);
    expect(refined.blocks[0].photoFrontAspect).toBeDefined();
    const planned=reconcilePhotoCaseworkLayout(refined,brief);
    expect(underSeatDrawerAssumptions(planned)).toHaveLength(1);
    planned.blocks[0].dimensions={widthMm:1830,heightMm:2400,depthMm:510};
    const scene=compileScene(compileFastCasework({layout:planned,brief}).spec);
    const motions=scene.motions?.filter(item=>item.kind==='drawer');
    expect(motions).toHaveLength(1);
    expect(motions?.[0].tracks[0]).toMatchObject({type:'slide'});
    expect(motions?.[0].tracks.flatMap(track=>track.partIds)).toHaveLength(6);
    expect(scene.panels.filter(panel=>panel.role==='drawer-front')).toHaveLength(1);
    expect(scene.motionWarnings??[]).toEqual([]);
    for(const [image,text] of [[original,brief+' Под сиденьем неподвижная панель.'],
      [await drawing(false,false,false),brief]] as const){
      const unresolved=await refineFacadeLayout(source,image,[],[],text);
      expect(()=>reconcilePhotoCaseworkLayout(unresolved,text)).toThrow(/на разметке 0/u);
    }
    const occupied=structuredClone(source);
    occupied.blocks[0].faces.push({kind:'flap',bbox:box(402,620,473,675)});
    const kept=await refineFacadeLayout(occupied,original,[],[],brief);
    expect(kept.blocks[0].faces.some(face=>face.kind==='flap')).toBe(true);
    expect(()=>reconcilePhotoCaseworkLayout(kept,brief)).toThrow(/на разметке 0/u);
  });
});
