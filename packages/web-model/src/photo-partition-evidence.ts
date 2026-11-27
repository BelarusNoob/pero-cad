import sharp from 'sharp';
import { recognizeWords } from './local-ocr.js';
import type { PartitionPerception, PartitionPixelPattern, PhotoQuad, PhotoView } from './photo-dimension-perception.js';
import type { WebTurnInput } from './planner.js';

type Raster = { data: Buffer; width: number; height: number };
type LuminousPoint = { x: number; y: number; width: number; height: number };
type Band = PartitionPerception['partition']['bands'][number];
const mid = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};

/** Read small colour-temperature digits in isolation. A whole-card pass can confuse 3 and 5. */
export async function readPhotoLedKelvin(input: Buffer): Promise<number | undefined> {
  try {
    const image = sharp(input, { limitInputPixels: 40_000_000 }).rotate().flatten({ background: 'white' });
    const { data, info } = await image.png().toBuffer({ resolveWithObject: true });
    const words = await recognizeWords(data, { scale: Math.min(4.5, 2400 / Math.max(info.width, info.height)) });
    const markers = words.filter(word => /^led:?$/i.test(word.text));
    if (!markers.length) return;
    const readings = await Promise.all(markers.map(async marker => {
      const left = Math.ceil(marker.left + marker.width + marker.height * .12);
      const top = Math.max(0, Math.floor(marker.top - marker.height * .28));
      const width = Math.min(info.width - left, Math.round(marker.width * 2.5));
      const height = Math.min(info.height - top, Math.round(marker.height * 2.1));
      if (width < 9 || height < 5) return;
      const cropped = await sharp(data).extract({ left, top, width, height }).png().toBuffer();
      const scale = marker.height < 10 ? 8 : Math.max(2, 56 / marker.height);
      const passes = await Promise.all([6, 11].map((mode) => recognizeWords(cropped, { numeric: true, mode: mode as 6 | 11, scale })));
      const values = passes.map(result => result.find(word => /^\d{4}$/.test(word.text) &&
        Number(word.text) >= 1800 && Number(word.text) <= 6500)?.text);
      return values[0] && values[0] === values[1] ? Number(values[0]) : undefined;
    }));
    return readings[0] && readings.every(value => value === readings[0]) ? readings[0] : undefined;
  } catch { return undefined; }
}

function luminousPoints(image: Raster): LuminousPoint[] {
  const { data, width, height } = image, count = width * height;
  const visited = new Uint8Array(count), result: LuminousPoint[] = [];
  const warm = (id: number) => {
    const r = data[id * 3], g = data[id * 3 + 1], b = data[id * 3 + 2];
    return r > 204 && g > 176 && b > 120 && r - b > 8;
  };
  for (let id = 0; id < count; id++) {
    if (visited[id] || !warm(id)) continue;
    const queue = [id];
    visited[id] = 1;
    let left = width, right = 0, top = height, bottom = 0;
    for (let at = 0; at < queue.length; at++) {
      const current = queue[at], x = current % width, y = Math.floor(current / width);
      left = Math.min(left, x); right = Math.max(right, x); top = Math.min(top, y); bottom = Math.max(bottom, y);
      for (const next of [x ? current - 1 : -1, x + 1 < width ? current + 1 : -1, current - width, current + width]) {
        if (next < 0 || next >= count || visited[next] || !warm(next)) continue;
        visited[next] = 1;
        queue.push(next);
      }
    }
    const w = right - left + 1, h = bottom - top + 1;
    if (w < width * .027 || w > width * .14 || h < 8 || h > height * .065 || w / h < .55 || w / h > 1.6 ||
        queue.length < w * h * .53 || left < 2 || top < 2 || right >= width - 2 || bottom >= height - 2) continue;
    result.push({ x: (left + right) / 2, y: (top + bottom) / 2, width: w, height: h });
  }
  return result;
}

const grey = (image: Raster, x: number, y: number) => {
  const at = (y * image.width + x) * 3;
  return image.data[at] * .299 + image.data[at + 1] * .587 + image.data[at + 2] * .114;
};

function verticalEdges(image:Raster) {
  const gradient = new Float64Array(image.width), coherence = new Float64Array(image.width);
  const stride = Math.max(4, Math.round(image.height / 120));
  for (let x = 3; x + 3 < image.width; x++) {
    const samples: number[] = [];
    for (let y = Math.round(image.height * .12); y < image.height * .88; y += stride)
      samples.push(grey(image, x + 3, y) - grey(image, x - 3, y));
    const contrast = mid(samples);
    gradient[x] = contrast;
    coherence[x] = samples.filter(value => Math.sign(contrast) * value > 5).length / samples.length;
  }
  return {gradient,coherence};
}

function repeatedRailEdges(image: Raster, points: LuminousPoint[], beadCentres: { x: number }[], direction?:-1|1) {
  const {gradient,coherence}=verticalEdges(image);
  let best: { edges: number[]; pitch: number; score: number; sign: number; contrast: number } | undefined;
  const smallest = Math.max(12, Math.ceil(image.width * .035), points.length?Math.floor(mid(points.map(point => point.width)) * .75):0);
  for (let pitch = smallest; pitch <= Math.floor(image.width / 4); pitch++) {
    for (let phase = 0; phase < pitch; phase++) for (const sign of direction?[direction]:[-1, 1]) {
      const links: { x: number; contrast: number; error: number }[] = [];
      let visible = 0;
      for (let predicted = phase; predicted < image.width - 7; predicted += pitch) {
        if (predicted <= 9) continue;
        visible++;
        let found: (typeof links)[number] | undefined;
        for (let x = predicted - 3; x <= predicted + 3; x++) {
          const contrast = gradient[x] * sign;
          if (contrast >= 18 && coherence[x] >= .75 && (!found || contrast > found.contrast))
            found = { x, contrast, error: Math.abs(x - predicted) };
        }
        if (found) links.push(found);
      }
      if (links.length < 4 || links.length !== visible) continue;
      const typical = mid(links.map(edge => edge.contrast));
      const variation = mid(links.map(edge => Math.abs(edge.contrast - typical)));
      if (variation > typical * .25) continue;
      const score = links.length * 8 + typical * .4 - variation - Math.max(...links.map(edge => edge.error)) * 3;
      const edges = links.map(edge => edge.x);
      if (beadCentres.some(center => edges.some(edge => Math.abs(edge - center.x) < pitch * .24))) continue;
      if (!best || score > best.score) best = { edges, pitch, score, sign, contrast: typical };
    }
  }
  return best;
}

function railSection(image: Raster, rails: NonNullable<ReturnType<typeof repeatedRailEdges>>) {
  const gradient = new Float64Array(image.width);
  const rows = Array.from({ length: 67 }, (_, i) => Math.round(image.height * (.16 + i * .68 / 67)));
  for (let x = 3; x + 3 < image.width; x++) {
    const values = rows.map(y => grey(image, x + 2, y) - grey(image, x - 2, y));
    const magnitude = mid(values);
    if (values.filter(value => Math.sign(magnitude) * value >= 4).length >= rows.length * .68) gradient[x] = Math.abs(magnitude);
  }
  function observedOffset(direction: -1 | 1) {
    const values: { offset: number; strength: number }[] = [];
    for (let distance = Math.ceil(rails.pitch * .16); distance <= rails.pitch * .46; distance++) {
      const offset = direction * distance;
      const support = rails.edges.map(edge => edge + offset).filter(x => x >= 3 && x + 3 < image.width).map(x => gradient[x]);
      if (support.length >= rails.edges.length - 1 && support.filter(amount => amount >= 10).length >= support.length * .66)
        values.push({ offset, strength: mid(support) });
    }
    return values.sort((a, b) => b.strength - a.strength)[0]?.offset;
  }
  const lo = observedOffset(-1), hi = observedOffset(1);
  if (lo === undefined || hi === undefined || hi - lo < rails.pitch * .32 || hi - lo > rails.pitch * .88) return;
  const margin = Math.max(2, Math.round(rails.pitch * .056));
  const suit = (at: number) => {
    if (at < 3 || at >= image.width - 3) return at; // The already visible end rail is cut by the photograph.
    const neighbours: number[] = [];
    for (let x = Math.max(3, at - margin); x <= Math.min(image.width - 4, at + margin); x++)
      if (gradient[x] >= 9) neighbours.push(x);
    return neighbours.sort((a, b) => gradient[b] / (1 + Math.abs(b - at) * .15) -
      gradient[a] / (1 + Math.abs(a - at) * .15))[0] ?? at;
  };
  const edges = rails.edges.map(edge => [suit(edge + lo), suit(edge + hi)] as const);
  const spans = edges.flatMap(([left, right], i) => {
    if (left < 3 || right >= image.width - 3 || gradient[left] < 9 || gradient[right] < 9) return [];
    const whole = right - left, edge = rails.edges[i];
    // At a close oblique angle both the front and the return of each rail can
    // be seen. A persisting dark turn between two faces is not an outer edge.
    // Use the larger visible face as the estimate when the pair is inseparable by tone.
    const sample = (x: number) => mid(rows.map(y => grey(image, x, y)));
    const middle = Array.from({ length: 9 }, (_, offset) => edge + offset - 4)
      .filter(x => x > left + whole * .24 && x < right - whole * .24)
      .map(x => ({x, level: sample(x)})).sort((a,b)=>a.level-b.level)[0];
    if (!middle) return [{whole}];
    const a = middle.x - left, b = right - middle.x;
    const side = Math.min(sample(Math.round((middle.x + left) / 2)), sample(Math.round((middle.x + right) / 2)));
    return [{whole, ...(side - middle.level >= 12 && {face: Math.max(a,b)})}];
  });
  const faces = spans.flatMap(span => span.face === undefined ? [] : [span.face]);
  const widths = faces.length >= Math.max(3, Math.ceil(spans.length * .66)) ? faces : spans.map(span=>span.whole);
  const typical = widths.length >= 3 ? mid(widths) : undefined;
  const agreeing = typical === undefined ? [] : widths.filter(width => Math.abs(width - typical) <= Math.max(2, typical * .14));
  return { centers: edges.map(([left, right]) => (left + right) / 2),
    width: typical !== undefined && agreeing.length >= Math.max(3, Math.ceil(widths.length * .66)) ? mid(agreeing) : undefined };
}

function railFinishColor(image:Raster,centres:readonly number[],width:number|undefined,top:number,bottom:number){
  if(!width||width<6)return;
  const swatches=centres.filter(x=>x>=width*.25&&x<image.width-width*.25).map(x=>[0,1,2].map(channel=>{
    const values=[.2,.35,.5,.65,.8].flatMap(h=>[-.18,.18].map(offset=>{
      const row=Math.round(top+h*(bottom-top)),column=Math.round(x+offset*width);
      return image.data[(row*image.width+column)*3+channel];
    }));return mid(values);
  }));
  if(swatches.length<3)return;
  const color=[0,1,2].map(channel=>mid(swatches.map(rgb=>rgb[channel])));
  if(swatches.filter(rgb=>rgb.every((v,i)=>Math.abs(v-color[i])<=22)).length<Math.ceil(swatches.length*.75))return;
  return '#'+color.map(v=>Math.round(v).toString(16).padStart(2,'0')).join('');
}

function railSpan(image: Raster, rails: NonNullable<ReturnType<typeof repeatedRailEdges>>) {
  const curve = Array.from({ length: image.height }, (_, y) => mid(rails.edges.map(x =>
    rails.sign * (grey(image, x + 3, y) - grey(image, x - 3, y)))));
  const threshold = Math.max(12, rails.contrast * .47), gap = Math.max(5, Math.round(image.height * .008));
  const spans: { top: number; bottom: number }[] = [];
  for (let y = 2; y + 2 < image.height; y++) {
    if (mid(curve.slice(y - 2, y + 3)) < threshold) continue;
    const last = spans.at(-1);
    if (last && y - last.bottom <= gap) last.bottom = y;
    else spans.push({ top: y, bottom: y });
  }
  const selected = spans.sort((a, b) => (b.bottom - b.top) - (a.bottom - a.top))[0];
  if (!selected || selected.bottom - selected.top < image.height * .62) return;
  const margin = Math.max(6, Math.round(image.height * .006));
  return { ...selected, complete: selected.top > margin && selected.bottom < image.height - margin - 1 };
}

function beadRhythm(image: Raster, centers: { x: number; span: number }[],minimum=.48) {
  const expected = mid(centers.map(item => item.span));
  const first = Math.round(image.height * .06), last = Math.round(image.height * .94);
  const arrays = centers.map(({ x, span }) => {
    const at = Math.round(x), pitch = Math.max(2, Math.round(span * .09)), sample = (y: number) =>
      [-2, -1, 0, 1, 2].reduce((sum, offset) => sum + grey(image, at + offset * pitch, y), 0) / 5;
    const vector = Array.from({ length: image.height }, (_, y) => sample(y));
    const radius = Math.max(3, Math.round(span * .21));
    return vector.map((value, y) => {
      if (y < radius || y + radius >= vector.length) return 0;
      let local = 0;
      for (let i = y - radius; i <= y + radius; i++) local += vector[i];
      return Math.max(-45, Math.min(45, value - local / (2 * radius + 1)));
    });
  });
  if(minimum<.48&&arrays.some(signal=>Math.sqrt(signal.slice(first,last).reduce((sum,value)=>sum+value**2,0)/(last-first))<3))return;
  let best: { period: number; score: number; min: number } | undefined;
  for (let period = Math.max(10, Math.ceil(expected * .83)); period <= expected * 1.42; period++) {
    const support = arrays.map(signal => {
      let covariance = 0, base = 0;
      for (let y = first; y + period <= last; y++) { covariance += signal[y] * signal[y + period]; base += signal[y] ** 2; }
      return covariance / Math.max(1, base);
    });
    const score = mid(support);
    if (!best || score > best.score) best = { period, score, min: Math.min(...support) };
  }
  return best && best.score >= minimum && best.min >= .32 ? best.period : undefined;
}

function lampPeriod(points: LuminousPoint[], seed: number) {
  const sorted = [...points].sort((a, b) => a.y - b.y);
  const periods = sorted.slice(1).flatMap((point, i) => {
    const gap = point.y - sorted[i].y, repetitions = Math.round(gap / seed);
    const period = gap / repetitions;
    return repetitions && Math.abs(period - seed) <= Math.min(1.4, seed * .07) ? [period] : [];
  });
  return periods.length ? mid(periods) : seed;
}

function visibleBeads(points: LuminousPoint[], period: number, span: { top: number; bottom: number }) {
  const radius = mid(points.map(point => point.height)) / 2;
  const origin = Math.min(...points.map(point => point.y));
  const first = Math.ceil((span.top + radius - origin) / period);
  const last = Math.floor((span.bottom - radius - origin) / period);
  const count = last - first + 1;
  return count >= points.length && count <= 80 ? count : undefined;
}

async function correctedBands(input: Buffer, view: PhotoView, bands?: Band[]):
  Promise<{ bands: Band[]; pattern?: PartitionPixelPattern; opticalPositions?:number[]; woodColor?:string } | undefined> {
  if (view.pose !== 'front' || view.framing === 'bottom-obscured') return;
  const beadColumns = bands?.filter(band => band.kind === 'beads') ?? [];
  if (bands && (beadColumns.length < 2 || beadColumns.some(band => (band.lightLevels?.length ?? 0) > 12))) return;
  const raster = sharp(input, { limitInputPixels: 40_000_000 }).rotate().flatten({ background: 'white' });
  const { data: oriented, info: original } = await raster.png().toBuffer({ resolveWithObject: true });
  const x = view.quad.map(point => point[0]), y = view.quad.map(point => point[1]);
  const padX = Math.ceil((Math.max(...x) - Math.min(...x)) * .026);
  const padY = Math.ceil((Math.max(...y) - Math.min(...y)) * .026);
  // The annotation points to an observed region. Allow small pixel errors before deciding whether its ends are visible.
  const left = Math.max(0, Math.floor(Math.min(...x)) - padX), right = Math.min(original.width, Math.ceil(Math.max(...x)) + padX);
  const top = Math.max(0, Math.floor(Math.min(...y)) - padY), bottom = Math.min(original.height, Math.ceil(Math.max(...y)) + padY);
  if (right - left < 100 || bottom - top < 200) return;
  const { data, info } = await sharp(oriented).extract({ left, top, width: right - left, height: bottom - top })
    .resize({ width: 760, height: 1800, fit: 'inside', withoutEnlargement: true }).removeAlpha().toColourspace('srgb')
    .raw().toBuffer({ resolveWithObject: true });
  if (info.channels !== 3) return;
  const image: Raster = { data, width: info.width, height: info.height };
  const spots = luminousPoints(image).sort((a, b) => a.x - b.x);
  if (spots.length < 3) return;
  const step = mid(spots.map(spot => spot.width)), lines: LuminousPoint[][] = [];
  for (const spot of spots) {
    const previous = lines.at(-1);
    if (previous && spot.x - previous[0].x < step * .65) previous.push(spot);
    else lines.push([spot]);
  }
  if (lines.length < 2 || lines.length > 30) return;
  const centers = lines.map(items => ({ x: mid(items.map(item => item.x)), span: mid(items.map(item => item.height)) }));
  const period = beadRhythm(image, centers);
  const rails = repeatedRailEdges(image, spots, centers);
  const span = rails && railSpan(image, rails);
  const residue = bands?.filter(band => band.kind !== 'led' || !band.lightLevels?.length) ?? [];
  const completePattern = !!(period && rails && span && residue.every(band => band.kind === 'beads' || band.kind === 'slat'));
  if (!completePattern && (!bands || lines.length !== beadColumns.length)) return;
  const periods = period ? lines.map(items => lampPeriod(items, period)) : [];
  const vertical = span ?? { top: 0, bottom: image.height - 1, complete: false };
  const counts = periods.map((candidate, i) => visibleBeads(lines[i], candidate, vertical));
  const supported = lines.map((items, index): Band => ({ kind: 'beads',
    beadCount: completePattern && vertical.complete ? counts[index] ?? beadColumns[index]?.beadCount : beadColumns[index]?.beadCount,
    lightLevels: items.map(point => Math.max(0, Math.min(1, 1 - (point.y - vertical.top) / (vertical.bottom - vertical.top))))
      .sort((a, b) => a - b) }));
  if (completePattern && rails) {
    const section = railSection(image, rails);
    const positions = (section?.centers ?? rails.edges).map(x => ({ x, band: { kind: 'slat' } as Band }));
    const ordered = [...positions, ...centers.map((center, index) => ({ x: center.x, band: supported[index] }))].sort((a, b) => a.x - b.x);
    const widthScale = (right - left) / image.width, heightScale = (bottom - top) / image.height;
    const clippedWidth = Math.min(rails.edges[0], image.width - 1 - rails.edges.at(-1)!) < rails.pitch * .31 || view.framing === 'side-cropped';
    const pattern: PartitionPixelPattern = { image: view.image, visibleSlats: rails.edges.length, visibleBeadColumns: lines.length,
      visibleBeads: counts.map(value => value ?? 0), heightPx: (vertical.bottom - vertical.top) * heightScale, pitchPx: rails.pitch * widthScale,
      beadPeriodPx: mid(periods) * heightScale, beadDiameterPx: mid(spots.map(spot => spot.height)) * heightScale,
      completeHeight: vertical.complete, clippedWidth,
      ...(section && { bandCentresPx: ordered.map(item => item.x * widthScale) }),
      ...(section?.width !== undefined && {slatWidthPx: section.width * widthScale}) };
    return { bands: ordered.map(item => item.band), pattern,opticalPositions:ordered.map(item=>item.x*widthScale),
      woodColor:section&&railFinishColor(image,section.centers,section.width,vertical.top,vertical.bottom) };
  }
  let index = 0;
  return { bands: residue.map(band => band.kind === 'beads' ? supported[index++] : band) };
}

type MeasuredBands=NonNullable<Awaited<ReturnType<typeof correctedBands>>>;

/** Confirm the whole row in the overview, using the measured detail as an independent pattern. */
async function registerOverview(input:Buffer,view:PhotoView,detail:MeasuredBands,recoverBounds:boolean) {
  const pattern=detail.pattern, marks=detail.opticalPositions;
  if(!pattern||!marks||view.image===pattern.image||view.framing==='side-cropped'||view.framing==='partial')return;
  const raw=await sharp(input,{limitInputPixels:40_000_000}).rotate().removeAlpha().toColourspace('srgb').raw()
    .toBuffer({resolveWithObject:true});
  const full:Raster={data:raw.data,width:raw.info.width,height:raw.info.height};
  const [tl,tr,br,bl]=view.quad, left=(tl[0]+bl[0])/2,right=(tr[0]+br[0])/2;
  const top=(tl[1]+tr[1])/2,bottom=(bl[1]+br[1])/2, expectedWidth=right-left;
  const pad=Math.max(5,expectedWidth*.085);
  const outside=Math.max(pad+5,expectedWidth*.22);
  const l=Math.max(0,Math.floor(left-outside)),r=Math.min(full.width,Math.ceil(right+outside));
  const t=Math.max(0,Math.round(top+(bottom-top)*.16)), b=Math.min(full.height,Math.round(top+(bottom-top)*.72));
  if(r-l<65||b-t<95)return;
  const crop=(start:number,end:number):Raster=>{
    const width=end-start,data=Buffer.alloc((b-t)*width*3);
    for(let y=t;y<b;y++)full.data.copy(data,(y-t)*width*3,(y*full.width+start)*3,(y*full.width+end)*3);
    return {data,width,height:b-t};
  };
  const wide=crop(l,r), {gradient,coherence}=verticalEdges(wide);
  const candidates=(expected:number,radius:number)=>{
    const options:number[]=[];
    for(let x=Math.max(3,Math.ceil(expected-radius));x<=Math.min(wide.width-4,Math.floor(expected+radius));x++)
      if(Math.abs(gradient[x])>=19&&coherence[x]>=.70)options.push(x);
    return options.sort((a,b)=>Math.abs(gradient[b])-Math.abs(gradient[a]));
  };
  // A repaired edge must recur with the same contrast in independent strips of the original view.
  const steady=(x:number,offsets:readonly number[]=[3])=>{
    const furthest=offsets.at(-1)!;
    if(l+x-furthest<0 || l+x+furthest>=full.width)return false;
    return [0,1,2].every(band=>{
      const support:number[]=[];
      for(let y=Math.ceil(wide.height*(.14+band*.24));y<wide.height*(.34+band*.24);y+=Math.max(1,Math.round(wide.height/160)))
        support.push(mid(offsets.map(distance=>Math.sign(gradient[x])*(grey(full,l+x+distance,t+y)-grey(full,l+x-distance,t+y)))));
      return mid(support)>=19 && support.filter(value=>value>8).length>=support.length*.72;
    });
  };
  const slats=marks.filter((_,index)=>detail.bands[index]?.kind==='slat');
  const beadMarks=marks.filter((_,index)=>detail.bands[index]?.kind==='beads');
  const matches=(a:number|undefined,z:number|undefined,repairing=false)=>{
    if(a===undefined||z===undefined||z-a<expectedWidth*.79||z-a>expectedWidth*1.23||l+a<5||full.width-(l+z)<6)return false;
    const face=crop(l+a,l+z+1);
    const runs=([-1,1] as const).flatMap(sign=>{
      const run=repeatedRailEdges(face,[],[],sign);
      return run?[run]:[];
    });
    return runs.some(rails=>{
      if(rails.edges.length!==pattern.visibleSlats||
        Math.max(rails.edges[0],face.width-1-rails.edges.at(-1)!)>rails.pitch*1.25||
        runs.some(other=>other.edges.length>rails.edges.length&&Math.abs(other.pitch-rails.pitch)<rails.pitch*.18))return false;
      // A thin highlight on the next rail shares the rhythm but does not separate the row from its surroundings.
      if(repairing){
        const context=[.3,.44,.58,.72,.86].map(fraction=>Math.max(4,Math.round(rails.pitch*fraction)));
        if(!steady(a,context)||!steady(z,context))return false;
      }
      // Refuse a proposed outer line when the rail rhythm visibly continues outside it.
      const outsideLattice=[[a+rails.edges[0]-rails.pitch,a,-1],[a+rails.edges.at(-1)!+rails.pitch,z,1]];
      if(outsideLattice.some(([predicted,border,direction])=>{
        if((predicted-border)*direction<3)return false;
        const radius=Math.max(2,Math.round(rails.pitch*.10));
        const separate=Math.max(5,rails.pitch*.19);
        for(let x=Math.max(3,Math.round(predicted)-radius);x<=Math.min(wide.width-4,Math.round(predicted)+radius);x++){
          const power=rails.sign*gradient[x];
          if((x-border)*direction>=separate&&coherence[x]>=.75&&power>=rails.contrast*.64&&power<=rails.contrast*1.43)return true;
        }
        return false;
      }))return false;
      const ratio=(rails.edges.at(-1)!-rails.edges[0])/(slats.at(-1)!-slats[0]);
      const mapped=(px:number)=>rails.edges[0]+(px-slats[0])*ratio;
      if(!(ratio>0)||slats.some((mark,i)=>Math.abs(mapped(mark)-rails.edges[i])>rails.pitch*.18))return false;
      const span=pattern.beadDiameterPx*ratio*1.24;
      const evidence=beadMarks.flatMap(px=>{
        const expected=mapped(px),possible=[0,-.25,.25,-.34,.34].flatMap(shift=>{
          const x=expected+shift*rails.pitch,side=Math.round(span*.09)*2;
          if(x<Math.max(4,side)||x>=face.width-side-1||rails.edges.some(edge=>Math.abs(edge-x)<rails.pitch*.14))return [];
          const period=beadRhythm(face,[{x,span}],.38);
          return period===undefined?[]:[period];
        });
        return possible.length?[possible[0]]:[];
      });
      const centre=mid(evidence);
      const agreeing=evidence.filter(period=>Math.abs(period-centre)<=Math.max(2,centre*.11)).length;
      return agreeing>=Math.max(1,Math.ceil(beadMarks.length/2));
    });
  };
  if(matches(candidates(left-l,pad)[0],candidates(right-l,pad)[0]))return view;
  if(!recoverBounds)return;
  const edges=(expected:number)=>{
    const peaks:number[]=[];
    for(const x of candidates(expected,Math.max(pad+3,expectedWidth*.18))){
      if(peaks.some(peak=>Math.abs(peak-x)<7) || !steady(x))continue;
      peaks.push(x);if(peaks.length===3)break;
    }
    return peaks;
  };
  const rightEdges=edges(right-l);
  const pairs=edges(left-l).flatMap(a=>rightEdges.filter(z=>gradient[a]*gradient[z]<0&&matches(a,z,true)).map(z=>({a,z})));
  if(pairs.length!==1)return;
  const [{a,z}]=pairs;
  const quad=view.quad.map(([x,y],i)=>[x+(i===0||i===3?l+a-left:l+z-right),y]) as PhotoQuad;
  if(quad.some(([x])=>x<0||x>=full.width))return;
  return {...view,quad};
}

async function inferDetail(input:Buffer,image:number):Promise<PhotoView|undefined> {
  const metadata=await sharp(input,{limitInputPixels:40_000_000}).metadata();
  const {width,height}=metadata.autoOrient??metadata;
  if(!width||!height)return;
  // The full file is a search window, not an assertion that any side is visible.
  return {image,pose:'front',framing:'partial',quad:[[0,0],[width-1,0],[width-1,height-1],[0,height-1]]};
}

/** Read a full-height repeating detail before requesting its visual identification. */
export async function measurePartitionDetail(input:Buffer,image:number) {
  const view=await inferDetail(input,image);
  if(!view)return;
  const measured=await correctedBands(input,view);
  if(!measured?.pattern?.completeHeight || !measured.pattern.slatWidthPx || !measured.pattern.bandCentresPx ||
    !measured.bands.length || measured.opticalPositions?.length!==measured.bands.length ||
    measured.pattern.visibleBeads.some(count=>count<2))return;
  const pattern=measured.pattern;
  return {view:{...view,framing:pattern.clippedWidth?'side-cropped' as const:'partial' as const},
    bands:measured.bands,pattern,opticalPositions:measured.opticalPositions,woodColor:measured.woodColor};
}

export async function refinePartitionPhotoEvidence(input: Pick<WebTurnInput, 'images'>, perception: PartitionPerception,
  measuredDetail?:NonNullable<Awaited<ReturnType<typeof measurePartitionDetail>>>):Promise<PartitionPerception> {
  const { detail, sources, partition } = perception;
  const sourceFiles = sources.filter(item => item.role === 'specification').map(item => input.images[item.image - 1]);
  const readDetail=async()=>{
    if(measuredDetail)return {view:measuredDetail.view,geometry:measuredDetail,hypothesis:true};
    const optical=async(view:PhotoView)=>{
      const image=input.images[view.image-1];
      return image?.data?await correctedBands(Buffer.from(image.data,'base64'),view,partition.bands).catch(()=>undefined):undefined;
    };
    const known=detail&&await optical(detail);
    if(known?.pattern)return {view:detail,geometry:known,hypothesis:false};
    for(const source of sources.filter(item=>item.role==='detail')){
      const original=input.images[source.image-1];
      if(!original?.data)continue;
      const view=await inferDetail(Buffer.from(original.data,'base64'),source.image).catch(()=>undefined);
      if(!view)continue;
      const geometry=await optical(view);
      if(geometry?.pattern)return {view,geometry,hypothesis:true};
    }
    return {view:detail,geometry:known,hypothesis:false};
  };
  const [readings, measured] = await Promise.all([
    Promise.all(sourceFiles.map(file => file && readPhotoLedKelvin(Buffer.from(file.data, 'base64')))),
    readDetail(),
  ]);
  const values = readings.filter(value => value !== undefined), kelvin = values[0];
  const confirmed = kelvin !== undefined && values.every(value => value === kelvin);
  const update = (lines: string[] | undefined) => confirmed ? lines?.map(line =>
    line.replace(/(led\s*)(\d{4})(\s*[кk])(?!\p{L})/giu, (_, prefix: string, _digits: string, suffix: string) => prefix + kelvin + suffix)) : lines;
  const {view,geometry,hypothesis}=measured, pattern=geometry?.pattern;
  const overview=input.images[perception.overview.image-1];
  let registered:PhotoView|undefined;
  if(pattern&&(pattern.clippedWidth||hypothesis)){
    if(overview?.data&&geometry)registered=await registerOverview(Buffer.from(overview.data,'base64'),perception.overview,geometry,!!measuredDetail).catch(()=>undefined);
    pattern.widthEvidence=registered?'overview':'fragment';
  }
  const refinedDetail = view && pattern ? { ...view, framing: !pattern.completeHeight ? 'partial' as const :
    pattern.clippedWidth ? 'side-cropped' as const : view.framing } : detail;
  return { ...perception, overview:registered??perception.overview, detail: refinedDetail, observations: update(perception.observations),
    partition: { ...partition, bands: geometry?.bands ?? partition.bands, pixelPattern: pattern??partition.pixelPattern,
    cardLines: update(partition.cardLines), ...(confirmed && { ledKelvin: kelvin, ledKelvinEvidence: 'local-ocr' as const }) } };
}
