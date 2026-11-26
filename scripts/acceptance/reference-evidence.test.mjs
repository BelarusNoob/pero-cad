import assert from 'node:assert/strict';
import { test } from 'node:test';
import { verifyReferenceEvidence,verifyScopedEdit } from './reference-evidence.mjs';

const part=(id,role,min,max)=>({id,name:id,role,min,max,materialId:'board'});
const scene=(panels,solid=[],motions=[])=>({panels,solids:solid,motions,modules:[],materials:[{id:'board',color:'#48443a',kind:'board'}]});

test('requires every independent opening to be clear when the fixture specifies it',()=>{
  const kitchen=scene([part('face','front',[0,0,0],[400,650,18])]);
  const expected={rules:[{label:'Фасад',roles:['front'],count:1}],noMotionWarnings:true};
  assert.equal(verifyReferenceEvidence(kitchen,expected).checks.length,1);
  kitchen.motionWarnings=[{motionId:'test',partId:'face',againstId:'corner',at:.6,message:'Пересечение'}];
  assert.throws(()=>verifyReferenceEvidence(kitchen,expected),/opening paths contain collisions/u);
  assert.equal(verifyReferenceEvidence(kitchen,{rules:expected.rules}).checks.length,1);
});

test('reads both appliance centers from the same joined end on mirrored or rotated cabinet banks',()=>{
  const expected={rules:[{label:'cabinet bank'}],features:[{type:'bank-position',label:'Equipment from window corner',
    selector:{roles:['appliance-envelope'],name:'oven|compact'},bank:{roles:['front']},edgeAnchor:{roles:['sink']},
    count:2,fraction:[.65,.73]}]};
  for(const rotated of [false,true])for(const reverse of [false,true]){
    const a=reverse?310:690,b=reverse?920:80;
    const p=(id,role,x0,y0,x1,y1)=>part(id,role,rotated?[0,y0,x0]:[x0,y0,0],rotated?[55,y1,x1]:[x1,y1,55]);
    const source=scene([p('glazed','front',0,1900,1000,2300)],
      [p('oven','appliance-envelope',a-35,500,a+35,1000),p('compact','appliance-envelope',a-35,1020,a+35,1350),
        p('sink','sink',b-25,620,b+25,920)]);
    assert.deepEqual(verifyReferenceEvidence(source,expected).checks.at(-1).checked.map(x=>x.fraction),[.69,.69]);
    source.solids[0]=p('oven','appliance-envelope',470,500,530,1000);
    assert.throws(()=>verifyReferenceEvidence(source,expected),/Equipment from window corner/u);
  }
});

test('measures the drawer pose from stored tracks and keeps the fixed parts unchanged',()=>{
  const source=scene([
    part('body','side-l',[0,0,0],[16,800,430]),
    part('box','drawer-front',[16,20,40],[300,240,430]),
    part('guide','hardware',[21,25,80],[32,55,400]),
  ],[],[{id:'opening',kind:'drawer',base:0,tracks:[
    {type:'slide',offset:[0,0,-80],partIds:['box']},{type:'slide',offset:[0,0,-40],partIds:['guide']},
  ]}]);
  const next=structuredClone(source);
  next.motions[0].base=1;
  for(const [i,dz] of [[1,-80],[2,-40]])for(const key of ['min','max'])next.panels[i][key][2]+=dz;
  const allowed=[{pose:'drawer',from:0,to:1}];
  assert.deepEqual(verifyScopedEdit(source,next,allowed),{altered:2,preserved:1});
  next.panels[0].max[2]+=1;
  assert.throws(()=>verifyScopedEdit(source,next,allowed),/fixed part body/iu);
});

test('distinguishes the carcass-and-front datum from an exterior grip',()=>{
  const source=scene([
    part('front','front',[0,0,0],[600,720,18]),
    part('back','back',[0,0,397],[600,720,400]),
  ],[part('bar','handle',[290,340,-23],[300,420,-7])]);
  const host={roles:['front','back']};
  const measurement=verifyReferenceEvidence(source,{rules:[{label:'test'}],features:[
    {type:'parts',label:'Case with doors and back',selector:host,size:[600,720,400]},
    {type:'protrusion',label:'External grip',host,front:{roles:['front']},rear:{roles:['back']},selector:{roles:['handle']},axis:'z',distance:[15,30]},
  ]});
  assert.equal(measurement.size[2],423);
  assert.deepEqual(measurement.checks.at(-1).checked,[23]);
});

test('measures the seams between actual independent glass fields',()=>{
  const source=scene([part('glass-a','front',[0,2000,0],[356,2500,6]),
    part('glass-b','front',[360,2000,0],[694,2500,6]),part('glass-c','front',[698,2000,0],[1000,2500,6])]);
  const measurements={rules:[{label:'glass',roles:['front'],count:3}],features:[
    {type:'seams',label:'Seams on the upper doors',selector:{roles:['front']},axis:'horizontal',fractions:[.358,.696],tolerance:.006},
  ]};
  assert.deepEqual(verifyReferenceEvidence(source,measurements).checks.at(-1).checked,[.358,.696]);
  source.panels[0].max[0]=330;source.panels[1].min[0]=334;
  assert.throws(()=>verifyReferenceEvidence(source,measurements),/шов 1/u);
});

test('matches every visible lower field at the physical sink worktop and excludes added fields',()=>{
  const factory=[part('tap','appliance-envelope',[140,890,100],[540,911,440])];
  factory[0].name='Мойка';
  const source=scene([
    part('worktop','countertop',[0,880,0],[1200,900,620]),
    part('anchor','side-r',[1201,0,0],[1219,2250,620]),
    part('drawer-top','drawer-front',[2,492,0],[598,878,18]),
    part('drawer-bottom','drawer-front',[2,102,0],[598,486,18]),
    part('door','front',[602,102,0],[1198,878,18]),
  ],factory);
  source.materials[0].name='Матовая эмаль';
  for(const panel of source.panels.slice(2))panel.milling=[{path:[1],profile:[[0,2]]}];
  const expected={rules:[{label:'frontage'}],features:[{type:'frontage',label:'Visible contour',
    selector:{roles:['front','drawer-front']},anchor:{roles:['appliance-envelope'],name:'мойка'},
    worktops:{roles:['countertop']},directionAnchor:{roles:['side-r'],at:[null,[900,1800],null]},
    finish:'эмаль',milling:1,minimumIoU:.85,extraVisibleArea:.015,hidden:[[.8,.5,1,1]],
    fields:[{label:'top',role:'drawer-front',rect:[0,0,.5,.5]},{label:'bottom',role:'drawer-front',rect:[0,.5,.5,1]},
      {label:'door',role:'front',rect:[.5,0,1,1]}],
  }]};
  assert.deepEqual(verifyReferenceEvidence(source,expected).checks.at(-1).checked.map(check=>check.part),
    ['drawer-top','drawer-bottom','door']);
  source.panels.push(part('unexpected','front',[360,240,5],[580,420,22]));
  assert.throws(()=>verifyReferenceEvidence(source,expected),/лишняя створка/u);
});
