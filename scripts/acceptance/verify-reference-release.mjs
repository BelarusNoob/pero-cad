import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {basename,join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {verifyPhotoProjection} from '../../packages/web-model/src/verify-photo-projection.ts';
import {verifyB3dParts} from '../../packages/web-model/src/verify-b3d.ts';
import {verifyGlbParts} from '../../packages/web-model/src/verify-glb.ts';
import {verifyVisibleFeatureProof} from './visible-feature-proof.mjs';

const [sources,output]=process.argv.slice(2).map(p=>resolve(p)), load=async p=>JSON.parse(await readFile(p,'utf8'));
const manifest=await load(join(sources,'manifest.json')), browser=await load(join(output,'acceptance.json'));
const digest=b=>createHash('sha256').update(b).digest('hex');
const results=[];
for(const fixture of manifest.cases){
  assert.match(fixture.key,/^[a-zA-Z0-9_-]+$/);
  const run=browser.references.cases.find(c=>c.key===fixture.key);assert.equal(run?.status,'passed');
  const captures=[];
  for(const turn of run.turns.filter(t=>t.revisionId)){
    if(!Number.isInteger(turn.number)||turn.number<1)throw Error('Invalid revision number.');
    const dir=join(output,fixture.key,'revision-'+turn.number);
    const [scene,native,glb]=await Promise.all([load(join(dir,'scene.json')),readFile(join(dir,'model.b3d')),readFile(join(dir,'preview.glb'))]);
    assert.equal(digest(native),turn.sha256,'The downloaded B3D does not belong to this turn.');
    verifyB3dParts(native,scene);verifyGlbParts(glb,scene);
    const capture={revisionId:turn.revisionId,b3dSha256:turn.sha256,glbSha256:digest(glb),parts:scene.panels.length+(scene.solids?.length??0)};
    if(turn===run.turns[run.requestsToVerified-1]&&fixture.frozenProjection){
      assert.equal(basename(fixture.frozenProjection),fixture.frozenProjection);
      const calibration=await load(join(sources,fixture.frozenProjection));
      const source=fixture.files.find(item=>item.sha256===calibration.imageSha256);
      assert.ok(source && basename(source.path)===source.path);
      capture.photo=verifyPhotoProjection(glb,calibration,await readFile(join(sources,source.path)),scene);
    }
    if(turn===run.turns[run.requestsToVerified-1]&&fixture.visibleProof){
      assert.equal(basename(fixture.visibleProof),fixture.visibleProof);
      const frozen=await readFile(join(sources,fixture.visibleProof));
      assert.equal(digest(frozen),fixture.visibleProofSha256);
      const independent=JSON.parse(frozen);
      const input=fixture.files.find(f=>f.sha256===independent.sourceSha256);
      assert.ok(input,'The independent check references an attachment outside its case.');
      const accepted=await load(join(dir,'approved-dimensions.json')).catch(e=>{if(e.code!=='ENOENT')throw e;});
      capture.visible=await verifyVisibleFeatureProof({scene,glb,native,source:await readFile(join(sources,input.path)),
        fixture:independent,accepted:accepted??fixture.signedDimensions});
    }
    captures.push(capture);
  }
  results.push({key:fixture.key,captures,pass:captures.length>0&&captures.every(c=>c.photo?.pass!==false&&c.visible?.pass!==false)});
}
const report={digest:browser.releaseDigest,manifestSha256:browser.references.manifestSha256,results};
await writeFile(join(output,'geometry.json'),JSON.stringify(report,null,2));
assert.ok(results.every(r=>r.pass),'Reference geometry differs from a frozen camera or source.');
