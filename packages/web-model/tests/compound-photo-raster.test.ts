import sharp from 'sharp';
import { expect, it } from 'vitest';
import type { CompoundPhotoPerception, CompoundPhotoPlane } from '../src/compound-photo-perception.js';
import { registerCompoundPhoto } from '../src/compound-photo-raster.js';

it('registers a cabinet base when the reported flank continues into the background', async () => {
  const size = { width: 640, height: 480 };
  const bytes = await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480">
    <path fill="#e7e7e7" d="M0 0h640v480H0z"/>
    <path fill="#454545" d="M220 115 295 94 546 133 470 153Z"/>
    <path fill="#252525" d="M220 115 470 153 470 330 220 280Z"/>
    <path fill="#565656" d="M470 153 546 133 546 302 470 330Z"/>
  </svg>`)).png().toBuffer();
  const front: CompoundPhotoPlane['quad'] = [[220,115], [470,153], [470,416], [220,366]];
  const observation: CompoundPhotoPerception = { kind: 'compound', subject: 'Cabinet', sources: [{ image: 1, role: 'appearance' }],
    assembly: { image: 1, nodes: [{ id: 'cabinet', name: 'Cabinet', kind: 'casework', finish: { kind: 'paint' },
      planes: [{ face: 'front', quad: front }, { face: 'right', quad: [[470,153], [546,133], [546,388], [470,416]] }],
      facades: [{ id: 'door', kind: 'door', quad: front }],
    }], relations: [{ kind: 'ground', nodeId: 'cabinet' }] } };

  const registered = await registerCompoundPhoto(observation, bytes, size);
  const cabinet = registered.assembly.nodes[0];
  const face = cabinet.planes.find(plane => plane.face === 'front');
  const right = cabinet.planes.find(plane => plane.face === 'right');
  expect(face?.quad[2][1]).toBeGreaterThan(318);
  expect(face?.quad[2][1]).toBeLessThan(339);
  expect(face?.quad[3][1]).toBeGreaterThan(270);
  expect(face?.quad[3][1]).toBeLessThan(292);
  expect(right?.quad[2][1]).toBeGreaterThan(292);
  expect(right?.quad[2][1]).toBeLessThan(311);
  expect(cabinet.facades?.map(field => [field.id, field.kind])).toEqual([['door', 'door']]);
});
