import { describe, expect, it } from 'vitest';
import { encodeTree, readTree } from '../../packages/web-model/src/approval-b3d-assembly-codec.js';
import { field } from '../../packages/web-model/src/approval-b3d-assembly-layout.js';
import { nativeChild, nativeProperties, nativeValue, type NativeNode } from '../../packages/web-model/src/native-artifact.js';
import { hasB3dExporter } from '../../packages/web-model/tests/b3d-test-helper.js';
import { installStudioRunners, verifyStudioRunners } from '../../studio/kernel/runner-native.js';
import { studioRunnerFixture } from './studio-runner-native-fixture.js';

function edit(bytes: Buffer, change: (nodes: NativeNode[], entries: NativeNode[]) => void) {
  const tree = readTree(bytes);
  const visit = (n: NativeNode): NativeNode[] => [n, ...(nativeChild(n, 'Objs')?.children ?? []).flatMap(visit)];
  change(field(tree.document, 'Model').children.flatMap(visit), field(tree.document, 'FurnList').children);
  return encodeTree(tree);
}

describe.skipIf(!hasB3dExporter)('Примерка двухступенчатых направляющих в B3D студии', () => {
  it('переносит обе пары и каталог, совмещает отверстия с зеркальными опорами и подвижными задниками', () => {
    const input = studioRunnerFixture();
    const before = Buffer.from(input.base);
    const {b3d, ...receipt} = installStudioRunners(input);
    expect(input.base).toEqual(before);
    expect(verifyStudioRunners(input, b3d)).toEqual(receipt);
    expect(receipt).toMatchObject({bytes: b3d.length, drawers: 2, meshes: 36, runnerAxes: 12});
    expect(receipt.stages.map(s => s.motionId)).toEqual(['lower', 'upper']);
    receipt.stages.forEach((stage, i) => {
      expect(stage).toMatchObject({middleMm: 125, travelMm: 240});
      expect(stage.fixedIds).toHaveLength(12);
      expect(stage.drawerIds).toHaveLength(14);
      expect(stage.middleIds).toHaveLength(2);
      const y = 50 + 210 * i;
      expect(stage.axes.map(h => [h.target, ...h.start.map(Math.round), ...h.end.map(Math.round)])).toEqual(
        expect.arrayContaining([
          ['leftSupport', 582, y + 20, 55, 587, y + 20, 55],
          ['leftSupport', 582, y + 20, 175, 587, y + 20, 175],
          ['rightSupport', 18, y + 20, 55, 13, y + 20, 55],
          ['rightSupport', 18, y + 20, 175, 13, y + 20, 175],
          ['rear', 545, y + 25, 286, 545, y + 25, 281],
          ['rear', 55, y + 25, 286, 55, y + 25, 281],
        ]));
    });
    edit(b3d, (nodes, entries) => {
      const byId = (id: number) => nodes.find(n => nativeValue(n, 'ID') === id)!;
      expect(entries).toHaveLength(8);
      expect(new Set([...entries.map(n => nativeValue(n, 'FastID')), ...nodes.map(n => nativeValue(n, 'ID'))]).size)
        .toBe(entries.length + nodes.length);
      expect(nodes.filter(n => nativeValue(n, 'Type') === 10000)).toHaveLength(36);
      expect(nodes.filter(n => nativeValue(n, 'Type') === 3001)).toHaveLength(12);
      for (const stage of receipt.stages) {
        const left = stage.axes.find(a => a.target === 'leftSupport')!;
        const right = stage.axes.find(a => a.target === 'rightSupport')!;
        expect(nativeValue(byId(left.id), 'Name')).toMatch(/к опоре слева$/);
        expect(nativeValue(byId(right.id), 'Name')).toMatch(/к опоре справа$/);
        expect(left.start[0]).toBeGreaterThan(right.start[0]);
        const middle = byId(stage.middleGroupId), drawer = byId(stage.drawerGroupId);
        const delta = (n: NativeNode) => {
          const anim = field(n, 'Anim');
          return Number(nativeValue(field(anim, 'AxisEnd'), 'z')) - Number(nativeValue(field(anim, 'AxisStart'), 'z'));
        };
        expect(delta(drawer)).toBe(-240);
        expect(delta(middle)).toBe(-115);
        expect(nativeProperties(middle).get('PERO_RUNNER_PARENT')).toBe(stage.motionId);
        expect(nativeProperties(middle).get('PERO_RUNNER_ARTICLE')).toBe(input.article);
        expect(nativeProperties(middle).get('PERO_RUNNER_STATUS')).toMatch(/В производство не передавать/);
        const inner = field(drawer, 'Objs').children.find(n => nativeProperties(n).get('PERO_RUNNER_STAGE') === 'drawer')!;
        expect(field(inner, 'Objs').children).toContain(middle);
        expect(nativeValue(field(inner, 'Trans'), 'Ry')).toBe(1);
      }
    });
  });

  it('не монтирует пару на чужой задник, перепутанные опоры, повтор или несовместимый ход', () => {
    const input = studioRunnerFixture(), [a, b] = input.mounts;
    for (const mounts of [[], [a, a], [{...a, rearId: b.rearId}],
      [{...a, leftSupportId: a.rightSupportId, rightSupportId: a.leftSupportId}]]) {
      expect(() => installStudioRunners({...input, mounts})).toThrow();
    }
    const base = edit(input.base, nodes => {
      const drawer = nodes.find(n => nativeProperties(n).get('PERO_GROUP_ID') === 'lower')!;
      field(field(field(drawer, 'Anim'), 'AxisEnd'), 'z').value = -221;
    });
    expect(() => installStudioRunners({...input, base})).toThrow();
    const sample = Buffer.from(input.sample);
    sample[sample.length - 1] ^= 1;
    expect(() => installStudioRunners({...input, sample})).toThrow();
    const one = installStudioRunners({...input, mounts: [b]});
    expect(one.drawers).toBe(1);
    expect(() => installStudioRunners({...input, base: one.b3d})).toThrow();
  });

  it('замечает перенос штатной ветви в родительский модуль другого ящика даже при сохранении ID и привязок', () => {
    const input = studioRunnerFixture(true);
    const {b3d} = installStudioRunners(input);
    for (const role of ['root', 'drawer']) {
      const bad = edit(b3d, nodes => {
        const owners = nodes.filter(n => nativeChild(n, 'Objs')?.children.some(c =>
          nativeProperties(c).get('PERO_RUNNER_STAGE') === role));
        expect(owners).toHaveLength(2);
        const [a, b] = owners.map(n => field(n, 'Objs').children);
        const first = a.pop()!, second = b.pop()!;
        expect(nativeProperties(first).get('PERO_RUNNER_STAGE')).toBe(role);
        expect(nativeProperties(second).get('PERO_RUNNER_STAGE')).toBe(role);
        a.push(second);
        b.push(first);
      });
      expect(() => verifyStudioRunners(input, bad)).toThrow();
    }
  });

  it('выявляет подмену осей, связи, сетки, перемещения, опоры и материала после записи', () => {
    const input = studioRunnerFixture();
    const {b3d} = installStudioRunners(input);
    for (const mutation of ['drill', 'link', 'mesh', 'shift', 'axis', 'material', 'tag', 'owner']) {
      const bad = edit(b3d, (nodes, catalog) => {
        const type = (t: number) => nodes.find(n => nativeValue(n, 'Type') === t)!;
        const middle = nodes.find(n => nativeProperties(n).get('PERO_RUNNER_STAGE') === 'middle')!;
        const mesh = type(10000);
        switch (mutation) {
          case 'drill': field(field(catalog[0], 'Holes').children[0], 'Depth').value = 3; break;
          case 'link': field(type(3001), 'FastID').value = 1; break;
          case 'mesh': (field(mesh, 'TriData').value as Buffer)[149] ^= 1; break;
          case 'shift': field(field(mesh, 'Trans'), 'X').value = 9; break;
          case 'axis': field(field(field(middle, 'Anim'), 'AxisEnd'), 'z').value = 115; break;
          case 'material': field(type(4002), 'Mat').value = 'Другая плита'; break;
          case 'tag': field(middle, 'Params').children.length = 0; break;
          case 'owner': field(field(nodes[0], 'Objs').children[0], 'ID').value = 220; break;
        }
      });
      expect(() => verifyStudioRunners(input, bad), mutation).toThrow();
    }
  });
});
