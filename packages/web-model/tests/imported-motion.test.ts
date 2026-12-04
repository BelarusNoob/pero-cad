import { describe, expect, it } from 'vitest';
import { applyImportedMotion, importedMotionChangeSchema } from '../src/imported-motion.js';
import type { Scene } from '../src/spec.js';

const moduleId = 'skp-model';
const outer = 'skp-group-1-21', inner = 'skp-group-2-22';
const leaf = 'skp-part-1-31', attached = 'skp-part-2-32', runner = 'skp-part-3-33', fixed = 'skp-part-4-34';
const id = 'import-motion-' + outer;
const part = (id: string, groupId?: string): NonNullable<Scene['previewParts']>[number] => ({
  id, moduleId, groupId, name: id, min: [0, 0, 0], max: [400, 600, 20],
  materialId: 'oak', role: 'component', appearanceEditable: false,
});

const fixture = (): Scene => ({
  units: 'mm', name: 'Фасад и направляющие', bounds: { min: [0, 0, 0], max: [400, 600, 20] },
  modules: [{ id: moduleId, name: 'Шкаф' }], materials: [{ id: 'oak', name: 'Дуб', kind: 'board', color: '#b89572', thickness: 0, unit: 'м²' }],
  panels: [], groups: [{ id: outer, moduleId, name: 'Створка' }, { id: inner, moduleId, name: 'Ручка', parentId: outer }],
  previewParts: [part(leaf, outer), part(attached, inner), part(runner), part(fixed)],
});

describe('Движение деталей и групп импортированной модели', () => {
  it('сохраняет движение всей выбранной группы SketchUp без обработки исходной геометрии', () => {
    const scene = fixture();
    const result = applyImportedMotion(scene, { targetId: outer, motion: { kind: 'door', axis: [0, 3, 0], pivot: [0, 50, 20], angleDegrees: -92 } });
    expect(result.motions).toEqual([{ id, label: 'Створка', kind: 'door', base: 0,
      tracks: [{ type: 'hinge', partIds: [leaf, attached], axis: [0, 1, 0], pivot: [0, 50, 20], angleDegrees: -92 }],
    }]);
    expect(result.previewParts).toBe(scene.previewParts);
    expect(result.bounds).toBe(scene.bounds);
    expect(result.groups).toBe(scene.groups);
    expect(scene.motions).toBeUndefined();
    const reset = applyImportedMotion(result, { targetId: outer, motion: null });
    expect(reset.motions).toEqual([]);
    expect(reset.previewParts).toBe(scene.previewParts);
  });

  it('проверяет линию петли около выбранной геометрии и допускает любую точку вдоль той же оси', () => {
    const scene = fixture();
    const motion = { kind: 'door', axis: [0, 1, 0], angleDegrees: 180 } as const;
    expect(() => applyImportedMotion(scene, { targetId: outer,
      motion: { ...motion, axis: [0, 1, 0], pivot: [1_000_000, 0, 0] } })).toThrow(/ось поворота/u);
    const attachedAxis = applyImportedMotion(scene, { targetId: outer,
      motion: { ...motion, axis: [0, 1, 0], pivot: [0, -1_000_000, 20] } });
    expect(attachedAxis.motions?.[0].tracks[0]).toMatchObject({ pivot: [0, -1_000_000, 20], angleDegrees: 180 });
  });

  it('редактирует ход ящика и сохраняет промежуточный профиль и отсутствие движения у неподвижной направляющей', () => {
    const geometry = fixture();
    const before: Scene = { ...geometry, estimatedMotionIds: [id], motions: [{ id, label: 'Ящик', kind: 'drawer', base: 0,
      tracks: [{ type: 'slide', partIds: [leaf, attached], offset: [0, 0, -300] },
        { type: 'slide', partIds: [runner], offset: [0, 0, -150] }],
    }] };
    const after = applyImportedMotion(before, { targetId: outer, motion: { kind: 'drawer', offset: [0, 0, -220] } });
    expect(after.motions).toEqual([{ ...before.motions![0], tracks: [
      { type: 'slide', partIds: [leaf, attached], offset: [0, 0, -220] }, { type: 'slide', partIds: [runner], offset: [0, 0, -110] },
    ] }]);
    expect(after.estimatedMotionIds).toBeUndefined();
    expect(before.estimatedMotionIds).toEqual([id]);
    expect(after.previewParts).toBe(geometry.previewParts);
    expect(after.motions!.flatMap(motion => motion.tracks.flatMap(track => track.partIds))).not.toContain(fixed);
    expect(() => applyImportedMotion(after, { targetId: runner, motion: { kind: 'drawer', offset: [0, 20, 0] } })).toThrow(/другом движении/u);
  });

  it('при изменении хода оставляет нулевую дорожку неподвижной детали внутри выбранной группы', () => {
    const geometry = fixture();
    const before: Scene = { ...geometry,
      previewParts: geometry.previewParts?.map(item => item.id === fixed ? { ...item, groupId: inner } : item),
      motions: [{ id, label: 'Ящик', kind: 'drawer', base: 0, tracks: [
        { type: 'slide', partIds: [leaf, attached], offset: [0, 0, 490] },
        { type: 'slide', partIds: [fixed], offset: [0, 0, 0] },
      ] }],
    };
    const after = applyImportedMotion(before, { targetId: outer, motion: { kind: 'drawer', offset: [0, 0, 220] } });
    expect(after.motions?.[0]?.tracks).toEqual([
      { type: 'slide', partIds: [leaf, attached], offset: [0, 0, 220] },
      { type: 'slide', partIds: [fixed], offset: [0, 0, 0] },
    ]);
    expect(after.previewParts).toBe(before.previewParts);
  });

  it('сохраняет правку ранее записанного движения большой группы', () => {
    const members = Array.from({ length: 2401 }, (_, index) => part(`skp-part-${index}`, outer));
    const partIds = members.map(({ id }) => id);
    const scene: Scene = { ...fixture(), previewParts: members, motions: [{ id, label: 'Сборка', kind: 'drawer', base: 0,
      tracks: [{ type: 'slide', partIds, offset: [0, 0, 100] }],
    }] };
    const next = applyImportedMotion(scene, { targetId: outer, motion: { kind: 'drawer', offset: [0, 0, 220] } });
    expect(next.motions?.[0]?.tracks).toEqual([{ type: 'slide', partIds, offset: [0, 0, 220] }]);
  });

  it('отклоняет чужие, пустые и пересекающиеся цели, сохраняя разрешённую отдельную деталь', () => {
    const scene = fixture();
    const slide = { kind: 'drawer', offset: [0, 0, 100] } as const;
    const first = applyImportedMotion(scene, { targetId: attached, motion: { ...slide, offset: [0, 0, 100] } });
    expect(first.motions![0].tracks[0].partIds).toEqual([attached]);
    for (const target of [outer, inner]) expect(() => applyImportedMotion(first, { targetId: target,
      motion: { ...slide, offset: [0, 0, 100] } })).toThrow(/другом движении/u);
    for (const targetId of [moduleId, 'absent']) expect(() => applyImportedMotion(first, { targetId, motion: null }))
      .toThrow(expect.objectContaining({ code: 'MODEL_INVALID' }));
    const withEmpty = { ...scene, groups: [...scene.groups!, { id: 'empty', moduleId, name: 'Без сетки' }] };
    expect(() => applyImportedMotion(withEmpty, { targetId: 'empty', motion: { ...slide, offset: [0, 0, 100] } })).toThrow(/нет деталей/u);
  });

  it('проверяет конечные координаты, масштаб перемещения, ось и строгую форму команды', () => {
    expect(importedMotionChangeSchema.safeParse({ targetId: leaf, motion: null }).success).toBe(true);
    for (const motion of [undefined, { kind: 'drawer', offset: [0, 0, 0] }, { kind: 'drawer', offset: [10_000, 10_000, 0] },
      { kind: 'drawer', offset: [0, Infinity, 15] }, { kind: 'drawer', offset: [100, 0, 0], partIds: [fixed] },
      { kind: 'door', axis: [0, 0, 0], pivot: [400, 0, 0], angleDegrees: 90 },
      { kind: 'door', axis: [0, 1, 0], pivot: [400, 0, 1_000_001], angleDegrees: 90 },
      { kind: 'door', axis: [0, 1, 0], pivot: [400, 0, 0], angleDegrees: 361 }])
      expect(importedMotionChangeSchema.safeParse({ targetId: leaf, motion }).success).toBe(false);
  });
});
