import { createHash } from 'node:crypto';
import { deepEqual, rejects } from 'node:assert/strict';
import { test } from 'node:test';
import { stereoCabinetFixture,unitedContourMask,verifyCabinetStereo } from './verify-cabinet-stereo.mjs';
import { visibleScanExtents } from './caster-scanlines.mjs';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const frames=[Buffer.from('first distinct source'),Buffer.from('second distinct source')];
const original=Buffer.from('unmodified first camera document');
const fixture=()=>({version:1,kind:'dual-caster-observation',name:'Holding case',bodyMm:[400,715,535],datumLiftMm:65,
  drawerCount:4,darkCasterCount:4,expectedWheelDiameterMm:[48,52],
  crossViewFit:{contactPointsBodyMm:[[27,-65,32],[370,-65,30]],fittedHeightMm:65,limitations:'Rear wheels are occluded'},
  legacy:{sourceId:'a',projectionSha256:sha(original)},views:['a','b'].map((id,index)=>({id,source:{path:id+'.jpg',sha256:sha(frames[index])},
    projection:{imageSize:{width:1280,height:720},fitLongSide:1280,checkLongSide:960,camera:[[1,0,0,1],[0,1,0,1],[0,0,1,1]],
      fitLandmarkIds:['a','b','c','d'],contours:[[[15,15],[15,150],[180,150]]],
      heldOut:['e','f','g'].map(id=>({id,imagePx:[20,15]}))},
    calibration:{mode:'SQPnP-fixed-EXIF',landmarks:['a','b','c','d'].map(id=>({id,imagePx:[20,15],bodyMm:[0,0,0]})),
      lensEquivalentMm:27,focalPx:960,rmsPx:1,contactReprojectionPx:[[170,200],[190,230]]}}))});

test('requires two distinct original inputs and accepts a sealed pair',()=>{
  const candidate=fixture();
  stereoCabinetFixture.parse(candidate);
  candidate.views[1].source.sha256=candidate.views[0].source.sha256;
  if(stereoCabinetFixture.safeParse(candidate).success)throw Error('A duplicate source satisfied the two-view contract.');
});

test('keeps the physically visible caster extent on a scanline behind opaque stock',()=>{
  const rectangle=(left,right,depth,group)=>[
    {group,points:[[left,0,depth],[right,0,depth],[left,4,depth]]},
    {group,points:[[right,0,depth],[right,4,depth],[left,4,depth]]},
  ];
  const parts=rectangle(2,8,1,'wheel').concat(rectangle(0,5,2,'stock'));
  deepEqual(visibleScanExtents(parts,2,0,'wheel'),{minimum:5.25,maximum:8});
  deepEqual(visibleScanExtents(parts.concat(rectangle(0,9,3,'hidden')),2,0,'wheel'),undefined);
});

test('does not cut a false gap where the silhouette of an attached part overlaps its enclosure',()=>{
  const rectangle=(x,y,w,h)=>[[x,y],[x+w,y],[x+w,y+h],[x,y+h]];
  const mask=unitedContourMask({contours:[rectangle(1,1,8,6),rectangle(2,5,4,4)],imageSize:{width:10,height:10},checkLongSide:10});
  deepEqual([...mask.pixels.slice(50,60)],[0,1,1,1,1,1,1,1,1,0]);
  deepEqual([...mask.pixels.slice(80,90)],[0,0,1,1,1,1,0,0,0,0]);
});

test('rejects reordered images and a changed legacy calibration before reading artifact data',async()=>{
  const candidate=fixture();
  await rejects(verifyCabinetStereo({fixture:candidate,legacy:original,sources:new Map([['a',frames[1]],['b',frames[0]]])}),
    /original photograph does not match/u);
  await rejects(verifyCabinetStereo({fixture:candidate,legacy:Buffer.from('new camera'),sources:new Map([['a',frames[0]],['b',frames[1]]])}),
    /legacy photo calibration bytes changed/u);
});
