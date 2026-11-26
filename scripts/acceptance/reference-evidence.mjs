import assert from 'node:assert/strict';
import { verifyReferenceFeatures } from './reference-features.mjs';

const mm = .101;
const partsOf = scene => [...scene.panels, ...(scene.solids ?? [])];
function bounds(parts) {
  assert.ok(parts.length, 'Reference selection matched no solids or panels.');
  const min = [0,1,2].map(i => Math.min(...parts.map(p => p.min[i])));
  const max = [0,1,2].map(i => Math.max(...parts.map(p => p.max[i])));
  return { min, max, size: max.map((n,i) => n-min[i]) };
}
function close(actual, expected, label) {
  assert.ok(typeof actual === 'number' && Number.isFinite(actual) && Math.abs(actual-expected) <= mm,
    label + ': expected ' + expected + ' mm, got ' + actual);
}
function selected(part, rule, materials) {
  const matches = (pattern, value) => !pattern || new RegExp(pattern, 'iu').test(value ?? '');
  return (!rule.roles || rule.roles.includes(part.role)) && matches(rule.name,part.name) &&
    matches(rule.id,part.id) && matches(rule.material,materials.get(part.materialId)?.name) &&
    (!rule.bent || !!part.bend) && (!rule.solid || part.geometry?.kind === rule.solid);
}

function verifyStoredPose(before, after, rule) {
  const candidates=(before.motions??[]).filter(motion=>motion.kind===rule.pose&&motion.base===rule.from);
  assert.equal(candidates.length,1,'The stored pose must select one existing mechanism.');
  const source=candidates[0], target=after.motions?.find(motion=>motion.id===source.id);
  assert.equal(target?.base,rule.to,'The existing mechanism was not moved to the requested pose.');
  assert.deepEqual(after.motions,before.motions.map(motion=>motion.id===source.id?{...motion,base:rule.to}:motion),
    'Changing the pose altered the mechanism definition.');
  assert.deepEqual(after.materials,before.materials,'Changing the pose altered the material catalogue.');
  const shifts=new Map();
  for(const track of source.tracks) {
    assert.equal(track.type,'slide','A stored slide pose cannot be verified as a hinge.');
    const shift=track.offset.map(value=>value*(rule.to-rule.from));
    for(const id of track.partIds) {
      assert.ok(!shifts.has(id),'A moving body belongs to more than one slide track.');
      shifts.set(id,shift);
    }
  }
  const old=partsOf(before), next=new Map(partsOf(after).map(part=>[part.id,part]));
  assert.equal(next.size,old.length,'Changing the pose altered the inventory.');
  let preserved=0;
  for(const part of old) {
    const actual=next.get(part.id), shift=shifts.get(part.id);
    if(!shift) {
      assert.deepEqual(actual,part,'Changing the pose altered a fixed part '+part.id);
      preserved++;
      continue;
    }
    assert.ok(actual,'Changing the pose removed '+part.id);
    const comparable=structuredClone(actual);
    for(const key of ['min','max']) {
      part[key].forEach((value,axis)=>close(actual[key][axis],value+shift[axis],part.id+' · '+key));
      comparable[key]=part[key];
    }
    if(part.frame) {
      assert.ok(comparable.frame,part.id+' · frame');
      part.frame.origin.forEach((value,axis)=>close(actual.frame.origin[axis],value+shift[axis],part.id+' · frame'));
      comparable.frame.origin=part.frame.origin;
    }
    if(part.bend) {
      assert.ok(comparable.bend,part.id+' · bend');
      part.bend.center.forEach((value,axis)=>close(actual.bend.center[axis],value+shift[axis===0?0:2],part.id+' · bend'));
      comparable.bend.center=part.bend.center;
    }
    assert.deepEqual(comparable,part,'Changing the pose altered machining or shape for '+part.id);
    shifts.delete(part.id);
  }
  assert.equal(shifts.size,0,'The motion refers to a missing physical part.');
  assert.ok(preserved<old.length,'No moving part was verified.');
  return {preserved,altered:old.length-preserved};
}

/** Expectations are frozen separately from the generated spec and stay on the release host. */
export function verifyReferenceEvidence(scene, expected) {
  assert.ok(expected && Array.isArray(expected.rules) && expected.rules.length, 'No independent reference expectations.');
  const all = partsOf(scene), materials = new Map(scene.materials.map(m => [m.id,m]));
  const motions = scene.motions ?? [];
  if(expected.noMotionWarnings)assert.deepEqual(scene.motionWarnings??[],[],
    'Independent opening paths contain collisions.');
  const dimensions = bounds(all);
  for (const [axis, value] of (expected.size ?? []).entries()) if (value != null) close(dimensions.size[axis], value, 'Overall size '+axis);
  const evidence = [];
  for (const rule of expected.rules) {
    const parts = all.filter(part => selected(part,rule,materials));
    const count = parts.length;
    if (rule.count != null) assert.equal(count,rule.count,rule.label+' · count');
    if (rule.minCount != null) assert.ok(count>=rule.minCount,rule.label+' · count '+count);
    if (rule.maxCount != null) assert.ok(count<=rule.maxCount,rule.label+' · count '+count);
    if (rule.size || rule.low || rule.high) {
      const b=bounds(parts);
      for (const [field,list] of [[b.size,rule.size],[b.min,rule.low],[b.max,rule.high]])
        (list??[]).forEach((v,i)=>{ if(v!=null) close(field[i],v,rule.label); });
    }
    if (rule.milling != null) {
      assert.ok(count,rule.label+' · no machined part');
      for (const part of parts) {
        const cuts=(part.milling??[]).filter(c => c.path?.length && c.profile?.length>=3 && Math.max(...c.profile.map(p=>p[1]))>0);
        assert.equal(cuts.length,rule.milling,rule.label+' · milling on '+part.id);
      }
    }
    if (rule.color) assert.ok(count && parts.every(p=>materials.get(p.materialId)?.color.toLowerCase()===rule.color.toLowerCase()),rule.label);
    if (rule.moving) {
      const used = parts.map(part=>motions.filter(m=>m.kind===rule.moving && m.tracks.some(track=>track.partIds.includes(part.id))));
      assert.ok(count && used.every(ms=>ms.length===1),rule.label+' · part must move with exactly one mechanism');
      if (rule.independent) assert.equal(new Set(used.map(ms=>ms[0].id)).size,count,rule.label+' · independent mechanisms');
    }
    evidence.push({label:rule.label,parts:count});
  }
  for(const [kind,count] of Object.entries(expected.motions??{})) assert.equal(motions.filter(m=>m.kind===kind).length,count,'Number of '+kind+' mechanisms.');
  return {size:dimensions.size, bounds:dimensions, motions:motions.length, checks:[...evidence,...verifyReferenceFeatures(scene,expected.features)]};
}

export function verifyScopedEdit(before, after, allowed) {
  assert.ok(Array.isArray(allowed) && allowed.length, 'The fixture must declare the permitted edit.');
  if(allowed.length===1&&allowed[0].pose)return verifyStoredPose(before,after,allowed[0]);
  const materials = new Map(before.materials.map(m=>[m.id,m])), old=partsOf(before), next=new Map(partsOf(after).map(p=>[p.id,p]));
  const oldIds=new Set(old.map(part=>part.id)), additions=[...next.values()].filter(part=>!oldIds.has(part.id));
  const newMaterials=new Map(after.materials.map(material=>[material.id,material]));
  for(const part of additions)assert.ok(allowed.some(rule=>rule.add===true&&selected(part,rule,newMaterials)),
    'A scoped edit added '+part.id);
  let altered=0, preserved=0;
  for(const part of old) {
    const updated=next.get(part.id);
    assert.ok(updated,'A scoped edit removed '+part.id);
    const rule=allowed.find(s=>selected(part,s,materials));
    if (!rule) {assert.deepEqual(updated,part,'A scoped edit changed '+part.id);preserved++;continue;}
    const fields = new Set(rule.fields);
    for(const field of new Set([...Object.keys(part),...Object.keys(updated)])) {
      if(!fields.has(field)) assert.deepEqual(updated[field],part[field],part.id+' · '+field);
    }
    if(rule.keepAxes) for(const f of ['min','max']) for(const axis of rule.keepAxes) close(updated[f][axis],part[f][axis],part.id+' · '+f);
    if(JSON.stringify(part)!==JSON.stringify(updated))altered++;
  }
  assert.ok(altered||additions.length,'No requested physical part changed.');
  if(allowed.every(rule=>rule.fields.every(field=>field==='materialId'))) assert.deepEqual(after.motions,before.motions,'Changing a finish changed a mechanism.');
  return {altered,preserved,...(additions.length&&{added:additions.length})};
}
