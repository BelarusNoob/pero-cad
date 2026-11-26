import { createHash } from 'node:crypto';
import { nativeChild, nativeContour, nativeValue, readNativeArtifact } from '../../../../packages/web-model/src/native-artifact.js';
import { verifyB3dParts } from '../../../../packages/web-model/src/verify-b3d.js';
import type { Scene } from './types.js';

type Appearance = {
  materialId: string;
  color: string;
  textureId: string | null;
  textureFile: string | null;
  partIds: string[];
};

const hash = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const validTexture = /^textures\/[a-f0-9]{64}\.(?:png|jpg)$/u;

/** Only an exact source B3D paired with its immutable scene can produce a native plan. */
export function buildNativeAppearancePlan(b3d: Buffer, scene: Scene, revisionId: string, uses: readonly Appearance[]) {
  try {
    verifyB3dParts(b3d, scene);
    const native=readNativeArtifact(b3d), modelSha256=hash(b3d);
    const palette=new Map<string,{ name:string; rgb:number[]; texture:string|null }>();
    const typeKey={panel:'PERO_PANEL_ID',solid:'PERO_SOLID_ID'} as const;
    const styles = new Map<string, Appearance[]>();
    for (const use of uses) for (const id of use.partIds) {
      const entries=styles.get(id)??[];
      entries.push(use);
      styles.set(id,entries);
    }
    const skipped: {partId:string; reason:string}[]=[];
    const parts=[...scene.panels,...scene.solids??[]].map(part=>{
      const source=native.get(part.id)!;
      const nativeMat=nativeValue(source.node,'Mat');
      if(typeof nativeMat!=='string')throw Error('Missing native material on '+part.id);
      const variants=new Map<string,Appearance>();
      for(const use of styles.get(part.id)??[]){
        const key=JSON.stringify([use.materialId,use.color,use.textureFile]);
        variants.set(key,use);
      }
      let variant:string|null=null;
      if(variants.size!==1)skipped.push({partId:part.id,reason:'ambiguous-surface'});
      else {
        const [key,use]=[...variants.entries()][0];
        if(use.textureId&&!use.textureFile)skipped.push({partId:part.id,reason:'missing-texture'});
        else if(!/^#[a-f0-9]{6}$/iu.test(use.color)||use.textureFile&&!validTexture.test(use.textureFile))
          skipped.push({partId:part.id,reason:'unsupported-finish'});
        else {
          variant='PERO-'+modelSha256.slice(0,14)+'-'+hash(key).slice(0,18);
          palette.set(variant,{name:variant,rgb:[1,3,5].map(i=>Number.parseInt(use.color.slice(i,i+2),16)),texture:use.textureFile});
        }
      }
      const m=source.world.elements;
      const expected=[m.slice(12,15),...([0,4,8].map(i=>m.slice(i,i+3).map((x,axis)=>x+m[12+axis])))];
      const panel=source.kind==='panel' ? {
        thick:nativeValue(source.node,'Thick'),
        contour:nativeContour(source.node,'Contour').length,
        cuts:nativeChild(source.node,'Cuts')?.children.length??0,
      }:null;
      return {id:part.id,key:typeKey[source.kind],materialId:part.materialId,nativeMat,variant,
        bounds:[part.min,part.max],points:expected,panel};
    });
    if(!palette.size)return;
    return {revisionId,modelSha256,parts,variants:[...palette.values()],skipped};
  }catch{
    // Pre-PERO native files still download with the original assets and manifest.
    return;
  }
}

type Plan=NonNullable<ReturnType<typeof buildNativeAppearancePlan>>;

const ascii=(value:unknown)=>JSON.stringify(value).replace(/[\u007f-\uffff]/g,c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'));

/** Exact same artifact runs in the Bazis editor and in the synchronous native acceptance probe. */
export function renderBazisAppearanceScript(plan: Plan): Buffer {
  return Buffer.from('(function () {\nvar plan = '+ascii(plan)+';\n'+runtime+'\n})();\n','ascii');
}

const runtime=String.raw`
var folder = null, archiveMatches = false, started = false, committed = false;
var PANEL_ID = 'PERO_PANEL_ID', SOLID_ID = 'PERO_SOLID_ID';
var report = { ok: false, revisionId: plan.revisionId, modelSha256: plan.modelSha256, applied: [], skipped: plan.skipped };
var messages = {
  choose: '\u0412\u044B\u0431\u0435\u0440\u0438\u0442\u0435 \u043F\u0430\u043F\u043A\u0443 \u0440\u0430\u0441\u043F\u0430\u043A\u043E\u0432\u0430\u043D\u043D\u043E\u0439 \u0440\u0435\u0434\u0430\u043A\u0446\u0438\u0438 PERO',
  done: '\u041E\u0442\u0434\u0435\u043B\u043A\u0430 PERO \u043F\u0440\u0438\u043C\u0435\u043D\u0435\u043D\u0430 \u043A \u0434\u0435\u0442\u0430\u043B\u044F\u043C. \u0421\u043E\u0445\u0440\u0430\u043D\u0438\u0442\u0435 \u043A\u043E\u043F\u0438\u044E \u043F\u043E\u0434 \u043D\u043E\u0432\u044B\u043C \u0438\u043C\u0435\u043D\u0435\u043C.',
  fail: '\u041E\u0442\u0434\u0435\u043B\u043A\u0430 PERO \u043D\u0435 \u043F\u043E\u0434\u0442\u0432\u0435\u0440\u0436\u0434\u0435\u043D\u0430. \u041F\u0440\u043E\u0432\u0435\u0440\u044C\u0442\u0435 \u0440\u0435\u0434\u0430\u043A\u0446\u0438\u044E \u043C\u043E\u0434\u0435\u043B\u0438 \u0438 \u043E\u0442\u0447\u0451\u0442.'
};
function requireState(condition, message) {
  if (!condition) throw Error(message);
}
function prop(object, key) {
  var props = object.UserProperty;
  return props ? props[key] : undefined;
}
function cast(object, key) {
  var value = object[key];
  return typeof value === 'function' ? object[key]() : value;
}
function indexModel() {
  var index = Object.create(null), visited = 0;
  function visit(list, depth) {
    requireState(list && depth <= 100 && typeof list.Count === 'number', 'Unexpected model hierarchy');
    for (var i=0; i<list.Count; i++) {
      requireState(++visited <= 30000, 'Unexpected model size');
      var object = list[i], panel = prop(object, PANEL_ID), solid = prop(object, SOLID_ID);
      var key = panel || solid;
      if (typeof key === 'string' && key.length) {
        requireState(!(panel && solid) && !index[key], 'Duplicate PERO part ' + key);
        index[key] = { key: panel ? PANEL_ID : SOLID_ID, object: object };
      } else {
        requireState(object.List === true, 'Active model contains an unmarked part');
      }
      if (object.List === true) visit(cast(object, 'AsList'), depth+1);
    }
  }
  visit(Model, 0);
  return index;
}
function xyz(v) {
  requireState(v && [v.x,v.y,v.z].every(function(n) { return typeof n === 'number' && isFinite(n); }), 'Missing geometry coordinates');
  return [v.x,v.y,v.z];
}
function geo(object, panel) {
  var item = {
    bounds: [xyz(object.GabMin), xyz(object.GabMax)],
    points: [[0,0,0],[1,0,0],[0,1,0],[0,0,1]].map(function(v) { return xyz(object.ToGlobal(NewVector(v[0],v[1],v[2]))); })
  };
  if (panel) {
    requireState(object.Contour && object.Cuts, 'Native panel geometry is unavailable');
    item.panel = { thick:object.Thickness, contour:object.Contour.Count, cuts:object.Cuts.Count };
  }
  return item;
}
function near(actual, expected, tolerance) {
  return actual.every(function(v,i) {
    return v.every(function(n,j) { return Math.abs(n-expected[i][j]) <= tolerance; });
  });
}
function matchesPanel(a,b) {
  return a.contour === b.contour && a.cuts === b.cuts && Math.abs(a.thick-b.thick) <= .01;
}
function readParts(index, originals, verifyFinish) {
  requireState(Object.keys(index).length === plan.parts.length, 'Wrong number of marked parts');
  return plan.parts.map(function(part,i) {
    var row = index[part.id], object = row && row.object;
    requireState(row && row.key === part.key && prop(object,'PERO_MATERIAL_ID') === part.materialId, 'Part or stock differs: ' + part.id);
    requireState(object.MaterialName === (verifyFinish && part.variant ? part.variant : part.nativeMat) ||
      (!verifyFinish && part.variant && object.MaterialName === part.variant), 'Material differs: ' + part.id);
    var current = geo(object, part.panel);
    if (originals) {
      var before = originals[i].geometry;
      requireState(near(current.points, before.points, .005) && near(current.bounds, before.bounds, .005) &&
        (!part.panel || matchesPanel(current.panel, before.panel)), 'Geometry changed: ' + part.id);
    } else {
      requireState(near(current.points, part.points, .03) && near(current.bounds, part.bounds, .25) &&
        (!part.panel || matchesPanel(current.panel, part.panel)), 'Different geometry: ' + part.id);
    }
    return { part:part, object:object, geometry:current };
  });
}
function checkedMaterial(object) {
  var material = object.Material;
  requireState(material && typeof material.MaterialName === 'string' && typeof material.DiffuseColor === 'number' && typeof material.Path === 'string' &&
    typeof material.ColorUse === 'boolean', 'Native material API is unavailable');
  return material;
}
function normalPath(path) { return path.replace(/\\/g,'/').toLowerCase(); }
function readFinish(object, style) {
  var material = checkedMaterial(object);
  requireState(object.MaterialName === style.name && material.MaterialName === style.name && material.DiffuseColor === style.packed &&
    normalPath(material.Path) === normalPath(style.localTexture) && material.ColorUse === !style.localTexture, 'Native finish was not applied: ' + style.name);
}
function writeResult() {
  if (!archiveMatches) return;
  try {
    var json = JSON.stringify(report, null, 2).replace(/[\u007f-\uffff]/g,function(c) {
      return '\\u' + ('0000'+c.charCodeAt(0).toString(16)).slice(-4);
    });
    system.writeTextFile(folder+'/apply-materials-result.json',json);
  } catch (error) { system.log(String(error)); }
}
try {
  requireState(typeof system !== 'undefined' && typeof system.askFolder === 'function' &&
    typeof system.readTextFile === 'function' && typeof system.fileExists === 'function', 'Bazis file API is unavailable');
  folder = system.askFolder(messages.choose, '');
  if (!folder) return;
  folder = folder.replace(/[\\/]+$/,'');
  requireState(system.fileExists(folder+'/manifest.json') && system.fileExists(folder+'/model.b3d'), 'Choose the extracted package directory');
  var manifest = JSON.parse(system.readTextFile(folder+'/manifest.json').replace(/^\uFEFF/,''));
  requireState(manifest.format === 'pero-bazis-package' && manifest.revisionId === plan.revisionId &&
    manifest.modelSha256 === plan.modelSha256, 'Wrong package revision');
  archiveMatches = true;
  var styles = Object.create(null);
  plan.variants.forEach(function(style) {
    style.localTexture = style.texture ? folder+'/'+style.texture : '';
    style.packed = style.rgb[0]+256*style.rgb[1]+65536*style.rgb[2];
    if (style.localTexture) requireState(system.fileExists(style.localTexture), 'Missing bundled texture '+style.texture);
    styles[style.name]=style;
  });
  var before = readParts(indexModel(), null, false);
  var edits = before.filter(function(row) { return !!row.part.variant; });
  var ordinary = Object.create(null);
  edits.forEach(function(row) {
    var material = checkedMaterial(row.object);
    if (material.MaterialName === row.part.nativeMat && !ordinary[row.part.nativeMat])
      ordinary[row.part.nativeMat] = { material:material, color:material.DiffuseColor, path:material.Path, useColor:material.ColorUse };
  });
  requireState(typeof Undo !== 'undefined' && typeof Undo.Changing === 'function' &&
    typeof Action !== 'undefined' && typeof Action.Commit === 'function' && typeof Action.Revert === 'function', 'Native edit session is unavailable');
  started = true;
  edits.forEach(function(row) {
    var object = row.object, style = styles[row.part.variant];
    Undo.Changing(object);
    object.MaterialName = style.name;
    var material = checkedMaterial(object);
    // MaterialName binds a separate native catalogue object. Rebuilding here
    // can resample trajectory bodies when only their appearance has changed.
    requireState(object.MaterialName === style.name && material.MaterialName === style.name, 'Could not isolate local variant '+style.name);
    material.DiffuseColor=style.packed;
    material.Path=style.localTexture;
    material.ColorUse=!style.localTexture;
    readFinish(object, style);
  });
  Object.keys(ordinary).forEach(function(name) {
    var previous=ordinary[name], material=previous.material;
    requireState(material.MaterialName===name && material.DiffuseColor===previous.color &&
      material.Path===previous.path && material.ColorUse===previous.useColor, 'An original catalogue material changed: '+name);
  });
  readParts(indexModel(), before, true);
  requireState(Action.Commit() !== false, 'Bazis did not commit the appearance');
  committed = true;
  var final = readParts(indexModel(), before, true);
  final.forEach(function(row) {
    if (!row.part.variant) return;
    var style=styles[row.part.variant];
    readFinish(row.object,style);
    report.applied.push({partId:row.part.id, material:style.name, rgb:style.rgb, texture:style.texture});
  });
  report.parts = final.length;
  report.nativeCuts = final.reduce(function(sum,row) { return sum+(row.geometry.panel?row.geometry.panel.cuts:0); }, 0);
  report.ok = true;
  writeResult();
  alert(messages.done+' '+report.applied.length+'/'+report.parts);
} catch (error) {
  if (started && !committed) {
    try { Action.Revert(); } catch (revertError) { report.revertError = String(revertError); }
  }
  report.error = String(error);
  writeResult();
  if (typeof system !== 'undefined' && typeof system.log === 'function') system.log(report.error);
  alert(messages.fail+'\n'+report.error);
}
`;
