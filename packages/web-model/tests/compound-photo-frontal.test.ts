import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { prepareCompoundDraft } from '../src/compound-design.js';
import { placeFrontalPhotoCabinets } from '../src/compound-photo-frontal.js';
import { calibrateCompoundPhoto } from '../src/compound-photo-optics.js';
import type { CompoundPhotoPerception, CompoundPhotoPlane } from '../src/compound-photo-perception.js';
import { answerDimensionReview } from '../src/dimension-review.js';
import { compileWebModel } from '../src/index.js';
import { normalizeStoredPhotoReview } from '../src/photo-review-calibration.js';

const size = { width: 1000, height: 700 };
const brief = 'Сделай два шкафа по фото. Высота обоих шкафов 2700 мм.';
const quad = (x: number, y: number, right: number, bottom: number): CompoundPhotoPlane['quad'] =>
  [[x, y], [right, y], [right, bottom], [x, bottom]];
const photo = await sharp({ create: { ...size, channels: 3, background: '#e4d4c3' } }).png().toBuffer();

function source(): CompoundPhotoPerception {
  return { kind: 'compound', subject: 'Прихожая и шкаф', sources: [{ image: 1, role: 'appearance' }], assembly: { image: 1, nodes: [
    { id: 'hall', name: 'Прихожая', kind: 'casework', finish: { kind: 'wood' }, planes: [{ face: 'front', quad: quad(50, 80, 350, 620) }], facades: [
      { id: 'large-door', kind: 'door', quad: quad(50, 150, 130, 600) },
      { id: 'upper-door', kind: 'door', quad: quad(50, 80, 130, 150) },
      { id: 'niche', kind: 'open', quad: quad(130, 80, 350, 600) },
      { id: 'bench-drawer', kind: 'drawer', quad: quad(130, 520, 225, 600) },
      { id: 'upper-drawer', kind: 'drawer', quad: quad(225, 450, 350, 525) },
      { id: 'lower-drawer', kind: 'drawer', quad: quad(225, 525, 350, 600) },
    ], shelves: [{ faceId: 'niche', edge: [[130, 150], [350, 150]] }] },
    { id: 'wardrobe', name: 'Платяной шкаф', kind: 'casework', finish: { kind: 'wood' }, planes: [{ face: 'front', quad: quad(530, 80, 900, 620) }], facades: [
      { id: 'left-leaf', kind: 'mirror', quad: quad(530, 80, 715, 600) },
      { id: 'right-leaf', kind: 'door', quad: quad(715, 80, 900, 600) },
    ] },
    { id: 'lining', name: 'Реечная панель', kind: 'panel', finish: { kind: 'wood' }, planes: [{ face: 'front', quad: quad(137, 85, 347, 608), hidden: [2] }] },
    { id: 'niche-mirror', name: 'Зеркало в нише', kind: 'panel', finish: { kind: 'glass' }, planes: [{ face: 'front', quad: quad(244, 240, 323, 420) }] },
  ], relations: [
    { kind: 'ground', nodeId: 'hall', points: [[50, 620], [350, 620]] },
    { kind: 'ground', nodeId: 'wardrobe', points: [[530, 620], [900, 620]] },
    { kind: 'contact', lowerId: 'hall', upperId: 'lining', axis: 'z', point: [144, 250] },
    { kind: 'contact', lowerId: 'lining', upperId: 'niche-mirror', axis: 'z', point: [275, 300] },
  ] } };
}

describe('front-facing cabinet groups with a shared floor', () => {
  it('confirms two authored heights and keeps the stepped niche and real moving parts after a card edit', async () => {
    const images = [{ mimeType: 'image/png' as const, data: photo.toString('base64') }];
    const result = await calibrateCompoundPhoto(source(), { brief, images, imageSizes: [size] });
    expect(result!.evidence.estimatedCabinetDepths).toEqual(['hall', 'wardrobe']);
    expect(result!.input.nodes.map(node => node.kind === 'casework' && node.block.width)).toEqual([1500, 1850]);
    const draft = prepareCompoundDraft(result!, brief, [size], images)!;
    for (const group of draft.groups) {
      expect(group.dimensions.find(row => row.id.endsWith('-height'))).toMatchObject({ source: 'user', valueMm: 2700 });
      expect(group.dimensions.find(row => row.id.endsWith('-depth'))).toMatchObject({ source: 'assumed', valueMm: 600 });
    }
    const [hall] = draft.groups;
    hall.dimensions.find(row => row.id === 'hall-width')!.valueMm = 1550;
    hall.dimensions.find(row => row.id === 'hall-depth')!.valueMm = 480;
    const stored = normalizeStoredPhotoReview(JSON.parse(JSON.stringify(draft)));
    const built = await answerDimensionReview({ text: 'Да, построить', history: [], images, current: null, dimensionReview: { action: 'confirm', draft: stored } });
    expect(built.kind).toBe('propose');
    if (built.kind !== 'propose') return;
    expect(built.spec.modules.map(module => [module.id, module.x, module.width, module.height, module.depth])).toEqual([
      ['hall', 0, 1550, 2700, 480], ['wardrobe', 2450, 1850, 2700, 600],
    ]);
    const { scene } = compileWebModel(built.spec);
    expect(scene.motions?.filter(motion => motion.kind === 'drawer').map(motion => motion.tracks[0].partIds.length)).toEqual([6, 6, 6]);
    expect(scene.panels.filter(part => part.materialId === 'front-mirror-silver-4').map(part => part.moduleId).sort()).toEqual(['hall', 'wardrobe']);
    expect(scene.panels.filter(part => part.id.startsWith('lining-slat-')).length).toBeGreaterThan(15);
    const hallDividers = scene.panels.filter(part => part.moduleId === 'hall' && part.id.includes('bay-divider'));
    expect(hallDividers.map(part => part.max[1]).sort((a, b) => a - b)).toEqual([850, 2700]);
  });

  it('rejects an unsigned height or evidence of a rotated cabinet', async () => {
    const angled = source();
    angled.assembly.nodes[1].planes.push({ face: 'right', quad: [[900, 80], [960, 100], [960, 605], [900, 620]] });
    expect(await placeFrontalPhotoCabinets(angled, brief, size, photo)).toBeUndefined();
    expect(await placeFrontalPhotoCabinets(source(), 'Пусть высота обоих шкафов будет примерно 2700 мм.', size, photo)).toBeUndefined();
  });
});
