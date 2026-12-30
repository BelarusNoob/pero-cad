import type { Scene, ScenePanel, Vec3 } from '../../packages/web-model/src/spec.js';
import { rectangle } from '../../packages/web-model/src/contours.js';
import { exportB3dBytesForTest } from '../../packages/web-model/tests/b3d-test-helper.js';
import { sampleFixture } from '../../packages/web-model/tests/studio-runner-native-fixture.js';

// Учебная база задаётся в координатах нативного файла. X растёт справа налево.
export function studioRunnerFixture(split = false, decor = false) {
  const panel = (id: string, min: Vec3, max: Vec3, groupId?: string): ScenePanel => ({
    id, moduleId: 'm', name: id, min, max, groupId, role: 'loose',
    materialId: groupId ? 'wall' : 'board', plane: groupId ? 'xy' : 'yz', holes: [], edges: [],
  });
  const scene: Scene = {
    name: 'Пробный короб', units: 'mm', bounds: {min: [0, 0, 10], max: [600, 500, 400]},
    modules: [{id: 'm', name: 'Секция'}],
    materials: [
      {id: 'board', name: 'Корпус', kind: 'board', color: '#CCAA99', unit: 'м²', thickness: 18},
      {id: 'wall', name: 'Задник', kind: 'board', color: '#CCAA99', unit: 'м²', thickness: 14},
    ],
    panels: [
      panel('left', [582, 0, 10], [600, 500, 400]),
      panel('right', [0, 0, 10], [18, 500, 400]),
      panel('a', [42, 60, 272], [558, 190, 286], 'lower'),
      panel('b', [42, 270, 272], [558, 400, 286], 'upper'),
    ],
  };
  const groups = ['lower', 'upper'].map(id => ({
    id, name: id, moduleId: 'm', linearMotion: { origin: [10, 0, 20], delta: [0, 0, -240] },
  }));
  if (split) {
    scene.modules.push({id: 'second', name: 'Вторая секция'});
    scene.panels[3].moduleId = groups[1].moduleId = 'second';
  }
  if (decor) scene.solids = [{ id: 'moulding', name: 'Профиль', moduleId: 'm', materialId:'board',
    min: [0, 0, 0], max: [10, 10, 10], frame: { origin: [0, 0, 0], rotation: [0, 0, 0, 1] },
    geometry: { kind: 'extrusion', height: 10, contours: [rectangle(10,10)] } }];
  const document = {...scene, groups, explicitGroupFrames: true};
  const base = exportB3dBytesForTest(document);
  const mounts = groups.map(({id}, i) => ({
    motionId: id, leftSupportId: 'left', rightSupportId: 'right', rearId: i === 0 ? 'a' : 'b',
  }));
  return {...sampleFixture(), base, maker: 'Пример', article: 'Demo/300', mounts};
}
