import { it } from 'vitest';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { makeGlb } from '../../packages/web-model/src/glb.js';
import type { Scene } from '../../packages/web-model/src/spec.js';
import { renderView } from '../../studio/agent/render.js';

function sample(): Scene {
  // Две раздельные половины перед одной сплошной деталью. Сзади виден только синий.
  const scene: Scene = {
    units: 'mm', name: 'Проба цвета', modules: [{ id: 'm', name: 'Образцы' }],
    bounds: {min: [0,0,0], max: [800,400,200]},
    materials: ['#0000ff', '#ff0000', '#00ff00'].map(color => ({
      id: color, name: color, kind: 'board', color, thickness: 100, unit: 'м²',
    })),
    panels: [],
  };
  scene.panels = scene.materials.map(({id}, i) => ({
    id: 'p' + i, materialId: id, name: id, moduleId: 'm', role: 'front', plane: 'xy',
    min: [i === 2 ? 400 : 0, 0, i === 0 ? 100 : 0],
    max: [i === 1 ? 400 : 800, 400, i === 0 ? 200 : 100], holes: [], edges: [],
  }));
  return scene;
}

async function inspect(png: Buffer) {
  const { data, info: {width, height} } = await sharp(png).raw().toBuffer({resolveWithObject: true});
  assert.equal(png.toString('ascii', 1, 4), 'PNG');
  const pixel = (x: number, y: number) => 3 * (Math.floor(y) * width + Math.floor(x));
  const colorAt = (x: number, y: number) => {
    const k = pixel(x, y), rgb = [...data.subarray(k, k + 3)];
    return Math.max(...rgb) - Math.min(...rgb) > 40 ? rgb.indexOf(Math.max(...rgb)) : -1;
  };
  return { width, height, colorAt };
}

it('смотрит на фасады с отрицательной стороны Z, закрывая сплошную деталь сзади', async () => {
  const bytes = makeGlb(sample());
  const png = await renderView(bytes, 'front');
  const {width:w, height:h, colorAt} = await inspect(png);
  assert.equal(colorAt(w/4, h/2), 0);
  assert.equal(colorAt(3*w/4, h/2), 1);
  assert.equal(colorAt(w/4, 0), -1);
  assert.equal(colorAt(0, h/2), -1);
  assert.deepEqual(await renderView(bytes, 'front'), png);
});

it('сохраняет направление глубины на виде сверху, правом торце и в объёмном ракурсе', async () => {
  const glb = makeGlb(sample());
  const {width:w, height:h, colorAt:top} = await inspect(await renderView(glb, 'top'));
  assert.equal(top(w/4, h/2-40), 2);
  assert.equal(top(w/4, h/2+40), 0);
  assert.equal(top(3*w/4, h/2+40), 1);
  const {colorAt:side} = await inspect(await renderView(glb, 'side'));
  assert.equal(side(w/2-60, h/2), 1);
  assert.equal(side(w/2+60, h/2), 2);
  const {colorAt:corner} = await inspect(await renderView(glb, 'corner'));
  const visible = new Set<number>();
  for (let y=0;y<h;y+=10) for (let x=0;x<w;x+=10) visible.add(corner(x,y));
  assert.deepEqual(visible,new Set([-1,0,1,2]));
});

it('читает цвет и рисунок встроенной текстуры из бинарного блока', async () => {
  const scene = sample();
  scene.panels = [scene.panels[0]];
  scene.materials[0].texture = {image:'stripes', scaleMm:200};
  const bytes = await sharp(Buffer.from([255,0,0,0,255,0]), {raw:{width:2,height:1,channels:3}}).png().toBuffer();
  const glb = makeGlb(scene, new Map([['stripes',{mimeType:'image/png',bytes}]]));
  const {colorAt,width,height} = await inspect(await renderView(glb,'front'));
  const colors = new Set<number>();
  for (let x=width/4;x<3*width/4;x+=5) colors.add(colorAt(x,height/2));
  assert.ok(colors.has(0) && colors.has(1) && !colors.has(2));
});

it('отклоняет пустые и повреждённые данные, поддерживает отмену до начала и во время расчёта', async () => {
  await assert.rejects(renderView(makeGlb({...sample(),panels:[]}), 'front'));
  await assert.rejects(renderView(Buffer.from('not glb'), 'front'));
  const glb = makeGlb(sample());
  await assert.rejects(renderView(glb, 'corner', AbortSignal.abort()), {name:'AbortError'});
  const controller = new AbortController();
  const pending = renderView(glb, 'top', controller.signal);
  controller.abort();
  await assert.rejects(pending, {name:'AbortError'});
});

it('отделяет все четыре края светлой детали от почти совпадающего фона', async () => {
  const part = sample();
  part.materials[0].color = '#fcfcfc';
  part.panels = [part.panels[0]];
  const png = await renderView(makeGlb(part), 'front');
  const { data, info:{width:w, height:h} } = await sharp(png).raw().toBuffer({resolveWithObject:true});
  // Проекция прямоугольника 2:1, заполняющего 90 % ширины кадра.
  const pixel = (x: number,y: number) => data[(Math.floor(y)*w+Math.floor(x))*3];
  for (const sign of [-1,1]) {
    const near = [-2,-1,0,1,2];
    assert.ok(near.some(i => pixel(w/2+sign*w*.45+i,h/2)<225));
    assert.ok(near.some(i => pixel(w/2,h/2+sign*w*.225+i)<225));
  }
});
