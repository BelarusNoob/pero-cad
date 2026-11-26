import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { readGlbTriangles } from '../../packages/web-model/src/glb-artifact.ts';
import { verifyB3dParts } from '../../packages/web-model/src/verify-b3d.ts';
import { verifyGlbParts } from '../../packages/web-model/src/verify-glb.ts';
import { appearanceLimits, verifyPhotoProjection } from '../../packages/web-model/src/verify-photo-projection.ts';

const fraction = z.number().finite().min(0).max(1);
const point = z.tuple([z.number().finite().nonnegative(),z.number().finite().nonnegative()]);
const band = z.tuple([fraction,fraction]).refine(([first,last])=>first<last,'Expected a visible band.');
const fixtureSchema = z.object({
  version:z.literal(1),sourceSha256:z.string().regex(/^[a-f0-9]{64}$/u),
  imageSize:z.tuple([z.number().int().positive(),z.number().int().positive()]),
  frontQuad:z.tuple([point,point,point,point]),frozenBy:z.string().min(1),evidence:z.string().min(1),
  maxBoundaryFraction:z.literal(appearanceLimits.boundaryFraction),
  shelves:z.array(z.object({band,witnessSpan:band}).strict()).min(1),
  rows:z.array(z.object({witnessSpan:band,dividers:z.array(band)}).strict()).min(2),
  casing:z.object({leftInside:fraction,rightInside:fraction,topInside:fraction,bottomInside:fraction}).strict(),
  continuousShelf:z.literal(true), back:z.literal('opaque').optional(),
}).strict().refine(fixture=>fixture.rows.length===fixture.shelves.length+1,'Expected a row above and below every shelf.');

const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const within=(a,b,tolerance=.06)=>Math.abs(a-b)<=tolerance;
const side=(bounds,axis)=>bounds.max[axis]-bounds.min[axis];

function signedBounds(artifact,scene) {
  const parts=new Map();
  for(const {partId,triangle} of readGlbTriangles(artifact,scene)){
    const entry=parts.get(partId)??{min:[Infinity,Infinity,Infinity],max:[-Infinity,-Infinity,-Infinity],triangles:[]};
    for(const point of triangle)for(let axis=0;axis<3;axis++){
      entry.min[axis]=Math.min(entry.min[axis],point[axis]);
      entry.max[axis]=Math.max(entry.max[axis],point[axis]);
    }
    entry.triangles.push(triangle);
    parts.set(partId,entry);
  }
  return parts;
}

function faceContains(triangles,x,y,z) {
  for(const vertices of triangles){
    if(!vertices.every(vertex=>within(vertex[2],z)))continue;
    const [a,b,c]=vertices;
    if(Math.abs((b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0]))<.0001)continue;
    const cross=(p,q)=>(q[0]-p[0])*(y-p[1])-(q[1]-p[1])*(x-p[0]);
    const directions=[cross(a,b),cross(b,c),cross(c,a)];
    if(directions.every(v=>v>=-.0001)||directions.every(v=>v<=.0001))return true;
  }
  return false;
}

/** The source witness is fixed before CAD. Measurements are recomputed from actual exported surfaces. */
export function verifyOpenShelfFace({scene,glb,native,source,fixture:input,projection}) {
  const fixture=fixtureSchema.parse(input), sourceSha256=hash(source);
  if(sourceSha256!==fixture.sourceSha256)throw Error('Shelving witness does not match the source image hash.');
  verifyB3dParts(native,scene);
  verifyGlbParts(glb,scene);
  const nativeProof=true,glbProof=true;
  const exterior=projection&&verifyPhotoProjection(glb,{...projection,imageSha256:sourceSha256},source,scene);
  const physical=signedBounds(glb,scene);
  const parts=role=>scene.panels.filter(part=>part.role===role).map(part=>({id:part.id,...physical.get(part.id)}));
  const single=role=>parts(role).length===1?parts(role)[0]:undefined;
  const left=single('side-l'),right=single('side-r'),top=single('top'),bottom=single('bottom');
  if(!left?.min||!right?.max||!top?.max||!bottom?.min)return {pass:false,reason:'Missing uniquely measurable body panels.',nativeProof,glbProof};
  const W=right.max[0]-left.min[0], H=top.max[1]-Math.min(left.min[1],right.min[1]);
  const X=x=>(x-left.min[0])/W, Y=y=>(top.max[1]-y)/H;
  const measurements=[];
  const check=(feature,expected,actual)=>{
    const boundaryFraction=Number.isFinite(actual)?Math.abs(expected-actual):Infinity;
    measurements.push({feature,expected,actual,boundaryFraction});
  };
  check('left inside',fixture.casing.leftInside,X(left.max[0]));
  check('right inside',fixture.casing.rightInside,X(right.min[0]));
  check('top inside',fixture.casing.topInside,Y(top.min[1]));
  check('bottom inside',fixture.casing.bottomInside,Y(bottom.max[1]));
  const shelves=parts('shelf').sort((a,b)=>b.max[1]-a.max[1]), uprights=parts('partition');
  const continuity=fixture.shelves.map((expected,i)=>{
    const shelf=shelves[i];
    if(!shelf?.min)return false;
    check('shelf '+(i+1)+' leading upper edge',expected.band[0],Y(shelf.max[1]));
    check('shelf '+(i+1)+' leading lower edge',expected.band[1],Y(shelf.min[1]));
    const y=(shelf.min[1]+shelf.max[1])/2, [first,last]=expected.witnessSpan;
    const samples=Array.from({length:41},(_,n)=>left.min[0]+W*(first+(last-first)*n/40));
    return within(shelf.min[0],left.max[0])&&within(shelf.max[0],right.min[0])&&
      side(shelf,2)+.07>=Math.min(side(left,2),side(right,2))&&
      samples.every(x=>faceContains(shelf.triangles,x,y,shelf.min[2]));
  });
  let used=0;
  const visibleUprights=[];
  const perRow=fixture.rows.map((row,i)=>{
    const high=i?shelves[i-1]?.min[1]:top.min[1], low=i<shelves.length?shelves[i]?.max[1]:bottom.max[1];
    const inRow=uprights.filter(rail=>within(rail.min[1],low)&&within(rail.max[1],high))
      .sort((a,b)=>a.min[0]-b.min[0]);
    used+=inRow.length;
    for(const [n,[l,r]] of row.dividers.entries()){
      const board=inRow[n];
      check('row '+(i+1)+' upright '+(n+1)+' left edge',l,board?X(board.min[0]):Infinity);
      check('row '+(i+1)+' upright '+(n+1)+' right edge',r,board?X(board.max[0]):Infinity);
      if(!board)continue;
      const x=(board.min[0]+board.max[0])/2,[first,last]=row.witnessSpan;
      visibleUprights.push(Array.from({length:13},(_,point)=>top.max[1]-H*(first+(last-first)*point/12))
        .every(y=>faceContains(board.triangles,x,y,board.min[2])));
    }
    return inRow.length+1;
  });
  const expectedRows=fixture.rows.map(row=>row.dividers.length+1);
  const maxBoundaryFraction=Math.max(...measurements.map(item=>item.boundaryFraction));
  const rear=parts('back'),back=rear.length;
  const opaque=back===1&&within(rear[0].min[0],left.min[0])&&within(rear[0].max[0],right.max[0])&&
    rear[0].min[1]<=bottom.max[1]&&rear[0].max[1]>=top.min[1];
  const pass=W>0&&H>0&&(!exterior||exterior.pass)&&shelves.length===fixture.shelves.length&&
    continuity.every(Boolean)&&visibleUprights.every(Boolean)&&used===uprights.length&&perRow.every((count,i)=>count===expectedRows[i])&&
    (!(fixture.back==='opaque')||opaque)&&!scene.motions?.length&&maxBoundaryFraction<=fixture.maxBoundaryFraction;
  return {pass,sourceSha256,expectedRows,perRow,continuity,visibleUprights,back,maxBoundaryFraction,measurements,exterior,nativeProof,glbProof};
}

if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  const [dir,sourceFile,fixtureFile,projectionFile]=process.argv.slice(2);
  if(!dir||!sourceFile||!fixtureFile)throw Error('Usage: node --import tsx scripts/acceptance/verify-open-shelf-face.mjs <artifact-dir> <source> <witness> [exterior-fixture]');
  const [scene,glb,native,source,fixture,exterior]=await Promise.all([
    readFile(join(dir,'scene.json'),'utf8').then(JSON.parse),readFile(join(dir,'preview.glb')),readFile(join(dir,'model.b3d')),
    readFile(sourceFile),readFile(fixtureFile,'utf8').then(JSON.parse),projectionFile&&readFile(projectionFile,'utf8').then(JSON.parse),
  ]);
  const report=verifyOpenShelfFace({scene,glb,native,source,fixture,projection:exterior?.projection});
  await writeFile(join(dir,'shelf-face-proof.json'),JSON.stringify(report,null,2)+'\n');
  console.log(JSON.stringify({pass:report.pass,expectedRows:report.expectedRows,rows:report.perRow,
    maxBoundaryFraction:report.maxBoundaryFraction,continuous:report.continuity,exterior:report.exterior?.pass}));
  if(!report.pass)process.exitCode=1;
}
