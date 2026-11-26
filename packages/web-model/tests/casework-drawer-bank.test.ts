import sharp from 'sharp';
import { expect, it, vi } from 'vitest';
import { readObliqueDrawerBank, shouldReadDrawerBank } from '../src/casework-drawer-bank.js';
import { locateDrawerNotchPlanes, observeDrawerNotchRows, refineFrontalDrawerSeams } from '../src/casework-drawer-bank-optics.js';
import { compileFastCasework } from '../src/fast-casework.js';
import type { FastPerception } from '../src/fast-perception.js';
import { readPhotoDimensions } from '../src/photo-dimension-perception.js';
import { rectifyReferencePlane } from '../src/reference-detail.js';
import { compileScene } from '../src/scene.js';
import { modelError } from '../src/spec.js';

const brief='Сделай белую тумбу по фото. Размер корпуса 420 × 640 × 510 мм.';
const size={width:800,height:1100};

it('читает обособленный ряд с неверным именем видимых опор без потери фасадов',()=>{
  const result=readPhotoDimensions({role:'assistant',content:JSON.stringify({kind:'cabinet',subject:'Тумба',
    sources:[{image:1,role:'appearance'}],overview:{image:1,pose:'oblique',framing:'full',quad:[[110,100],[710,100],[710,980],[110,980]]},
    cabinet:{faces:[{kind:'drawer',count:5,bbox:[110,100,710,980]}],mounting:{support:'castors',basis:'Реальные колёса крепятся к дну корпуса.'}}})},[size],'json');
  expect(result.kind).toBe('cabinet');
  expect(shouldReadDrawerBank(result)).toBe(true);
  if(result.kind==='cabinet')expect(result.cabinet?.mounting).toMatchObject({support:'legs',casters:true});
});

it('сохраняет частичный силуэт при небольшом выходе за край и не обрезает сам масштабный отрезок',()=>{
  const raw={kind:'cabinet',subject:'Тумба',sources:[{image:1,role:'appearance'}],
    overview:{image:1,pose:'oblique',framing:'full',quad:[[110,410],[710,400],[710,1090],[110,1104]]},
    productEdges:[{image:1,axis:'height',from:[110,410],to:[110,1104],projection:'front-parallel'}],
    cabinet:{faces:[{kind:'drawer',count:5,repeat:'y',bbox:[110,410,510,1104]}]}};
  const read=()=>readPhotoDimensions({role:'assistant',content:JSON.stringify(raw)},[size],'json');
  expect(read()).toMatchObject({kind:'cabinet',overview:{framing:'partial',quad:[[110,410],[710,400],[710,1090],[110,1100]]},
    cabinet:{faces:[{kind:'drawer',bbox:[110,410,510,1100]}]}});
  expect(read().productEdges).toBeUndefined();
  raw.overview.quad[3][1]=1130;
  expect(read()).toMatchObject({kind:'other',recognizedKind:'cabinet',unresolved:'overview'});
});

it('связывает массив общих видов только с исходником, где находятся размеченные фасады',()=>{
  const sizes=[{width:900,height:700},{width:1580,height:2400}];
  const payload={kind:'cabinet',subject:'Тумба',sources:[{image:1,role:'appearance'},{image:2,role:'appearance'}],
    overview:[{image:1,pose:'front',framing:'full',quad:[[480,63],[730,540],[730,585],[480,585]]},
      {image:2,pose:'oblique',framing:'full',quad:[[180,1310],[650,1290],[630,2100],[178,2130]]}],
    cabinet:{faces:[{kind:'drawer',bbox:[485,66,728,206]},{kind:'drawer',bbox:[485,206,728,344]},
      {kind:'drawer',bbox:[485,344,728,539]}],mounting:{support:'casters'}}};
  const decode=()=>readPhotoDimensions({role:'assistant',content:JSON.stringify(payload)},sizes,'json');
  expect(decode()).toMatchObject({kind:'cabinet',overview:{image:1,pose:'front',framing:'partial',quad:[[485,66],[728,66],[728,539],[485,539]]},
    cabinet:{mounting:{casters:true}}});
  payload.overview[1]={...payload.overview[1],quad:[[460,55],[742,53],[745,565],[453,580]]};
  expect(decode()).toMatchObject({kind:'other',unresolved:'overview',recognizedKind:'cabinet'});
});

it('проверяет по фотографии ряд ящиков с ошибочной подписью опоры внизу и сохраняет настоящую накладку',()=>{
  const payload={kind:'cabinet',subject:'Роликовый шкафчик',sources:[{image:1,role:'appearance'}],
    overview:{image:1,pose:'front',framing:'full',quad:[[100,50],[650,50],[650,970],[100,970]]},
    cabinet:{faces:[{kind:'drawer',bbox:[100,90,650,240],count:5,pull:{kind:'recessed'}},
      {kind:'fixed',bbox:[100,850,650,970],basis:'Корпус с роликами под нижней кромкой'}],mounting:{support:'casters'}}};
  const decode=()=>readPhotoDimensions({role:'assistant',content:JSON.stringify(payload)},[size],'json');
  expect(shouldReadDrawerBank(decode())).toBe(true);
  payload.cabinet.faces[1].basis='Глухая декоративная накладка перед роликами';
  expect(shouldReadDrawerBank(decode())).toBe(false);
});

it('уточняет нижний выбранный экземпляр отдельно от неверной верхней рамки и её опор',async()=>{
  const selected='Возьми ближайший экземпляр внизу фотографии. Размер корпуса 420 × 640 × 510 мм.';
  const dimensions={width:800,height:1400};
  const data=await sharp({create:{...dimensions,channels:3,background:'#b9b9b9'}}).jpeg().toBuffer();
  const first=readPhotoDimensions({role:'assistant',content:JSON.stringify({kind:'cabinet',subject:'Тумба',
    sources:[{image:1,role:'appearance'}],overview:{image:1,pose:'oblique',framing:'full',quad:[[70,440],[335,448],[335,760],[65,745]]},
    cabinet:{faces:[{kind:'drawer',count:3,bbox:[70,445,180,745]}],
      frontCorners:{kind:'front-to-side',round:true}}})},[dimensions],'json');
  expect(shouldReadDrawerBank(first,selected)).toBe(true);
  expect(shouldReadDrawerBank(first,selected+' Радиусный переход от фасада к боковине.')).toBe(false);
  const layout:FastPerception={visualImage:1,sources:[{image:1,role:'appearance'}],blocks:[{id:'body',kind:'cabinet',
    bbox:[82,314,418,543],faces:[{kind:'drawer',count:3,bbox:[90,314,225,539]}],frontCorners:{kind:'front-to-side',round:true}}],
    accessories:[{id:'old-shelf',parentId:'body',kind:'shelf',bbox:[85,466,230,481]}]};
  const call=vi.fn(async()=>({role:'assistant' as const,content:JSON.stringify({count:3,facadeQuad:[[124,690],[262,678],[252,1057],[120,1042]],
    cabinetBounds:[120,677,465,1059],bodyCorner:'straight',seams:[.25,.58],grip:'top-notch',support:'castors',supportHeightRatio:.075,
    basis:'Три коробки ближайшей тумбы, виден стык плоскостей и ролики.'})}));
  const normalized=await readObliqueDrawerBank({text:selected,images:[{mimeType:'image/jpeg',data:data.toString('base64')}],current:null,history:[]},
    layout,[dimensions],{session:'chosen-bottom',deadline:Infinity,call});
  expect(call).toHaveBeenCalledTimes(1);
  expect(normalized?.blocks[0]).toMatchObject({bbox:[150,484,581,756],mounting:{support:'legs',casters:true}});
  expect(normalized?.blocks[0]?.frontCorners).toBeUndefined();
  expect(normalized?.accessories).toEqual([]);
});

it('извлекает разные высоты из повторяющихся выемок и отделяет центральный вырез от полного шва',async()=>{
  const made=(closed:boolean)=>{
    const width=240,height=700,bytes=Buffer.alloc(width*height,155);
    const rows=[0,88,177,342,508];
    for(const y0 of rows)for(let y=y0;y<y0+19;y++)bytes.fill(18,y*width+(closed?83:5),y*width+(closed?161:230));
    return sharp(bytes,{raw:{width,height,channels:1}}).png().toBuffer();
  };
  const result=await observeDrawerNotchRows(await made(true),5);
  expect(result?.seams).toHaveLength(4);
  const gaps=[0,...result!.seams,1].slice(1).map((y,i)=>y-[0,...result!.seams][i]);
  expect(Math.max(...gaps.slice(0,2))).toBeLessThan(Math.min(...gaps.slice(2)));
  expect(await observeDrawerNotchRows(await made(false),5)).toBeUndefined();
});

it('локализует ряд выемок на светлом лице даже когда грубая рамка включает боковину',async()=>{
  const width=550,height=740;
  const make=async(seams:boolean)=>{
    const pixels=Buffer.alloc(width*height,184);
    for(let y=0;y<height;y++)pixels.fill(213,y*width+320,y*width+width);
    for(const y0 of [103,185,272,413,548])for(let y=y0;y<y0+18;y++){
      const middle=Math.round(176-y*.05), half=seams?220:27;
      pixels.fill(21,y*width+Math.max(0,middle-half),y*width+middle+half);
    }
    return sharp(pixels,{raw:{width,height,channels:1}}).png().toBuffer();
  };
  const bytes=await make(false),area=[15,45,520,725] as const;
  expect(await locateDrawerNotchPlanes(await make(true),area,5)).toEqual([]);
  const [face]=await locateDrawerNotchPlanes(bytes,area,5);
  expect(face).toBeDefined();
  const pixels=await rectifyReferencePlane(bytes,face.map(([x,y])=>[1000*x/width,1000*y/height]));
  const observed=await observeDrawerNotchRows(pixels!,5);
  const span=[0,...observed!.seams,1];
  expect(span.slice(1,3).map((p,i)=>p-span[i]).every(d=>d<.19)).toBe(true);
  expect(span.slice(3).map((p,i)=>p-span[i+2]).every(d=>d>.20)).toBe(true);
});

it('нормализует вид с широкой боковиной в пять независимых фасадов с реальными контурами и роликами',async()=>{
  const data=await sharp({create:{...size,channels:3,background:'#b9b9b9'}}).jpeg().toBuffer();
  const layout:FastPerception={visualImage:1,sources:[{image:1,role:'appearance'}],blocks:[{id:'shell',name:'Тумба',kind:'cabinet',
    bbox:[150,110,850,880],faces:[{kind:'drawer',count:5,bbox:[150,110,390,880]}]}],
    accessories:[{id:'old-rollers',kind:'panel',parentId:'shell',bbox:[155,869,835,924],basis:'Видимые ролики'}]};
  const call=vi.fn(async()=>({role:'assistant' as const,content:JSON.stringify({count:5,facadeQuad:[[150,135],[320,125],[315,955],[145,960]],
    seams:[.135,.27,.51,.76],grip:'top-notch',notchWidthRatio:.34,notchDropRatio:.16,support:'casters',supportHeightRatio:.083,
    basis:'Фасады в одном ряду по высоте, верхние ниже. Вверху каждого фасада вырез. Видны ролики.'})}));
  const normalized=await readObliqueDrawerBank({text:brief,images:[{mimeType:'image/jpeg',data:data.toString('base64')}],current:null,history:[]},
    layout,[size],{session:'stack',deadline:Infinity,call});
  expect(call).toHaveBeenCalledTimes(1);
  expect(normalized?.accessories).toHaveLength(0);
  const made=compileFastCasework({layout:normalized!,brief,requestText:brief});
  const scene=compileScene(made.spec);
  const fronts=scene.panels.filter(panel=>panel.role==='drawer-front').sort((a,b)=>b.max[1]-a.max[1]);
  const heights=fronts.map(panel=>panel.max[1]-panel.min[1]);
  expect(fronts).toHaveLength(5);
  expect(Math.max(...heights.slice(0,2))).toBeLessThan(Math.min(...heights.slice(2)));
  expect(fronts.every(panel=>panel.contours?.[0].some(segment=>segment.type==='arc'))).toBe(true);
  expect(scene.motions?.filter(motion=>motion.kind==='drawer')).toHaveLength(5);
  expect(new Set(scene.solids?.filter(solid=>/^Колесо/.test(solid.name)).map(solid=>solid.groupId)).size).toBe(4);
  expect(scene.solids?.filter(part=>part.role==='handle')??[]).toHaveLength(0);
  expect(made.spec.modules[0]).toMatchObject({width:420,height:640,depth:510,plinth:0,boardMaterial:'board-white'});
  expect(scene.bounds.min[1]).toBeCloseTo(0,2);
});

it('размещает вкладные ящики в настоящем проёме и сохраняет перекрывающий фасад по прямому указанию',()=>{
  const layout:FastPerception={visualImage:1,sources:[{image:1,role:'appearance'}],blocks:[{id:'body',kind:'cabinet',
    bbox:[100,100,900,900],drawerBank:{image:1,facadeQuad:[[80,100],[640,100],[640,730],[80,730]],regions:[],
      seams:[.2,.48],frontFit:'inset',basis:'У фронта видны передние торцы корпуса вокруг подвижных фасадов.'},
    faces:[{kind:'drawer',bbox:[100,100,900,260]},{kind:'drawer',bbox:[100,260,900,484]},{kind:'drawer',bbox:[100,484,900,900]}]}],accessories:[]};
  const compile=(instructions:string)=>compileScene(compileFastCasework({layout,brief,requestText:instructions||brief}).spec);
  const shape=compile('');
  const sides=shape.panels.filter(part=>part.role==='side-l'||part.role==='side-r').sort((a,b)=>a.min[0]-b.min[0]);
  const faces=shape.panels.filter(part=>part.role==='drawer-front');
  expect(sides.map(part=>part.min[2])).toEqual([0,0]);
  expect(faces.every(part=>part.min[0]>sides[0].max[0]&&part.max[0]<sides[1].min[0])).toBe(true);
  expect(Math.min(...faces.map(part=>part.min[1]))).toBeGreaterThan(shape.panels.find(part=>part.role==='bottom')!.max[1]);
  expect(Math.max(...faces.map(part=>part.max[1]))).toBeLessThan(shape.panels.find(part=>part.role==='top')!.min[1]);
  expect(shape.motions?.filter(motion=>motion.kind==='drawer')).toHaveLength(3);
  expect(shape.bounds.max).toEqual([420,640,510]);
  const overlay=compile('Накладные фасады.');
  expect(overlay.panels.filter(part=>part.role==='side-l'||part.role==='side-r').every(part=>part.min[2]>0)).toBe(true);
  expect(overlay.panels.filter(part=>part.role==='drawer-front').every(part=>part.min[0]<sides[0].max[0])).toBe(true);
  expect(overlay.bounds.max).toEqual(shape.bounds.max);
});

it('измеряет подтверждённые швы и верхние выемки перед запросом уточнения',async()=>{
  const size={width:640,height:840},pixels=Buffer.alloc(size.width*size.height,180);
  for(const y0 of [116,198,282,403,529])for(let y=y0;y<y0+16;y++)pixels.fill(22,y*size.width+274,y*size.width+353);
  for(let y=651;y<685;y++)pixels.fill(93,y*size.width+156,y*size.width+463);
  const source=await sharp(pixels,{raw:{...size,channels:1}}).png().toBuffer();
  const xy=(x:number,y:number)=>[x/size.width*1000,y/size.height*1000] as const;
  const box=(l:number,t:number,r:number,b:number):[number,number,number,number]=>[...xy(l,t),...xy(r,b)].map(Math.round) as [number,number,number,number];
  const layout:FastPerception={visualImage:1,sources:[{image:1,role:'appearance'}],accessories:[
    {id:'alias',parentId:'body',kind:'shelf',bbox:box(160,100,460,120),basis:'Верхняя плита закрытого корпуса'},
    {id:'real-tray',parentId:'body',kind:'shelf',bbox:box(160,100,460,120),basis:'Отдельная съёмная полка',depthMm:130},
    {id:'casters',parentId:'body',kind:'shelf',bbox:box(160,557,460,603),basis:'Подвижные роликовые опоры'},
  ],blocks:[{id:'body',kind:'cabinet',
    bbox:box(160,100,460,700),mounting:{support:'legs',casters:true,evidence:'visual'},
    faces:[116,248,379,511].map(y=>({kind:'drawer',bbox:box(166,y,450,y+130),pull:{kind:'recessed',form:'recess'}}))}]};
  const call=vi.fn().mockRejectedValue(modelError('MODEL_INVALID','Рамка декодера не читается.'));
  const corrected=await readObliqueDrawerBank({text:'Тумба на роликах. Корпус 360 × 700 × 580 мм.',current:null,history:[],
    images:[{mimeType:'image/png',data:source.toString('base64')}]},layout,[size],{session:'optical-recovery',deadline:Infinity,call});
  expect(call).not.toHaveBeenCalled();
  expect(corrected?.blocks[0].faces).toHaveLength(5);
  expect(corrected?.blocks[0].faces.every(face=>face.pull?.throughNotch)).toBe(true);
  expect(corrected?.accessories.map(part=>part.id)).toEqual(['real-tray']);
});

it('при недостатке видимых швов сохраняет типизированный отказ единственного уточнения',async()=>{
  const data=await sharp({create:{...size,channels:3,background:'#b9b9b9'}}).png().toBuffer();
  const layout:FastPerception={visualImage:1,sources:[{image:1,role:'appearance'}],accessories:[],blocks:[{id:'carcase',kind:'cabinet',
    bbox:[180,95,690,850],mounting:{support:'legs',casters:true,evidence:'visual'},faces:[
      {kind:'drawer',bbox:[180,95,690,272],pull:{kind:'recessed'}},{kind:'drawer',bbox:[180,272,690,540],pull:{kind:'recessed'}},
      {kind:'drawer',bbox:[180,540,690,850],pull:{kind:'recessed'}}]}]};
  const failed=modelError('MODEL_INVALID','Ответ о физическом положении ящиков не читается.');
  const call=vi.fn().mockRejectedValue(failed);
  const result=readObliqueDrawerBank({text:'Тумба на роликах. Корпус 485 × 675 × 490 мм.',current:null,history:[],
    images:[{mimeType:'image/png',data:data.toString('base64')}]},layout,[size],{session:'invalid-optical',deadline:Infinity,call});
  await expect(result).rejects.toBe(failed);
  expect(call).toHaveBeenCalledTimes(1);
});

it('привязывает деление к цельным швам и нижнему шву фасада, а не к краю кадрировки',async()=>{
  const width=280,height=700,texture=Buffer.alloc(width*height,175),physical=[28,117,208,343,480,615];
  for(const y of physical)for(const offset of [0,1,2])texture.fill(20,(y+offset)*width,(y+offset+1)*width);
  for(const y of physical.slice(0,-1))for(let row=y+4;row<y+19;row++)texture.fill(23,row*width+95,row*width+185);
  const data=await sharp(texture,{raw:{width,height,channels:1}}).png().toBuffer();
  const draft={count:5,seams:[.146,.300,.520,.735],topRatio:34/700,bottomRatio:633/700,bottomConfirmed:true,
    centers:[] as [number,number][],notchWidth:.33,notchDepth:.027};
  const resolved=await refineFrontalDrawerSeams(data,draft);
  expect(Math.abs(resolved.bottomRatio*700-616)).toBeLessThanOrEqual(2);
  const goal=physical.slice(1,-1).map(value=>(value-28)/(615-28));
  expect(Math.max(...resolved.seams.map((value,i)=>Math.abs(value-goal[i])))).toBeLessThan(.01);
});
