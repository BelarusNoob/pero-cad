import { expect, it } from 'vitest';
import { readDeskUnderframeSource } from '../src/compound-desk-underframe-evidence.js';
import { compoundCameraMatrix, type CompoundCamera } from '../src/compound-photo-camera.js';
import type { CompoundPhotoPerception, CompoundPhotoPlane } from '../src/compound-photo-perception.js';
import type { Vec2, Vec3 } from '../src/spec.js';

const camera: CompoundCamera = {
  axes: [[.8, 0, .6], [0, -1, 0], [.6, 0, -.8]], origin: [280, 1120, 3600], center: [620, 100], focal: 950,
};
const matrix = compoundCameraMatrix(camera);
function project([x, y, z]: Vec3): Vec2 {
  const [u, v, w] = matrix.map(row => row[0] * x + row[1] * y + row[2] * z + row[3]);
  return [u / w, v / w];
}
const quad = (points: [Vec3, Vec3, Vec3, Vec3]) => points.map(project) as CompoundPhotoPlane['quad'];

function photograph() {
  const cabinet = { x: 1180, z: -620, width: 630, height: 490, depth: 500, faces: [] };
  const top = { plane: 'xz' as const, uSize: 1400, vSize: 620, thickness: 20, materialId: 'worktop-oak' };
  const located: Parameters<typeof readDeskUnderframeSource>[3] = new Map([
    ['top', { native: { id: 'top', name: 'Worktop', kind: 'panel', panel: top }, bounds: { min: [0, 680, -620], max: [1400, 700, 0] } }],
    ['cabinet', { native: { id: 'cabinet', name: 'Cabinet', kind: 'casework', block: cabinet },
      bounds: { min: [1180, 0, -620], max: [1810, 490, -120] } }],
  ]);
  const [baseX, baseY] = project([190, 500, -310]), base: Vec2 = [baseX, baseY];
  const [seatX, seatY] = project([680, 680, 0]), seat: Vec2 = [seatX, seatY];
  const front = [project([102, 0, -74]), project([125, 0, 0])];
  const back = [project([93, 0, -585]), project([133, 0, -585])];
  const observation: CompoundPhotoPerception = { kind: 'compound', subject: 'Desk with return', sources: [{ image: 1, role: 'appearance' }],
    assembly: { image: 1, nodes: [
      { id: 'top', name: 'Worktop', kind: 'worktop', finish: { kind: 'wood' }, planes: [{ face: 'front',
        quad: quad([[0, 700, 0], [1400, 700, 0], [1400, 680, 0], [0, 680, 0]]) }] },
      { id: 'cabinet', name: 'Cabinet', kind: 'casework', finish: { kind: 'board' }, planes: [] },
      { id: 'rib', name: 'Rail', kind: 'screen', finish: { kind: 'metal' }, planes: [{ face: 'front',
        quad: quad([[180, 595, -310], [960, 595, -310], [960, 300, -310], [180, 300, -310]]) }],
        braces: [{ source: 'raster', supportId: 'leg', worktopId: 'top', endpoints: [base, seat], widthPx: 5 }] },
      { id: 'leg', name: 'Branch', kind: 'support', finish: { kind: 'metal' }, planes: [], profile: { face: 'front', polygon: [
        project([48, 680, 0]), project([110, 680, 0]), [baseX + 40, baseY + 12], front[1], front[0],
        [baseX + 20, baseY + 45], back[1], back[0], [baseX - 9, baseY + 13], [baseX - 5, baseY - 6], [baseX + 13, baseY - 7],
      ] } },
      { id: 'strut', name: 'Diagonal', kind: 'support', finish: { kind: 'metal' }, planes: [], profile: { face: 'front', polygon: [
        [baseX, baseY - 3], [seatX, seatY - 3], [seatX, seatY + 3], [baseX, baseY + 3],
      ] } },
    ], relations: [
      { kind: 'ground', nodeId: 'leg', points: [front[1], back[0]] }, { kind: 'ground', nodeId: 'cabinet' },
      { kind: 'contact', lowerId: 'leg', upperId: 'top' }, { kind: 'contact', lowerId: 'cabinet', upperId: 'top' },
      { kind: 'contact', lowerId: 'rib', upperId: 'top' }, { kind: 'contact', lowerId: 'strut', upperId: 'top', point: seat },
      { kind: 'contact', lowerId: 'strut', upperId: 'leg', axis: 'x', point: base },
    ] } };
  return { observation, located };
}

it('uses a corroborated diagonal as an upper seat and the visible tip at an oblique foot mark', () => {
  const { observation, located } = photograph();
  const source = readDeskUnderframeSource(observation, camera, 0, located, '', true);
  expect(source?.upperSupportSourceId).toBe('strut');
  expect(source?.upperSeats?.map(point => Math.round(point[0]))).toEqual([79, 680]);
  expect(source?.floorCenters[0][2]).toBeCloseTo(-37, 0);
});

it('retains a separate support when its claimed junction is off the lower support', () => {
  const { observation, located } = photograph();
  const join = observation.assembly.relations.find(link => link.kind === 'contact' && link.lowerId === 'strut' && link.upperId === 'leg');
  if (join?.kind === 'contact') join.point = project([330, 510, -310]);
  const source = readDeskUnderframeSource(observation, camera, 0, located, '', true);
  expect(source?.floorCenters).toHaveLength(2);
  expect(source?.upperSupportSourceId).toBeUndefined();
  expect(source?.upperSeats).toBeUndefined();
});
