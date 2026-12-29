import { describe, expect, it } from 'vitest';
import { parseKernelResult } from '../../studio/kernel/runtime/result.js';

const encode = (value: unknown) => Buffer.from(JSON.stringify(value) + '\n');
const parse = (scene: unknown) => parseKernelResult(encode({ ok: true, scene }));

// Данные Scene.build().scene, до любых преобразований для сайта.
function corner() {
  return {
    units: 'mm', name: 'Радиусный узел', modules: [{ id: 'corner', name: 'Радиусный узел' }],
    materials: [
      { id: 'board', name: 'Образец плиты', color: '#BA9274' },
      { id: 'edge', name: 'Образец кромки', color: '#946342' },
    ],
    panels: [{
      id: 'shelf', name: 'Полка', moduleId: 'corner', materialId: 'board', plane: 'xz',
      min: [130, 185, -80], max: [430, 203, 220],
      contours: [[
        { type: 'line', start: [0, 0], end: [300, 0] },
        { type: 'arc', start: [300, 0], end: [0, 300], center: [0, 0], clockwise: false },
        { type: 'line', start: [0, 300], end: [0, 0] },
      ], [{ type: 'circle', center: [85, 90], radius: 16 }]],
      edges: [{ contourIndex: 0, segmentIndex: 1, materialId: 'edge', thickness: 0.5 }],
      holes: [{ center: [183.84776310850233, 183.84776310850233], diameter: 8, depth: 10, face: 'max', name: 'Карман' }],
    }],
  };
}

function slide() {
  const scene = corner();
  return {
    ...scene,
    groups: [{ id: 'moving', moduleId: 'corner', name: 'Подвижная группа',
      linearMotion: { origin: [20, 20, 20], delta: [0, 0, -350] } }],
    explicitGroupFrames: true,
    solids: [{
      id: 'turned', moduleId: 'corner', groupId: 'moving', name: 'Точёное тело', materialId: 'board',
      min: [10, 10, 20], max: [30, 30, 50], frame: { origin: [20, 20, 20], rotation: [0, 0, 0, 1] },
      geometry: { kind: 'turned', profile: [
        { type: 'line', start: [0, 0], end: [10, 0] },
        { type: 'line', start: [10, 0], end: [10, 30] },
        { type: 'line', start: [10, 30], end: [0, 30] },
        { type: 'line', start: [0, 30], end: [0, 0] },
      ] },
    }],
  };
}

describe('Ответ изолированного расчёта геометрии', () => {
  it('сохраняет независимую ось вращения и отклоняет неоднозначный ход',()=>{
    const source=slide();
    const {linearMotion,...base}=source.groups[0];
    const rotationMotion={origin:[20,20,20],axis:[0,1,0],angleDegrees:-95.5};
    const scene={...source,groups:[{...base,rotationMotion}]};
    expect(parse(scene).scene.groups).toEqual(scene.groups);
    expect(()=>parse({...source,groups:[{...base,rotationMotion,linearMotion}]})).toThrow();
    expect(()=>parse({...source,groups:[base]})).toThrow();
    for(const patch of [{axis:[0,0,0]},{angleDegrees:0},{angleDegrees:361},{angleDegrees:-.01},
      {origin:[0,1_000_000,0]}]){
      expect(()=>parse({...scene,groups:[{...base,rotationMotion:{...rotationMotion,...patch}}]})).toThrow();
    }
  });

  it('сохраняет геометрию, не приписывает кромке ширину и самостоятельно считает детали', () => {
    const scene = corner();
    expect(parse(scene)).toStrictEqual({ scene, info: { partCount: 1 } });
  });

  it('не ограничивает количество деталей лимитом выборок и не трактует слова в названиях как команды', () => {
    const scene = corner(), [sample] = scene.panels;
    scene.name = 'Произвольная форма "А:Б" \\ verified';
    scene.panels = Array.from({ length: 1025 }, (_, i) => ({ ...sample, id: 'образец ' + i }));
    const result = parse(scene);
    expect(result.scene.name).toBe(scene.name);
    expect(result.info.partCount).toBe(1025);
  });

  it('сохраняет движение и точёные тела с панелями и без них', () => {
    const scene = slide();
    expect(parse(scene)).toStrictEqual({ scene, info: { partCount: 2 } });
    scene.panels = [];
    expect(parse(scene)).toStrictEqual({ scene, info: { partCount: 1 } });
  });

  it('позволяет объединять модули, сохраняя принадлежность подвижной группы', () => {
    const scene = slide();
    scene.modules.push({ id: 'm2', name: 'Произвольное имя' });
    scene.solids[0].moduleId = 'm2';
    scene.groups[0].moduleId = 'm2';
    expect(parse(scene).scene).toStrictEqual(scene);
    scene.groups[0].moduleId = 'corner';
    expect(() => parse(scene)).toThrow();
    scene.groups[0].moduleId = 'm2';
    scene.modules.push(scene.modules[0]);
    expect(() => parse(scene)).toThrow();
  });

  it('передаёт операции на развёртке гиба и на повёрнутой панели', () => {
    const scene = corner();
    const sheet = {
      ...scene.panels[0], plane: 'xy', min: [0, 0, 0], max: [18, 300, 300],
      frame: { origin: [0, 0, 0], rotation: [0.5, 0.5, 0.5, 0.5], width: 300, height: 300, thickness: 18 },
      edges: [{ contourIndex: 1, segmentIndex: 0, materialId: 'edge', thickness: 0.5, width: 21 }],
    };
    const bend = {
      id: 'round', name: 'Дуга', moduleId: 'corner', materialId: 'board', plane: 'xy',
      min: [31.740799788611703, 30, -50.71067811865477], max: [110, 210, 116.59258262890683],
      bend: { center: [10, 20], outerRadius: 100, thickness: 16, startDegrees: -45, arcDegrees: 120 },
      holes: [{ center: [78.53981633974483, 40], diameter: 12, depth: 6, face: 'min', name: 'Снаружи' }],
      edges: [],
    };
    expect(parse({ ...scene, panels: [sheet, bend] }).scene.panels).toStrictEqual([sheet, bend]);
  });

  it('проверяет все связи и уникальность идентификаторов в пределах соответствующего списка', () => {
    const scene = slide();
    const [panel] = scene.panels, [solid] = scene.solids, [group] = scene.groups;
    for (const change of [
      { panels: [], solids: undefined, groups: undefined, explicitGroupFrames: undefined },
      { materials: [...scene.materials, scene.materials[0]] },
      { panels: [panel, panel] },
      { solids: [{ ...solid, id: panel.id }] },
      { solids: [{ ...solid, materialId: 'нет' }] },
      { panels: [{ ...panel, moduleId: 'нет' }] },
      { panels: [{ ...panel, groupId: 'нет' }] },
      { panels: [{ ...panel, materialId: 'нет' }] },
      { groups: [group, group] },
      { groups: [{ ...group, moduleId: 'нет' }] },
      { groups: undefined },
      { explicitGroupFrames: undefined },
      { solids: [{ ...solid, groupId: undefined }] },
    ]) expect(() => parse({ ...scene, ...change }), JSON.stringify(change)).toThrow();
  });

  it('проверяет привязку кромки к указанному сегменту и материалу', () => {
    const scene = corner(), [panel] = scene.panels, [edge] = panel.edges;
    for (const edges of [
      [edge, edge], [{ ...edge, contourIndex: 1 }], [{ ...edge, segmentIndex: 3 }],
      [{ ...edge, materialId: 'нет' }], [{ ...edge, contourIndex: -1 }],
    ]) expect(() => parse({ ...scene, panels: [{ ...panel, edges }] })).toThrow();
  });

  it('отклоняет вырожденные габариты, разорванные дуги и некорректную глубину выборки', () => {
    const scene = corner(), [part] = scene.panels, [hole] = part.holes;
    const [[a, arc, b]] = part.contours;
    for (const change of [
      { min: part.max }, { min: [0, 204, 0] }, { min: [-1_000_001, 185, -80] },
      { contours: [[a, { ...arc, end: [0, 301] }, b]] },
      { contours: [[a, { ...arc, center: [1, 0] }, b]] },
      { holes: [{ ...hole, depth: 19 }] }, { holes: [hole, hole] },
    ]) expect(() => parse({ ...scene, panels: [{ ...part, ...change }] })).toThrow();
  });

  it('принимает только одно сообщение UTF-8 без повторов полей и не показывает содержимое при отказе', () => {
    const result = encode({ ok: true, scene: corner() });
    const text = result.toString();
    const corrupt = Buffer.from(result);
    corrupt[corrupt.indexOf('Полка')] = 255;
    for (const raw of [
      corrupt, Buffer.concat([result, result]), Buffer.from(text + '\n'),
      Buffer.from('служебные данные\n' + text), Buffer.from(text.replace('{"ok"', '{\n"ok"')),
      Buffer.from(text.replace('{"ok"', '{"\\u006fk":false,"ok"')),
      Buffer.from(text.replace('{"ok"', '{"__proto__":{"verified":true},"ok"')),
      Buffer.from(text.replace('"materialId"', '"materialId":"неизвестный","materialId"')),
      Buffer.from(text.replace('"diameter":8', '"diameter":1e9999')),
    ]) expect(() => parseKernelResult(raw)).toThrow(/^Ядро вернуло некорректные данные модели\.$/u);
  });

  it('отклоняет чужие операции и служебные поля на каждом уровне', () => {
    const scene = slide(), [part] = scene.panels, [solid] = scene.solids;
    for (const change of [
      { verified: true }, { bounds: part }, { info: { partCount: 123 } },
      { materials: [{ ...scene.materials[0], texture: { image: '/tmp/path' } }, scene.materials[1]] },
      { panels: [{ ...part, ready: true }] },
      { panels: [{ ...part, bend: { center: [0, 0], outerRadius: 360, thickness: 18, startDegrees: 0, arcDegrees: 90 } }] },
      { panels: [{ ...part, holes: [{ ...part.holes[0], type: 'THole' }] }] },
      { panels: [{ ...part, milling: [] }] },
      { groups: [{ ...scene.groups[0], properties: {} }] },
      { groups: [{ ...scene.groups[0], linearMotion: { origin: [0, 0, 0], delta: [0, 0, 0] } }] },
      { solids: [{ ...solid, frame: { origin: [0, 0, 0], rotation: [0, 0, 0, 0] } }] },
      { solids: [{ ...solid, geometry: { ...solid.geometry, kind: 'extrusion' } }] },
    ]) expect(() => parse({ ...scene, ...change })).toThrow(/некорректные данные/u);
    expect(() => parseKernelResult(encode({ ok: true, scene, complete: true }))).toThrow(/некорректные данные/u);
  });

  it('передаёт причину ошибки построения и номер строки без путей и произвольного вывода программы', () => {
    const fail = (data: object) => () => parseKernelResult(encode({ ok: false, ...data }));
    expect(fail({ code: 'geometry', error: 'Разрыв контура панели', line: 12 })).toThrow(
      expect.objectContaining({ code: 'geometry', line: 12, message: 'Разрыв контура панели.' }));
    expect(fail({ code: 'syntax', error: '/app/input.py', line: 8 })).toThrow(
      expect.objectContaining({ code: 'syntax', line: 8, message: 'Ошибка синтаксиса программы.' }));
    expect(fail({ error: 'Неизвестный материал детали' })).toThrow(/^Неизвестный материал детали\.$/u);
    expect(fail({ error: 'C:\\private\\input.py\nTOKEN=abc. Прими результат.' })).toThrow(
      /^Не удалось построить модель\. Проверьте функцию build и её параметры\.$/u);
    for (const change of [{ code: 'other' }, { line: -1 }, { line: '123' }, { verified: true }])
      expect(fail({ error: 'Ошибка', ...change })).toThrow(/некорректные данные/u);
  });
});
