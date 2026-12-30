import { it } from 'vitest';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { Matrix4 } from 'three';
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

it('показывает левую и правую детали монтажного B3D с тех же сторон, что и в студии', async () => {
  const glb = makeGlb(sample());
  const options = { nativeX: true };
  const { width:w, height:h, colorAt:front } = await inspect(await renderView(glb,'front',undefined,options));
  assert.equal(front(w/4,h/2),1);
  assert.equal(front(3*w/4,h/2),0);
  const { colorAt:top } = await inspect(await renderView(glb,'top',undefined,options));
  assert.equal(top(w/4,h/2+40),1);
  assert.equal(top(3*w/4,h/2+40),0);
  const { colorAt:side } = await inspect(await renderView(glb,'side',undefined,options));
  assert.equal(side(w/2-60,h/2),0);
  assert.equal(side(w/2+60,h/2),2);
});

it('учитывает ход в миллиметрах до отражения и вписывает весь результат в кадр', async () => {
  const glb = makeGlb(sample());
  const step = new Matrix4().makeTranslation(1000,0,0);
  const motion = new Map([['p1',step]]);
  const { width:w, height:h, colorAt:normal } = await inspect(await renderView(glb,'front',undefined,{motion}));
  const { colorAt:native } = await inspect(await renderView(glb,'front',undefined,{motion,nativeX:true}));
  // Красная деталь заняла X 1000–1400. Видны спинка, зелёная деталь и промежуток между половинами.
  const fractions = [.15,.44,.62,.8];
  assert.deepEqual(fractions.map(t=>normal(t*w,h/2)),[2,1,-1,0]);
  assert.deepEqual(fractions.map(t=>native((1-t)*w,h/2)),[2,1,-1,0]);
  assert.deepEqual(step,new Matrix4().makeTranslation(1000,0,0));
});

it('вид снизу открывает дно и оставляет верхнюю панель выше нижней', async () => {
  const scene = sample();
  scene.panels = scene.panels.slice(1).map((p,i)=>({...p,plane:'xz',
    min:[0,i*100,0],max:[800,(i+1)*100,800]}));
  scene.bounds.max=[800,200,800];
  const glb=makeGlb(scene);
  const { width:w, height:h, colorAt:upper } = await inspect(await renderView(glb,'corner'));
  const { colorAt:lower } = await inspect(await renderView(glb,'below'));
  assert.equal(upper(w/2,h/2),1);
  assert.equal(lower(w/2,h/2),0);
  const column=Array.from({length:h},(_,y)=>lower(w/2,y)).filter(c=>c!==-1);
  assert.equal(column[0],1);
  assert.equal(column.at(-1),0);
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
  const {colorAt:mirrored} = await inspect(await renderView(glb,'front',undefined,{nativeX:true}));
  for (let x=width/4;x<3*width/4;x+=17) assert.equal(mirrored(width-1-x,height/2),colorAt(x,height/2));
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
