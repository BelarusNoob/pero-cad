import sharp from 'sharp';
import { expect, it } from 'vitest';
import { drawerTopSketchNote } from '../src/construction-evidence.js';
import { refineFacadeLayout } from '../src/fast-appearance.js';
import { refinePhotoDrawerGaps } from '../src/fast-appearance-drawer.js';
import { compileFastCasework } from '../src/fast-casework.js';
import type { FastPerception } from '../src/fast-perception.js';
import { compileScene } from '../src/scene.js';

type Box = FastPerception['blocks'][number]['bbox'];
const width = 510, height = 480, rows = [66, 132, 211, 300, 418];
const normalized = (box: Box) => box.map((value, i) => Math.round(value * 1000 / (i % 2 ? height : width))) as Box;
const brief = 'Изготовь комод по фото. Корпус 950 × 970 × 410 мм. Выдвижные ящики — 4 шт.';
function layout(role: 'appearance' | 'drawing' = 'appearance'): FastPerception {
  return { visualImage: 1, sources: [{ image: 1, role }], accessories: [], blocks: [{ id: 'bank', kind: 'cabinet',
    bbox: normalized([77, 51, 435, 418]),
    faces: rows.slice(0, -1).map((top, i) => ({ kind: 'drawer', bbox: normalized([104, top, 409, rows[i + 1]]) })),
  }] };
}

async function photograph(kind: 'shadow' | 'thin' | 'single') {
  const raw = Buffer.alloc(width * height * 3, 185);
  function draw([left, top, right, bottom]: Box, tone: number) {
    for (let y = top; y < bottom; y++) raw.fill(tone, (y * width + left) * 3, (y * width + right) * 3);
  }
  draw([77, 51, 435, 418], 109);
  draw([104, 58, 409, 418], 96);
  for (const [i, y] of rows.slice(0, -1).entries()) {
    const shadow = kind === 'shadow' || kind === 'single' && i === 1;
    if (shadow) {
      [68, 28, 49, 62, 72, 80].forEach((value, offset) => draw([104, y + offset - 1, 409, y + offset], value));
      continue;
    }
    draw([104, y - 1, 409, y], 87);
    draw([104, y, 409, y + 1], 23);
    draw([104, y + 1, 409, y + 2], 87);
  }
  return sharp(raw, { raw: { width, height, channels: 3 } }).png().toBuffer();
}

it('согласует верхнюю выборку до построения у каждого ящика с протяжённым откликом кромки', async () => {
  const input = layout();
  const photo = await photograph('shadow');
  const refined = await refineFacadeLayout(input, photo, [], [], brief);
  const faces = refined.blocks[0].faces;
  expect(faces).toHaveLength(4);
  expect(faces.map(face => face.pull)).toEqual(faces.map(face => expect.objectContaining({
    kind: 'recessed', form: 'recess', milling: 'edge-open', openEdge: 'top', basis: drawerTopSketchNote,
    bbox: [expect.any(Number), face.bbox[1], expect.any(Number), expect.any(Number)],
  })));
  expect(faces.every(face => face.pull!.bbox![2] - face.pull!.bbox![0] > .7 * (face.bbox[2] - face.bbox[0]))).toBe(true);
  const scene = compileScene(compileFastCasework({ layout: refined, brief }).spec);
  expect(scene.motions?.filter(move => move.kind === 'drawer')).toHaveLength(4);
  expect(scene.panels.filter(part => part.role === 'drawer-front').map(part => part.milling?.[0]?.boundary))
    .toEqual(Array(4).fill('edge-open'));
  expect(input.blocks[0].faces.every(face => !face.pull)).toBe(true);
});

it('повторно читает плечо захвата у зарегистрированного шва, когда исходный край первого фасада смещён',async()=>{
  for(const kind of ['shadow','thin'] as const){
    const frame=layout().blocks[0];
    frame.faces[0].bbox=normalized([104,77,409,132]);
    const source=await photograph(kind);
    const image={data:await sharp(source).toColourspace('srgb').raw().toBuffer(),width,height};
    refinePhotoDrawerGaps(frame,image,brief,[]);
    expect(frame.faces.every(face=>!face.pull)).toBe(true);
    frame.frontCorners={round:true,kind:'front-to-side',photoProfile:{image:1,widthPx:width,columns:[77,104,409,435]}};
    frame.drawerPhotoDatums={widthPx:358,aboveBottomPx:rows.slice(0,-1).map(y=>418-y),
      elevation:{topPx:51,bottomPx:418,imageHeightPx:height}};
    refinePhotoDrawerGaps(frame,image,brief+' Ящики открываются нажатием.',[]);
    expect(frame.faces.every(face=>!face.pull)).toBe(true);
    refinePhotoDrawerGaps(frame,image,brief,[]);
    expect(frame.faces.filter(face=>face.pull?.openEdge==='top')).toHaveLength(kind==='shadow'?4:0);
  }
});

it.each(['thin', 'single'] as const)('оставляет узкие или неоднородные швы обычными зазорами: %s', async kind => {
  const inPhoto = await refineFacadeLayout(layout(), await photograph(kind), [], [], brief);
  expect(inPhoto.blocks[0].faces.every(face => !face.pull)).toBe(true);
  const inDrawing = await refineFacadeLayout(layout('drawing'), await photograph('shadow'), [], [], brief);
  expect(inDrawing.blocks[0].faces.every(face => !face.pull)).toBe(true);
});

it.each([
  'Фасады ящиков гладкие.', 'Ящики открываются нажатием.', 'Нужны наружные ручки на ящиках.',
  'Для ящиков нужен лицевой паз, фрезеровка не доходит до кромки.',
])('сохраняет указанную конструкцию: %s', async line => {
  const photo = await photograph('shadow');
  const refined = await refineFacadeLayout(layout(), photo, [], [], brief + ' ' + line);
  expect(refined.blocks[0].faces.every(face => !face.pull)).toBe(true);
});

it('оставляет существующие фиксации нажатием, накладную ручку и закрытый паз', async () => {
  const source = layout();
  source.blocks[0].faces[0].pull = { kind: 'push' };
  source.blocks[0].faces[1].pull = { kind: 'bar', form: 'projecting', bbox: normalized([215, 154, 306, 161]) };
  source.blocks[0].faces[2].pull = { kind: 'recessed', milling: 'face-groove', form: 'recess', bbox: normalized([165, 226, 338, 231]) };
  const result = await refineFacadeLayout(source, await photograph('shadow'), [], [], brief);
  expect(result.blocks[0].faces.map(face => face.pull)).toEqual(source.blocks[0].faces.map(face => face.pull));
});
