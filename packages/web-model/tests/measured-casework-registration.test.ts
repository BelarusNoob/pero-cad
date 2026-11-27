import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { registerMeasuredCaseworkUnits, type MeasuredCaseworkBox } from '../src/measured-casework-registration.js';
import { photoSeam, type PhotoRaster } from '../src/photo-raster-edges.js';

const narrow = { id: 'short', view: { widthMm: 880, heightMm: 1800 }, columns: 2 };
const wide = { id: 'wide', view: { widthMm: 1420, heightMm: 2150 }, columns: 3 };
const middle = { id: 'middle', view: { widthMm: 1080, heightMm: 1980 }, columns: 2 };
type Unit = typeof narrow;

function draw(units: readonly Unit[], options: { scale?: number; overlap?: boolean; outlines?: boolean } = {}) {
  const scale = options.scale ?? .24, width = Math.round(1100 * scale / .24), height = Math.round(780 * scale / .24);
  const floor = Math.round(height * .88), data = Buffer.alloc(width * height * 3, 210), frames = new Map<string, MeasuredCaseworkBox>();
  let x = Math.round(width * .07);
  const rectangle = ([left, top, right, bottom]: MeasuredCaseworkBox, tone: number) => {
    for (let y = top; y < bottom; y++) data.fill(tone, (y * width + left) * 3, (y * width + right) * 3);
  };
  for (const unit of units) {
    const w = Math.round(unit.view.widthMm * scale), y = floor - Math.round(unit.view.heightMm * scale);
    const frame: MeasuredCaseworkBox = [x, y, x + w, floor];
    frames.set(unit.id, frame);
    if (options.outlines) {
      rectangle(frame, 70);
      rectangle([x + 2, y + 2, x + w - 2, floor - 2], 210);
    } else {
      const base = floor - Math.round((floor - y) * .055);
      rectangle(frame, 124);
      rectangle([x, base, x + w, floor], 91);
      for (let i = 1; i < unit.columns; i++) {
        const joint = Math.round(x + w * i / unit.columns);
        rectangle([joint - 1, y + 2, joint + 1, base], 37);
      }
    }
    x += w + (options.overlap ? -Math.round(w * .3) : Math.round(width * .055));
  }
  return { pixels: { data, width, height }, frames };
}

// Substitute a small facade seam checker in this synthetic fixture. The real reference replay uses the production unitGrid.
function checkGrid(photo: PhotoRaster, hint: MeasuredCaseworkBox, unit: Unit) {
  const [left, top, right, bottom] = hint;
  function edge(axis: 0 | 1, at: number, from: number, to: number, min = 12) {
    const values = Array.from({ length: 11 }, (_, i) => Math.round(at) + i - 5).map(at => ({ at, ...photoSeam(photo, axis, at, from, to) }));
    return values.filter(value => value.strength >= min && value.coverage >= .76)
      .sort((a, b) => b.strength - a.strength || Math.abs(a.at - at) - Math.abs(b.at - at))[0]?.at;
  }
  const l = edge(0, left, top + 10, bottom - 10), r = edge(0, right, top + 10, bottom - 10);
  const t = edge(1, top, left + 10, right - 10), b = edge(1, bottom, left + 10, right - 10);
  if (l === undefined || r === undefined || t === undefined || b === undefined) return;
  const partition = Array.from({ length: unit.columns - 1 }, (_, i) => edge(0, l + (r - l) * (i + 1) / unit.columns,
    t + (b - t) * .18, b - (b - t) * .16, 20));
  if (partition.some(value => value === undefined)) return;
  const parts = [l, ...partition as number[], r];
  return { frame: [l,t,r,b] as MeasuredCaseworkBox,
    slotBoxes: new Map(parts.slice(0, -1).map((x, i) => ['c' + (i + 1), [x,t,parts[i + 1],b] as MeasuredCaseworkBox])) };
}

describe('independent registration of measured casework in a frontal photo', () => {
  it.each([.24,.32])('finds three units across a rescaled frame and a different horizontal order (%s)', async scale => {
    const { pixels, frames } = draw([wide,narrow,middle],{scale});
    const solution = await registerMeasuredCaseworkUnits(pixels,[narrow,middle,wide],checkGrid);
    expect(solution?.size).toBe(3);
    for (const unit of [narrow,wide,middle]) {
      const grid = solution!.get(unit.id)!;
      expect(grid.slotBoxes.size).toBe(unit.columns);
      expect(grid.frame.every((value,index) => Math.abs(value-frames.get(unit.id)![index]) <= 4)).toBe(true);
    }
  });

  it('does not use unrelated lines, an occluded unit or a width inconsistent with the drawing', async () => {
    const units = [narrow,wide];
    for (const fixture of [draw(units,{outlines:true}),draw(units,{overlap:true})]) {
      expect(await registerMeasuredCaseworkUnits(fixture.pixels,units,checkGrid)).toBeUndefined();
    }
    const {pixels} = draw(units);
    const incompatible = {...narrow,view:{...narrow.view,widthMm:narrow.view.widthMm*1.4}};
    expect(await registerMeasuredCaseworkUnits(pixels,[wide,incompatible],checkGrid)).toBeUndefined();
  });

  it('requires axis-aligned source support and a unique assignment', async () => {
    const {pixels}=draw([narrow,wide]);
    const {data,info}=await sharp(pixels.data,{raw:{width:pixels.width,height:pixels.height,channels:3}})
      .rotate(8,{background:'#d2d2d2'}).removeAlpha().toColourspace('srgb').raw().toBuffer({resolveWithObject:true});
    expect(await registerMeasuredCaseworkUnits({data,width:info.width,height:info.height},[narrow,wide],checkGrid)).toBeUndefined();
    const skewed = Buffer.alloc(pixels.data.length,210);
    for (let y = 0; y < pixels.height; y++) {
      const shift = Math.round((pixels.height-y)*.14), stride = pixels.width*3;
      pixels.data.copy(skewed,y*stride+shift*3,y*stride,(y+1)*stride-shift*3);
    }
    expect(await registerMeasuredCaseworkUnits({...pixels,data:skewed},[narrow,wide],checkGrid)).toBeUndefined();
    const copies=draw([narrow,{...narrow,id:'other'}]);
    expect(await registerMeasuredCaseworkUnits(copies.pixels,[narrow,{...narrow,id:'other'}],checkGrid)).toBeUndefined();
  });
});
