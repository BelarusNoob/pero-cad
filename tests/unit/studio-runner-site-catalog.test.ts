import {mkdtemp,realpath,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {afterEach,expect,it} from 'vitest';
import {hasB3dExporter} from '../../packages/web-model/tests/b3d-test-helper.js';
import {importB3dWithNativeMeshes} from '../../packages/web-model/src/b3d-import.js';
import {readHardware,readHardwareInstallations} from '../../studio/library/hardware-catalog.js';
import {assessRunner} from '../../studio/agent/runner-fit.js';
import {assembleTrial} from '../../studio/agent/runner-trial.js';
import {auditBoring} from '../../studio/kernel/boring-audit.js';
import {section} from './studio-hardware-runners-fixture.js';
import {exporter} from './studio-mount-fixture.js';
import {runnerSiteCatalog,runnerSiteFixture} from './studio-runner-site-fixture.js';
import {throughDefinition,throughProfile} from './studio-through-fixture.js';

const temp:string[]=[];
afterEach(async()=>{for(const root of temp.splice(0))await rm(root,{force:true,recursive:true});});
async function load(data:Parameters<typeof runnerSiteCatalog>[1]){
  const folder=await mkdtemp(join(await realpath(tmpdir()),'runner-sites-'));
  temp.push(folder);
  return runnerSiteCatalog(folder,data);
}

it('сохраняет обе разметки приватной установки, не меняет исходный комплект и прежние шаблоны подбора',async()=>{
  const {definition,installation}=runnerSiteFixture();
  const old=await load({definition});
  const current=await load({definition,installation});
  const [template]=current.hardware.templates;
  expect(template.installation).toEqual(installation);
  expect(Object.isFrozen(template.installation!.rails!.sides[0].points)).toBe(true);
  expect(Object.isFrozen(template.installation!.clips!.sides[1].points)).toBe(true);
  expect(await readHardware(current.hardware,definition.id)).toEqual(await readHardware(old.hardware,definition.id));
  expect(current.card).toEqual(old.card);
  expect(template).toMatchObject({meshes:4,owners:4,axes:6});
  expect(JSON.stringify(current.card)).not.toMatch(/triData|contourPart|sha256|profilePart|centerMm/);
});

it.each(['rails','clips'] as const)('принимает только %s и отличает привязки направляющей от установок на пластях',async key=>{
  const {definition,installation}=runnerSiteFixture();
  const single={needs:[],[key]:installation[key]};
  const raw=Buffer.from(JSON.stringify({version:1,items:[{id:definition.id,installation:single}]}));
  expect(readHardwareInstallations(raw).get(definition.id)).toEqual(single);
  const loaded=await load({definition,installation:single});
  expect(loaded.hardware.templates[0].installation).toEqual(single);
  await expect(load({definition:throughDefinition(),installation:single})).rejects.toThrow();
  for(const incompatible of [{through:throughProfile()},{bearing:{startMm:2,endMm:6,heightMm:3,shoulderMm:1}}])
    expect(()=>readHardwareInstallations(Buffer.from(JSON.stringify({version:1,items:[{
      id:definition.id,installation:{...single,...incompatible}}]})))).toThrow();
});

it('не принимает пустую геометрию, подмену профиля, неверное гнездо клипсы и другую роль сверления',async()=>{
  for(const edit of [
    (s:ReturnType<typeof runnerSiteFixture>)=>s.installation.rails.sides[0].profilePart=1,
    (s:ReturnType<typeof runnerSiteFixture>)=>s.installation.rails.sides[1].points[0].marks[0].segment=1,
    (s:ReturnType<typeof runnerSiteFixture>)=>s.installation.clips.sides[1].points[0].centerMm[0]+=15,
    (s:ReturnType<typeof runnerSiteFixture>)=>s.installation.clips.sides[0].sha256='0'.repeat(64),
    (s:ReturnType<typeof runnerSiteFixture>)=>s.definition.parts.splice(8,2),
    (s:ReturnType<typeof runnerSiteFixture>)=>{const p=s.definition.parts[3];if(p.type===3001)p.targets[0]='rightSupport';},
  ]){
    const sample=runnerSiteFixture();edit(sample);
    await expect(load(sample)).rejects.toThrow();
  }
});

it.skipIf(!hasB3dExporter)('та же полная пара с паспортом даёт побайтно прежний B3D и две оси на заднике',async()=>{
  const current=await load(runnerSiteFixture()),old=await load({definition:current.definition});
  const snapshot=await section(current.card,exporter,500,140,18);
  const build=async({drawer,card,runners}:typeof current)=>{
    const report=assessRunner(snapshot,drawer,card);
    expect(report.status).toBe('candidate');
    return (await assembleTrial(snapshot,runners,card,[{report,parts:drawer}],'test')).file;
  };
  const file=await build(current);
  expect(file.b3d.equals((await build(old)).b3d)).toBe(true);
  const audit=auditBoring(file.b3d);
  expect(audit).toMatchObject({coverage:'checked',owners:4,matched:6});
  const rear=audit.holes.filter(h=>h.sourceId==='back');
  expect(rear.map(h=>h.entry.map(Math.round))).toEqual([[490,35,287],[46,35,287]]);
  expect(rear.every(h=>h.diameterMm===6&&h.depthMm===10&&h.direction[2]===-1)).toBe(true);
  const {scene,nativeMeshes}=importB3dWithNativeMeshes(file.b3d,'Узел');
  expect(nativeMeshes).toHaveLength(4);
  const moving=new Set(scene.motions![0].tracks.flatMap(t=>t.partIds));
  expect(nativeMeshes.filter(m=>moving.has(m.id))).toHaveLength(2);
});
