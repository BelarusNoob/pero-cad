import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { register } from 'tsx/esm/api';
import { describeVisibleRegions } from './visible-feature-fixture.mjs';

register();
const { verifyReferenceRelease } = await import('./verify-reference-release.mjs');
const { verifyCompoundReference } = await import('./verify-compound-reference.mjs');
const { b3dExport } = await import('../../apps/api/src/web/export.ts');
const { makeGlb } = await import('../../packages/web-model/src/glb.ts');
const { compileScene } = await import('../../packages/web-model/src/scene.ts');
const { material, webSpecSchema } = await import('../../packages/web-model/src/spec.ts');
const executable = process.env.BAZIS_B3D_EXPORTER ?? fileURLToPath(new URL(
  '../../crates/b3d-export/target/release/pero-b3d-export' + (process.platform === 'win32' ? '.exe' : ''), import.meta.url));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const identity = index => '00000000-0000-4000-8000-' + index.toString(16).padStart(12, '0');

test('Сверка нового чата отклоняет подмену эталона и учитывает отсутствие исходных файлов',async()=>{
  const {compareProductReference}=await import('./verify-reference-release.mjs');
  const root=await mkdtemp(join(tmpdir(),'compare-signed-'));
  try{
    await writeFile(join(root,'fixture.json'),'{}');
    const fixture={files:[{path:'missing.png',sha256:'f'.repeat(64)}],
      dualVisibleProof:'fixture.json',dualVisibleProofSha256:'a'.repeat(64)};
    const result=await compareProductReference(root,fixture,{});
    assert.equal(result.pass,false);
    assert.deepEqual(result.errors.map(e=>e.label),['reference source','independent multi-view geometry']);
    assert.match(result.errors.at(-1).message,/changed/);
  }finally{await rm(root,{recursive:true,force:true});}
});

test('an exported diagonal brace needs a narrow rising profile and connected ends',
  { skip: !process.env.BAZIS_B3D_EXPORTER && !existsSync(executable) }, async () => {
    const profile = [[0, 0], [0, 16], [330, 280], [330, 258]];
    const shape = profile.map((start, i) => ({ type: 'line', start, end: profile[(i + 1) % profile.length] }));
    const panel = (id, plane, uSize, vSize, thickness, x, y) =>
      ({ id, name: id, plane, uSize, vSize, thickness, x, y, z: 0, materialId: 'board-oak' });
    const frame = [
      panel('upright', 'yz', 320, 300, 16, 0, 0),
      panel('apron', 'xy', 220, 100, 18, 16, 220),
      panel('top', 'xz', 600, 300, 18, 0, 320),
    ];
    const brace = panel('brace', 'xy', 330, 280, 12, 16, 40);
    const fixture = { version: 1, assemblies: [
      { id: 'support', count: [1, 1], select: { size: [[15, 17], [319, 321], [299, 301]] }, min: [[0, .1], null, null] },
      { id: 'apron', count: [1, 1], select: { size: [[219, 221], [99, 101], [17, 19]] } },
      { id: 'top', count: [1, 1], select: { size: [[599, 601], [17, 19], [299, 301]] } },
    ] };
    const compoundConstruction = [
      { id: 'apron-joint', type: 'bearing-contact', from: 'support', to: 'apron', axis: 'x' },
      { id: 'brace-profile', type: 'diagonal-brace', from: 'support', to: ['top', 'apron'],
        spanMm: [300, 360], minimumRiseMm: 100, maximumSectionMm: 35, jointToleranceMm: 26 },
    ];
    async function verify(piece) {
      const scene = compileScene(webSpecSchema.parse({ version: 1, name: 'Пример соединения', panels: [...frame, piece] }));
      return verifyCompoundReference({ scene, fixture, compoundConstruction, sources: new Map(),
        native: await b3dExport(executable)(scene), glb: makeGlb(scene) });
    }
    const diagonal = await verify({ ...brace, outline: 'custom', contours: [shape] });
    assert.equal(diagonal.pass, true, JSON.stringify(diagonal.constructionChecks));
    const blank = await verify(brace);
    assert.equal(blank.physical.pass, true);
    assert.equal(blank.pass, false);
    assert.equal(blank.constructionChecks.find(check => check.id === 'brace-profile').pass, false);
  });

test('the exported desk underframe has a central rib and two successive pairs of supports',
  { skip: !process.env.BAZIS_B3D_EXPORTER && !existsSync(executable) }, async () => {
    const uprightRotation = [Math.SQRT1_2, 0, 0, Math.SQRT1_2];
    function stock(id, role, x, y, z, width, height, depth) {
      const outline = [[0, 0], [width, 0], [width, depth], [0, depth]];
      return { id, name: id, role, x, y: y + height, z, rotation: uprightRotation, materialId: 'board-oak',
        geometry: { kind: 'extrusion', height, contours: [outline.map((start, i) =>
          ({ type: 'line', start, end: outline[(i + 1) % outline.length] }))] } };
    }
    const fixture = { version: 1, assemblies: [
      { id: 'top', count: [1, 1], select: { size: [[1799, 1801], [11, 13], [699, 701]] } },
      { id: 'rib', count: [1, 1], select: { size: [[1479, 1481], [104, 106], [35, 37]] } },
    ] };
    const compoundConstruction = [{
      id: 'underframe', type: 'desk-underframe', worktop: 'top', rib: 'rib',
      ribCenterToleranceFraction: .08, minimumContactAreaMm2: 4,
    }];
    async function verify({ center = 350, withCore = false, fused = false, missingUpper = false } = {}) {
      const pads = [-17, 5];
      const solids = [
        stock('rib', 'stiffening-rib', 20, 420, center - 18, 1480, 105, 36),
        ...pads.map((offset, i) => stock('floor-' + i, 'floor-support', 65, 0, center + offset, 42, 420, 12)),
        ...pads.slice(0, missingUpper ? 1 : 2).map((offset, i) =>
          stock('upper-' + i, 'upper-support', 65, 525, center + offset, 42, withCore ? 80 : 95, 12)),
      ];
      if (withCore) solids.push(stock('core', 'worktop-core', 40, 605, 20, 1700, 15, 660));
      if (fused) solids.push(stock('bypass', 'support', 160, 0, 110, 42, 620, 12));
      const scene = compileScene(webSpecSchema.parse({ version: 1, name: 'Пример подстолья', solids,
        panels: [{ id: 'top', name: 'top', role: 'countertop', plane: 'xz', materialId: 'board-oak',
          x: 0, y: 620, z: 0, uSize: 1800, vSize: 700, thickness: 12 }] }));
      return verifyCompoundReference({ scene, fixture, compoundConstruction, sources: new Map(),
        native: await b3dExport(executable)(scene), glb: makeGlb(scene) });
    }
    for (const withCore of [false, true]) {
      const result = await verify({ withCore });
      assert.equal(result.pass, true, JSON.stringify(result.constructionChecks));
      const [proof] = result.constructionChecks;
      assert(proof.lowerMembers.every(member => member.ribAreaMm2 > 4 && member.ground.areaMm2 > 4));
      assert(proof.upperMembers.every(member => member.ribAreaMm2 > 4 &&
        member.above[0].id === (withCore ? 'core/solid' : 'top/panel')));
    }
    for (const [options, problem] of [
      [{ center: 38 }, 'longitudinal-rib-at-mid-depth'],
      [{ fused: true }, 'ground-or-rib-direct-to-worktop'],
      [{ missingUpper: true }, 'two-upper-members'],
    ]) {
      const result = await verify(options);
      assert.equal(result.physical.pass, true);
      assert.equal(result.pass, false);
      assert(result.constructionChecks[0].problems.includes(problem), JSON.stringify(result.constructionChecks));
    }
  });

test('binds both published formats and the approved card to the first model and a local edit',
  { skip: !process.env.BAZIS_B3D_EXPORTER && !existsSync(executable) }, async () => {
    const work = resolve(await mkdtemp(join(tmpdir(), 'pero-release-audit-')));
    const sources = join(work, 'sources'), output = join(work, 'result');
    try {
      await mkdir(sources); await mkdir(output);
      const key = 'cabinet', revision = number => join(output, key, 'revision-' + number);
      const buffers = await Promise.all(['#ffffff', '#ccbb99'].map(background =>
        sharp({ create: { width: 800, height: 600, channels: 3, background } }).png().toBuffer()));
      const files = buffers.map((bytes, i) => ({ name: `Вид ${i}.png`, path: `source-${i}.png`, sha256: sha(bytes) }));
      await Promise.all(files.map((file, i) => writeFile(join(sources, file.path), buffers[i])));
      const attachments = files.map(({ name, sha256 }, i) => ({ id: identity(10 + i), name, sha256 }));
      const approved = { id: identity(14), version: 1, sourceAttachmentIds: attachments.map(item => item.id),
        groups: [{ id: 'product', dimensions: [{ id: 'width', valueMm: 600 }] }] };
      const review = { id: approved.id, version: approved.version, groupsSha256: sha(JSON.stringify(approved.groups)) };
      const approvedBytes = JSON.stringify(approved);
      const scene = compileScene(webSpecSchema.parse({ version: 1, name: 'Шкаф', modules: [
        { id: 'case', name: 'Шкаф', width: 600, height: 400, depth: 300, shelves: 1 },
      ] }));
      const changed = structuredClone(scene), shelf = changed.panels.find(part => part.role === 'shelf');
      const nextMaterial = shelf.materialId === 'board-oak' ? 'board-white' : 'board-oak';
      if (!changed.materials.some(stock => stock.id === nextMaterial)) changed.materials.push(material(nextMaterial));
      shelf.materialId = nextMaterial;
      async function download(number, state, signed) {
        const native = await b3dExport(executable)(state), glb = makeGlb(state), document = JSON.stringify(state);
        const dir = revision(number);
        await mkdir(dir, { recursive: true });
        await Promise.all([writeFile(join(dir, 'model.b3d'), native), writeFile(join(dir, 'preview.glb'), glb),
          writeFile(join(dir, 'scene.json'), document), ...(signed ? [writeFile(join(dir, 'approved-dimensions.json'), approvedBytes)] : [])]);
        const present = { revisionId: identity(20 + number), number, b3dSha256: sha(native), glbSha256: sha(glb), sceneSha256: sha(document) };
        const capture = { ...present, parts: state.panels.length + (state.solids?.length ?? 0), khronosErrors: 0,
          ...(signed && { approvedSha256: sha(approvedBytes) }) };
        return { capture, present, glb };
      }
      const base = await download(1, scene, true), edit = await download(2, changed, false);
      const expected = { size: [600, 400, 300], rules: [{ label: 'Полка', roles: ['shelf'], count: 1 }] };
      const allowed = [{ roles: ['shelf'], fields: ['materialId'] }];
      const fixtures = JSON.stringify({ version: 1, cases: [{ key, files, expected, edits: [{ expected, allowed, local: true }] }] });
      await writeFile(join(sources, 'manifest.json'), fixtures);
      const original = identity(31);
      const actual = { status: 'passed', projectId: identity(91), key, requestsToVerified: 2,
        sourceTurnId: original, sourceHashes: attachments.map(item => item.sha256), sourceAttachments: attachments, turns: [
          { turnId: original, action: 'message', status: 'clarify', pendingCard: review, submissions: 1, sourceAttachments: attachments, ms: 200 },
          { turnId: identity(32), action: 'button', button: 'Да, построить', status: 'ready', confirmation: { ...review, sourceAttachmentIds: approved.sourceAttachmentIds },
            sourceAttachments: attachments, submissions: 1, ms: 500, number: 1, revisionId: base.capture.revisionId,
            sha256: base.capture.b3dSha256, capture: base.capture, preservedRevisions: [] },
          { turnId: identity(33), action: 'message', status: 'ready', sourceAttachments: attachments, submissions: 1, ms: 300,
            number: 2, revisionId: edit.capture.revisionId, sha256: edit.capture.b3dSha256, capture: edit.capture, preservedRevisions: [base.present] },
        ] };
      const browser = { status: 'passed', releaseDigest: 'sha256:' + sha('pinned image'),
        references: { manifestSha256: sha(fixtures), cases: [actual] } };
      const proof = await verifyReferenceRelease(sources, output, browser);
      assert.equal(proof.pass, true, JSON.stringify(proof.errors.concat(proof.results.flatMap(row => row.errors))));
      assert.deepEqual(proof.results[0].captures[1].scope, { altered: 1, preserved: base.capture.parts - 1 });

      const compoundProof = 'compound.json', prompt = 'Построй изделие по фотографии.';
      const compound = JSON.stringify({ version: 1,
        assemblies: [{ id: 'body', count: [1, 20], select: { center: [null, [20, 380], null] },
          size: [[599, 601], [399, 401], [299, 301]] }],
        views: [{ sourceSha256: files[0].sha256, imageSize: { width: 800, height: 600 },
          camera: [[1, 0, 0, 100], [0, -1, 0, 500], [0, 0, 0, 1]], fitLongSide: 400, checkLongSide: 800,
          fitLandmarkIds: ['frame'], regions: [{ id: 'body-profile', assemblies: ['body'],
            contours: [[[100, 100], [700, 100], [700, 500], [100, 500]]],
            heldOut: [{ id: 'side-edge', imagePx: [100, 300] }] }] }],
      });
      const named = JSON.parse(fixtures);
      Object.assign(named.cases[0], {
        compoundProof, compoundProofSha256: sha(compound), projectName: 'Именованная проверка',
        prompt, sourceTextSha256: sha(prompt),
      });
      const namedFixtures = JSON.stringify(named), namedBrowser = structuredClone(browser);
      namedBrowser.references.manifestSha256 = sha(namedFixtures);
      const namedRecord = namedBrowser.references.cases[0];
      namedRecord.projectName = named.cases[0].projectName;
      namedRecord.turns[0].sourceTextSha256 = sha(prompt);
      await writeFile(join(sources, compoundProof), compound);
      await writeFile(join(sources, 'manifest.json'), namedFixtures);
      const compoundResult = await verifyReferenceRelease(sources, output, namedBrowser);
      assert.equal(compoundResult.pass, true, JSON.stringify(compoundResult.results[0].errors));
      const measured = compoundResult.results[0].captures[0].compound;
      const bottomId = scene.panels.find(panel => panel.role === 'bottom').id;
      const topId = scene.panels.find(panel => panel.role === 'top').id;
      assert.equal(compoundResult.schema, 2);
      assert.equal(measured.policy, 'construction');
      assert.equal(measured.outlines, undefined);
      for (const id of [bottomId, topId]) assert(!measured.physical.assemblies[0].partIds.includes(id));

      const extended = structuredClone(scene);
      extended.panels.find(panel => panel.id === bottomId).max[0] = 700;
      extended.bounds.max[0] = 700;
      const projected = { scene: extended, native: await b3dExport(executable)(extended), glb: makeGlb(extended),
        sources: new Map([[files[0].sha256, buffers[0]]]), fixture: JSON.parse(compound), outlineDiagnostics: true };
      const stray = await verifyCompoundReference(projected);
      assert.equal(stray.physical.pass, true);
      assert.equal(stray.pass, true);
      assert.equal(stray.outlines.diagnosticOnly, true);
      assert(stray.outlines.regions[0].partIds.includes(bottomId));
      assert(stray.outlines.regions[0].partIds.includes(topId));
      assert(stray.outlines.regions[0].boundaryFraction > .01);

      projected.fixture.assemblies.push({ id: 'projecting-shelf', count: [1, 1],
        select: { center: [null, [0, 12], null] } });
      const separate = await verifyCompoundReference(projected);
      assert.equal(separate.pass, true);
      assert.equal(separate.outlines.regions[0].pass, true);
      assert(!separate.outlines.regions[0].partIds.includes(bottomId));

      projected.compoundConstruction = [{ id: 'bottom-bearing', type: 'bearing-contact', from: 'projecting-shelf', to: 'body' }];
      const unsupported = await verifyCompoundReference(projected);
      assert.equal(unsupported.pass, false);
      assert.equal(unsupported.outlines.regions[0].pass, true);
      assert.deepEqual(unsupported.constructionChecks, [
        { id: 'bottom-bearing', type: 'bearing-contact', pass: false, linked: [] },
      ]);

      namedRecord.turns[0].sourceTextSha256 = sha('Другая реплика');
      assert.equal((await verifyReferenceRelease(sources, output, namedBrowser)).pass, false);
      namedRecord.turns[0].sourceTextSha256 = sha(prompt);
      namedRecord.projectName += ' черновик';
      assert.equal((await verifyReferenceRelease(sources, output, namedBrowser)).pass, false);
      namedRecord.projectName = named.cases[0].projectName;
      await writeFile(join(sources, compoundProof), compound + '\n');
      assert.equal((await verifyReferenceRelease(sources, output, namedBrowser)).pass, false);

      const optical = structuredClone(JSON.parse(fixtures));
      const mask = [[[100, 100], [700, 100], [700, 500], [100, 500]]];
      const joint = [[100, 150], [700, 150], [700, 500], [100, 500]];
      async function releaseWithRegions(second = mask[0], localMark = [100, 300]) {
        const independent = { kind: 'multi-region', version: 1, sourceSha256: files[0].sha256,
          scope: 'Two certified front planes', regions: files.map(({ sha256 }, i) => ({
            id: 'visible-' + i, scope: 'Region ' + i, sourceSha256: sha256, required: true, measurement: 'projection',
            frame: { kind: 'fixed', camera: [[1, 0, 0, 100], [0, -1, 0, 500], [0, 0, 0, 1]] },
            projection: { imageSize: { width: 800, height: 600 }, fitLongSide: 400, checkLongSide: 800,
              fitLandmarkIds: ['outside-frame'], heldOut: [{ id: 'seam', imagePx: i === 0 ? [100, 300] : localMark, partRole: 'back' }],
              contours: i === 0 ? mask : [second] },
          })) };
        const doc = JSON.stringify(independent), visibleProof = 'multi.json';
        optical.cases[0] = { ...optical.cases[0], visibleProof, visibleProofSha256: sha(doc),
          visibleProofRegions: describeVisibleRegions(independent) };
        await writeFile(join(sources, visibleProof), doc);
        const frozen = JSON.stringify(optical);
        await writeFile(join(sources, 'manifest.json'), frozen);
        const checked = structuredClone(browser);
        checked.references.manifestSha256 = sha(frozen);
        return verifyReferenceRelease(sources, output, checked);
      }
      const bothPlanes = await releaseWithRegions();
      assert.equal(bothPlanes.pass, true, JSON.stringify(bothPlanes.results[0].errors));
      assert.deepEqual(bothPlanes.results[0].captures[0].visible.sourceHashes, files.map(file => file.sha256));
      const wrongPlane = await releaseWithRegions(joint);
      assert.equal(wrongPlane.pass, true);
      assert.equal(wrongPlane.results[0].captures[0].visible.passWithOutline, false);
      const wrongSeam = await releaseWithRegions(mask[0], [140, 300]);
      assert.equal(wrongSeam.pass, false);
      assert(wrongSeam.results[0].errors.some(error => error.label === 'visible region visible-1'));
      await writeFile(join(sources, 'manifest.json'), fixtures);

      await writeFile(join(revision(2), 'preview.glb'), base.glb);
      const swapped = await verifyReferenceRelease(sources, output, browser);
      assert.equal(swapped.pass, false);
      assert(swapped.results[0].errors.some(error => error.label === 'revision-2 provenance'));
      assert(swapped.results[0].errors.some(error => error.label === 'revision-2 GLB'));
      await writeFile(join(revision(2), 'preview.glb'), edit.glb);

      const cardFile = join(revision(1), 'approved-dimensions.json'), originalCard = await readFile(cardFile);
      await writeFile(cardFile, JSON.stringify({ ...approved, version: 7 }));
      const wrongCard = await verifyReferenceRelease(sources, output, browser);
      assert.equal(wrongCard.pass, false);
      assert(wrongCard.results[0].errors.some(error => error.label === 'revision-1 provenance'));
      await writeFile(cardFile, originalCard);

      const macroBytes=Buffer.from('supplier close-up of the selected surface'), macro={name:'Фактура.png',path:'detail.png',sha256:sha(macroBytes)};
      const request='Замени покрытие полки по крупному плану.';
      const withDetail=JSON.stringify({version:1,cases:[{key,files,expected,refinements:[{text:request,files:[macro],allowed}]}]});
      await writeFile(join(sources,macro.path),macroBytes);
      await writeFile(join(sources,'manifest.json'),withDetail);
      const recorded=structuredClone(browser);
      recorded.references.manifestSha256=sha(withDetail);
      recorded.references.cases[0].requestsToVerified=3;
      const amendment=recorded.references.cases[0].turns[2];
      amendment.refinement={index:0,textSha256:sha(request),attachments:[{id:identity(90),name:macro.name,sha256:macro.sha256}],
        result:{revisionId:amendment.revisionId,scope:proof.results[0].captures[1].scope}};
      const scoped=await verifyReferenceRelease(sources,output,recorded);
      assert(scoped.pass,JSON.stringify(scoped.results[0].errors));
      amendment.refinement.attachments[0].id=attachments[0].id;
      assert.equal((await verifyReferenceRelease(sources,output,recorded)).pass,false);
      amendment.refinement.attachments[0].id=identity(90);
      amendment.refinement.result.scope={altered:2,preserved:base.capture.parts-2};
      assert.equal((await verifyReferenceRelease(sources,output,recorded)).pass,false);
    } finally {
      assert.equal(dirname(work), resolve(tmpdir()));
      await rm(work, { recursive: true, force: true });
    }
  });
