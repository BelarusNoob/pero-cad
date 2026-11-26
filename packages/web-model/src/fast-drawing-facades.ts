import sharp from 'sharp';
import { explicitEnvelope } from './dimensions.js';
import type { FastCaseworkCheck } from './fast-casework-verify.js';
import type { FastPerception } from './fast-perception.js';
import type { FastSources } from './fast-sources.js';
import type { WebTurnInput } from './planner.js';
import { explicitSourceRoles } from './reference-context.js';
import { verifiedReferenceCounts } from './reference-intent.js';
import { modelError, type Scene } from './spec.js';

type Box = FastPerception['blocks'][number]['bbox'];
type Face = FastPerception['blocks'][number]['faces'][number];
type Pixels = { data: Buffer; width: number; height: number };
export type DrawingFacadeEvidence = { image: number; bounds: Box; leaves: Box[] };

const widthOf = (box: Box) => box[2] - box[0];
const heightOf = (box: Box) => box[3] - box[1];
const union = (boxes: readonly Box[]): Box => [Math.min(...boxes.map(box => box[0])), Math.min(...boxes.map(box => box[1])),
  Math.max(...boxes.map(box => box[2])), Math.max(...boxes.map(box => box[3]))];

/** White fields enclosed by ink, with their actual pixel extent. Background always touches the canvas edge. */
function enclosedFields(raster: Pixels, threshold: number) {
  const { data, width, height } = raster;
  const visited = new Uint8Array(data.length), work = new Int32Array(data.length);
  const result: Box[] = [];
  for (let start = 0; start < data.length; start++) {
    if (visited[start] || data[start] < threshold) continue;
    let tail = 1, x0 = width, y0 = height, x1 = 0, y1 = 0;
    visited[start] = 1;
    work[0] = start;
    function visit(next: number) {
      if (!visited[next] && data[next] >= threshold) {
        visited[next] = 1;
        work[tail++] = next;
      }
    }
    for (let head = 0; head < tail; head++) {
      const at = work[head], x = at % width, y = Math.floor(at / width);
      x0 = Math.min(x0, x); y0 = Math.min(y0, y);
      x1 = Math.max(x1, x + 1); y1 = Math.max(y1, y + 1);
      if (x > 0) visit(at - 1);
      if (x + 1 < width) visit(at + 1);
      if (y > 0) visit(at - width);
      if (y + 1 < height) visit(at + width);
    }
    const w = x1 - x0, h = y1 - y0;
    if (x0 > 0 && y0 > 0 && x1 < width && y1 < height && w >= 6 && h >= height * .18 && tail >= w * h * .96)
      result.push([x0, y0, x1, y1]);
  }
  return result;
}

function frame(raster: Pixels, body: Box, threshold: number): Box {
  const result = [...body] as Box;
  const x = Math.floor((body[0] + body[2]) / 2), y = Math.floor((body[1] + body[3]) / 2);
  const cap = Math.max(2, Math.floor(Math.min(widthOf(body), heightOf(body)) * .045));
  for (const axis of [0, 1] as const) for (const edge of [axis, axis + 2]) {
    const step = edge < 2 ? -1 : 1;
    const available = axis === 0 ? raster.width : raster.height;
    for (let n = 0; n < cap; n++) {
      const position = result[edge] - (edge < 2 ? 1 : 0);
      if (position < 0 || position >= available) break;
      const ink = axis === 0 ? raster.data[y * raster.width + position] : raster.data[position * raster.width + x];
      if (ink >= threshold) break;
      result[edge] += step;
    }
  }
  return result;
}

function lineOfFacades(raster: Pixels, threshold: number, ratio: number | undefined) {
  const fields = enclosedFields(raster, threshold);
  const rows = new Map<string, { bounds: Box; leaves: Box[] }>();
  for (const box of fields) {
    const tolerance = Math.max(2, heightOf(box) * .018);
    const aligned = fields.filter(field => Math.abs(field[1] - box[1]) <= tolerance && Math.abs(field[3] - box[3]) <= tolerance)
      .sort((left, right) => left[0] - right[0]);
    const groups: Box[][] = [];
    for (const cell of aligned) {
      const group = groups.at(-1), previous = group?.at(-1);
      const gap = previous ? cell[0] - previous[2] : Infinity;
      if (group && gap >= 0 && gap <= Math.max(4, Math.min(widthOf(previous!), widthOf(cell)) * .12)) group.push(cell);
      else groups.push([cell]);
    }
    const leaves = groups.find(group => group.includes(box))!;
    const inside = union(leaves), bounds = frame(raster, inside, threshold);
    const aspect = widthOf(bounds) / heightOf(bounds);
    if (widthOf(bounds) * heightOf(bounds) < raster.width * raster.height * .055 ||
        (ratio !== undefined && Math.abs(aspect / ratio - 1) > .16)) continue;
    // A single unadorned outline in a drawing can be an opening or a projection of the body.
    if (leaves.length === 1 && (inside[0] - bounds[0] < 2 || bounds[2] - inside[2] < 2)) continue;
    rows.set(inside.join(','), { bounds, leaves });
  }
  return rows.size === 1 ? [...rows.values()][0] : undefined;
}

/** In a filled elevation narrow paper gaps can be separate enclosed rectangles too.
 * Identify the printed fascia fill before interpreting gaps as leaves. */
async function filledElevation(bytes:Buffer, ratio:number|undefined) {
  const {data,info}=await sharp(bytes,{limitInputPixels:40_000_000}).rotate()
    .resize({width:1000,height:1000,fit:'inside',withoutEnlargement:true}).removeAlpha().toColourspace('srgb').raw().toBuffer({resolveWithObject:true});
  const {width,height}=info,bg=data.readUIntBE(0,3),colors=new Map<number,number>();
  for(const i of [width-1,(height-1)*width,width*height-1])if(data.readUIntBE(i*3,3)!==bg)return;
  for(let i=0;i<width*height;i+=2){const c=data.readUIntBE(i*3,3);colors.set(c,(colors.get(c)??0)+1);}
  const main=[...colors].sort((a,b)=>b[1]-a[1]);
  if(main.slice(0,8).reduce((s,c)=>s+c[1],0)<width*height*.45)return;
  const leaves:Box[]=[];
  for(const [c,n] of main.slice(0,10)){
    if(c===bg||n<width*height*.018)continue;
    const mask=Buffer.alloc(width*height);
    for(let i=0;i<mask.length;i++)if(data.readUIntBE(i*3,3)===c)mask[i]=255;
    leaves.push(...enclosedFields({data:mask,width,height},200).filter(b=>widthOf(b)>.057*width));
  }
  leaves.sort((a,b)=>a[0]-b[0]);if(!leaves.length)return;
  const row=leaves[0], tol=Math.max(2,heightOf(row)*.018);
  if(leaves.some((b,i)=>Math.abs(b[1]-row[1])>tol||Math.abs(b[3]-row[3])>tol||
    i>0&&(b[0]<leaves[i-1][2]||b[0]-leaves[i-1][2]>width*.10)))return;
  const box:Box=[width,height,0,0];
  for(let y=0;y<height;y++)for(let x=0;x<width;x++)if(data.readUIntBE((y*width+x)*3,3)!==bg){
    box[0]=Math.min(box[0],x);box[1]=Math.min(box[1],y);box[2]=Math.max(box[2],x+1);box[3]=Math.max(box[3],y+1);
  }
  const areas=leaves.reduce((sum,b)=>sum+heightOf(b)*widthOf(b),0);
  if(areas<widthOf(box)*heightOf(box)*.67 || ratio && Math.abs(widthOf(box)/heightOf(box)/ratio-1)>.16)return;
  const normal=(b:Box)=>b.map((p,i)=>Math.round(1000*p/(i%2?height:width))) as Box;
  return {bounds:normal(box),leaves:leaves.map(normal)};
}

async function readSceneLine(bytes: Buffer, ratio: number | undefined) {
  const filled=await filledElevation(bytes,ratio);
  if(filled)return filled;
  const { data, info } = await sharp(bytes, { limitInputPixels: 40_000_000 }).rotate()
    .resize({ width: 1200, height: 950, fit: 'inside', withoutEnlargement: true })
    .flatten({ background: 'white' }).greyscale().raw().toBuffer({ resolveWithObject: true });
  const raster = { data, width: info.width, height: info.height };
  const histogram = new Uint32Array(256);
  for (const value of data) histogram[value]++;
  let paper = 0, count = 0;
  while (paper < 255 && (count += histogram[paper]) < data.length * .72) paper++;
  if (paper < 190) return;
  const distinct = [paper - 65, paper - 35].map(threshold => lineOfFacades(raster, threshold, ratio));
  const [strong, soft] = distinct;
  if (!strong || !soft || strong.leaves.length !== soft.leaves.length || strong.leaves.some((box, i) =>
    box.some((coordinate, axis) => Math.abs(coordinate - soft.leaves[i][axis]) > 2))) return;
  const normalize = (box: Box) => box.map((value, axis) => Math.round(1000 * value / (axis % 2 ? info.height : info.width))) as Box;
  return { bounds: normalize(soft.bounds), leaves: soft.leaves.map(normalize) };
}

const drawing = /черт[её]ж|эскиз|схем[аеуы]|drawing|sketch/iu;
const hinged = /распашн|створк|дверц|\bhinged\b|\bdoors?\b/iu;

/** Mechanical meaning comes from the brief. Pixels alone cannot distinguish a door from an opening. */
export async function readDrawingFacadeEvidence(input: WebTurnInput, sources: Pick<FastSources, 'roles' | 'views'>, brief = input.text): Promise<DrawingFacadeEvidence | undefined> {
  if (!brief.split(/[.!?;\n]/u).some(clause => drawing.test(clause) && hinged.test(clause) && !/без\s+(?:двер|створк)|не\s+(?:нуж|предусмотр|использ)/iu.test(clause))) return;
  const declared = explicitSourceRoles(input);
  const assigned = input.images.map((item, i) => ({ item, index: i + 1, role: declared(item.sourceImageNumber ?? i + 1) }));
  const candidates = assigned.filter(({ index, role }) => role === 'layout' || role === undefined && sources.roles[index - 1] === 'layout');
  if (!candidates.length || candidates.length > 3) return;
  const size = explicitEnvelope(brief);
  const outcomes = await Promise.all(candidates.map(async ({ item, index }) => {
    const views = sources.views.filter(view => view.image === index);
    const ratio = size.width && size.height ? size.width / size.height : views.length === 1 ? views[0].widthMm / views[0].heightMm : undefined;
    try {
      const proof = await readSceneLine(Buffer.from(item.data, 'base64'), ratio);
      return proof && { image: index, ...proof };
    } catch { return undefined; }
  }));
  const certain = outcomes.filter(outcome => outcome !== undefined);
  return certain.length === 1 ? certain[0] : undefined;
}

export function drawingFacadeInstructions(proof: Pick<DrawingFacadeEvidence, 'image'>) {
  return '\nФасадный чертёж для видимой компоновки — изображение №' + proof.image +
    '. Используй его как visualImage. Число, порядок и границы распашных створок считай на нём. Образцы отделки определяют материал.';
}

export function reconcileDrawingFacades(layout: FastPerception, proof: DrawingFacadeEvidence, brief: string): FastPerception {
  const literal = verifiedReferenceCounts(brief).doors;
  if (literal !== undefined && literal !== proof.leaves.length)
    throw modelError('MODEL_INVALID', `На фасадном эскизе №${proof.image} видно ${proof.leaves.length} створок, в задании указано ${literal}. Уточните нужное число.`);
  const [block] = layout.blocks;
  if (layout.blocks.length !== 1 || layout.accessories.length || block.kind !== 'cabinet' ||
      block.faces.some(face => face.kind !== 'door' && face.kind !== 'mirror')) return layout;
  const sameView = layout.visualImage === proof.image;
  const finishes = new Set(block.faces.map(face => face.finish).filter(value => value !== undefined));
  const specifiedPush = /нажати|push[- ]?to[- ]?open|tip[- ]?on/iu.test(brief);
  let faces = proof.leaves.map((bbox): Face => {
    const center = (bbox[0] + bbox[2]) / 2;
    const match = sameView ? block.faces.find(face => center >= face.bbox[0] && center <= face.bbox[2]) : undefined;
    const pull = match?.pull;
    const handle = pull?.bbox && ((pull.bbox[0] + pull.bbox[2]) / 2 >= bbox[0] && (pull.bbox[0] + pull.bbox[2]) / 2 <= bbox[2]) ? pull :
      pull?.kind === 'push' && specifiedPush ? { kind: 'push' as const } : undefined;
    return { kind: match?.kind ?? 'door', bbox, finish: match?.finish ?? (finishes.size === 1 ? [...finishes][0] : undefined),
      ...(handle && { pull: handle }) };
  });
  const widths = faces.map(face => widthOf(face.bbox));
  if (faces.length > 1 && faces.length <= 24 && Math.max(...widths) <= Math.min(...widths) * 1.07 &&
      faces.every(face => face.kind === 'door' && !face.pull && face.finish === faces[0].finish))
    faces = [{ ...faces[0], bbox: union(proof.leaves), count: faces.length, repeat: 'x' }];
  return { ...layout, visualImage: proof.image,
    sources: layout.sources.map(item => item.image === proof.image ? { ...item, role: 'drawing' } : item),
    blocks: [{ ...block, bbox: proof.bounds, faces }] };
}

export function verifyDrawingFacades(scene: Scene, proof: DrawingFacadeEvidence, brief = ''): FastCaseworkCheck {
  const fronts = scene.panels.filter(panel => panel.role === 'front');
  const hingeTracks = (scene.motions ?? []).flatMap(motion => motion.kind === 'door' ? motion.tracks.filter(track =>
    track.type === 'hinge' && Math.abs(track.axis[1]) >= .999) : []);
  const expected = proof.leaves.length, actual = fronts.length;
  if (actual !== expected || fronts.some(front => hingeTracks.filter(track => track.partIds.includes(front.id)).length !== 1))
    throw modelError('MODEL_INVALID', `Нужна локальная сверка фасадов. На чертеже №${proof.image} видно ${expected} распашных створок; в конструкции ${actual}.`);
  const openSpan = /без\s+(?:внутренн\p{L}*\s+)?перегород|не\s+добавляй\p{L}*[^.!?;\n]*перегород/iu.test(brief);
  if (openSpan && scene.panels.some(panel => panel.role === 'partition'))
    throw modelError('MODEL_INVALID', 'Нужна локальная сверка фасадов. По заданию корпус с общим пролётом, в конструкции появилась перегородка.');
  return { scope: 'Чертёж №' + proof.image, label: 'Распашные створки', expected, actual, unit: 'count', source: 'drawing' };
}
