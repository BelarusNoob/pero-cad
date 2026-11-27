import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { b3dExport } from '../../apps/api/src/web/export.ts';
import { makeGlb } from '../../packages/web-model/src/glb.ts';
import { compileScene } from '../../packages/web-model/src/scene.ts';
import { buildStorageComposition } from '../../packages/web-model/src/storage-composition.ts';
import { stereoCabinetBodyFixture, verifyCabinetStereoBody } from './verify-cabinet-stereo.mjs';
import { verifyReferenceRelease } from './verify-reference-release.mjs';

const exportPath=process.env.BAZIS_B3D_EXPORTER??fileURLToPath(new URL(
  '../../crates/b3d-export/target/release/pero-b3d-export'+(process.platform==='win32'?'.exe':''),import.meta.url));
const requiresExporter={skip:!process.env.BAZIS_B3D_EXPORTER&&!existsSync(exportPath)};
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const id=index=>'00000000-0000-4000-8000-'+index.toString(16).padStart(12,'0');
const sources=new Map(['front','oblique'].map(key=>[key,Buffer.from('Fixed synthetic observation '+key)]));
const body=[420,542,430], floor=39;

// The witness is constructed from a signed orthographic cuboid and three equal 170-mm openings.
// It is independent of the encoded test meshes.
function witness() {
  const landmarks=[['a',[0,542,0]],['b',[420,542,0]],['c',[420,0,0]],['d',[0,0,0]]];
  return {version:1,kind:'two-view-cabinet-body',name:'Test cabinet',parentFixtureSha256:sha('signed predecessor'),
    bodyMm:body,datumLiftMm:floor,drawerCount:3,views:[...sources].map(([key,bytes],i)=>{
      const sx=i?.2:0,sy=i?.1:0, px=([x,y,z])=>[90+x+sx*z,660-y-floor+sy*z];
      const a=px([0,542,0]),b=px([420,542,0]),c=px([420,0,0]),d=px([0,0,0]);
      const outer=i?[a,b,px([420,542,430]),px([420,0,430]),px([0,0,430]),d]:[a,b,c,d];
      const projection={imageSize:{width:720,height:700},fitLongSide:720,checkLongSide:640,
        camera:[[1,0,sx,90],[0,-1,sy,660],[0,0,0,1]],fitLandmarkIds:landmarks.map(([id])=>id),contours:[outer],
        heldOut:[['top',[180,542,0]],['left',[0,200,0]],['bottom',[180,0,i?430:0]]].map(([id,point])=>({id,imagePx:px(point)}))};
      return {id:key,source:{path:key+'.png',sha256:sha(bytes)},projection,
        calibration:{mode:'SQPnP-fixed-EXIF',lensEquivalentMm:35,focalPx:600,rmsPx:0,
          landmarks:landmarks.map(([id,bodyMm])=>({id,imagePx:px(bodyMm),bodyMm}))},
        ...(!i&&{facade:{bodyQuadPx:[a,b,c,d],seamSampleX:170,seamsPx:[97,267,437,603],boxFaceIntervalPx:[110,490]}})};
    })};
}

function cabinet({height=body[1],drawerCount=3,unequal,notch=true,offset=floor}={}) {
  const [width,,depth]=body;
  return compileScene(buildStorageComposition({name:'Проверка корпуса',finishes:{boardMaterial:'board-white',frontMaterial:'board-white'},
    blocks:[{id:'case',name:'Тумба',x:0,y:offset,z:0,width,height,depth,drawerFrontFit:'inset',
      bays:[{id:'bay',name:'Колонна',width,zones:[{id:'zone',name:'Ящики',height,front:{kind:'drawers',count:drawerCount,
        ...(unequal&&{drawerHeights:unequal}),...(notch&&{pull:{kind:'recessed',profile:'edge-notch',length:80,width:18}})}}]}]}]}).spec);
}

const encode=async scene=>({scene,glb:makeGlb(scene),native:await b3dExport(exportPath)(scene)});

test('a body proof rejects altered photos, tags from the full assembly, and missing facade measurements',()=>{
  const fixture=witness();
  stereoCabinetBodyFixture.parse(fixture);
  const exchanged=new Map(fixture.views.map((view,i)=>[view.id,[...sources.values()][1-i]]));
  assert.throws(()=>verifyCabinetStereoBody({fixture,sources:exchanged}),/photograph does not match the frozen view/u);
  const imported=structuredClone(fixture);
  imported.views[0].projection.heldOut[0].partRole='hardware_proxy';
  assert.equal(stereoCabinetBodyFixture.safeParse(imported).success,false);
  delete fixture.views[0].facade;
  assert.equal(stereoCabinetBodyFixture.safeParse(fixture).success,false);
});

test('checks actual shell and front geometry, independent slides and the signed lower datum',requiresExporter,async()=>{
  const fixture=witness();
  const control=await encode(cabinet());
  const read=artifact=>verifyCabinetStereoBody({...artifact,fixture,sources});
  const positive=read(control);
  assert.equal(positive.pass,true,JSON.stringify(positive));
  assert.deepEqual(positive.report.dimensions,body);
  assert.equal(positive.report.datum,floor);
  assert.deepEqual(positive.report.notchDropsMm,[18,18,18]);
  assert.equal(positive.report.slides.length,3);
  assert.ok(positive.report.slides.every(slide=>slide.independent));

  const wrongSize=read(await encode(cabinet({height:560})));
  assert.equal(wrongSize.report.validSize,false);
  assert.equal(wrongSize.pass,false);
  const wrongDatum=read(await encode(cabinet({offset:floor-3})));
  assert.equal(wrongDatum.report.datum,36);
  assert.equal(wrongDatum.pass,false);
  const wrongCount=read(await encode(cabinet({drawerCount:2})));
  assert.equal(wrongCount.report.drawerCount,2);
  assert.equal(wrongCount.pass,false);
  const wrongFronts=read(await encode(cabinet({unequal:[162,197,183]})));
  assert.equal(wrongFronts.report.physical,true);
  assert.equal(wrongFronts.views[0].face.pass,false);
  assert.equal(wrongFronts.pass,false);
  const plain=await encode(cabinet({notch:false}));
  assert.equal(read(plain).report.reliefs,false);
  const substitutedMesh=read({...control,glb:plain.glb});
  assert.equal(substitutedMesh.report.reliefs,false);
  assert.equal(substitutedMesh.pass,false);
  assert.throws(()=>read({...control,native:plain.native}),/Проверка B3D/u);
  const backward=structuredClone(control.scene);
  backward.motions[0].tracks[0].offset[2]*=-1;
  assert.equal(read({...control,scene:backward}).report.kinematics,false);
});

test('the manifest verifier consumes the signed body proof without any legacy full-assembly input',requiresExporter,async()=>{
  const folder=await mkdtemp(join(tmpdir(),'pero-cabinet-body-test-'));
  try {
    const {scene,glb,native}=await encode(cabinet());
    const fixture=witness(), doc=JSON.stringify(fixture), sceneBytes=JSON.stringify(scene), key='body', proof='body.json';
    const output=join(folder,'capture'), revision=join(output,key,'revision-1');
    await mkdir(revision,{recursive:true});
    await Promise.all([writeFile(join(revision,'scene.json'),sceneBytes),writeFile(join(revision,'preview.glb'),glb),
      writeFile(join(revision,'model.b3d'),native),writeFile(join(folder,proof),doc),
      ...fixture.views.map(view=>writeFile(join(folder,view.source.path),sources.get(view.id)))]);
    const files=fixture.views.map(({source})=>({...source,name:source.path}));
    const attachments=files.map(({name,sha256},i)=>({name,sha256,id:id(10+i)}));
    const checked={revisionId:id(50),number:1,b3dSha256:sha(native),glbSha256:sha(glb),sceneSha256:sha(sceneBytes),parts:scene.panels.length,khronosErrors:0};
    const browser={status:'passed',releaseDigest:'sha256:'+sha('container'),references:{cases:[{key,status:'passed',projectId:id(1),
      requestsToVerified:1,sourceTurnId:id(2),sourceHashes:files.map(file=>file.sha256),sourceAttachments:attachments,turns:[
        {turnId:id(2),action:'message',status:'ready',ms:300,submissions:1,revisionId:checked.revisionId,number:1,sha256:checked.b3dSha256,
          capture:checked,preservedRevisions:[],sourceAttachments:attachments},
      ]}]}};
    const manifest={version:1,cases:[{key,files,stereoProof:proof,stereoProofSha256:sha(doc),
      expected:{rules:[{label:'Three inset drawers',roles:['drawer-front'],count:3,moving:'drawer',independent:true}]}}]};
    const run=async()=>{
      const bytes=JSON.stringify(manifest);
      await writeFile(join(folder,'manifest.json'),bytes);
      browser.references.manifestSha256=sha(bytes);
      return verifyReferenceRelease(folder,output,browser);
    };
    const correct=await run();
    assert.equal(correct.pass,true,JSON.stringify(correct.results[0].errors));
    assert.equal(correct.results[0].captures[0].stereo.kind,'two-view-cabinet-body');
    manifest.cases[0].legacyProjection='obsolete.json';
    const mixed=await run();
    assert.equal(mixed.pass,false);
    assert.ok(mixed.results[0].errors.some(error=>error.label==='independent multi-view geometry'));
  } finally { await rm(folder,{recursive:true,force:true}); }
});
