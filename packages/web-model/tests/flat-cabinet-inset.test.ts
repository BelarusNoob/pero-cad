import sharp from 'sharp';
import { expect, it, vi } from 'vitest';
import { flatCabinetElevation } from '../src/flat-cabinet-elevation.js';
import { applyFastCabinetEdit } from '../src/fast-cabinet-edit.js';
import { applySurfaceColor } from '../src/surface-color-edit.js';
import { compileWebModel } from '../src/index.js';
import { readGlbTriangles } from '../src/glb-artifact.js';
import { verifyGlbParts } from '../src/verify-glb.js';
import { verifyB3dParts } from '../src/verify-b3d.js';
import type { StepContext } from '../src/model-steps.js';
import { exportB3dBytesForTest, hasB3dExporter } from './b3d-test-helper.js';

const brief='Шкаф шириной 600, высотой 720 и глубиной 400 мм. Распашные двери по эскизу. Внутри одна общая полка, '+
  'без перегородок, ящиков, цоколя и столешницы. Корпус ЛДСП 16 мм, накладная спинка ХДФ 3 мм.';

async function sketch(doors:number, frame=8) {
  const rect=(x:number,y:number,w:number,h:number,color:string)=>'<rect x="'+x+'" y="'+y+'" width="'+w+'" height="'+h+'" fill="'+color+'"/>';
  const parts=[rect(0,0,360,420,'#faf8f2'),rect(30,30,300,360,'#313733'),
    rect(30+frame,30+frame,300-2*frame,360-2*frame,'#faf8f2')];
  const start=31+frame, pitch=(300-2*(frame+1)-(doors-1)*6)/doors;
  for(let i=0;i<doors;i++){
    const x=Math.round(start+i*(pitch+6)), w=Math.round(pitch), h=360-2*(frame+1);
    parts.push(rect(x,start,w,h,'#353c36'),rect(x+3,start+3,w-6,h-6,'#ddd4bd'),
      rect(x+(i%2===0?w-18:13),189,5,39,'#313733'));
  }
  return await sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="360" height="420">'+parts.join('')+'</svg>')).png().toBuffer();
}

async function build(doors:number, frame?:number) {
  const image=await sketch(doors,frame);
  const call=vi.fn<StepContext['call']>().mockResolvedValue({content:JSON.stringify({leaves:doors,handles:doors})});
  const result=await flatCabinetElevation({text:brief,images:[{name:'Эскиз',mimeType:'image/png',data:image.toString('base64')}],
    current:null,history:[]},{roles:['layout'],notes:[],views:[],hints:[],sizes:[{width:360,height:420}]},
    {session:'local-image',deadline:Infinity,call});
  expect(call).toHaveBeenCalledTimes(1);
  if(result?.kind!=='propose')throw Error('Эскиз не собрался.');
  return result.spec;
}

const isCarcass=(role:string)=>['side-l','side-r','top','bottom'].includes(role);

it.each([2,3])('строит темную рамку, %i вкладные створки и отдельный контурный кант', async doors=>{
  const spec=await build(doors), {scene,glb}=compileWebModel(spec);
  const color=(id:string)=>scene.materials.find(item=>item.id===id)?.color;
  const front=scene.panels.filter(p=>p.role==='front'), rings=scene.panels.filter(p=>p.role==='front-trim');
  expect(front).toHaveLength(doors);
  expect(rings).toHaveLength(doors);
  expect(scene.panels.filter(p=>p.role==='shelf')).toHaveLength(1);
  const parts=scene.panels.filter(p=>isCarcass(p.role));
  expect(parts).toHaveLength(4);
  for(const p of parts){
    expect(color(p.materialId)).toBe('#313733');
    expect(p.min[2]).toBe(0);
    const axis=p.role.startsWith('side')?0:1;
    expect(p.max[axis]-p.min[axis]).toBe(16);
  }
  for(const [i,rim] of rings.entries()){
    expect(color(rim.materialId)).toBe('#353c36');
    expect(color(front[i].materialId)).toBe('#ddd4bd');
    expect(rim.contours).toHaveLength(2);
    expect(rim.min[0]).toBeGreaterThan(16);
    expect(rim.max[0]).toBeLessThan(584);
    expect(rim.min[1]).toBeGreaterThan(16);
    expect(rim.max[1]).toBeLessThan(704);
    expect(front[i].min[2]).toBe(rim.min[2]);
    expect(front[i].max[2]).toBe(rim.max[2]);
    expect(front[i].min[0]-rim.min[0]).toBeCloseTo(6);
    const match=scene.motions?.filter(m=>m.tracks.some(t=>t.partIds.includes(rim.id)));
    expect(match).toHaveLength(1);
    const track=match![0].tracks[0];
    expect(track.partIds).toContain(front[i].id);
    expect(track.partIds).toContain(front[i].id+'-handle/bar');
    if(track.type!=='hinge')throw Error('Ожидалась распашная створка.');
    expect(track.pivot[0]).toBe(i%2===0?rim.min[0]:rim.max[0]);
  }
  expect(scene.motionWarnings).toBeUndefined();
  verifyGlbParts(glb,scene);
  if(hasB3dExporter)verifyB3dParts(exportB3dBytesForTest(scene),scene);
});

it('оставляет тёмный корпус, кант и привязки ручек после локальной перекраски и расширения шкафа', async ()=>{
  const start=await build(3), before=compileWebModel(start).scene;
  const painted=applySurfaceColor({text:'Перекрась только дверцы в цвет #708070, остальное оставь прежним.',
    images:[],current:start,history:[]});
  if(painted?.kind!=='propose')throw Error('Ожидалась локальная перекраска.');
  const resized=applyFastCabinetEdit({text:'Увеличь ширину этого же шкафа до 800 мм и добавь ещё одну полку. '+
    'Высоту, глубину, фасады и материалы сохрани.',images:[],current:painted.spec,history:[]});
  if(resized?.kind!=='propose')throw Error('Ожидалась локальная размерная правка.');
  expect(resized.spec.modules[0]).toMatchObject({width:800,height:720,depth:400,shelves:2,
    hingeSides:start.modules[0].hingeSides,doorPullPositions:start.modules[0].doorPullPositions,insetDoors:start.modules[0].insetDoors});
  const after=compileWebModel(resized.spec).scene;
  for(const part of after.panels.filter(p=>p.role==='front'||p.role==='front-trim'||isCarcass(p.role))){
    const tint=after.materials.find(item=>item.id===part.materialId)?.color;
    expect(tint).toBe(part.role==='front'?'#708070':part.role==='front-trim'?'#353c36':'#313733');
    expect(part.min[2]).toBe(0);
  }
  expect(after.panels.filter(p=>p.role==='front-trim').map(p=>p.id)).toEqual(before.panels.filter(p=>p.role==='front-trim').map(p=>p.id));
  expect(after.motionWarnings).toBeUndefined();
});

it('разводит ручки соседних вкладных дверей при одновременном открывании', async ()=>{
  const {scene,glb}=compileWebModel(await build(3));
  const [,left,right]=scene.motions!;
  const [a,b]=[left.tracks[0],right.tracks[0]];
  if(a.type!=='hinge'||b.type!=='hinge')throw Error('Ожидались одноосные петли.');
  const split=(a.pivot[0]+b.pivot[0])/2;
  const angles=new Map([[left.id,1],[right.id,1]]);
  const opened=[...readGlbTriangles(glb,scene,angles)];
  for(const [motion,sign] of [[left,-1],[right,1]] as const){
    const grip=opened.filter(t=>t.partId===motion.id+'-handle/bar');
    expect(grip.length).toBeGreaterThan(0);
    expect(grip.every(t=>t.triangle.every(point=>sign*(point[0]-split)>.05))).toBe(true);
  }
});

it('оставляет однослойный эскиз с тонкой обводкой на прежнем пути', async ()=>{
  const spec=await build(2,2);
  expect(spec.modules[0].insetDoors).toBeUndefined();
  expect(compileWebModel(spec).scene.panels.some(p=>p.role==='front-trim')).toBe(false);
});
