import { describe, expect, it } from 'vitest';
import { sketchGeometry } from '../../apps/api/src/web/approval3d-sketch-geometry.js';
import { WebError } from '../../apps/api/src/web/types.js';
import { compile } from '../../scripts/approval3d/geometry.mjs';

const model = {
  name: 'Шкаф', size: [400, 800, 300],
  cabinets: [{ id: 'cab', sections: [{ rows: [{ kind: 'door', hinge: 'left', handle: 'bar' }] }] }],
};

describe('Исходный ракурс эскиза B3D', () => {
  it.each([[400, .29], [1400, .29], [1401, .39]])('учитывает заявленную ширину %d мм', (width, elevation) => {
    const source = compile({ ...model, size: [width, 800, 300] });
    expect(sketchGeometry(source).scene.sketchView).toEqual({ azimuth: .55, elevation });
  });

  it.each([[0, 0], [-.83, -.42], [Math.PI, .24], [-Math.PI, 0]])(
    'сохраняет авторские углы в радианах (%d, %d)', (azimuth, elevation) => {
      const view = { azimuth, elevation };
      const source = compile({ ...model, view });
      expect(sketchGeometry(source).scene.sketchView).toEqual(view);
    });

  it.each([1, -1])('ограничивает возвышение у полюса %d без потери азимута', sign => {
    for (const gap of [0, .005, .01, .02]) {
      const azimuth = -.91;
      const view = { azimuth, elevation: sign * (Math.PI / 2 - gap) };
      const source = compile({ ...model, view });
      expect(sketchGeometry(source).scene.sketchView).toEqual({
        azimuth, elevation: sign * (Math.PI / 2 - Math.max(.01, gap)),
      });
      expect(source.view).toEqual(view);
    }
  });

  it('получает ракурс только из view и сохраняет детали, материалы и группы', () => {
    const source = compile(model);
    const original = sketchGeometry(source);
    const view = { azimuth: 2.5, elevation: -.1 };
    const attempted = { ...source, view, sketchView: { azimuth: .2, elevation: .7 } };
    expect(sketchGeometry(attempted)).toEqual({ ...original, scene: { ...original.scene, sketchView: view } });
  });

  it.each([null, {}, { azimuth: 0 }, { azimuth: 0, elevation: 0, extra: 1 },
    { azimuth: Math.PI + .001, elevation: 0 }, { azimuth: 0, elevation: -Math.PI / 2 - .001 },
    { azimuth: NaN, elevation: 0 }, { azimuth: 0, elevation: Infinity }])(
    'отклоняет ошибочный ракурс до ограничения углов %o', view => {
      const source = compile(model);
      Object.assign(source, { view });
      expect(() => sketchGeometry(source)).toThrow(WebError);
    });
});
