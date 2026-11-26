import sharp from 'sharp';
import { expect, it } from 'vitest';
import { measureDrawnLowerFields, measureGlassMullions, type GlassQuad } from '../src/kitchen-glazing-optics.js';

const quad:GlassQuad=[[100,200],[900,200],[900,780],[100,780]];
const image=(positions:number[],short=false)=>sharp(Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="500" height="300"><rect width="500" height="300" fill="#c6b3a3"/>'+
  '<rect x="49" y="60" width="402" height="175" fill="#ab825f" stroke="#664a36" stroke-width="4"/>'+
  positions.map(x=>`<rect x="${x-2}" y="${short?90:60}" width="4" height="${short?45:175}" fill="#50392c"/>`).join('')+
  '<ellipse cx="245" cy="129" rx="14" ry="7" fill="#dec7a7"/></svg>'
)).jpeg().toBuffer();

it('меряет неравные ширины реальных переплётов пикселями и отбрасывает отражения',async()=>{
  const widths=await measureGlassMullions(await image([176,308]),quad,3);
  expect(widths?.length).toBe(3);
  expect(widths?.[0]).toBeCloseTo(.315,2);
  expect(widths?.[1]).toBeCloseTo(.33,2);
  expect(widths?.[2]).toBeCloseTo(.355,2);
});

it('не придумывает разбиение при коротких бликах и нескольких возможных переплётах',async()=>{
  expect(await measureGlassMullions(await image([176,308],true),quad,3)).toBeUndefined();
  expect(await measureGlassMullions(await image([153,240,365]),quad,3)).toBeUndefined();
});

it('считывает соседние пары ящиков по реальным швам и проверяет число из ТЗ',async()=>{
  const raster=await sharp(Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="500" height="285"><rect width="500" height="285" fill="#f1f0ef"/>'+
    '<rect x="25" y="65" width="450" height="160" fill="#bfc0bf"/>'+
    '<path d="M115 65v160 M205 65v160 M295 65v160 M385 65v160 M25 145h180" stroke="#272a2c" stroke-width="3"/></svg>'
  )).jpeg().toBuffer();
  const frame:GlassQuad=[[25,65],[475,65],[475,225],[25,225]];
  const proof=await measureDrawnLowerFields(raster,frame,4);
  expect(proof?.map(row=>[row.type,row.drawers])).toEqual([
    ['drawer-stack',2],['drawer-stack',2],['door',undefined],['door',undefined],['door',undefined],
  ]);
  expect(await measureDrawnLowerFields(raster,frame,3)).toBeUndefined();
});
