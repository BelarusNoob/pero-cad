import { describe, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import { refineNamedPhotoSpans } from '../src/photo-anchor-outline.js';
import { explicitEnvelope } from '../src/dimensions.js';
import { emptyDimensionSources, prepareCaseworkDimensions, textCaseworkLayout } from '../src/dimension-casework.js';
import { answerDimensionReview } from '../src/dimension-review.js';
import { applyDimensionCorrections } from '../src/dimension-review-edits.js';
import type { DimensionGroup } from '../src/dimension-review-types.js';
import type { PhotoDimensionPerception, PhotoQuad, PhotoScaleAnchor } from '../src/photo-dimension-perception.js';
import { proposePhotoEnvelope } from '../src/photo-dimension-scale.js';
import { namedReferenceDimensions } from '../src/reference-measurements.js';
import { normalizeStoredPhotoReview } from '../src/photo-review-calibration.js';
import { readPhotoScaleReference, usedRequestedPhotoScale } from '../src/photo-reference-scale-review.js';

const quad=(x:number,y:number,w:number,h:number):PhotoQuad=>[[x,y],[x+w,y],[x+w,y+h],[x,y+h]];
const cabinet:Extract<PhotoDimensionPerception,{kind:'cabinet'}>={kind:'cabinet',subject:'Комод',sources:[{image:1,role:'appearance'}],
  overview:{image:1,quad:quad(80,200,300,350),framing:'full',pose:'front'},anchors:[
    {id:'vase',kind:'other',label:'Ваза',relation:'on-product',image:1,quad:quad(110,120,60,80),plane:'different',basis:'Ваза стоит на столешнице.'},
  ]};
const sizes=[{width:600,height:700}];
const field=(groups:DimensionGroup[],id:string)=>groups.flatMap(g=>g.dimensions).find(row=>row.id===id);
const solve=(observation:PhotoDimensionPerception,brief:string)=>proposePhotoEnvelope(observation,{brief,notes:[],imageSizes:sizes});

describe('estimates grounded in a user-sized reference',()=>{
  it('measures the whole named object from a stable foreground outline and preserves an explicitly marked subspan',async()=>{
    const width=280,height=240, rgb=Buffer.alloc(width*height*3,65);
    for(let y=40;y<=112;y++)for(let x=93;x<=143;x++) {
      const i=(y*width+x)*3; rgb[i]=192;rgb[i+1]=175;rgb[i+2]=158;
    }
    const bytes=await sharp(rgb,{raw:{width,height,channels:3}}).png().toBuffer();
    const input={text:'Ваза на комоде — 30 см в высоту, используй как ориентир.',current:null,history:[],
      images:[{mimeType:'image/png' as const,data:bytes.toString('base64')}]};
    const anchor={...cabinet.anchors![0],quad:quad(95,45,47,58)};
    const base={...cabinet,overview:{...cabinet.overview,quad:quad(70,114,120,120)},anchors:[anchor]};
    const measured=await refineNamedPhotoSpans(input,base,[{width,height}]);
    const span=measured.anchors![0].span!;
    expect(span.axis).toBe('height');
    expect(Math.min(span.from[1],span.to[1])).toBe(40);
    expect(Math.max(span.from[1],span.to[1])).toBe(112);
    const marked={...anchor,span:{axis:'length' as const,projection:'front-parallel' as const,from:[105,57] as [number,number],
      to:[117,89] as [number,number],source:'user' as const,valueMm:150,quote:'150 мм'}};
    const exact=await refineNamedPhotoSpans({...input,text:input.text+' Между отметками 150 мм.'},{...base,anchors:[marked]},[{width,height}]);
    expect(exact.anchors?.[0]).toEqual(marked);
    const plain=await sharp({create:{width,height,channels:3,background:'#4c4c4c'}}).png().toBuffer();
    const weak=await refineNamedPhotoSpans({...input,images:[{...input.images[0],data:plain.toString('base64')}]},base,[{width,height}]);
    expect(weak.anchors?.[0]).toEqual(anchor);
  });
  it('keeps natural Russian dimensions and shorthand cm on the named object',()=>{
    expect(explicitEnvelope('Шкаф 2400 в высоту, исходя из этого оцени остальные размеры.')).toEqual({height:2400});
    expect(namedReferenceDimensions('Ваза на комоде — 30 см в высоту и 15 в ширину.','Ваза')).toEqual({height:300,width:150});
    expect(explicitEnvelope('Ваза на тумбе — 30 см в высоту и 15 в ширину.')).toEqual({});
    expect(namedReferenceDimensions('Чайник на тумбе 30 см в высоту.','Ваза')).toEqual({});
  });

  it.each(['described','quad-only','coplanar','flat','other-plane','oblique','contradiction','internal','occluded','tilted'] as const)(
    'measures named overall dimensions from real pixels when the model describes the endpoints (%s)', async mode => {
      const size = sizes[0], rgb = Buffer.alloc(size.width * size.height * 3, 65);
      if (mode !== 'flat') for (let y = 120; y <= 200; y++) for (let x = 110; x <= 170; x++) {
        rgb.set([192,175,158], 3 * (y * size.width + x));
      }
      const bytes = await sharp(rgb, {raw:{...size,channels:3}}).png().toBuffer();
      const input = { text: 'Чемодан на тумбе — 32 см в высоту и 24 в ширину, это ориентир.',
        current: null, history: [], images:[{mimeType:'image/png' as const,data:bytes.toString('base64')}] };
      const prior = { ...cabinet, anchors: [], overview: { ...cabinet.overview, pose: mode === 'oblique' ? 'oblique' as const : 'front' as const } };
      const anchor = { image:1, label:'чемодан на тумбе', quad:mode === 'tilted' ? [[110,120],[170,155],[170,200],[110,165]] : quad(110,120,60,80), relation:'on-product',
        plane:mode === 'other-plane' ? 'different' : mode === 'coplanar' ? 'coplanar' : 'parallel-offset', basis:'Предмет виден на верхней панели.',
        ...(mode === 'occluded' && {fullyVisible:false}) };
      const measures = [{axis:'height',valueMm:320,from:'верхняя грань',to:'основание',quote:'32 см в высоту'},
        {axis:'width',valueMm:240,from:'левая грань',to:'правая грань',quote:'24 в ширину'}];
      const anchors = mode === 'quad-only' ? [anchor] : measures.map(span => ({ ...anchor, span: { ...span, source:'user',
        projection:'front-parallel', ...(mode === 'contradiction' && {valueMm:120}), ...(mode === 'internal' && {axis:'length'}) } }));
      const call = vi.fn().mockResolvedValue({role:'assistant',content:JSON.stringify({anchors})});
      const read = await readPhotoScaleReference(input, prior, size, {session:'physical-outline',deadline:Infinity,call});
      expect(call).toHaveBeenCalledOnce();
      if (!['described','quad-only','coplanar'].includes(mode)) { expect(read).toEqual([]); return; }
      expect(read.map(row => [row.span?.axis,row.span?.valueMm]).sort()).toEqual([['height',320],['width',240]]);
      expect(new Set(read.map(row => row.id)).size).toBe(2);
      for (const row of read) {
        const i = row.span!.axis === 'height' ? 1 : 0;
        expect(Math.abs(row.span!.to[i] - row.span!.from[i])).toBeCloseTo(i ? 80 : 60, 0);
      }
    });
  it('uses dimensions actually stated for the pictured object and the visible front aspect ratio',()=>{
    const groups=solve(cabinet,'Ваза на комоде — 32 см в высоту и 15 в ширину, это ориентир масштаба.');
    expect(field(groups,'anchor-vase-height')).toMatchObject({valueMm:320,source:'user'});
    expect(field(groups,'anchor-vase-width')).toMatchObject({valueMm:150,source:'user'});
    expect(field(groups,'height')).toMatchObject({valueMm:1400,source:'estimated',scale:{anchorId:'anchor-vase-height'}});
    expect(field(groups,'width')).toMatchObject({valueMm:1200,source:'estimated',scale:{anchorId:'height'}});
    expect(field(groups,'depth')?.source).toBe('assumed');
    expect(field(groups,'height')?.basis).toContain('двум осям');
  });
  it('retains a second stated prop size when only its vertical span was visible, including saved cards',()=>{
    const observation={...cabinet,anchors:[{...cabinet.anchors![0],id:'cup',label:'Кружка на тумбе',quad:undefined,
      span:{axis:'height',from:[140,120],to:[140,200],projection:'front-parallel',source:'user',
        valueMm:300,quote:'30 см в высоту'}}]} satisfies PhotoDimensionPerception;
    const brief='Кружка на тумбе — 30 см в высоту и 15 в ширину.';
    const draft=prepareCaseworkDimensions(textCaseworkLayout('Комод')!,brief,{...emptyDimensionSources(),sizes},observation);
    const cupWidth=field(draft.groups,'anchor-cup-width');
    expect(cupWidth).toMatchObject({source:'user',valueMm:150});
    expect(field(draft.groups,'height')?.scale?.anchorId).toBe('anchor-cup-height');
    expect(draft.groups.flatMap(g=>g.dimensions).some(row=>row.scale?.anchorId==='anchor-cup-width')).toBe(false);
    const stored=structuredClone(draft);
    const refs=stored.groups.find(g=>g.id==='scale-reference')!;
    refs.dimensions=refs.dimensions.filter(row=>row.id!=='anchor-cup-width');
    const recovered=normalizeStoredPhotoReview(stored);
    expect(field(recovered.groups,'anchor-cup-width')).toEqual(cupWidth);
    const corrected=applyDimensionCorrections(recovered.groups,[{id:'anchor-cup-width',valueMm:175,source:'user',basis:'Уточнение'}]);
    expect(corrected[0]).toEqual(draft.groups[0]);
    expect(field(normalizeStoredPhotoReview({...draft,groups:corrected}).groups,'anchor-cup-width')?.valueMm).toBe(175);
  });
  it('uses the signed cabinet height even when the lower edge is partly obscured',()=>{
    const groups=solve({...cabinet,overview:{...cabinet.overview,framing:'bottom-obscured'}},'Шкаф 2400 в высоту. Ваза на нём высотой 300 мм.');
    expect(field(groups,'height')).toMatchObject({source:'user',valueMm:2400});
    expect(field(groups,'width')).toMatchObject({source:'estimated',scale:{anchorId:'height'}});
    expect(field(groups,'width')?.basis).toContain('частично');
  });
  it('proposes at least the visible span of a side-cropped front and retains a signed full width when supplied',()=>{
    const observation={...cabinet,subject:'Шкаф',anchors:[],overview:{image:1,quad:quad(0,35,300,620),pose:'front',framing:'side-cropped'}} satisfies PhotoDimensionPerception;
    const clipped=solve(observation,'Высота шкафа 2400 мм, остальное оцени по виду.');
    expect(field(clipped,'width')).toMatchObject({valueMm:1165,source:'estimated',
      scale:{anchorId:'height',optical:{scope:'visible-width',sourceImage:1}}});
    expect(field(clipped,'width')?.basis).toMatch(/видимому участку|показанной части/u);
    expect(field(clipped,'depth')).toMatchObject({valueMm:550,source:'assumed'});
    const rescaled=applyDimensionCorrections(clipped,[{id:'height',valueMm:2500,source:'user',basis:'Новый размер'}]);
    expect(field(rescaled,'width')).toMatchObject({valueMm:1213.5,scale:{optical:{scope:'visible-width',sourceImage:1}},
      basis:expect.stringMatching(/2500 мм.*по.*части/u)});
    const stated=applyDimensionCorrections(rescaled,[{id:'width',valueMm:1900,source:'user',basis:'Полная ширина'}]);
    expect(field(stated,'width')).not.toHaveProperty('scale');
    const measured=solve(observation,'Высота шкафа 2400 мм. Ширина шкафа 1900 мм.');
    expect(field(measured,'width')).toMatchObject({valueMm:1900,source:'user'});
    expect(field(measured,'width')).not.toHaveProperty('scale');
    const oblique=solve({...observation,overview:{...observation.overview,pose:'oblique'}},'Высота шкафа 2400 мм.');
    expect(field(oblique,'width')?.source).toBe('assumed');
  });
  it('keeps an explicitly set product dimension when vision also marks it as a reference',()=>{
    const subject={...cabinet,subject:'Шкаф с открытой секцией',anchors:[{id:'overall',kind:'other',image:1,label:'Общая высота шкафа',
      plane:'unknown',basis:'Размер из сообщения.',span:{axis:'height',from:[180,200],to:[180,550],projection:'front-parallel',
        valueMm:2400,source:'user',quote:'Шкаф 2400 в высоту'}}]} satisfies PhotoDimensionPerception;
    const groups=solve(subject,'Шкаф 2400 в высоту, остальные размеры оцени.');
    expect(field(groups,'height')).toMatchObject({source:'user',valueMm:2400});
    expect(field(groups,'width')?.scale?.anchorId).toBe('height');
    expect(groups.find(g=>g.id==='scale-reference')).toBeUndefined();
    const unfamiliar={...cabinet,kind:'other',subject:'Трюмо',anchors:[]} satisfies PhotoDimensionPerception;
    expect(field(solve(unfamiliar,'Трюмо 850 в высоту.'),'height')).toMatchObject({valueMm:850,source:'user'});
  });
  it('keeps the product proportions and suppresses a nominal span of its own entire front',()=>{
    const own:PhotoScaleAnchor={id:'own-width',kind:'other',image:1,plane:'unknown',label:'Ширина шкафа по фасадам',
      basis:'Ширина оценена по пропорциям снимка.',span:{axis:'width',from:[82,354],to:[370,354],
        projection:'front-parallel',source:'typical',valueMm:2330}};
    const observation={...cabinet,subject:'Встроенная прихожая: шкаф с нишей',anchors:[own]} satisfies PhotoDimensionPerception;
    const snapshot=structuredClone(observation);
    const groups=solve(observation,'Сделай этот шкаф по фото. Шкаф 2400 в высоту, остальные размеры оцени.');
    expect(field(groups,'height')).toMatchObject({valueMm:2400,source:'user'});
    expect(field(groups,'width')).toMatchObject({valueMm:2055,source:'estimated',scale:{anchorId:'height'}});
    expect(groups.find(group=>group.id==='scale-reference')).toBeUndefined();
    expect(solve(observation,'Сделай этот шкаф по фото.').flatMap(group=>group.dimensions).some(row=>row.valueMm===2330)).toBe(false);
    expect(observation).toEqual(snapshot);
    const signed=solve(observation,'Сделай этот шкаф по фото. Высота шкафа 2400 мм. Ширина шкафа 1850 мм.');
    expect(field(signed,'width')).toMatchObject({valueMm:1850,source:'user'});
  });
  it('retains a separate same-named cabinet and a full-width handle as scale references',()=>{
    const named=(id:string,label:string,from:[number,number],to:[number,number],relation?:PhotoScaleAnchor['relation']):PhotoScaleAnchor=>({
      id,label,kind:'other',plane:'unknown',image:1,relation,basis:'Видимая деталь.',
      span:{axis:'width',from,to,projection:'front-parallel',source:'typical',valueMm:1100},
    });
    const anchors=[
      named('explicit-neighbor','Ширина соседнего шкафа',[82,354],[370,354],'adjacent'),
      named('second-cabinet','Ширина шкафа',[400,354],[580,354]),
      named('full-handle','Ширина ручки шкафа',[82,365],[370,365],'on-product'),
    ];
    const observation={...cabinet,subject:'Шкаф',anchors};
    const groups=solve(observation,'Сделай этот шкаф. Высота шкафа 2400 мм.');
    for(const anchor of anchors)expect(field(groups,'anchor-'+anchor.id+'-width')).toBeDefined();
  });
  it('calibrates adjoining spans against the overall size instead of using their incompatible nominal estimates',()=>{
    const observation={...cabinet,subject:'Шкаф с нишей',anchors:[
      {id:'overall',kind:'other',image:1,plane:'unknown',relation:'on-product',label:'Высота изделия от пола до верха',basis:'Общий вид',
        span:{axis:'height',from:[150,200],to:[150,550],valueMm:2100,quote:'2100 мм',source:'user',projection:'front-parallel'}},
      ...[[80,280],[280,380]].map(([x,right],i)=>({id:'span'+i,kind:'other' as const,image:1,plane:'unknown' as const,
        relation:'on-product' as const,label:i?'Ширина второй колонны':'Ширина левой секции со шкафом',basis:'Видимый отрезок',
        span:{axis:'width' as const,from:[x,330] as [number,number],to:[right,330] as [number,number],valueMm:2000,source:'typical' as const,
          projection:'front-parallel' as const}})),
    ]} satisfies PhotoDimensionPerception;
    const groups=solve(observation,'Сделай шкаф. Известна высота шкафа 2100 мм.');
    expect(field(groups,'width')?.valueMm).toBe(1800);
    expect(field(groups,'anchor-span0-width')).toMatchObject({valueMm:1200,source:'estimated',scale:{anchorId:'width'}});
    expect(field(groups,'anchor-span1-width')?.valueMm).toBe(600);
    expect(field(groups,'anchor-span0-height')).toBeUndefined();
    expect(field(groups,'anchor-overall-height')).toBeUndefined();
    const resized=applyDimensionCorrections(groups,[{id:'width',valueMm:1500,source:'user',basis:'Замер'}]);
    expect(field(resized,'anchor-span0-width')?.valueMm).toBe(1000);
  });
  it('prefers the employee’s stated target even when the visual annotation gives its height a separate id or quotes only the number',()=>{
    const subject={...cabinet,subject:'Встроенная прихожая: двухдверный шкаф с нишей',anchors:[{id:'full',label:'Общая высота шкафа',
      image:1,kind:'other',plane:'unknown',relation:'on-product',basis:'Общая вертикаль.',span:{axis:'height',from:[80,200],to:[80,550],
        valueMm:2400,quote:'2400',source:'user',projection:'front-parallel'}}]} satisfies PhotoDimensionPerception;
    const brief='Сделай мне этот шкаф по фото. Шкаф 2400 в высоту, остальное оцени.';
    const draft=prepareCaseworkDimensions(textCaseworkLayout('Шкаф с двумя дверями')!,brief,{...emptyDimensionSources(),sizes},subject);
    const old=structuredClone(draft);
    const height=field(old.groups,'height')!;
    height.source='estimated';height.scale={anchorId:'anchor-full-height',factor:1};
    old.groups.push({id:'scale-reference',label:'Ориентир',dimensions:[{id:'anchor-full-height',label:'Высота · Общая высота шкафа',
      valueMm:2400,source:'user',basis:'Размер из сообщения.'}]});
    const canonical=normalizeStoredPhotoReview(old);
    expect(field(canonical.groups,'height')).toMatchObject({valueMm:2400,source:'user'});
    expect(field(canonical.groups,'height')?.scale).toBeUndefined();
    expect(field(canonical.groups,'anchor-full-height')).toBeUndefined();
    expect(field(old.groups,'height')?.source).toBe('estimated');
    expect(field(draft.groups,'height')?.source).toBe('user');
  });
  it('merges markings on the same physical reference and keeps a second similar object in another position independent',()=>{
    const anchors=[{...cabinet.anchors![0],label:'Ваза на комоде'},
      {...cabinet.anchors![0],id:'one-height',label:'Ваза — высота 32 см',quad:undefined,span:{axis:'height' as const,from:[140,120] as [number,number],
        to:[140,200] as [number,number],projection:'front-parallel' as const,source:'user' as const,valueMm:320,quote:'32 см в высоту'}},
      {...cabinet.anchors![0],id:'second',label:'Ваза на комоде',quad:quad(470,120,60,80)}];
    const draft=prepareCaseworkDimensions(textCaseworkLayout('Комод')!,'Комод. Ваза на комоде — 32 см в высоту.',{...emptyDimensionSources(),sizes},{...cabinet,anchors});
    draft.groups=draft.groups.filter(g=>g.id!=='scale-reference');
    const row={label:'Высота · Ваза',valueMm:320,source:'user' as const,basis:'Высота из сообщения'};
    draft.groups.push({id:'scale-reference',label:'Ориентиры',dimensions:[
      {...row,id:'anchor-vase-height'},{...row,id:'anchor-one-height-height',label:'Высота · Ваза — высота 32 см'},{...row,id:'anchor-second-height'},
    ]});
    field(draft.groups,'height')!.scale={anchorId:'anchor-one-height-height',factor:4.375};
    const cleaned=normalizeStoredPhotoReview(draft);
    expect(cleaned.groups.at(-1)?.dimensions.map(r=>r.id)).toEqual(['anchor-vase-height','anchor-second-height']);
    expect(field(cleaned.groups,'height')?.scale).toEqual({anchorId:'anchor-vase-height',factor:4.375});
  });
  it('does not scale from an unrelated object in the distance or a different frame',()=>{
    for(const anchor of [{...cabinet.anchors![0],relation:'unrelated' as const},{...cabinet.anchors![0],image:2}]){
      const groups=solve({...cabinet,anchors:[anchor]},'Ваза на фото — 30 см в высоту.');
      expect(field(groups,'height')?.source).toBe('assumed');
    }
  });
  it('calibrates an arbitrary marked interval, including a diagonal and non-metric units',()=>{
    const subject={...cabinet,anchors:[{id:'a',image:1,label:'Метки',kind:'other',plane:'coplanar',relation:'on-product',
      basis:'Обе метки лежат на лицевой стенке.',span:{axis:'length',from:[100,230],to:[130,270],projection:'front-parallel',
        valueMm:101.6,source:'user',quote:'4 дюйма'}}]} satisfies PhotoDimensionPerception;
    const groups=solve(subject,'Между двумя метками 4 дюйма. Используй этот отрезок для масштаба.');
    expect(field(groups,'anchor-a-length')).toMatchObject({valueMm:101.6,source:'user'});
    expect(field(groups,'width')).toMatchObject({source:'estimated',valueMm:610});
    expect(field(groups,'height')?.valueMm).toBe(710);
    const invented=solve(subject,'На фото есть метки.');
    expect(field(invented,'anchor-a-length')).toBeUndefined();
  });
  it('can use a named object without a number and exposes its nominal dimension for approval',()=>{
    const subject={...cabinet,anchors:[{id:'a',image:1,label:'Лента',kind:'other',plane:'unknown',relation:'adjacent',
      basis:'Лента видна рядом с мебелью.',span:{axis:'diameter',from:[20,300],to:[45,300],projection:'front-parallel',
        valueMm:100,source:'typical',basis:'Для диаметра видимой катушки предложено рабочее значение.'}}]} satisfies PhotoDimensionPerception;
    const groups=solve(subject,'Оцени размеры по катушке ленты.');
    expect(field(groups,'anchor-a-diameter')).toMatchObject({source:'assumed',valueMm:100});
    expect(field(groups,'height')).toMatchObject({source:'estimated',valueMm:1400});
    expect(field(groups,'width')?.valueMm).toBe(1200);
    const distorted=structuredClone(subject);
    const span=distorted.anchors[0].span as {projection:string};span.projection='foreshortened';
    expect(field(solve(distorted,'Оцени по катушке.'),'height')?.source).toBe('assumed');
  });
  it('transfers a given depth to another visible edge in the same side view',()=>{
    const subject={...cabinet,overview:{...cabinet.overview,pose:'oblique'},anchors:[],productEdges:[
      {axis:'depth',image:1,from:[30,550],to:[80,550],projection:'front-parallel'},
      {axis:'height',image:1,from:[80,200],to:[80,550],projection:'front-parallel'},
    ]} satisfies PhotoDimensionPerception;
    const groups=solve(subject,'Глубина изделия 200 мм. Остальные размеры оцени по фотографии.');
    expect(field(groups,'depth')).toMatchObject({valueMm:200,source:'user'});
    expect(field(groups,'height')).toMatchObject({valueMm:1400,scale:{anchorId:'depth'}});
  });
  it('rejects product edges whose endpoints actually describe a small reference above the product',()=>{
    const subject={...cabinet,anchors:[{...cabinet.anchors![0],span:{from:[110,200],to:[110,120],axis:'height',projection:'front-parallel',
      valueMm:320,source:'user',quote:'32 см в высоту'}}],productEdges:[
      {axis:'height',image:1,from:[110,120],to:[110,200],projection:'front-parallel',quote:'32 см в высоту',valueMm:320},
      {axis:'width',image:1,from:[110,120],to:[170,120],projection:'front-parallel',quote:'15 в ширину',valueMm:150},
    ]} satisfies PhotoDimensionPerception;
    const groups=solve(subject,'Ваза на комоде — 32 см в высоту и 15 в ширину.');
    expect(field(groups,'width')?.valueMm).toBe(1200);
    expect(field(groups,'height')?.valueMm).toBe(1400);
  });
  it('recalculates a saved card from its reference without another model call',async()=>{
    const sources={...emptyDimensionSources(),sizes};
    const draft=prepareCaseworkDimensions(textCaseworkLayout('Комод с 4 ящиками')!,'Комод с 4 ящиками',sources,cabinet);
    const read=vi.fn();
    const review=await answerDimensionReview({text:'Ваза на комоде — 32 см в высоту и 15 в ширину, это ориентир масштаба.',
      images:[],current:null,history:[],dimensionReview:{action:'revise',draft}},read);
    expect(read).not.toHaveBeenCalled();
    expect(review.kind==='clarify'&&field(review.dimensionReview!.groups,'height')).toMatchObject({valueMm:1400,source:'estimated'});
  });
  it('accepts a named scale only through the solved product dependency and the measured axis',()=>{
    const text='Ваза на комоде — 32 см в высоту, это ориентир масштаба.';
    const usable={...cabinet.anchors![0],span:{axis:'height',from:[140,120],to:[140,200],projection:'front-parallel',
      source:'user',valueMm:320,quote:'32 см в высоту'}} satisfies PhotoScaleAnchor;
    const photo={...cabinet,anchors:[usable]}, groups=solve(photo,text);
    expect(usedRequestedPhotoScale(groups,photo,text)).toBe(true);
    const unaffiliated={...usable,plane:'unknown',relation:undefined} satisfies PhotoScaleAnchor;
    const unrelated={...usable,relation:'unrelated'} satisfies PhotoScaleAnchor;
    const upperHalf={...usable,span:{...usable.span,to:[140,160] as [number,number]}};
    const nominal={...usable,span:{...usable.span,source:'typical' as const}};
    const differentAxis={...usable,span:{...usable.span,axis:'width' as const,from:[110,150] as [number,number],to:[170,150] as [number,number],
      source:'typical' as const,valueMm:220,quote:undefined}};
    for(const wrong of [unaffiliated,unrelated,upperHalf,nominal,differentAxis,{...usable,label:'Кувшин'}])
      expect(usedRequestedPhotoScale(groups,{...photo,anchors:[wrong]},text)).toBe(false);
    const unused=structuredClone(groups);
    delete field(unused,'height')!.scale;
    expect(usedRequestedPhotoScale(unused,photo,text)).toBe(false);
    const staleLink=structuredClone(groups);
    field(staleLink,'height')!.valueMm+=100;
    expect(usedRequestedPhotoScale(staleLink,photo,text)).toBe(false);
  });
  it('requests one observation when a previously named reference has an unrelated or incomplete placement',async()=>{
    const sources={...emptyDimensionSources(),sizes};
    const stale={...cabinet.anchors![0],plane:'unknown',relation:undefined,span:{axis:'width',from:[110,150],to:[140,150],
      projection:'front-parallel',source:'typical',valueMm:220}} satisfies PhotoScaleAnchor;
    const original={...cabinet,anchors:[stale]};
    const draft=prepareCaseworkDimensions(textCaseworkLayout('Комод с ящиком')!,'Комод с ящиком',sources,original);
    const text='Ваза на комоде — 32 см в высоту, это ориентир масштаба.';
    const input={text,current:null,history:[],images:[{source:'project' as const,mimeType:'image/png',data:'stored-image'}],
      dimensionReview:{action:'revise' as const,draft}};
    const read=vi.fn().mockResolvedValue({sources,observation:cabinet});
    const revision=await answerDimensionReview(input,read);
    expect(read).toHaveBeenCalledOnce();
    expect(revision.kind==='clarify'&&field(revision.dimensionReview!.groups,'width')?.valueMm).toBe(1200);
    expect(revision.text).toContain('Пересчитал');

    const noEvidence=vi.fn().mockResolvedValue({sources,observation:original});
    const unresolved=await answerDimensionReview(input,noEvidence);
    expect(noEvidence).toHaveBeenCalledOnce();
    expect(unresolved.text).toContain('Масштаб по указанному ориентиру пока не подтверждён');
    expect(unresolved.kind==='clarify'&&unresolved.dimensionReview?.groups).toEqual(draft.groups);
  });
  it.each(['sent','native','unconfirmed-native'] as const)(
    'registers a crop in the source frame without inheriting a guessed placement (%s)',async mode=>{
    const [size]=sizes;
    const rgb=Buffer.alloc(size.width*size.height*3,65);
    if(mode!=='unconfirmed-native')for(let y=120;y<=200;y++)for(let x=110;x<=170;x++){
      rgb.set([192,175,158],3*(y*size.width+x));
    }
    const image=await sharp(rgb,{raw:{...size,channels:3}}).png().toBuffer();
    const prior={...cabinet,anchors:[{...cabinet.anchors![0],plane:'unknown' as const,relation:undefined}]};
    const text='Ваза на комоде — 32 см в высоту, это ориентир масштаба.';
    const input={text,history:[],current:null,images:[{mimeType:'image/png' as const,data:image.toString('base64')}]};
    const call=vi.fn(async request=>{
      const parts=request.messages[1].content;
      const crop=Buffer.from(parts[1].image_url.url.split(',')[1],'base64');
      const {width,height}=await sharp(crop).metadata();
      const bounds=/Данный фрагмент исходного фото: (\[[^\]]+\])/u.exec(parts[0].text)?.[1];
      expect(bounds).toBeTruthy();
      const [left,top,right,bottom]=JSON.parse(bounds!);
      expect(left).toBeGreaterThan(0);expect(right-left).toBeLessThan(size.width);
      const project=([x,y]:number[])=>mode==='sent'?
        [Math.round((x-left)*width/(right-left)),Math.round((y-top)*height/(bottom-top))]:[x-left,y-top];
      return {role:'assistant',content:JSON.stringify({anchors:[{
        id:'new-vase',label:'Ваза',kind:'other',image:1,plane:'parallel-offset',relation:'on-product',basis:'Опора на столешницу видна в кадре.',
        quad:quad(110,120,60,80).map(project),span:{axis:'height',from:project([140,120]),to:project([140,200]),
          projection:'front-parallel',source:'user',valueMm:320,quote:'32 см в высоту'},
      }]})};
    });
    const anchors=await readPhotoScaleReference(input,prior,size,{session:'anchor-crop',deadline:Infinity,call});
    expect(call).toHaveBeenCalledOnce();
    if(mode==='unconfirmed-native'){
      expect(anchors).toEqual([]);
      return;
    }
    expect(anchors).toHaveLength(1);
    expect(anchors[0]).toMatchObject({id:'vase',image:1,plane:'parallel-offset',relation:'on-product'});
    const span=anchors[0].span!;
    expect(Math.abs(span.from[1]-120)).toBeLessThanOrEqual(1);
    expect(Math.abs(span.to[1]-200)).toBeLessThanOrEqual(1);
    const measured={...prior,anchors};
    expect(usedRequestedPhotoScale(solve(measured,text),measured,text)).toBe(true);
    });
  it('retains truly small signed furniture and allows a small scale result on a measured reference',async()=>{
    const sources={...emptyDimensionSources(),sizes},read=vi.fn();
    const small=prepareCaseworkDimensions(textCaseworkLayout('Комод с ящиком')!,
      'Поставь комод 320 × 360 × 240 мм.',sources,cabinet);
    const request={text:'Ваза на комоде — 6 см в высоту, это ориентир масштаба.',current:null,history:[],images:[]};
    const fixed=await answerDimensionReview({...request,dimensionReview:{action:'revise',draft:small}},read);
    expect(fixed.kind==='clarify'&&fixed.dimensionReview?.groups[0].dimensions.map(row=>[row.valueMm,row.source]))
      .toEqual([[320,'user'],[360,'user'],[240,'user']]);
    expect(fixed.text).toContain('сохранены по заданию');
    const measured=prepareCaseworkDimensions(textCaseworkLayout('Комод с ящиком')!,'Комод с ящиком',sources,cabinet);
    const estimate=await answerDimensionReview({...request,dimensionReview:{action:'revise',draft:measured}},read);
    expect(estimate.kind==='clarify'&&field(estimate.dimensionReview!.groups,'width')).toMatchObject({source:'estimated',valueMm:225});
    expect(read).not.toHaveBeenCalled();
  });
  it.each([false,true])('keeps each independently localized axis from a grouped reference reply (%s)',async horizontalFirst=>{
    const prior={...cabinet,anchors:[]};
    const text='Ваза на комоде — 32 см в высоту и 15 в ширину, это ориентир масштаба.';
    const input={text,current:null,history:[],images:[{mimeType:'image/png' as const,data:'original-from-storage'}]};
    const scope={projection:'front-parallel',source:'user'};
    const a={...scope,axis:'height',from:[140,120],to:[140,200],valueMm:320,quote:'32 см в высоту'};
    const b={...scope,axis:'width',from:[110,160],to:[170,160],valueMm:150,quote:'15 в ширину'};
    const invalid={...scope,axis:'depth',from:[700,120],to:[850,120],valueMm:700,quote:'700 мм'};
    const raw={...cabinet.anchors![0],span:[...(horizontalFirst?[b,a]:[a,b]),invalid,null]};
    const call=vi.fn().mockResolvedValue({role:'assistant',content:JSON.stringify({anchors:[raw]})});
    const anchors=await readPhotoScaleReference(input,prior,sizes[0],{session:'multi-axis',deadline:Infinity,call});
    expect(call).toHaveBeenCalledOnce();
    expect(anchors.map(item=>item.span?.axis).sort()).toEqual(['height','width']);
    const photo={...prior,anchors}, groups=solve(photo,text);
    expect(usedRequestedPhotoScale(groups,photo,text)).toBe(true);
    expect(field(groups,'height')?.valueMm).toBe(1400);
    expect(field(groups,'width')?.valueMm).toBe(1200);

    const malformed=vi.fn().mockResolvedValue({role:'assistant',content:JSON.stringify({anchors:[{...raw,span:[null,invalid]}]})});
    expect(await readPhotoScaleReference(input,prior,sizes[0],{session:'invalid-axes',deadline:Infinity,call:malformed})).toEqual([]);
  });
  it('reads the original photo once when a new physical reference was not previously marked',async()=>{
    const sources={...emptyDimensionSources(),sizes};
    const draft=prepareCaseworkDimensions(textCaseworkLayout('Комод с 4 ящиками')!,'Комод с 4 ящиками',sources,{...cabinet,anchors:[]});
    const read=vi.fn().mockResolvedValue({sources,observation:cabinet});
    const review=await answerDimensionReview({text:'Ваза на фото — 32 см в высоту, это ориентир масштаба.',current:null,history:[],
      images:[{source:'project',mimeType:'image/png',data:'stored-image'}],dimensionReview:{action:'revise',draft}},read);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0][0].images[0].data).toBe('stored-image');
    expect(review.kind==='clarify'&&field(review.dimensionReview!.groups,'width')?.valueMm).toBe(1200);
  });
  it('keeps the original product frame when another reading of the same photo only locates a scale reference',async()=>{
    const sources={...emptyDimensionSources(),sizes};
    const previous={...cabinet,anchors:[]};
    const draft=prepareCaseworkDimensions(textCaseworkLayout('Комод с 4 ящиками')!,'Комод с 4 ящиками',sources,previous);
    const changed={...cabinet,overview:{...cabinet.overview,quad:quad(65,210,355,325)}};
    const read=vi.fn().mockResolvedValue({sources,observation:changed});
    const result=await answerDimensionReview({text:'Ваза на фото — 32 см в высоту, это ориентир масштаба.',current:null,history:[],
      images:[{source:'project',mimeType:'image/png',data:'original-from-storage'}],dimensionReview:{action:'revise',draft}},read);
    expect(read).toHaveBeenCalledOnce();
    expect(result.kind).toBe('clarify');
    if(result.kind!=='clarify'||result.dimensionReview?.snapshot.kind!=='casework')throw Error('Expected a revised card');
    expect(result.dimensionReview.snapshot.perception?.overview).toEqual(previous.overview);
    expect(field(result.dimensionReview.groups,'height')?.valueMm).toBe(1400);
    expect(field(result.dimensionReview.groups,'width')?.valueMm).toBe(1200);
  });
});
