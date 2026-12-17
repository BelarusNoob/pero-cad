import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { unzipSync } from 'fflate';
import { verifyPhotoProjection } from '../../packages/web-model/src/verify-photo-projection.ts';
import { verifyB3dParts } from '../../packages/web-model/src/verify-b3d.ts';
import { verifyGlbParts } from '../../packages/web-model/src/verify-glb.ts';
import { parseCompoundFixture } from './compound-fixture.mjs';
import { localProjectionChecks } from './reference-projection.mjs';
import { verifyCompoundReference } from './verify-compound-reference.mjs';
import { verifyReferenceEvidence, verifyScopedEdit } from './reference-evidence.mjs';
import { verifyVisibleFeatureProof } from './visible-feature-proof.mjs';
import { verifyVisibleRegionDeclaration } from './visible-feature-fixture.mjs';
import { verifyOpenShelfFace } from './verify-open-shelf-face.mjs';
import { verifyCabinetStereo } from './verify-cabinet-stereo.mjs';
import { verifyElevationFinish } from './verify-elevation-finish.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const hex = /^[a-f0-9]{64}$/u;
const imageTag = /^sha256:[a-f0-9]{64}$/u;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;
const caseKey = /^[A-Za-z0-9_-]+$/u;
const readJson = bytes => JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/u, ''));
const useConstructionGate = proof => ({ ...proof, passWithOutline: proof.pass, pass: proof.construction.pass });

async function check(errors, label, read) {
  try { return await read(); }
  catch (error) {
    errors.push({ label, message: (error instanceof Error ? error.message : String(error)).split(/\r?\n/u, 1)[0].slice(0, 320) });
  }
}

async function signedFile(sources, name, digest) {
  assert(typeof name === 'string' && name !== '.' && name !== '..' && !/[\\/]/u.test(name) && basename(name) === name,
    'A fixture must reference a file in its own directory.');
  assert.match(digest ?? '', hex, 'Missing SHA-256 for a frozen reference file.');
  const bytes = await readFile(join(sources, name));
  assert.equal(sha(bytes), digest, 'A frozen reference file changed.');
  return bytes;
}

function verifyBrowserRecord(fixture, run) {
  assert.equal(run?.status, 'passed', 'No passing browser record for this case.');
  assert.match(run.projectId ?? '', uuid);
  if(fixture.projectName!==undefined)assert.equal(run.projectName,fixture.projectName,'The browser project name differs from the fixture.');
  const turns = run.turns, count = run.requestsToVerified;
  assert(Number.isSafeInteger(count) && count >= 1 && count <= 3 && Array.isArray(turns) &&
    turns.length === count + (fixture.edits?.length ?? 0), 'Missing or extra user turns.');
  assert.equal(run.sourceTurnId, turns[0].turnId, 'The originals are not attached to the first turn.');
  if(fixture.sourceTextSha256!==undefined) {
    assert.equal(fixture.sourceTextSha256,sha(Buffer.from(fixture.prompt.trim().replace(/\r\n/gu,'\n'))),'The original message text changed.');
    assert.equal(turns[0].action,'message','The exact message must be submitted through the ordinary chat.');
    assert.equal(turns[0].sourceTextSha256,fixture.sourceTextSha256,'The browser did not store the signed original text.');
  }
  assert.deepEqual(run.sourceHashes, fixture.files.map(file => file.sha256), 'The case claims a different ordered source set.');
  assert.deepEqual(run.sourceAttachments?.map(({ name, sha256 }) => ({ name, sha256 })),
    fixture.files.map(({ name, sha256 }) => ({ name, sha256 })), 'No owner-project readback of the source attachments.');
  const attachmentIds = run.sourceAttachments.map(attachment => attachment.id);
  assert(attachmentIds.every(id => uuid.test(id)) && new Set(attachmentIds).size === attachmentIds.length, 'Invalid source attachment identities.');
  const turnIds = new Set();
  let refinementIndex=0;
  for (const [index, turn] of turns.entries()) {
    assert.match(turn.turnId ?? '', uuid);
    assert(!turnIds.has(turn.turnId), 'A turn was counted twice.');
    turnIds.add(turn.turnId);
    assert.equal(turn.submissions, 1, 'A recorded turn does not describe exactly one user submission.');
    assert.deepEqual(turn.sourceAttachments, run.sourceAttachments, 'The source set or order changed between turns.');
    if(turn.refinement){
      const supplied=turn.refinement, expected=fixture.refinements?.[refinementIndex++];
      assert(expected && index>0 && index<count && supplied.index===refinementIndex-1 && turn.action==='message','Unexpected supplemental source turn.');
      assert.equal(supplied.textSha256,sha(Buffer.from(expected.text.trim().replace(/\r\n/gu,'\n'))));
      assert.deepEqual(supplied.attachments.map(({name,sha256})=>({name,sha256})),expected.files.map(({name,sha256})=>({name,sha256})));
      for(const file of supplied.attachments){
        assert.match(file.id,uuid);
        assert(!attachmentIds.includes(file.id),'A supplemental reference replaced an earlier file.'); attachmentIds.push(file.id);
      }
    }
    assert(Number.isSafeInteger(turn.ms) && turn.ms >= 0, 'Missing turn timing.');
    if (turn.confirmation || turn.button === 'Да, построить') {
      const previous = turns[index - 1]?.pendingCard;
      assert.ok(previous && turn.confirmation && turn.revisionId && turn.action === 'button' && turn.button === 'Да, построить',
        'Missing approved-card chronology.');
      const { sourceAttachmentIds, ...card } = turn.confirmation;
      assert.deepEqual(card, previous, 'The uploaded model belongs to a different dimension card.');
      assert.deepEqual(sourceAttachmentIds, attachmentIds, 'The confirmed card refers to a different ordered source set.');
    }
  }
  assert.equal(refinementIndex,fixture.refinements?.length??0,'No verified readback for an additional reference.');
  assert.equal(turns[count - 1]?.status, 'ready', 'The verified build must publish a revision.');
}

async function inspectCapture(output, key, turn, errors) {
  assert.match(turn.revisionId ?? '', uuid, 'Missing revision identity.');
  assert(Number.isSafeInteger(turn.number) && turn.number > 0 && turn.status === 'ready', 'Invalid published revision number or state.');
  const dir = join(output, key, 'revision-' + turn.number);
  const [sceneBytes, native, glb, acceptedBytes] = await Promise.all([
    readFile(join(dir, 'scene.json')), readFile(join(dir, 'model.b3d')), readFile(join(dir, 'preview.glb')),
    readFile(join(dir, 'approved-dimensions.json')).catch(error => { if (error.code !== 'ENOENT') throw error; }),
  ]);
  const scene = readJson(sceneBytes), accepted = acceptedBytes && readJson(acceptedBytes);
  const capture = { revisionId: turn.revisionId, number: turn.number, b3dSha256: sha(native), glbSha256: sha(glb),
    sceneSha256: sha(sceneBytes), parts: scene.panels.length + (scene.solids?.length ?? 0),
    ...(acceptedBytes && { approvedSha256: sha(acceptedBytes) }) };
  await check(errors, 'revision-' + turn.number + ' provenance', () => {
    assert.equal(capture.b3dSha256, turn.sha256, 'The downloaded B3D does not belong to this turn.');
    assert.ok(capture.parts > 0, 'The captured scene has no parts.');
    assert.deepEqual(turn.capture, { ...capture, khronosErrors: 0 }, 'Revision download data differ from the browser capture or Khronos validation is missing.');
    if (turn.confirmation) {
      assert.ok(accepted && Array.isArray(accepted.groups) && accepted.groups.length, 'Missing downloaded approved dimensions.');
      const saved = { id: accepted.id, version: accepted.version, groupsSha256: sha(Buffer.from(JSON.stringify(accepted.groups))),
        sourceAttachmentIds: accepted.sourceAttachmentIds };
      assert.deepEqual(saved, turn.confirmation, 'The offline dimension card does not match what was approved.');
    }
    capture.khronosErrors = 0;
  });
  await check(errors, 'revision-' + turn.number + ' native B3D', () => { verifyB3dParts(native, scene); capture.nativeVerified = true; });
  await check(errors, 'revision-' + turn.number + ' GLB', () => { verifyGlbParts(glb, scene); capture.glbVerified = true; });
  return { scene, glb, native, accepted, capture };
}

async function inspectCase(fixture, run, sources, output) {
  const errors = [], captures = [];
  if (fixture.compoundConstruction !== undefined && !fixture.compoundProof)
    errors.push({ label: 'independent compound construction', message: 'A construction check needs signed compound assemblies.' });
  if (!fixture.visibleProof && (fixture.visibleProofRegions !== undefined ||
      fixture.expected.features?.some(feature => feature.type === 'seams' && feature.sourceDatum)))
    errors.push({ label: 'independent visible features', message: 'A declared optical proof file is missing.' });
  await check(errors, 'browser evidence', () => verifyBrowserRecord(fixture, run));
  const sourcesByHash = new Map();
  for (const file of [...fixture.files,...(fixture.refinements??[]).flatMap(step=>step.files)]) {
    const image = await check(errors, 'reference source', () => signedFile(sources, file.path, file.sha256));
    if (image) sourcesByHash.set(file.sha256, image);
  }
  const turns = Array.isArray(run?.turns) ? run.turns : [], count = run?.requestsToVerified;
  const base = Number.isInteger(count) && count >= 1 && count <= turns.length ? turns[count - 1] : undefined;
  const compoundTurn = fixture.compoundProof && (base ?? turns.findLast(turn => turn.revisionId));
  const editTurns = new Map(base ? turns.slice(count).map((turn, index) => [turn, fixture.edits?.[index]]) : []);
  const records = new Set(), numbers = new Set();
  let prior, previousCapture;
  for (const turn of turns.filter(turn => turn.revisionId)) {
    if (records.has(turn.revisionId) || numbers.has(turn.number)) {
      errors.push({ label: 'revision identity', message: 'A captured revision is duplicated.' });
      continue;
    }
    records.add(turn.revisionId); numbers.add(turn.number);
    const found = await check(errors, 'revision download', () => inspectCapture(output, fixture.key, turn, errors));
    if (!found) continue;
    const { scene, glb, native, accepted, capture } = found;
    const amended=turns.find(entry=>entry.refinement?.result?.revisionId===turn.revisionId);
    if(amended)capture.refinement=await check(errors,'scope of supplemental reference',()=>{
      assert(previousCapture,'A supplemental reference did not amend an existing model.');
      const index=amended.refinement.index, step=fixture.refinements[index];
      const scope=verifyScopedEdit(previousCapture,scene,step.allowed);
      assert.deepEqual(scope,amended.refinement.result.scope);
      return {index,turnId:amended.turnId,scope};
    });
    await check(errors, 'revision history', () => {
      assert.equal(turn.number, captures.length + 1, 'Revision numbers are incomplete or out of order.');
      assert.deepEqual(turn.preservedRevisions, captures.map(({ revisionId, number, b3dSha256, glbSha256, sceneSha256 }) =>
        ({ revisionId, number, b3dSha256, glbSha256, sceneSha256 })), 'The archived bytes were not checked after a revision.');
    });
    if (turn === compoundTurn) {
      await compareCompound({errors,capture,sources,fixture,sourcesByHash,scene,glb,native});
    }
    if (turn === base) {
      capture.measured = await check(errors, 'independent physical requirements', () => verifyReferenceEvidence(scene, fixture.expected));
      if (fixture.nativeMaterials) capture.materialPackage = await check(errors,'native material package',async()=>{
        const zip=await readFile(join(output,fixture.key,'revision-'+turn.number,'materials.zip'));
        const bundle=unzipSync(zip), manifest=readJson(Buffer.from(bundle['manifest.json']));
        assert.equal(manifest.revisionId,turn.revisionId);
        assert.equal(manifest.modelSha256,sha(native));
        assert.equal(sha(bundle['model.b3d']),sha(native));
        assert.equal(manifest.application.mode,'native-script');
        assert(bundle[manifest.application.script]?.length>0);
        assert.deepEqual(manifest.application.manualParts,[]);
        const ids=[...scene.panels,...scene.solids??[]].map(part=>part.id).sort();
        assert.deepEqual(manifest.application.partVariants.map(item=>item.partId).sort(),ids);
        for(const image of manifest.textures) assert.equal(sha(bundle[image.file]),image.sha256);
        const downloaded={revisionId:turn.revisionId,bytes:zip.length,sha256:sha(zip)};
        assert.deepEqual(run.materialPackage,downloaded);
        return {...downloaded,modelSha256:sha(native),assignedParts:ids.length,textures:manifest.textures.length};
      });
      await compareViews({errors,capture,sources,fixture,sourcesByHash,scene,glb,native,accepted});
      prior = scene;
    } else if (editTurns.has(turn)) {
      const edit = editTurns.get(turn);
      capture.edit = await check(errors, 'independent edit requirements', () => verifyReferenceEvidence(scene, edit?.expected));
      capture.scope = await check(errors, 'independent edit scope', () => verifyScopedEdit(prior, scene, edit?.allowed));
      prior = scene;
    }
    captures.push(capture);
    previousCapture=scene;
  }
  if((fixture.refinements?.length??0)!==captures.filter(capture=>capture.refinement).length)
    errors.push({label:'supplemental references',message:'A component edit did not produce independently verified geometry.'});
  if (!base?.revisionId || !captures.some(capture => capture.revisionId === base.revisionId))
    errors.push({ label: 'verified revision', message: 'No physical capture for the accepted build.' });
  if (turns.filter(turn => turn.revisionId).length !== captures.length)
    errors.push({ label: 'capture count', message: 'A published revision has no independent readback.' });
  return { key: fixture.key, pass: errors.length === 0, errors, captures };
}

async function compareCompound({errors,capture,sources,fixture,sourcesByHash,scene,glb,native}) {
  capture.compound = await check(errors, 'independent compound construction', async () => {
    const bytes = await signedFile(sources, fixture.compoundProof, fixture.compoundProofSha256);
    const independent = parseCompoundFixture(bytes, [...sourcesByHash.keys()]);
    return { ...await verifyCompoundReference({ scene, glb, native, sources: sourcesByHash, fixture: independent,
      compoundConstruction: fixture.compoundConstruction }),
      fixtureSha256: fixture.compoundProofSha256 };
  });
  if (capture.compound?.pass === false) {
    for (const issue of capture.compound.physical.issues)
      errors.push({ label: 'compound component ' + issue.id, message: issue.reason });
    for (const check of capture.compound.constructionChecks.filter(item => !item.pass))
      errors.push({ label: 'compound construction ' + check.id, message: 'The exported structure differs from the signed construction check.' });
  }
}

async function compareViews({errors,capture,sources,fixture,sourcesByHash,scene,glb,native,accepted}) {
  if (fixture.frozenProjection) capture.photo = await check(errors, 'independent projection', async () => {
    const calibration = readJson(await signedFile(sources, fixture.frozenProjection, fixture.frozenProjectionSha256));
    const source = sourcesByHash.get(calibration.imageSha256);
    assert(source, 'The projection does not refer to an original attachment.');
    const projection = verifyPhotoProjection(glb, calibration, source, scene);
    const finish = fixture.finishScan && await verifyElevationFinish({ source, glb, calibration, scan: fixture.finishScan });
    const local = localProjectionChecks(projection);
    return useConstructionGate({ ...projection, ...(finish && { finish, pass: projection.pass && finish.pass }),
      construction: { ...local, pass: local.pass && (finish?.pass ?? true) },
      sourceSha256: calibration.imageSha256, fixtureSha256: fixture.frozenProjectionSha256 });
  });
  if (fixture.visibleProof) capture.visible = await check(errors, 'independent visible features', async () => {
    const independent = readJson(await signedFile(sources, fixture.visibleProof, fixture.visibleProofSha256));
    verifyVisibleRegionDeclaration(independent, fixture.visibleProofRegions, fixture.files.map(file => file.sha256), fixture.expected.features);
    const source = sourcesByHash.get(independent.sourceSha256);
    assert(source, 'The independent geometry does not refer to an original attachment.');
    return useConstructionGate({ ...await verifyVisibleFeatureProof({ scene, glb, native, source, sources: sourcesByHash, fixture: independent,
      accepted: accepted ?? fixture.signedDimensions }),
      fixtureSha256: fixture.visibleProofSha256 });
  });
  if (fixture.shelfProof) capture.shelf = await check(errors,'independent shelf faces',async()=>{
    const frozen=readJson(await signedFile(sources,fixture.shelfProof,fixture.shelfProofSha256));
    const source=sourcesByHash.get(frozen.sourceSha256);
    assert(source,'The opening-level proof has no source image.');
    return {...verifyOpenShelfFace({scene,glb,native,source,fixture:frozen}),fixtureSha256:fixture.shelfProofSha256};
  });
  if(fixture.stereoProof) capture.stereo=await check(errors,'independent multi-view geometry',async()=>{
    const independent=readJson(await signedFile(sources,fixture.stereoProof,fixture.stereoProofSha256));
    const body=independent.kind==='two-view-cabinet-body';
    if(body)assert(fixture.legacyProjection===undefined&&fixture.legacyProjectionSha256===undefined,
      'The cabinet body proof must not reference a legacy full-assembly projection.');
    const legacy=body?undefined:await signedFile(sources,fixture.legacyProjection,independent.legacy?.projectionSha256);
    const originals=new Map(independent.views.map(view=>[view.id,sourcesByHash.get(view.source.sha256)]));
    return useConstructionGate({...await verifyCabinetStereo({scene,glb,native,fixture:independent,sources:originals,legacy}),
      fixtureSha256:fixture.stereoProofSha256});
  });
  for (const [label, proof] of [['projection', capture.photo], ['visible features', capture.visible],
    ['open shelf faces',capture.shelf],['multi-view geometry',capture.stereo]]) {
    if (proof?.pass !== false) continue;
    if (proof.kind === 'multi-region') errors.push(...proof.regions.filter(region => region.required && !region.construction.pass)
      .map(region => ({ label: 'visible region ' + region.id, message: region.reason ?? 'A measured construction feature differs from the signed reference.' })));
    else errors.push({ label, message: 'A measured construction feature differs from the signed reference.' });
  }
}

// Для новых проектов берём те же независимые измерения, что и в архиве приёмки.
// Этот результат относится только к сравнению видов и узлов, не ко всей приёмке.
export async function compareProductReference(sources,fixture,{scene,glb,native}){
  const errors=[],capture={},sourcesByHash=new Map();
  for(const file of [...fixture.files,...(fixture.refinements??[]).flatMap(step=>step.files)]) {
    const bytes=await check(errors,'reference source',()=>signedFile(sources,file.path,file.sha256));
    if(bytes)sourcesByHash.set(file.sha256,bytes);
  }
  if(fixture.dualVisibleProof && !fixture.stereoProof){
    fixture={...fixture,stereoProof:fixture.dualVisibleProof,stereoProofSha256:fixture.dualVisibleProofSha256};
    if(!fixture.legacyProjection){
      try{
        const stereo=readJson(await signedFile(sources,fixture.stereoProof,fixture.stereoProofSha256));
        if(stereo.legacy?.projectionSha256)fixture.legacyProjection=stereo.legacy.projectionSha256+'.json';
      }catch{ /* Сверка ниже фиксирует ошибку подписанного файла. */ }
    }
  }
  const data={errors,capture,sources,fixture,sourcesByHash,scene,glb,native};
  if(fixture.compoundProof)await compareCompound(data);
  await compareViews(data);
  const reports=Object.values(capture);
  return {pass:errors.length===0&&reports.length>0&&reports.every(r=>r?.pass===true),errors,capture};
}

export async function verifyReferenceRelease(sources, output, browserInput) {
  const manifestBytes = await readFile(join(sources, 'manifest.json')), manifest = readJson(manifestBytes);
  assert.equal(manifest.version, 1, 'Unsupported reference manifest.');
  assert.ok(Array.isArray(manifest.cases) && manifest.cases.length && manifest.cases.every(fixture =>
    caseKey.test(fixture.key) && Array.isArray(fixture.files)) && new Set(manifest.cases.map(fixture => fixture.key)).size === manifest.cases.length,
  'Invalid or duplicate reference cases.');
  const browser = browserInput ?? readJson(await readFile(join(output, 'acceptance.json')));
  const actualCases = Array.isArray(browser.references?.cases) ? browser.references.cases : [];
  const manifestSha256 = sha(manifestBytes), errors = [];
  await check(errors, 'release provenance', () => {
    assert.equal(browser.status, 'passed', 'The browser run was not fully accepted.');
    assert.match(browser.releaseDigest ?? '', imageTag, 'Missing signed web image digest.');
    assert.equal(browser.references?.manifestSha256, manifestSha256, 'The browser used a different fixture manifest.');
    assert.deepEqual(actualCases.map(run => run?.key), manifest.cases.map(fixture => fixture.key),
      'The browser report omits, duplicates, or reorders reference cases.');
  });
  const results = [];
  for (const fixture of manifest.cases) {
    results.push(await inspectCase(fixture, actualCases.find(run => run?.key === fixture.key), sources, output));
  }
  return { schema: 2, policy: 'construction', digest: browser.releaseDigest, manifestSha256,
    pass: errors.length === 0 && results.every(result => result.pass), errors, results };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [sources, output] = process.argv.slice(2);
  if (!sources || !output) throw Error('Usage: node --import tsx scripts/acceptance/verify-reference-release.mjs <fixturesDir> <acceptanceDir>');
  const report = await verifyReferenceRelease(resolve(sources), resolve(output));
  await writeFile(join(output, 'geometry.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ passed: report.results.filter(result => result.pass).length, cases: report.results.length,
    failed: report.results.filter(result => !result.pass).map(result => ({ key: result.key, errors: result.errors })), errors: report.errors }));
  if (!report.pass) process.exitCode = 1;
}
