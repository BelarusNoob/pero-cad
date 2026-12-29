import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { handbook } from '../../studio/agent/handbook.js';

const topics = ['build', 'panel', 'contour', 'machining', 'bend', 'oriented', 'turned', 'slide', 'hinge', 'check'];

it('открывает только выбранную тему, для промаха даёт список доступных тем', () => {
  const index = handbook();
  expect(index).toEqual(handbook('index'));
  expect(index).not.toContain('def build');
  for (const topic of topics) {
    expect(index).toContain(topic);
    const page = handbook(topic);
    expect(page).not.toBe(index);
    expect(page.length).toBeLessThan(1800);
  }
  for (const unknown of ['unknown', '__proto__', 'constructor', '../example.py', '']) {
    expect(handbook(unknown)).toEqual(index);
  }
});

it('покрывает экспортируемые имена ядра и даёт минимальную самостоятельную программу', () => {
  const source = readFileSync(new URL('../../studio/kernel/pero_geometry/__init__.py', import.meta.url), 'utf8');
  const names: string[] = JSON.parse(source.split('__all__ = ')[1]);
  const all = topics.map(handbook).join('\n');
  for (const name of names) expect(all).toContain(name);
  const example = handbook('build');
  expect(example).toContain('from pero_geometry import Scene');
  expect(example).toContain('def build(');
  expect(example).toContain('return s.build()');
  expect(example).toContain('#RRGGBB');
  expect(example).toContain('латинские буквы');
  expect(example).toContain('200 символов');
});

it('сверяет порядок и обязательность параметров справки с реализацией Scene', () => {
  const source = readFileSync(new URL('../../studio/kernel/pero_geometry/scene.py', import.meta.url), 'utf8');
  const all = topics.map(handbook).join('\n').replace(/\s+/gu, '');
  for (const name of ['material', 'panel', 'oriented', 'bend', 'solid']) {
    const params = source.split('def ' + name + '(self, ')[1].split(/\):\r?\n/u)[0]
      .replace(/: (str|float)/gu, '').replace(/\s+/gu, '');
    expect(all).toContain(name + '(' + params + ')');
  }
});

it('различает направления осей, радиус и диаметр, геометрию и технологические операции', () => {
  expect(handbook('panel')).toContain('yz');
  expect(handbook('machining')).toContain('Circle(center, radius)');
  expect(handbook('machining')).toContain('Pocket(center, diameter, depth');
  expect(handbook('machining')).toContain('THole');
  expect(handbook('contour')).toContain('Arc(start, end, center, clockwise=False)');
  expect(handbook('oriented')).toContain('(x,y,z,w)');
  expect(handbook('bend')).toContain('outer_radius');
  expect(handbook('turned')).toContain('+Z');
  expect(handbook('slide')).toContain('return slide.attach(');
  expect(handbook('slide')).toContain('clearance_bounds');
  expect(handbook('hinge')).toContain('Hinge((');
  expect(handbook('hinge')).toContain('правилу правой руки');
  expect(handbook('check')).toContain('makeArtifact');
  expect(handbook('check')).toContain('B3D');
});
