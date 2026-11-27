import { inLoop, sample } from './contours.js';
import { estimatePhotoFloorBand, unverifiedPhotoPlinth } from './fast-appearance-mount.js';
import type { FastCaseworkView } from './fast-casework.js';
import type { FastPerception } from './fast-perception.js';
import { modelError, type Scene, type ScenePanel, type WebSpec } from './spec.js';
import { explicitCasterSupport, namedCaseworkBottomDatums, readCaseworkMountDatum, requestsCabinetBodyOnly } from './casework-mount-datum.js';

type Block = FastPerception['blocks'][number];
type Support = NonNullable<Block['mounting']>['support'];
type Mount = { elevation: number; source: 'user' | 'visual' | 'assumed'; support: 'wall' | 'unknown' };
type LegMount = { height: number; source: 'user' | 'visual' | 'assumed'; casters?:true };
type MountResolution = { mounting?: Mount; legs?: LegMount; suppressPlinth: boolean; inferPlinth?: boolean; plinthMm?: number };
const cabinet = 'шкаф|корпус|тумб|издели|блок|пенал|композици|секци';
const wall = new RegExp(String.raw`\b(?:wall-mounted|floating)\b|(?:навесн|подвесн)\p{L}*\s+(?:${cabinet})\p{L}*|(?:${cabinet})\p{L}*[^.!?\n]{0,60}(?:подвешен|навешен|висит\s+(?:над\s+полом|на\s+стене)|креп\p{L}*\s+к\s+стене)|(?:навесить|подвесить|повесить)\s+(?:${cabinet})\p{L}*|^\s*(?:висит\s+над\s+полом|подвесить\s+над\s+полом)`, 'iu');
const floor = /(?:издели|шкаф|корпус|тумб|секци)\p{L}*[^.!?\n]{0,46}(?:стоит|устанавлива\p{L}*)\s+(?:прямо\s+)?на\s+полу|напольн\p{L}*\s+(?:шкаф|тумб|корпус)|не\s+висит\s+над\s+полом|\b(?:floor-standing|floor-mounted)\b/iu;
const plinthSupport = /(?:опира\p{L}*|сто\p{L}*)\s+на\s+цокол|(?:шкаф|корпус|тумб)\p{L}*\s+на\s+цокол/iu;
const legSupport = /(?:опира\p{L}*|стоит|постав\p{L}*)\s+на\s+ножк|(?:шкаф|корпус|тумб|комод|издели)\p{L}*\s+на\s+(?:четыр[её]х\s+)?ножк|(?:сдела\p{L}*|добав\p{L}*|нужн\p{L}*)\s+(?:отдельн\p{L}*\s+)?ножк/iu;
const noCaster=/(?:без|убери|не\s+добавляй)\s+(?:кол[её]с|ролик)/iu;
const noLegs = /без\s+(?:(?:цокол\p{L}*)\s*(?:,|и)\s*)?нож(?:ек|к\p{L}*)|(?:убери|не\s+(?:добавляй|делай|нужны))\s+ножк/iu;
const literalLeg = /(?:высот\p{L}*\s+нож(?:ек|к\p{L}*)|нож(?:ек|к\p{L}*)(?:\s+высотой)?)\s*[:=—–-]?\s*(\d+(?:[.,]\d+)?)\s*(мм|см|м|mm|cm)(?!\p{L})/iu;
const noPlinth = /без\s+(?:(?:ножек|опор)\s*(?:,|и)\s*)?цокол|(?:цокол\p{L}*\s+нет|убери\s+цоколь)/iu;
const noWall = /(?:не\s+подвеш|не\s+висит|без\s+подвес)/iu;
const bound = String.raw`(?:низ|нижн\p{L}*\s+(?:грань|кромк\p{L}*|край))\s+(?:(?:самого|всего)\s+)?(?:${cabinet})\p{L}*`;
const amount = String.raw`(\d+(?:[.,]\d+)?)\s*(мм|см|м|mm|cm)(?!\p{L})`;
const readElevation = new RegExp(String.raw`(?:${bound}(?:\s+(?:на|высот\p{L}*|от\s+пола)){0,2}|зазор\s+(?:(?:под|до)\s+(?:${cabinet})\p{L}*|от\s+пола\s+до\s+(?:${cabinet})\p{L}*))\s*(?:[:=—–-]\s*)?${amount}\s*(?:от|над|до)\s+пол\p{L}*`, 'iu');
const readNamedGap = new RegExp(String.raw`(?:${bound}\s+от\s+пола|зазор\s+(?:под\s+(?:${cabinet})\p{L}*|от\s+пола\s+до\s+(?:${cabinet})\p{L}*))\s*[:=—–-]?\s*${amount}`, 'iu');
const literalElev = new RegExp(String.raw`(?:${cabinet})\p{L}*[^.!?\n]{0,48}(?:висит|подвешен|навешен|подвесить|повесить)\p{L}*\s+(?:на\s+(?:высоте\s+)?|с\s+просветом\s+)?${amount}\s*(?:над|от)\s+пол\p{L}*`, 'iu');
const literalPlinth = new RegExp(String.raw`(?:высот\p{L}*\s+цокол\p{L}*|цокол\p{L}*(?:\s+высотой)?)\s*[:=—–]?\s*${amount}`, 'iu');
const approximate = /≈|примерно|приблизительно|ориентировочно|около/iu;

function lengthFrom(line: string, ...patterns: RegExp[]) {
  if (approximate.test(line)) return;
  const result = patterns.map(pattern=>pattern.exec(line)).find(Boolean);
  if (!result) return;
  return Number(result[1].replace(',', '.')) * (/^(?:см|cm)$/iu.test(result[2]) ? 10 : /^м$/iu.test(result[2]) ? 1000 : 1);
}

function authoredSupport(line: string): Support | undefined {
  if(explicitCasterSupport(line)&&!noCaster.test(line))return 'legs';
  if (!noLegs.test(line) && (legSupport.test(line) || lengthFrom(line,literalLeg)!==undefined)) return 'legs';
  if (plinthSupport.test(line)) return 'plinth';
  if (floor.test(line)) return 'floor';
  if (noWall.test(line)) return 'unknown';
  if (wall.test(line)) return 'wall';
}

function observedClearance(block: Block, heightMm: number, includesSupport = false) {
  const gap = block.mounting?.gap;
  if (!gap) return;
  const [left,top,right,bottom] = block.bbox;
  const pixelHeight = bottom-top;
  const sharedWidth = Math.min(gap[2],right)-Math.max(gap[0],left);
  const gapHeight = gap[3]-gap[1];
  const opening = gapHeight*heightMm/(pixelHeight+(includesSupport?gapHeight:0));
  if (Math.abs(gap[1]-bottom)<=Math.max(8,pixelHeight*.06) && sharedWidth>=(right-left)*.3 &&
      opening>=10 && opening<=Math.min(24000,heightMm*.85)) return Math.round(opening);
}

export function resolvePhotoMount(block: Block, heightMm: number, lines: readonly string[], single: boolean,
  assumptions: Set<string>, signedPlinthMm = block.dimensions?.plinthMm, bodyOnlyHeight=false): MountResolution {
  const quoted = lines.flatMap(text => text.split(/[;\n]|\.(?!\d)/u)).filter(line => single ||
    /(?:вся\s+композици|вс[её]\s+издели|все\s+(?:корпуса|блоки))/iu.test(line) ||
    [block.id, block.name].some(name => name && !new RegExp(`^(?:${cabinet})\\p{L}*$`, 'iu').test(name) &&
      line.toLowerCase().includes(name.toLowerCase())));
  const mount = block.mounting;
  const newest = [...quoted].reverse();
  const instructions = quoted.join('\n');
  const datum = readCaseworkMountDatum(instructions);
  if (datum?.axis === 'hardware')
    throw modelError('MODEL_INVALID', 'Указана высота крепежа. Уточните отметку низа корпуса или расстояние от его низа до оси крепежа.');
  const exact = datum ? datum.heightMm - (datum.axis === 'top' ? heightMm : datum.axis === 'center' ? heightMm / 2 : 0) :
    newest.map(line=>lengthFrom(line,readElevation,readNamedGap,literalElev)).find(mm=>mm!==undefined);
  if (single && requestsCabinetBodyOnly(instructions)) {
    const bottoms = namedCaseworkBottomDatums(instructions), elevation = bottoms[0] ?? exact;
    if (bottoms.length > 1 || elevation !== undefined && !(elevation >= 0 && elevation <= 24000))
      throw modelError('MODEL_INVALID', 'Укажите одну допустимую отметку низа корпуса от пола.');
    return { mounting: { elevation: elevation ?? 0, source: elevation === undefined ? 'assumed' : 'user', support: 'unknown' }, suppressPlinth: true };
  }
  const plinthMm = newest.map(line=>lengthFrom(line,literalPlinth)).find(mm=>mm!==undefined);
  const supportLine = newest.find(line=>authoredSupport(line)!==undefined || noLegs.test(line) || lengthFrom(line,literalPlinth)!==undefined);
  const literalSupport = supportLine && (authoredSupport(supportLine) ?? (lengthFrom(supportLine,literalPlinth)!==undefined?'plinth':undefined));
  const unreliableLegs = mount?.support==='legs' && (supportLine && noLegs.test(supportLine) || !mount.gap && mount.evidence!=='visual');
  const declared = literalSupport || (unreliableLegs || unverifiedPhotoPlinth(mount) ? 'unknown' : mount?.support ?? 'unknown');
  const support = !literalSupport && declared==='floor' && exact!==undefined && exact>0 ? 'unknown' : declared;
  const plinthDirective = newest.find(line=>noPlinth.test(line) || lengthFrom(line,literalPlinth)!==undefined || authoredSupport(line)==='plinth');
  const suppressPlinth = plinthDirective!==undefined && noPlinth.test(plinthDirective);
  const base = { suppressPlinth, ...(!suppressPlinth && plinthMm !== undefined && { plinthMm }) };
  if (support==='legs') {
    const casters=(mount?.casters||quoted.some(explicitCasterSupport))&&!quoted.some(line=>noCaster.test(line));
    const literal = newest.map(line=>lengthFrom(line,literalLeg)).find(mm=>mm!==undefined) ?? exact;
    const visual = observedClearance(block,heightMm,!bodyOnlyHeight);
    const height = literal ?? visual ?? Math.min(120,Math.max(25,Math.round(heightMm*.1/5)*5));
    if (height < 10 || heightMm-height < 100) throw modelError('MODEL_INVALID', 'Уточните высоту ножек. Над ними должно остаться место для корпуса.');
    const source = literal!==undefined ? 'user' : visual!==undefined ? 'visual' : 'assumed';
    if (source!=='user') assumptions.add('Высота '+(casters?'роликовых опор ':'ножек ')+height+' мм '+(source==='visual'?'оценена по снимку.':'принята для эскиза.'));
    assumptions.add(casters?'В эскизе предусмотрены четыре роликовые опоры по углам дна.':'Под каждым корпусом показаны четыре эскизные опоры. Сечение, материал и способ крепления ножек подлежат согласованию.');
    return {legs:{height,source,...(casters&&{casters:true})},suppressPlinth:true};
  }
  if (support==='floor'||support==='plinth')
    return { ...base, ...(support==='plinth'&&{inferPlinth:true}) };
  const given = exact ?? (mount?.evidence === 'brief' ? mount.floorElevationMm : undefined);
  if (support==='unknown' && !suppressPlinth && (plinthMm??signedPlinthMm??0)>0 && given===undefined) return base;
  if (given !== undefined) {
    if (!(given>=0 && given<=24000) || support==='wall' && given===0)
      throw modelError('MODEL_INVALID', 'Уточните допустимую отметку низа корпуса от пола.');
    if (support==='unknown' && given>0) assumptions.add('Просвет под корпусом указан в задании. Способ опоры требует подтверждения.');
    return { mounting: { elevation: given, source: 'user', support }, suppressPlinth: true };
  }
  const visual = observedClearance(block,heightMm);
  if (visual!==undefined) {
    assumptions.add(support==='wall' ? 'Просвет под подвесным корпусом около ' + visual + ' мм оценён по виду. Монтажная отметка требует обмера.' :
      'Просвет под корпусом около ' + visual + ' мм оценён по снимку, способ опоры скрыт.');
    return { mounting:{elevation:visual,source:'visual',support},suppressPlinth:true };
  }
  const estimated = estimatePhotoFloorBand(block, heightMm);
  if (estimated !== undefined) {
    assumptions.add('Низ корпуса принят для эскиза примерно в ' + estimated + ' мм над полом по высоте видимой полосы. ' +
      (support === 'wall' ? 'Монтажную отметку нужно проверить обмером.' : 'Способ опоры требует подтверждения.'));
    return { mounting: { elevation: estimated, source: 'assumed', support }, suppressPlinth: true };
  }
  if (support==='unknown') {
    if(mount || block.observedClosureBottom!==undefined)
      assumptions.add('Отметка низа корпуса принята для эскиза. Просвет и способ опоры на снимке не определены.');
    return base;
  }
  const authoredY = block.dimensions?.yMm;
  const elevation = authoredY && authoredY > 0 ? authoredY : Math.round(Math.max(20, Math.min(120, heightMm * .045)) / 5) * 5;
  assumptions.add('Просвет под подвесным корпусом ' + elevation + ' мм принят для эскиза. Монтажная отметка требует обмера.');
  return { mounting: { elevation, source: 'assumed', support }, suppressPlinth: true };
}

/** Convert measured elevations into shell coordinates when the global outline includes feet. */
export function viewAboveLegs(view: FastCaseworkView, height: number): FastCaseworkView {
  const level = (value: number) => Math.round((value - height) * 1000) / 1000;
  return { ...view, heightMm: level(view.heightMm), plinthMm: undefined,
    shells: view.shells?.map(shell => ({ ...shell, topMm: level(shell.topMm) })),
    columns: view.columns?.map(column => ({ ...column, bottomMm: Math.max(0, level(column.bottomMm)), topMm: level(column.topMm),
      shelfLevelsMm: column.shelfLevelsMm.map(level), shelves: column.shelves?.map(shelf => ({ ...shelf, levelMm: level(shelf.levelMm) })),
      rodLevelsMm: column.rodLevelsMm?.map(level) })),
    topBox: view.topBox && { ...view.topBox, bottomMm: level(view.topBox.bottomMm) },
  };
}

type LegOwner = { id: string; height: number };
const up = [-Math.SQRT1_2, 0, 0, Math.SQRT1_2] satisfies [number, number, number, number];
const near = (a:number,b:number) => Math.abs(a-b)<.1;

function shellBottom(scene: Scene, id: string): ScenePanel {
  const bottom = scene.panels.find(part => part.moduleId === id && part.role === 'bottom' && part.plane === 'xz' && !part.frame);
  if (!bottom) throw modelError('MODEL_INVALID', 'Не удалось привязать ножки к нижней плоскости корпуса.');
  return bottom;
}

export function addPhotoLegs(spec: WebSpec, scene: Scene, owners: readonly LegOwner[]): WebSpec {
  const groups = [...(spec.groups ?? [])], solids = [...(spec.solids ?? [])];
  owners.forEach(({id,height}, index) => {
    const bottom = shellBottom(scene,id);
    const width = bottom.max[0] - bottom.min[0], depth = bottom.max[2] - bottom.min[2];
    const radius = Math.min(17, width/9, depth/9);
    if (radius < 6) throw modelError('MODEL_INVALID', 'Для четырёх отдельных ножек недостаточно места на дне корпуса.');
    const group = `${id.slice(0,44)}-legs-${index+1}`;
    groups.push({id:group,name:'Эскизные опоры',moduleId:id});
    const loops = bottom.contours?.map(sample);
    for (const a of [.2,.8]) for (const b of [.2,.8]) {
      const x = width*a, z = depth*b;
      if (loops && Array.from({length:24}, (_, i) => 2*Math.PI*i/24).some(angle => {
        const p: [number,number] = [x+radius*Math.cos(angle),z+radius*Math.sin(angle)];
        return !inLoop(p,loops[0]) || loops.slice(1).some(loop=>inLoop(p,loop));
      })) throw modelError('MODEL_INVALID', 'Место опоры пересекает вырез дна. Уточните расположение ножек.');
      solids.push({ id:`${group}-${a===.2?'l':'r'}-${b===.2?'n':'f'}`,name:'Эскизная ножка',groupId:group,role:'leg',
        materialId:'metal-aluminum-graphite',x:bottom.min[0]+x,y:bottom.min[1]-height,z:bottom.min[2]+z,rotation:up,
        geometry:{kind:'revolution',height,bottomRadius:radius,topRadius:radius} });
    }
  });
  return { ...spec,groups,solids };
}

export function checkPhotoLegs(scene: Scene, id: string, height: number, floor: number) {
  const bottom = shellBottom(scene,id);
  const supports = scene.solids?.filter(part => part.moduleId===id && part.role==='leg') ?? [];
  const separate = supports.every((part,i) => supports.slice(i+1).every(other =>
    [0,2].some(axis => part.max[axis] <= other.min[axis]+.01 || other.max[axis] <= part.min[axis]+.01)));
  if (supports.length!==4 || !separate || scene.panels.some(part=>part.moduleId===id && part.role==='plinth') ||
      supports.some(part=>part.sku || !near(part.min[1],floor) || !near(part.max[1],bottom.min[1]) || !near(part.max[1]-part.min[1],height)))
    throw modelError('MODEL_INVALID', 'Ножки должны отдельно опираться на пол и упираться в дно без сплошного цоколя.');
}
