import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import type { ApprovalScene } from '../../scripts/approval3d/geometry.mjs';
import { useCadWebFixture } from './cad-web-fixture.js';

const recipe = {
  kind: 'desk', name: 'Стол с тумбой', size: [1450, 765, 710], top: 'flush',
  desk: { pedestal: 'right', support: 'panel', pedestalWidth: 400 },
  colors: { inside: '#ADB7C0' },
  bands: ['#983421', '#314258'].map(front => ({
    colors: { front }, columns: [{ type: 'drawers', count: 1 }],
  })),
};
const repeated = {
  ...recipe, desk: { ...recipe.desk, top: recipe.top },
  bands: recipe.bands.map(band => ({ ...band, colors: { ...band.colors, inside: recipe.colors.inside } })),
};
const reply = (value: object) => ({ role: 'assistant' as const, content: JSON.stringify(value) });

async function draft() {
  const bytes = await sharp({ create: { width: 40, height: 30, channels: 3, background: '#ab8642' } }).png().toBuffer();
  return { quick: true, instruction: 'Письменный стол с тумбой',
    images: [{ name: 'Стол.png', mime: 'image/png', data: bytes.toString('base64') }] };
}

function fronts(scene: ApprovalScene) {
  return [1, 2].map(band => {
    const face = scene.parts.find(part => part.id === 'right.b' + band + '.s1.r1.face')!;
    return scene.materials[face.material].color;
  });
}

describe.skipIf(!process.env.BAZIS_WEB_TEST_DATABASE_URL)('Повтор полей быстрого черновика через HTTP и PostgreSQL', () => {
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
    return data;
  }

  async function counts() {
    return (await resources().pool.query(`
      SELECT (SELECT count(*) FROM cad_approval3d_projects) AS projects,
             (SELECT count(*) FROM cad_approval3d_revisions) AS revisions,
             (SELECT count(*) FROM cad_approval3d_images) AS images,
             (SELECT count(*) FROM cad_approval3d_turns) AS turns
    `)).rows[0];
  }

  it('сохраняет строгий рецепт и пересчитывает ширину после перекраски одного фасада', async () => {
    callPlannerModel.mockResolvedValueOnce(reply(repeated));
    const { project: first } = await request('turn', await draft());
    const path = 'projects/' + first.id;
    const { project: opened } = await request(path);
    expect(opened.revision.scene).toEqual(first.revision.scene);
    expect(opened.revision.canResize).toBe(true);
    expect(fronts(opened.revision.scene)).toEqual(['#983421', '#314258']);
    expect(JSON.stringify(opened)).not.toMatch(/_approvalRecipe|"bands"|pedestalWidth/u);
    const { rows: [saved] } = await resources().pool.query(
      "SELECT spec -> '_approvalRecipe' AS recipe FROM cad_approval3d_revisions WHERE id=$1", [opened.currentId]);
    expect(saved.recipe).toEqual({ ...recipe, dimensionSources: opened.revision.scene.dimensionSources });

    const base = { projectId: opened.id, baseRevisionId: opened.currentId, quick: true };
    const { project: painted } = await request('turn', { ...base, instruction: 'Перекрась фасад верхнего ящика в #ff9900' });
    expect(painted.revision.changes.finish).toBe(1);
    const { project: resized } = await request('turn', {
      ...base, baseRevisionId: painted.currentId, requirements: { width: 1600 },
    });
    expect(resized.revision).toMatchObject({ canResize: true, scene: { size: [1600, 765, 710] }, changes: { finish: 0 } });
    expect(fronts(resized.revision.scene)).toEqual(['#ff9900', '#314258']);
    expect(resized.revision.scene.motions).toHaveLength(2);
    expect(callPlannerModel).toHaveBeenCalledTimes(1);

    callPlannerModel.mockResolvedValue(reply({ overrides: { 'right.b2.s1.r1.face': { material: 'black' } } }));
    await request('turn', { ...base, instruction: 'Перекрась только верхний ящик в зелёный' }, 502);
    expect(callPlannerModel).toHaveBeenCalledTimes(2);
    expect((await request(path)).project.revisions).toHaveLength(3);
    expect((await request(path + '?revisionId=' + first.currentId)).project.revision.scene).toEqual(first.revision.scene);
  });

  it('отвергает каждый из повторов при импорте файла с включённым быстрым режимом', async () => {
    const before = await counts();
    for (const importRecipe of [{ ...recipe, desk: repeated.desk }, { ...recipe, bands: repeated.bands }])
      await request('turn', { quick: true, importRecipe }, 422);
    expect(callPlannerModel).not.toHaveBeenCalled();
    expect(await counts()).toEqual(before);
  });

  it.each([
    ['конфликт столешницы', { ...recipe, desk: { ...recipe.desk, top: 'overhang' } }, 502],
    ['конфликт цвета', { ...recipe, bands: recipe.bands.map(band => ({
      ...band, colors: { ...band.colors, inside: '#adb7c0' },
    })) }, 502],
    ['повторное расхождение рядов', recipe, 422],
  ] as const)('проверяет повторный ответ и не сохраняет проект при отказе, %s', async (_, last, status) => {
    const before = await counts();
    callPlannerModel.mockResolvedValueOnce(reply(recipe)).mockResolvedValueOnce(reply(last));
    const { error } = await request('turn', { ...await draft(), requirements: { drawerRows: [2] } }, status);
    expect(callPlannerModel).toHaveBeenCalledTimes(2);
    if (status === 422) expect(error).toMatch(/сверху вниз.+2.+по модели.+1, 1/iu);
    else expect(error).not.toMatch(/сверху вниз|по модели|desk\.top|colors\.inside/iu);
    expect(await counts()).toEqual(before);
  });
});
