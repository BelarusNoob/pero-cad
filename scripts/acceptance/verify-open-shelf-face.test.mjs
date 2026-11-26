import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { register } from 'tsx/esm/api';

register();
const { verifyOpenShelfFace } = await import('./verify-open-shelf-face.mjs');
const { compileScene } = await import('../../packages/web-model/src/scene.ts');
const { makeGlb } = await import('../../packages/web-model/src/glb.ts');
const { webSpecSchema } = await import('../../packages/web-model/src/spec.ts');
const { b3dExport } = await import('../../apps/api/src/web/export.ts');
const executable = process.env.BAZIS_B3D_EXPORTER ?? fileURLToPath(new URL(
  '../../crates/b3d-export/target/release/pero-b3d-export'+(process.platform==='win32'?'.exe':''),import.meta.url));

const source=Buffer.from('signed independent camera witness');
const fixture={
  version:1,sourceSha256:createHash('sha256').update(source).digest('hex'),imageSize:[1400,1200],
  frontQuad:[[140,120],[1260,120],[1260,1080],[140,1080]],
  frozenBy:'Board edges measured before choosing the candidate.',
  evidence:'The physical upper and lower faces are both visible.',
  maxBoundaryFraction:.01,
  shelves:[{band:[.4572,.4972],witnessSpan:[.08,.91]}],
  rows:[
    {witnessSpan:[.09,.41],dividers:[[.2257,.2407],[.4465,.4615],[.7225,.7375]]},
    {witnessSpan:[.56,.88],dividers:[[.3453,.3603]]},
  ],
  casing:{leftInside:.04,rightInside:.96,topInside:.05,bottomInside:.94},
  continuousShelf:true,back:'opaque',
};

test('a different photo or loosened witness is rejected before geometry', () => {
  assert.throws(()=>verifyOpenShelfFace({fixture,source:Buffer.from('another photo')}),/image hash/u);
  assert.throws(()=>verifyOpenShelfFace({fixture:{...fixture,maxBoundaryFraction:.02},source}));
});

test('real B3D and GLB must contain the same continuous shelf and measured uprights',
  {skip:!process.env.BAZIS_B3D_EXPORTER&&!existsSync(executable)}, async () => {
    const files=async (firstShelf,dividers) => {
      const spec=webSpecSchema.parse({version:1,name:'Shelving',modules:[{
        id:'original',name:'Case',width:1000,height:900,depth:350,doors:0,drawers:0,shelves:0,plinth:0,
        shelfGrid:{sideFraction:.04,endFraction:.05,bottomFraction:.06,verticalFraction:.015,shelfFraction:.04,
          baseFraction:0,tone:'light-wood',back:true,rows:[{bottom:firstShelf,dividers},{bottom:1,dividers:[.34]}]},
      }]});
      const scene=compileScene(spec);
      return {scene,glb:makeGlb(scene),native:await b3dExport(executable)(scene)};
    };
    const original=await files(.48,[.21,.45,.75]);
    const baseline=verifyOpenShelfFace({...original,fixture,source});
    assert(baseline.pass);
    assert.deepEqual(baseline.perRow,[4,2]);
    assert.deepEqual(baseline.continuity,[true]);
    assert(baseline.visibleUprights.every(Boolean));
    const replaced=await files(.52,[.21,.45,.75]);
    const altered=verifyOpenShelfFace({...replaced,fixture,source});
    assert(!altered.pass&&altered.maxBoundaryFraction>.01);
    assert.throws(()=>verifyOpenShelfFace({...original,native:replaced.native,fixture,source}));
    assert.throws(()=>verifyOpenShelfFace({...original,glb:replaced.glb,fixture,source}));
  });
