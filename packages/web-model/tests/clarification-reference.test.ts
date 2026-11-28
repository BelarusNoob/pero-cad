import { expect, it } from 'vitest';
import { compoundClarificationReference } from '../src/clarification-reference.js';
import type { CompoundPhotoPerception } from '../src/compound-photo-perception.js';

const sizes = [{ width: 800, height: 400 }, { width: 1000, height: 2000 }];

function observation(): CompoundPhotoPerception {
  return { kind: 'compound', subject: 'Ниша', sources: [], assembly: { image: 2, relations: [], nodes: [
    { id: 'divider', name: 'Перегородка', kind: 'panel', finish: { kind: 'board' }, planes: [
      { face: 'front', quad: [[600, 200], [620, 200], [620, 1300], [600, 1300]] },
      { face: 'left', quad: [[600, 200], [850, 10], [850, 1820], [600, 1300]], hidden: [1, 2] },
    ] },
    { id: 'back', name: 'Задняя стенка', kind: 'panel', finish: { kind: 'board' }, planes: [
      { face: 'front', quad: [[40, 200], [400, 200], [400, 1600], [40, 1600]] },
    ] },
  ] } };
}

it('marks only the visible points of the requested node on the main attachment', () => {
  expect(compoundClarificationReference(observation(), 'divider', sizes)).toEqual({
    label: 'Перегородка', image: 2, imageSize: sizes[1], bounds: [.6, .1, .62, .65],
  });
  expect(compoundClarificationReference(observation(), 'unobserved', sizes)).toBeUndefined();
});

it('uses the detail attachment only when the main view cannot supply a valid frame', () => {
  const source = observation();
  const divider = source.assembly.nodes[0];
  divider.planes = [];
  divider.regions = [{ image: 1, polygon: [[80, 40], [240, 40], [240, 240], [80, 240]] }];
  expect(compoundClarificationReference(source, 'divider', sizes)).toMatchObject({ image: 1, bounds: [.1, .1, .3, .6] });
});
