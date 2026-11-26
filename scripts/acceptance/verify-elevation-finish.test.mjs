import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import sharp from 'sharp';
import { makeGlb } from '../../packages/web-model/src/glb.ts';
import { verifyElevationFinish } from './verify-elevation-finish.mjs';

test('checks exposed finishes against the original drawing and rejects a buried trim of the right colour', async () => {
  const width = 160, height = 160;
  const palette = [[41,55,40], [51,60,49], [220,180,140]];
  const layer = [0,10,15].map((inset,i)=>({
    id:'layer-'+i, name:'Surface '+i, moduleId:'case', materialId:'finish-'+i, plane:'xy', role:'front',
    min:[inset,inset,2-i], max:[width-inset,height-inset,3-i], holes:[], edges:[],
  }));
  const scene = { name:'Flat elevation', modules:[{id:'case',name:'Case'}], panels:layer,
    materials:palette.map((rgb,i)=>({id:'finish-'+i,name:'Finish '+i,kind:'board',
      color:'#'+rgb.map(channel=>channel.toString(16).padStart(2,'0')).join('')})) };
  const pixels = Buffer.alloc(width*height*3);
  for (let y=0;y<height;y++) for (let x=0;x<width;x++) {
    const band = Math.min(x,y,width-1-x,height-1-y);
    pixels.set(palette[band<10?0:band<15?1:2],(y*width+x)*3);
  }
  const source = await sharp(pixels,{raw:{width,height,channels:3}}).png().toBuffer();
  const calibration={imageSha256:createHash('sha256').update(source).digest('hex'),imageSize:{width,height},
    camera:[[1,0,0,0],[0,-1,0,height],[0,0,0,1]],contours:[[[0,0],[width,0],[width,height],[0,height]]]};
  const scan={swatches:[[3,70],[12,70],[35,70]],x:[64,96],y:[42,80]};
  const inspect = glb=>verifyElevationFinish({source,glb,calibration,scan});
  const good = await inspect(makeGlb(scene));
  assert(good.pass,JSON.stringify(good.lines));
  assert(good.lines.every(line=>line.boundaryFraction===0));
  const covered = structuredClone(scene);
  covered.panels[1].min[2]=5;
  covered.panels[1].max[2]=6;
  assert.equal((await inspect(makeGlb(covered))).pass,false);
  const sameColour = structuredClone(scene);
  sameColour.materials[1].color=sameColour.materials[0].color;
  assert.equal((await inspect(makeGlb(sameColour))).pass,false);
  await assert.rejects(verifyElevationFinish({source:Buffer.from('replacement'),glb:makeGlb(scene),calibration,scan}),/does not match/);
});
