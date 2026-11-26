import { describe, expect, it } from 'vitest';
import { compileFastCasework } from '../src/fast-casework.js';
import { resolvePhotographicVerticalRows } from '../src/fast-casework-repeat.js';
import type { FastPerception } from '../src/fast-perception.js';
import { compileWebModel } from '../src/index.js';
import { child, exportB3dForTest, hasB3dExporter } from './b3d-test-helper.js';

type Block = FastPerception['blocks'][number];
type Face = Block['faces'][number];
const field = (kind: Face['kind'], top: number, bottom: number): Face => ({ kind, bbox: [220, top, 780, bottom] });
const fixed = (top: number, bottom: number) => field('fixed', top, bottom);
const run = (top: number, bottom: number): Face => ({ ...fixed(top, bottom), count: 3, repeat: 'y', finish: 'board-oak' });
const above = () => field('open', 145, 410);
const below = () => field('open', 590, 875);
const cabinet = (faces: Face[]): Block => ({ id: 'cabinet', kind: 'cabinet', bbox: [200, 100, 800, 900],
  dimensions: { widthMm: 600, heightMm: 1200, depthMm: 450 }, faces });

function compile(block: Block) {
  const result = compileFastCasework({
    layout: { visualImage: 1, sources: [{ image: 1, role: 'appearance' }], blocks: [block], accessories: [] },
    brief: 'Ниша сверху и открытое отделение снизу.',
  });
  return compileWebModel(result.spec);
}

describe('Вертикальные повторы на фотографии', () => {
  it('восстанавливает всю полосу между двух соседних проёмов по одному фасаду', () => {
    const annotation = cabinet([above(), run(410, 470), below()]);
    const {scene, glb} = compile(annotation);
    const panels = scene.panels.filter(part => part.id.includes('-fixed-band-'));
    expect(panels).toHaveLength(3);
    expect(panels.every(part => part.role === 'fixed-fascia' && part.max[1] - part.min[1] > 70)).toBe(true);
    expect(scene.motions ?? []).toEqual([]);
    const proof = JSON.parse(Buffer.from(glb).toString('utf8', 20, 20 + Buffer.from(glb).readUInt32LE(12)));
    expect(proof.nodes.filter((node: { extras?: { partId?: string } }) => node.extras?.partId?.includes('-fixed-band-'))).toHaveLength(3);
    if (hasB3dExporter) expect(exportB3dForTest(scene).filter(part =>
      String(child(part, 'Name')?.value).startsWith('Неподвижная отделочная панель'))).toHaveLength(3);
  });

  it.each([[410, 463], [410, 590]] as const)('заменяет заголовок %s–%s тремя независимо отмеченными полосами', (top, bottom) => {
    const children = () => [fixed(410, 463), fixed(460, 531), fixed(531, 590)];
    const childOnly = compile(cabinet([above(), ...children().map(face => ({ ...face, finish: 'board-oak' })), below()]));
    const combined = compile(cabinet([above(), ...children(), below(), run(top, bottom)]));
    expect(combined.scene.panels).toEqual(childOnly.scene.panels);
  });

  it('не теряет физическую полку между самостоятельно размеченными открытыми ячейками', () => {
    const frame: Face = { ...below(), count: 2, repeat: 'y' };
    const {scene} = compile(cabinet([above(), run(410, 590), frame,
      field('open', 590, 730), field('open', 729, 875)]));
    expect(scene.panels.filter(part => part.role === 'shelf')).toHaveLength(1);
    expect(scene.panels.filter(part => part.id.includes('-fixed-band-'))).toHaveLength(3);
  });

  it('сохраняет спорный диапазон при отсутствии второй границы или при занятом проёме', () => {
    for (const faces of [[above(), run(410, 470)], [above(), run(410, 470), fixed(481, 505), below()]]) {
      const block = cabinet(faces);
      resolvePhotographicVerticalRows(block);
      expect(block.faces.find(face => face.count === 3)?.bbox).toEqual([220, 410, 780, 470]);
    }
  });
});
