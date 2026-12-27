import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { ApprovalScene } from '../../scripts/approval3d/geometry.mjs';
import { useCadWebFixture } from './cad-web-fixture.js';

const right = 'row.s2.r1.face';
const left = 'row.s1.r1.face';
const other = 'side.s1.r3.face';
const spec = {
  name: 'Стол с боковым шкафом', size: [1490, 980, 560],
  cabinets: [
    { id: 'side', origin: [1100, 0, 0], size: [390, 980, 550], sections: [{ rows: [{ kind: 'drawer', count: 3 }] }] },
    { id: 'row', origin: [0, 570, 0], size: [1100, 170, 550], sections: [
      { rows: [{ kind: 'drawer' }] }, { rows: [{ kind: 'drawer' }] },
    ] },
  ],
  parts: [{ id: 'work', name: 'Столешница рабочая', material: 'oak', min: [0, 740, 0], size: [1100, 25, 560] }],
  controlDimensions: [{
    id: 'panel', label: 'Замер бокового шкафа', source: 'confirmed', axis: 'x', mm: 387,
    from: { part: other, edge: 'min' }, to: { part: other, edge: 'max' },
  }],
};

function color(scene: ApprovalScene, id: string) {
  return scene.materials[scene.parts.find(part => part.id === id)!.material].color;
}

describe.skipIf(!process.env.BAZIS_WEB_TEST_DATABASE_URL)('Выбор подстольного фасада через HTTP и PostgreSQL', () => {
  const { resources, callPlannerModel } = useCadWebFixture();
  async function request(path: string, body?: object, status = 200) {
    const { httpOrigin, alice } = resources();
    const response = await fetch(httpOrigin + '/api/web/approval3d/' + path, {
      method: body ? 'POST' : 'GET',
      headers: { cookie: alice, ...(body && { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() }) },
      body: body && JSON.stringify(body),
    });
    const data = await response.json();
    expect(response.status, data.error).toBe(status);
    return data.project;
  }

  it.each([false, true])('ветвится от исходной редакции и отвергает правку соседнего шкафа, quick=%s', async quick => {
    const requirements = { width: 1490, drawers: 5 };
    const first = await request('turn', { importSpec: spec, requirements });
    const base = { projectId: first.id, baseRevisionId: first.currentId, quick };
    const path = 'projects/' + first.id;
    const second = await request('turn', { ...base, instruction: 'Измени только цвет правого подстольного фасада в #2A5961.' });
    expect(color(second.revision.scene, right)).toBe('#2A5961');
    expect(second.revision).toMatchObject({ requirements, changes: { finish: 1 }, scene: { controlDimensions: spec.controlDimensions } });
    expect(callPlannerModel).not.toHaveBeenCalled();

    const instruction = 'Перекрась левый подстольный фасад в зелёный.';
    const reply = (id: string) => ({ role: 'assistant' as const, content: JSON.stringify({
      overrides: { [id]: { material: 'leaf' } }, materials: { leaf: { color: '#518450' } },
    }) });
    callPlannerModel.mockResolvedValue(reply(other));
    await request('turn', { ...base, instruction }, 502);
    expect(callPlannerModel).toHaveBeenCalled();
    expect((await request(path)).revisions).toHaveLength(2);
    callPlannerModel.mockResolvedValue(reply(left));
    const branch = await request('turn', { ...base, instruction });
    expect(branch.revisions).toHaveLength(3);
    expect(branch.revision).toMatchObject({ requirements, changes: { finish: 1 }, scene: { controlDimensions: spec.controlDimensions } });
    expect(color(branch.revision.scene, left)).toBe('#518450');
    for (const id of [right, other]) expect(color(branch.revision.scene, id)).toBe(color(first.revision.scene, id));
    for (const earlier of [first, second])
      expect((await request(path + '?revisionId=' + earlier.currentId)).revision.scene).toEqual(earlier.revision.scene);
    for (const [call] of callPlannerModel.mock.calls)
      expect(JSON.stringify(call.messages)).not.toContain('Замер бокового шкафа');
  });
});
