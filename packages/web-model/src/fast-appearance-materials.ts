import type { FastPerception } from './fast-perception.js';
import type { SourceNote } from './reference-context.js';
import { printedMaterial, storageOrder } from './storage-order.js';
import { materialOptions, type Material } from './spec.js';
import { sheetMaterialClauses } from './fast-stock.js';

type Raster = { data: Buffer; width: number; height: number };
type Face = FastPerception['blocks'][number]['faces'][number];
const woodSignal = /древесн\p{L}*\s+(?:декор|рисунок|текстур|фактур)|(?:рисунок|текстур\p{L}*|фактур\p{L}*|волокн\p{L}*)\s+дерев\p{L}*|под\s+(?:дерев\p{L}*|дуб\p{L}*)|шпон|\b(?:wood[- ]grain|wood[- ]effect|wood[- ]decor|veneer)\b/iu;
const woodTexture = /(?:oak|ash|walnut|wood|veneer|timber|grain)/iu;
const median = (samples: number[]) => samples.sort((a, b) => a - b)[Math.floor(samples.length / 2)];
const facadeName = /фасад|створк|двер|полос|накладк|ящик|откидн/iu;

function panelSample(pixels: Raster, bbox: Face['bbox'], region?: readonly [number, number]) {
  const { data, width, height } = pixels;
  if ((bbox[2] - bbox[0]) * width < 24_000 || (bbox[3] - bbox[1]) * height < 19_000) return;
  const lightness = (i: number) => .2126 * data[i] + .7152 * data[i + 1] + .0722 * data[i + 2];
  const chroma: number[] = [], relief: number[] = [], alongX: number[] = [], alongY: number[] = [];
  let warm = 0, stable = 0;
  const [from, to] = region ?? [.18, .796];
  for (let row = 0; row < 17; row++) for (let column = 0; column < 23; column++) {
    const x = Math.round((bbox[0] + (bbox[2] - bbox[0]) * (from + (to - from) * column / 22)) * width / 1000);
    const y = Math.round((bbox[1] + (bbox[3] - bbox[1]) * (.15 + row * .031)) * height / 1000);
    if (x < 3 || y < 3 || x + 3 >= width || y + 3 >= height) continue;
    const i = 3 * (y * width + x), luma = lightness(i);
    if (luma < 72 || luma > 231) continue;
    const r = data[i], g = data[i + 1], b = data[i + 2];
    const horizontal = Math.abs(luma - (lightness(i - 9) + lightness(i + 9)) / 2);
    const vertical = Math.abs(luma - (lightness(i - 9 * width) + lightness(i + 9 * width)) / 2);
    const texture = Math.max(horizontal, vertical);
    if (r >= g && g >= b && r - b >= 7) warm++;
    if (texture <= 7) stable++;
    chroma.push((r - b) / luma);
    relief.push(texture);
    alongX.push(horizontal);
    alongY.push(vertical);
  }
  if (chroma.length < 250) return;
  return { warm: warm / chroma.length, stable: stable / chroma.length,
    chroma: median(chroma), texture: median(relief), x: median(alongX), y: median(alongY) };
}

function declaredFinishPair(brief: string, notes: readonly SourceNote[]) {
  if (/(?:фасад(?:ы|ов)?|створк\p{L}*)\s+[^.;\n]{0,32}(?:только|исключительно)\s+(?:из\s+)?(?:МДФ|ЛДСП|ХДФ)|(?:фасад(?:ы|ов)?|створк\p{L}*)[^.;\n]{0,40}без\s+(?:древесн|деревян|шпон)/iu.test(brief)) return;
  const order = storageOrder(brief, notes.filter(note=>note.transcribed && !note.needsOriginal)), materials = materialOptions();
  const smooth = materials.find(item => item.id === order.frontMaterial);
  const textured = materials.filter(item => order.facadeAlternatives?.includes(item.id) &&
    (woodSignal.test(item.name) || item.texture && woodTexture.test(item.texture.image)));
  if (!smooth || smooth.texture || woodSignal.test(smooth.name) || textured.length !== 1) return;
  return { smooth, wood: textured[0], carcass: order.boardMaterial };
}

function finishByDescription(value: string) {
  const known = materialOptions().find(item => item.id === value && (item.kind === 'board' || item.kind === 'front'));
  return known?.id ?? printedMaterial(value, ['front', 'board'], true);
}

/** A facade assignment needs a target as well as one material, from the customer's words or a literal card. */
export function authoredFacadeFinishes(layout: FastPerception, brief: string, notes: readonly SourceNote[]) {
  const written=notes.filter(note=>note.role==='specification'&&note.transcribed&&!note.needsOriginal)
    .flatMap(note=>[...note.requirements,...note.layout].map(text=>({text,source:0})));
  const clauses=[...written,{text:brief,source:10}].flatMap(({text,source})=>
    text.split(/[;!?\n]|\.(?!\d)/u).map(clause=>({clause,source})));
  const matched=new Map<Face,{rank:number;stocks:Set<string>}>();
  for(const {clause,source} of clauses){
    const reading=/^(.{1,100}?)(?:\s*[:—–]\s*|\s+(?:из|в отделке)\s+)(\S.*)$/u.exec(clause.trim());
    if(!reading)continue;
    const [,target,description]=reading, scope=target.toLocaleLowerCase('ru').replaceAll('ё','е');
    if(!facadeName.test(scope)||sheetMaterialClauses(description).length!==1||
      /(?<!\p{L})(?:или|вариант|без|возможно|вероятно|не\s+(?:нужн|меняй|использу)\p{L}*)(?!\p{L})/iu.test(clause)) continue;
    const stock=finishByDescription(description.trim());
    if(!stock)continue;
    const left=/\b(?:left)\b|(?<!\p{L})(?:лев[а-я]+|слева)(?!\p{L})/iu.test(scope);
    const right=/\b(?:right)\b|(?<!\p{L})(?:прав[а-я]+|справа)(?!\p{L})/iu.test(scope);
    const top=/(?<!\p{L})(?:верхн\p{L}*|сверху|антресол\p{L}*)(?!\p{L})/iu.test(scope);
    const bottom=/(?<!\p{L})(?:нижн\p{L}*|снизу)(?!\p{L})/iu.test(scope);
    if(left&&right||top&&bottom)continue;
    const kind = /двер|створк|распашн/iu.test(scope) ? 'door' :
      /ящик/iu.test(scope) ? 'drawer' : /откидн/iu.test(scope) ? 'flap' : /полос|накладк/iu.test(scope) ? 'fixed' : undefined;
    const all=/(?<!\p{L})(?:все|весь|кажд\p{L}*)(?!\p{L})/u.test(scope);
    if(!all&&!kind&&!left&&!right&&!top&&!bottom)continue;
    const named=layout.blocks.filter(block=>[block.id,block.name].some(name=>name && name.length>=5 &&
      !/^(?:шкаф|секция|корпус)$/iu.test(name) && scope.includes(name.toLocaleLowerCase('ru'))));
    if(named.length>1||layout.blocks.length>1&&!named.length&&!all)continue;
    const rank=source+Number(left||right)+Number(top||bottom)+Number(!!kind)+Number(!!named.length);
    for(const block of named.length?named:layout.blocks)for(const face of block.faces){
      if(face.kind==='open'||face.kind==='mirror'||kind&&face.kind!==kind)continue;
      const x=(face.bbox[0]+face.bbox[2]-block.bbox[0]-block.bbox[2])/2;
      const y=(face.bbox[1]+face.bbox[3]-block.bbox[1]-block.bbox[3])/2;
      if(left&&x>=0||right&&x<=0||top&&y>=0||bottom&&y<=0)continue;
      const previous=matched.get(face);
      if(previous&&previous.rank>rank)continue;
      const stocks=previous?.rank===rank?previous.stocks:new Set<string>();
      stocks.add(stock);matched.set(face,{rank,stocks});
    }
  }
  return new Map([...matched].filter(([,choice])=>choice.stocks.size===1).map(([face,choice])=>[face,[...choice.stocks][0]]));
}

function describedWood(text: string) {
  return woodSignal.test(text) && !/(?<!\p{L})(?:без|не|возможно|похоже|вероятно|предположительно)(?!\p{L})/iu.test(text);
}

type Sample = NonNullable<ReturnType<typeof panelSample>>;
function showsGrain(pixels: Raster, face: Face, sample: Sample, smooth: number, stock: Material) {
  if (sample.texture < Math.max(5.5, smooth + 2.3, smooth * 1.55)) return false;
  // Color is a veto for an incompatible stain, not proof of grain. Compare local
  // contrast in several subregions so a lit seam or a single dark edge cannot pass.
  const red = Number.parseInt(stock.color.slice(1, 3), 16), blue = Number.parseInt(stock.color.slice(5, 7), 16);
  if (red - blue >= 10 && (sample.warm < .73 || sample.chroma < .04 || sample.chroma > .58)) return false;
  const regions = [[.12,.33],[.39,.60],[.65,.86]] as const;
  const along = regions.map(region => {
    const patch=panelSample(pixels,face.bbox,region);
    if (!patch || patch.texture < smooth + 1.65) return;
    if (patch.y >= Math.max(patch.x*1.23, patch.x+1.1)) return 'x';
    if (patch.x >= Math.max(patch.y*1.23, patch.y+1.1)) return 'y';
  });
  return along.filter(axis=>axis==='x').length>=2 || along.filter(axis=>axis==='y').length>=2;
}

function consistentAcrossLeaves(pixels: Raster, face: Face, sample: Sample, test: (face: Face, sample: Sample)=>boolean) {
  if (!test(face,sample)) return false;
  if (!face.count || face.count === 1) return true;
  if (!face.repeat || face.count > 10) return false;
  const axis = face.repeat === 'x' ? 0 : 1;
  const count = face.count, start = face.bbox[axis], span = face.bbox[axis + 2] - start;
  return Array.from({ length: count }, (_, index) => {
    const bbox = [...face.bbox] as Face['bbox'];
    bbox[axis] = start + span * index / count;
    bbox[axis + 2] = start + span * (index + 1) / count;
    const measured = panelSample(pixels, bbox);
    return measured && test({ ...face, bbox }, measured);
  }).every(Boolean);
}

const looksSmooth=(sample:Sample)=>sample.stable>=.73&&sample.texture<=5;

/** Compare two independently visible surfaces without using optical labels as authority. */
export function preservePhotoFaceFinishes(layout: FastPerception, pixels: Raster, brief: string, notes: readonly SourceNote[]) {
  const authored=authoredFacadeFinishes(layout,brief,notes);
  for(const [face,stock] of authored)face.finish=stock;
  const pair=declaredFinishPair(brief,notes);
  if(!pair)return;
  for(const block of layout.blocks){
    const faces=block.faces.filter(face=>face.kind!=='open'&&face.kind!=='mirror');
    for(const face of faces){
      const basis=face.basis??'';
      if(face.finish || !basis)continue;
      const stock=finishByDescription(basis);
      if(stock===pair.wood.id||stock===pair.smooth.id)face.finish=stock;
      else if(!stock&&describedWood(basis))face.finish=pair.wood.id;
    }
    const sampled=faces.flatMap(face=>{
      const sample=panelSample(pixels,face.bbox);
      return sample?[{face,sample}]:[];
    });
    const matte=sampled.filter(({face,sample})=>looksSmooth(sample)&&(!authored.has(face)||authored.get(face)===pair.smooth.id));
    if(!matte.length)continue;
    const baseline=median(matte.map(({sample})=>sample.texture));
    const grained=sampled.filter(({face,sample})=>(!authored.has(face)||authored.get(face)===pair.wood.id)&&
      consistentAcrossLeaves(pixels,face,sample,(leaf,measured)=>showsGrain(pixels,leaf,measured,baseline,pair.wood)));
    if(!grained.length)continue;
    for(const {face} of grained)if(!authored.has(face))face.finish=pair.wood.id;
    const grain=median(grained.map(({sample})=>sample.texture));
    for(const {face,sample} of matte)
      if(!authored.has(face)&&consistentAcrossLeaves(pixels,face,sample,(_,leaf)=>looksSmooth(leaf)&&leaf.texture<=grain-2.3))
        face.finish=pair.smooth.id;
  }
}

function hasSpecifiedLining(brief: string, notes: readonly SourceNote[]) {
  return [brief, ...notes.filter(note => note.role === 'specification' && note.transcribed && !note.needsOriginal).flatMap(note => note.requirements)]
    .some(text => /(?:облицовк\p{L}*|задн\p{L}*\s+(?:плоскост|стенк)\p{L}*)\s+(?:в\s+)?ниш\p{L}*.{0,35}(?:лдсп|мдф|шпон|эмал|декор)|(?:^|[;\n.])\s*ниш\p{L}*\s*[:—–-]\s*(?:лдсп|мдф|шпон|эмал)/iu.test(text));
}

/** Select a visual lining only when the captured bay is visibly smoother and less saturated than its identified wood. */
export function refineNicheLining(layout: FastPerception, pixels: Raster, brief: string, notes: readonly SourceNote[]) {
  if (layout.finishes?.wall || layout.blocks.length !== 1 || hasSpecifiedLining(brief, notes)) return;
  const pair=declaredFinishPair(brief,notes);
  if(!pair || pair.carcass!=='board-wood-light-preview-16' || (!pair.smooth.product && !pair.smooth.appearanceEstimate))return;
  const block = layout.blocks[0], [left, top, right, bottom] = block.bbox;
  const span = (face: Face, axis: 0 | 1) => face.bbox[axis + 2] - face.bbox[axis];
  const [bay, alternate] = block.faces.filter(face => face.kind === 'open' && span(face, 1) >= .28 * (bottom - top) &&
    span(face, 0) >= .15 * (right - left));
  if (!bay || alternate) return;
  // A vertical panel can carry its own finish. A thin deck annotation at the
  // bottom of the same opening does not describe its backing.
  const [x0,y0,x1,y1]=bay.bbox;
  if(layout.accessories.some(part=>part.parentId===block.id&&(part.kind==='panel'||part.kind==='slats')&&
    Math.max(0,Math.min(y1,part.bbox[3])-Math.max(y0,part.bbox[1]))>=span(bay,1)*.27&&
    Math.min(x1,part.bbox[2])-Math.max(x0,part.bbox[0])>=span(bay,0)*.42))return;
  const observed = panelSample(pixels, bay.bbox);
  if (!observed || observed.warm < .82 || observed.stable < .71 || observed.chroma < .05 || observed.chroma > .215) return;
  const comparison = block.faces.filter(face => face.kind !== 'open' && (face.finish===pair.wood.id ||
    face.finish&&finishByDescription(face.finish)===pair.wood.id))
    .some(face => {
      const sample = panelSample(pixels, face.bbox);
      return sample && sample.chroma >= observed.chroma + .047 && sample.texture >= observed.texture + 1.3;
    });
  if (comparison) layout.finishes = { ...layout.finishes, wall: 'board-beige-matte-preview-16' };
}
