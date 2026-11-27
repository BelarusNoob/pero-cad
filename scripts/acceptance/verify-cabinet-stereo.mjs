import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { readGlbTriangles } from '../../packages/web-model/src/glb-artifact.ts';
import { verifyB3dParts } from '../../packages/web-model/src/verify-b3d.ts';
import { verifyGlbParts } from '../../packages/web-model/src/verify-glb.ts';
import { appearanceLimits, verifyPhotoProjection } from '../../packages/web-model/src/verify-photo-projection.ts';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const sha256 = z.string().regex(/^[a-f0-9]{64}$/u);
const name = z.string().min(1);
const number = z.number().finite();
const size = z.number().int().positive();
const xy = z.tuple([number, number]);
const xyz = z.tuple([number, number, number]);
const row = z.tuple([number, number, number, number]);
const polygons = z.array(z.array(xy).min(3)).min(1);
const imageLandmark = z.object({id:name,imagePx:xy,partRole:name.optional()});
const frontSeams = z.object({bodyQuadPx:z.tuple([xy,xy,xy,xy]),seamSampleX:number,
  seamsPx:z.array(number).min(2),boxFaceIntervalPx:xy});
const bodyCalibration = z.object({mode:z.enum(['SQPnP-fixed-EXIF','SQPnP-observed-side']),
  landmarks:z.array(z.object({id:name,imagePx:xy,bodyMm:xyz})).min(4),
  lensEquivalentMm:number.positive(),focalPx:number.positive(),rmsPx:number.nonnegative()});
const cameraFixed = z.object({ imageSize:z.object({width:size,height:size}), fitLongSide:size, checkLongSide:size,
  camera:z.tuple([row,row,row]), fitLandmarkIds:z.array(name).min(4), contours:polygons, ignored:polygons.optional(),
  heldOut:z.array(imageLandmark).min(3) });
const view = z.object({id:name,source:z.object({path:name.refine(path=>basename(path)===path),sha256}),projection:cameraFixed,
  overlappingParts:z.literal(true).optional(),
  silhouetteUnobservable:z.object({polygons,basis:name}).optional(),
  shellHeldOut:z.array(imageLandmark).min(1).optional(),
  casterScans:z.array(z.object({side:z.enum(['left','right']),axis:z.enum(['horizontal','vertical']),at:number,
    boundary:z.enum(['minimum','maximum']),value:number,split:z.enum(['fit','held-out'])})).min(2).optional(),
  calibration:bodyCalibration.extend({contactReprojectionPx:z.tuple([xy,xy])}),
  facade:frontSeams.extend({seamsPx:z.array(number).min(4)}).optional()});
export const stereoCabinetFixture = z.object({version:z.literal(1),kind:z.literal('dual-caster-observation'),name,
  views:z.tuple([view,view]).refine(views=>views[0].id!==views[1].id && views[0].source.sha256!==views[1].source.sha256),
  bodyMm:xyz.refine(mm=>mm.every(d=>d>0)),datumLiftMm:number.positive(),drawerCount:size,darkCasterCount:size,
  expectedWheelDiameterMm:xy.refine(([min,max])=>min>0&&max>min),
  crossViewFit:z.object({contactPointsBodyMm:z.tuple([xyz,xyz]),fittedHeightMm:number.positive(),limitations:name}).passthrough(),
  legacy:z.object({sourceId:name,projectionSha256:sha256})});

const cabinetView = z.object({id:name,source:view.shape.source.strict(),
  projection:cameraFixed.extend({contours:z.tuple([z.array(xy).min(3)]),
    heldOut:z.array(z.object({id:name,imagePx:xy}).strict()).min(3)}).strict(),
  calibration:bodyCalibration.extend({reprojectionPx:z.array(number.nonnegative()).optional(),cameraOriginBodyMm:xyz.optional()}).strict(),
  facade:frontSeams.strict().optional()}).strict();

export const stereoCabinetBodyFixture = z.object({version:z.literal(1),kind:z.literal('two-view-cabinet-body'),name,
  parentFixtureSha256:sha256,views:z.tuple([cabinetView,cabinetView]).refine(views=>
    views[0].id!==views[1].id&&views[0].source.sha256!==views[1].source.sha256&&views[0].source.path!==views[1].source.path),
  bodyMm:xyz.refine(mm=>mm.every(d=>d>0)),datumLiftMm:number.nonnegative(),drawerCount:size}).strict().refine(fixture=>
  fixture.views.some(view=>view.facade)&&fixture.views.every(({facade,projection,calibration})=>
    projection.fitLandmarkIds.length===calibration.landmarks.length&&
    projection.fitLandmarkIds.every(id=>calibration.landmarks.some(mark=>mark.id===id))&&
    (!facade||facade.seamsPx.length===fixture.drawerCount+1&&
      facade.seamsPx.every((at,i,lines)=>i===0||at>lines[i-1])&&
      facade.seamSampleX>=facade.boxFaceIntervalPx[0]&&facade.seamSampleX<=facade.boxFaceIntervalPx[1])));

const stockRoles = new Set(['side-l','side-r','top','bottom','back']);
const round = value => Math.round(value * 1000) / 1000;
const close = (a,b) => Math.abs(a-b) <= .101;
const span = (boxes, axis) => Math.max(...boxes.map(box=>box.max[axis])) - Math.min(...boxes.map(box=>box.min[axis]));

function meshBounds(glb, scene, { ids, fractions, triangles } = {}) {
  const bounds = new Map();
  for (const {partId,triangle} of readGlbTriangles(glb,scene,fractions,ids)) {
    if(triangles&&triangles.has(partId))triangles.get(partId).push(triangle);
    const box = bounds.get(partId) ?? {min:[Infinity,Infinity,Infinity],max:[-Infinity,-Infinity,-Infinity]};
    for(const point of triangle) for(let axis=0;axis<3;axis++){
      box.min[axis]=Math.min(box.min[axis],point[axis]);
      box.max[axis]=Math.max(box.max[axis],point[axis]);
    }
    bounds.set(partId,box);
  }
  return bounds;
}

function project(point,camera) {
  const [x,y,w] = camera.map(row=>row[3]+row.slice(0,3).reduce((sum,v,i)=>sum+v*point[i],0));
  return [x/w,y/w];
}

/** Independent component outlines overlap in photos. Their common interior remains foreground. */
export function unitedContourMask({contours,imageSize,checkLongSide}) {
  const scale=checkLongSide/Math.max(imageSize.width,imageSize.height);
  const width=Math.round(imageSize.width*scale),height=Math.round(imageSize.height*scale);
  const pixels=new Uint8Array(width*height);
  for(const contour of contours){
    const loop=contour.map(([x,y])=>[x*scale,y*scale]);
    const edges=loop.map((point,i)=>[point,loop[(i+1)%loop.length]]);
    const rows=loop.map(point=>point[1]);
    const top=Math.max(0,Math.floor(Math.min(...rows))),bottom=Math.min(height,Math.ceil(Math.max(...rows)));
    for(let y=top;y<bottom;y++){
      const at=y+.5,crossings=[];
      for(const [[a,b],[c,d]] of edges)
        if((b>at)!==(d>at))crossings.push(a+(at-b)*(c-a)/(d-b));
      crossings.sort((a,b)=>a-b);
      for(let i=0;i+1<crossings.length;i+=2){
        const left=Math.max(0,Math.ceil(crossings[i]-.5)),right=Math.min(width,Math.ceil(crossings[i+1]-.5));
        if(left<right)pixels.fill(1,y*width+left,y*width+right);
      }
    }
  }
  return {width,height,pixels};
}

function frontMeshes(scene, glb, fixture) {
  const boxes=meshBounds(glb,scene);
  const stock=scene.panels.filter(part=>stockRoles.has(part.role));
  const fronts=scene.panels.filter(part=>part.role==='drawer-front').sort((a,b)=>b.max[1]-a.max[1]);
  const rollers=(scene.solids??[]).filter(part=>part.materialId==='component-caster-tread');
  const casterIds=new Set(rollers.map(part=>part.groupId));
  const colors=scene.materials.filter(part=>rollers.some(tyre=>tyre.materialId===part.id)).map(part=>part.color);
  const envelopes=stock.concat(fronts).map(part=>boxes.get(part.id));
  const dimensions=[0,1,2].map(axis=>round(span(envelopes,axis)));
  const datum=round(Math.min(...envelopes.map(box=>box.min[1])));
  const unexpectedUnderbody=[...scene.panels,...scene.solids??[]].filter(part=>
    !casterIds.has(part.groupId) && boxes.get(part.id).min[1]<datum-.1).map(part=>part.id);
  const left=stock.find(part=>part.role==='side-l'), right=stock.find(part=>part.role==='side-r');
  const bottom=stock.find(part=>part.role==='bottom'),top=stock.find(part=>part.role==='top');
  const frame=[left,right,bottom,top].map(part=>part&&boxes.get(part.id));
  const [minDiameter,maxDiameter]=fixture.expectedWheelDiameterMm;
  const diameters=rollers.map(part=>round(span([boxes.get(part.id)],1)));
  const independent=new Set();
  for(const part of fronts){
    const attached=scene.motions.filter(motion=>motion.kind==='drawer'&&motion.tracks.some(track=>track.partIds.includes(part.id)));
    if(attached.length===1)independent.add(attached[0].id);
  }
  const heights=fronts.map(part=>round(span([boxes.get(part.id)],1)));
  return {boxes,fronts,rollers,bodyIds:[...stock,...fronts].map(part=>part.id),report:{dimensions,datum,diameters,colors,casterCount:casterIds.size,drawerCount:fronts.length,heights,unexpectedUnderbody,
    physical:!unexpectedUnderbody.length && dimensions.every((value,axis)=>close(value,fixture.bodyMm[axis]))&&close(datum,fixture.datumLiftMm)&&
      fronts.length===fixture.drawerCount&&independent.size===fronts.length&&
      fronts.every(part=>part.contours?.[0]?.filter(segment=>segment.type==='arc').length>=2)&&
      frame.every(box=>box&&close(box.min[2],0))&&fronts.every(part=>{
        const box=boxes.get(part.id);
        return box.min[0]>frame[0].max[0]&&box.max[0]<frame[1].min[0]&&box.min[1]>frame[2].max[1]&&box.max[1]<frame[3].min[1];
      })&&casterIds.size===fixture.darkCasterCount&&rollers.every(part=>close(boxes.get(part.id).min[1],0))&&
      diameters.every(d=>d>=minDiameter&&d<=maxDiameter)&&colors.every(color=>/^#(?:[0-5][0-9a-f]){3}$/iu.test(color)),
  }};
}

function visibleFacade({facade,projection}, parts) {
  if(!facade)return;
  const {fronts,boxes}=parts;
  const {seamSampleX,seamsPx}=facade;
  if(fronts.length!==seamsPx.length-1)return {pass:false,reason:'Missing observed drawer rows'};
  const corners=fronts.map(part=>boxes.get(part.id));
  const upper=corners.map(box=>project([box.min[0],box.max[1],box.min[2]],projection.camera));
  const xmax=corners.map(box=>project([box.max[0],box.max[1],box.min[2]],projection.camera));
  const sample=(a,b)=>a[1]+(b[1]-a[1])*(seamSampleX-a[0])/(b[0]-a[0]);
  const last=boxes.get(fronts.at(-1).id),y=last.min[1];
  const extents=upper.map((point,index)=>sample(point,xmax[index]));
  extents.push(sample(project([last.min[0],y,last.min[2]],projection.camera),project([last.max[0],y,last.min[2]],projection.camera)));
  const height=seamsPx.at(-1)-seamsPx[0];
  const comparisons=seamsPx.map((value,index)=>({expectedPx:value,actualPx:extents[index],
    boundaryFraction:Math.abs(value-(extents[index]??Infinity))/height}));
  const maxBoundaryFraction=Math.max(...comparisons.map(item=>item.boundaryFraction));
  return {comparisons,maxBoundaryFraction,pass:extents.length===seamsPx.length&&maxBoundaryFraction<=appearanceLimits.boundaryFraction};
}

/** Sample the actual leading face just below both shoulders of the open pull relief. */
function notchDrop(box, triangles) {
  const front=triangles.filter(triangle=>triangle.every(point=>close(point[2],box.min[2])));
  const upperAt=fraction=>{
    const x=box.min[0]+(box.max[0]-box.min[0])*fraction;
    let top=-Infinity;
    for (const triangle of front) for (const [i,a] of triangle.entries()) {
      const b=triangle[(i+1)%3];
      if ((a[0]<=x)===(b[0]<=x))continue;
      top=Math.max(top,a[1]+(b[1]-a[1])*(x-a[0])/(b[0]-a[0]));
    }
    return top;
  };
  const [left,middle,right]=[.22,.5,.78].map(upperAt);
  return close(left,box.max[1])&&close(right,box.max[1])&&Number.isFinite(middle)?round(Math.min(left,right)-middle):null;
}

function cabinetBodyMeshes(scene,glb,fixture) {
  const stock=scene.panels.filter(part=>stockRoles.has(part.role));
  const fronts=scene.panels.filter(part=>part.role==='drawer-front').sort((a,b)=>b.max[1]-a.max[1]);
  const bodyIds=[...stock,...fronts].map(part=>part.id), frontIds=fronts.map(part=>part.id);
  const triangles=new Map(frontIds.map(id=>[id,[]]));
  const boxes=meshBounds(glb,scene,{ids:new Set(bodyIds),triangles});
  const shell=bodyIds.map(id=>boxes.get(id));
  const frame = Object.fromEntries([...stockRoles].map(role=>[role,stock.filter(part=>part.role===role).map(part=>boxes.get(part.id))]));
  if(!shell.length||shell.some(box=>!box)||Object.values(frame).some(parts=>parts.length!==1))
    return {bodyIds,fronts,boxes,report:{physical:false,reason:'Missing or duplicated closed cabinet panels.'}};
  const [[left],[right],[top],[bottom],[back]]=['side-l','side-r','top','bottom','back'].map(role=>frame[role]);
  const dimensions=[0,1,2].map(axis=>round(span(shell,axis)));
  const origin=[0,1,2].map(axis=>round(Math.min(...shell.map(box=>box.min[axis]))));
  const datum=origin[1];
  const bodyFront=left.min[2];
  const setbacks=fronts.map(part=>round(boxes.get(part.id).min[2]-bodyFront));
  const inserted=[right,top,bottom].every(box=>close(box.min[2],bodyFront))&&fronts.every((part,i)=>{
    const box=boxes.get(part.id),next=fronts[i+1]&&boxes.get(fronts[i+1].id);
    return box.min[0]>left.max[0]&&box.max[0]<right.min[0]&&box.min[1]>bottom.max[1]&&box.max[1]<top.min[1]&&
      box.min[2]>=bodyFront-.101&&box.max[2]<back.min[2]&&(!next||box.min[1]>=next.max[1]-.101);
  });
  const validSize=dimensions.every((value,axis)=>close(value,fixture.bodyMm[axis]))&&
    origin.every((value,axis)=>close(value,axis===1?fixture.datumLiftMm:0));
  const drops=fronts.map(part=>notchDrop(boxes.get(part.id),triangles.get(part.id)));
  const reliefs=fronts.every((part,i)=>part.contours?.[0]?.filter(segment=>segment.type==='arc').length>=2&&drops[i]>.5);
  const motions=scene.motions??[], used=new Set(), slides=[];
  const sameBox=(a,b)=>a.min.every((n,i)=>close(n,b.min[i])&&close(a.max[i],b.max[i]));
  for(const front of fronts){
    const attached=motions.filter(motion=>motion.tracks.some(track=>track.partIds.includes(front.id)));
    if(attached.length!==1||attached[0].kind!=='drawer'||attached[0].base!==0||used.has(attached[0].id))continue;
    const motion=attached[0],track=motion.tracks.find(track=>track.partIds.includes(front.id));
    if(track.type!=='slide'||!close(track.offset[0],0)||!close(track.offset[1],0)||!(track.offset[2]<-.101))continue;
    const opened=meshBounds(glb,scene,{ids:new Set(frontIds),fractions:new Map([[motion.id,1]])});
    const before=boxes.get(front.id), after=opened.get(front.id), travel=round(before.min[2]-after.min[2]);
    const reaches=close(travel,-track.offset[2])&&close(before.max[2]-after.max[2],travel)&&
      [0,1].every(i=>close(before.min[i],after.min[i])&&close(before.max[i],after.max[i]));
    const independent=reaches&&frontIds.every(id=>id===front.id||sameBox(boxes.get(id),opened.get(id)));
    slides.push({front:front.id,motion:motion.id,travelMm:travel,independent});
    used.add(motion.id);
  }
  const drawerCount=fronts.length, kinematics=motions.length===fixture.drawerCount&&slides.length===fixture.drawerCount&&
    slides.every(slide=>slide.independent);
  return {bodyIds,fronts,boxes,report:{dimensions,origin,datum,validSize,drawerCount,inserted,setbacks,reliefs,notchDropsMm:drops,kinematics,slides,
    physical:validSize&&drawerCount===fixture.drawerCount&&inserted&&reliefs&&kinematics}};
}

export function verifyCabinetStereoBody({scene,glb,native,fixture:proposal,sources}) {
  const fixture=stereoCabinetBodyFixture.parse(proposal);
  for(const view of fixture.views){
    const original=sources.get(view.id);
    assert.ok(original&&sha(original)===view.source.sha256,'The original photograph does not match the frozen view '+view.id);
  }
  verifyB3dParts(native,scene);
  verifyGlbParts(glb,scene);
  const parts=cabinetBodyMeshes(scene,glb,fixture);
  const views=fixture.views.map(view=>{
    if(!parts.bodyIds.length)return {id:view.id,sourceSha256:view.source.sha256,pass:false,construction:{pass:false}};
    const contour=verifyPhotoProjection(glb,{...view.projection,imageSha256:view.source.sha256,
      exteriorOnly:true,partIds:parts.bodyIds},sources.get(view.id),scene);
    const face=visibleFacade(view,parts);
    const construction={pass:face?.pass!==false};
    return {id:view.id,sourceSha256:view.source.sha256,calibrationRmsPx:view.calibration.rmsPx,contour,face,construction,
      pass:contour.pass&&construction.pass};
  });
  return {kind:fixture.kind,nativeSha256:sha(native),glbSha256:sha(glb),limits:appearanceLimits,report:parts.report,views,
    construction:{pass:parts.report.physical&&views.every(view=>view.construction.pass)},
    pass:parts.report.physical&&views.every(view=>view.pass)};
}

export async function verifyCabinetStereo({scene,glb,native,fixture:proposal,sources,legacy}) {
  if(proposal?.kind==='two-view-cabinet-body')return verifyCabinetStereoBody({scene,glb,native,fixture:proposal,sources});
  const fixture=stereoCabinetFixture.parse(proposal);
  for (const view of fixture.views){
    const original=sources.get(view.id);
    assert.ok(original && sha(original)===view.source.sha256,'The original photograph does not match the frozen view '+view.id);
  }
  const previous=fixture.views.find(view=>view.id===fixture.legacy.sourceId);
  assert.ok(previous && sha(legacy)===fixture.legacy.projectionSha256,'The legacy photo calibration bytes changed.');
  verifyB3dParts(native,scene);
  verifyGlbParts(glb,scene);
  const {verifyCasterScanlines}=await import('./caster-scanlines.mjs');
  const parts=frontMeshes(scene,glb,fixture);
  const oldProjection=verifyPhotoProjection(glb,JSON.parse(legacy),sources.get(previous.id),scene);
  const views=fixture.views.map(view=>{
    const original=sources.get(view.id);
    const contour=verifyPhotoProjection(glb,{...view.projection,imageSha256:view.source.sha256,
      ...(view.overlappingParts&&{evaluationMask:unitedContourMask(view.projection)}),
      ...(view.silhouetteUnobservable && { ignored:view.silhouetteUnobservable.polygons })},original,scene);
    const shell=verifyPhotoProjection(glb,{...view.projection,imageSha256:view.source.sha256,exteriorOnly:true,
      contours:view.projection.contours.slice(0,1),heldOut:[...view.projection.heldOut.filter(point=>!point.partRole),...(view.shellHeldOut??[])],
      partIds:parts.bodyIds},original,scene);
    const face=visibleFacade(view,parts);
    const casterScans=view.casterScans&&verifyCasterScanlines(glb,scene,view.projection,view.casterScans,appearanceLimits.boundaryFraction);
    const construction={pass:face?.pass!==false&&casterScans?.pass!==false};
    return {id:view.id,sourceSha256:view.source.sha256,calibrationRmsPx:view.calibration.rmsPx,contour,shell,face,casterScans,
      silhouetteUnobservable:view.silhouetteUnobservable,construction,pass:contour.pass&&shell.pass&&construction.pass};
  });
  const {report}=parts;
  return {kind:fixture.kind,nativeSha256:sha(native),glbSha256:sha(glb),limits:appearanceLimits,report,views,oldProjection,
    construction:{pass:report.physical&&views.every(view=>view.construction.pass)},
    pass:report.physical&&views.every(view=>view.pass)};
}

const json = async path => JSON.parse(await readFile(path,'utf8'));
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  const [revision,fixturePath,digest,legacyPath]=process.argv.slice(2);
  if(!digest)throw Error('Usage: node --import tsx scripts/acceptance/verify-cabinet-stereo.mjs <revisionDir> <fixture.json> <fixtureSha256> [legacyFixture.json]');
  const [scene,glb,native,bytes]=await Promise.all([json(join(revision,'scene.json')),readFile(join(revision,'preview.glb')),
    readFile(join(revision,'model.b3d')),readFile(fixturePath)]);
  assert.equal(sha(bytes),digest,'The independent stereo fixture bytes changed.');
  const proposal=JSON.parse(bytes), body=proposal.kind==='two-view-cabinet-body';
  const fixture=(body?stereoCabinetBodyFixture:stereoCabinetFixture).parse(proposal);
  if(!body&&!legacyPath)throw Error('Legacy stereo fixtures require their original projection.');
  const legacy=body?undefined:await readFile(legacyPath);
  const sources=new Map(await Promise.all(fixture.views.map(async view=>[view.id,await readFile(join(dirname(fixturePath),view.source.path))])));
  const result=await verifyCabinetStereo({scene,glb,native,fixture,sources,legacy});
  await writeFile(join(revision,body?'cabinet-body-proof.json':'dual-visible-proof.json'),JSON.stringify(result,null,2)+'\n');
  console.log(JSON.stringify({pass:result.pass,physical:result.report.physical,views:result.views.map(({id,contour,face})=>
    ({id,pass:contour?.pass,iou:contour?.silhouetteIoU,boundary:contour?.boundaryFraction,face:face?.pass})),
    ...(result.oldProjection&&{old:result.oldProjection.pass})}));
  if(!result.pass)process.exitCode=1;
}
