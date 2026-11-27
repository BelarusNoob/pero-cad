import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { z } from 'zod';
import { facadeQuadSchema } from './casework-front-relief.js';
import { requestedDrawerFrontFit } from './casework-front-fit.js';
import { requestsCabinetBodyOnly } from './casework-mount-datum.js';
import { describedCaseworkSurface } from './casework-photo-surfaces.js';
import { readPhotoCasterPlacement } from './casework-caster-optics.js';
import { locateDrawerNotchPlanes, observeDrawerNotchRows, refineFrontalDrawerSeams, readBottomCarcaseRim } from './casework-drawer-bank-optics.js';
import { constructionDetailContent, localizedConstructionDetails } from './construction-photos.js';
import { readConstructionInstructions } from './construction-evidence.js';
import { explicitEnvelope } from './dimensions.js';
import type { FastImageSize, FastPerception } from './fast-perception.js';
import type { PhotoDimensionPerception } from './photo-dimension-perception.js';
import { DEFAULT_WEB_MODEL } from './model-catalog.js';
import { isProviderError } from './model-limit.js';
import { furnitureTool, readStep, type StepContext } from './model-steps.js';
import type { WebTurnInput } from './planner.js';
import { imageContent } from './reference-context.js';
import { projectReferencePlane, rectifyReferencePlane } from './reference-detail.js';
import { verifiedReferenceCounts } from './reference-intent.js';
import { checkpointKey, readTurnCheckpoint, saveTurnCheckpoint } from './validated-step-cache.js';

const operation='furniture_read_drawer_bank';
const grip=z.enum(['top-notch','top-recess','none','unclear']);
const photoBounds=z.tuple([z.number().nonnegative(),z.number().nonnegative(),z.number().positive(),z.number().positive()]);
const readingFields=z.object({
  count:z.number().int().min(3).max(12),
  facadeQuad:facadeQuadSchema,
  seams:z.array(z.number().positive().max(.99)).min(2).max(11),
  grip,
  notchWidthRatio:z.number().min(.06).max(.65).optional(),
  notchDropRatio:z.number().min(.023).max(.46).optional(),
  support:z.enum(['casters','legs','floor','wall','unclear']),
  supportHeightRatio:z.number().positive().max(.4).optional(),
  cabinetBounds:photoBounds.optional(),
  bodyCorner:z.enum(['straight','rounded','unclear']).optional(),
  coordinateSpace:z.enum(['source','crop']).optional(),
  frontFit:z.enum(['inset','overlay','unclear']).optional(),
  basis:z.string().trim().min(8).max(240),
}).strict();
const separatedRows=(value: { seams: number[] })=>
  value.seams.every((item,i,array)=>item-(array[i-1]??0)>=.035)&&1-value.seams.at(-1)!>=.035;
const reading=readingFields.refine(separatedRows);
const bodyReading=readingFields.omit({support:true,supportHeightRatio:true}).refine(separatedRows);
const tool=furnitureTool(operation,'Сверить однофасадный ряд выдвижных ящиков и отдельные опоры по увеличению исходного снимка.',reading);
const bodyTool=furnitureTool(operation,'Сверить швы и выемки выдвижных ящиков на лицевой плоскости корпуса.',bodyReading);
type Reading=z.infer<typeof reading>;
type Box=FastPerception['blocks'][number]['bbox'];

export function selectsLowerDrawerBank(brief:string) {
  return /(?:ближайш\p{L}*|нижн\p{L}*)\s+(?:экземпляр|предмет|образец|тумб|комод|шкаф)\p{L}*[^.!?\n]{0,36}(?:внизу|нижн\p{L}*\s+част\p{L}*|(?:на\s+)?передн\p{L}*\s+план\p{L}*)|\b(?:nearest|lowest|bottom)\b[^.!?\n]{0,36}\b(?:unit|cabinet|chest|piece)\b[^.!?\n]{0,25}\b(?:bottom|foreground)\b/iu.test(brief);
}

export function shouldReadDrawerBank(result:PhotoDimensionPerception,brief=''):boolean {
  if(result.kind!=='cabinet'||!result.cabinet?.faces.length)return false;
  const faces=result.cabinet.faces, drawers=faces.filter(face=>face.kind==='drawer');
  const total=drawers.reduce((count,face)=>count+(face.count??1),0);
  if(total<3||total>12)return false;
  const literal=readConstructionInstructions(brief);
  if(literal.frontCorners?.kind==='front-to-side')return false;
  if(requestsCabinetBodyOnly(brief))return !!drawerElevation(faces,brief);
  const castors=literal.mounting?.casters===true||result.cabinet.mounting?.casters===true;
  if(drawers.length!==faces.length){
    const y=result.overview.quad.map(point=>point[1]), lower=Math.min(...y)+.68*(Math.max(...y)-Math.min(...y));
    const canBeSupport=faces.filter(face=>face.kind!=='drawer').every(face=>face.kind==='fixed'&&face.bbox[1]>=lower&&
      /ролик|кол[её]с|cast[eo]r|wheel/iu.test(face.basis??'')&&!/глух\p{L}*\s+(?:фасад|панел)|накладк|цокол/iu.test(face.basis??''));
    if(!castors||!canBeSupport||/цокол|глух\p{L}*\s+(?:фасад|панел)|декоративн\p{L}*\s+наклад/iu.test(brief))return false;
  }
  if(literal.mounting?.casters===true||result.cabinet.mounting?.casters===true||selectsLowerDrawerBank(brief))return true;
  if(result.overview.pose!=='oblique'||result.cabinet.frontCorners?.kind==='front-to-side')return false;
  const outer=Math.max(...result.overview.quad.map(p=>p[0]))-Math.min(...result.overview.quad.map(p=>p[0]));
  const front=Math.max(...drawers.map(face=>face.bbox[2]))-Math.min(...drawers.map(face=>face.bbox[0]));
  return front<outer*.73||drawers.length===1&&(drawers[0].count??1)>2;
}

type DrawerField = {kind:string;bbox:Box;basis?:string;pull?:unknown};
function drawerElevation(faces: readonly DrawerField[],brief:string): { bottomRim?: Box } | undefined {
  const moving=faces.filter(face=>face.kind==='drawer');
  if(!moving.length)return;
  const [l,t,r,b]=bounds(moving.map(face=>face.bbox));
  const authoredFascia=/(?:глух\p{L}*\s+(?:фасад|панел)|фальш[- ]?панел|декоративн\p{L}*\s+(?:наклад|полос)|(?:фиксированн|неподвижн|отдельн)\p{L}*\s+(?:(?:верхн|нижн|боков)\p{L}*\s+)?(?:наклад|полос|планк|фасад|панел)|цокол)/iu;
  const baseEdge=/(?:кромк|торц|гран)\p{L}*\s+(?:днищ|дна)|нижн\p{L}*\s+(?:кромк|торц|гран|планк|плит|перемычк|обвязк)\p{L}*\s+(?:закрыт\p{L}*\s+)?(?:корпус|каркас)\p{L}*/iu;
  let bottomRim: Box | undefined;
  for(const face of faces){
    if(face.kind==='drawer')continue;
    if(face.kind!=='fixed'||face.pull||authoredFascia.test(brief)||authoredFascia.test(face.basis??''))return;
    const basis=face.basis??'', textTop=describedCaseworkSurface(basis)==='top'||
      /(?:кромк|торц|гран)\p{L}*\s+(?:верхн\p{L}*\s+)?(?:крышк|плит)\p{L}*/iu.test(basis);
    const [x,y,u,v]=face.bbox;
    if(Math.min(u,r)-Math.max(x,l)<(r-l)*.72)return;
    if(textTop&&v-y<=(b-t)*.065&&v<=t+(b-t)*.012&&t-y<=(b-t)*.09)continue;
    if(bottomRim||!baseEdge.test(basis)||v-y>(b-t)*.085||Math.abs(y-b)>(b-t)*.018||v-b>(b-t)*.10)return;
    bottomRim=face.bbox;
  }
  return {bottomRim};
}

function decode(raw:unknown,bodyOnly=false):Reading {
  const data=typeof raw==='string'?JSON.parse(raw.trim().replace(/^```(?:json)?\s*|\s*```$/giu,'')):raw;
  const body=data&&typeof data==='object'&&!Array.isArray(data)?data as Record<string,unknown>:{};
  const number=(value:unknown)=>typeof value==='string'&&/^\d+(?:[.,]\d+)?$/u.test(value.trim())?Number(value.replace(',','.')):value;
  const seams=Array.isArray(body.seams)?body.seams.map(number):undefined;
  const front = { count:number(body.count), facadeQuad:body.facadeQuad, seams:seams&&seams.every(value=>typeof value==='number'&&value>1&&value<100)?
    seams.map(value=>Number(value)/100):seams, grip:body.grip,
    notchWidthRatio:number(body.notchWidthRatio),notchDropRatio:number(body.notchDropRatio),
    cabinetBounds:Array.isArray(body.cabinetBounds)?body.cabinetBounds.map(number):undefined,bodyCorner:body.bodyCorner,
    coordinateSpace:body.coordinateSpace,frontFit:body.frontFit,
    basis:typeof body.basis==='string'?body.basis.slice(0,240):body.basis };
  if(bodyOnly)return {...bodyReading.parse(front),support:'unclear'};
  return reading.parse({...front,support:typeof body.support==='string'&&/^(?:castors?|wheels?)$/iu.test(body.support)?'casters':body.support,
    supportHeightRatio:number(body.supportHeightRatio)});
}

const center=(box:Box,dimension:0|1)=>(box[dimension]+box[dimension+2])/2;
const bounds=(list:readonly Box[]):Box=>[Math.min(...list.map(b=>b[0])),Math.min(...list.map(b=>b[1])),
  Math.max(...list.map(b=>b[2])),Math.max(...list.map(b=>b[3]))];

const normalize=(box:Box,size:FastImageSize):Box=>box.map((value,i)=>Math.round(1000*value/(i%2?size.height:size.width))) as Box;

function validPlane(read:Reading,frame:Box,size:FastImageSize,minimumHeight:number) {
  const box=normalize(bounds(read.facadeQuad.map(([x,y]):Box=>[x,y,x,y])),size);
  const [l,t,r,b]=box, w=frame[2]-frame[0], h=frame[3]-frame[1];
  const outer=read.cabinetBounds&&normalize(read.cabinetBounds,size);
  if(outer&&(outer.some(v=>v<0||v>1000)||outer[2]<=outer[0]||outer[3]<=outer[1]||
      l<outer[0]-w*.14||r>outer[2]+w*.14||t<outer[1]-h*.11||b>outer[3]+h*.11))return false;
  return read.facadeQuad.every(([x,y])=>x>=0&&x<size.width&&y>=0&&y<size.height)&&r-l>w*.08&&b-t>minimumHeight&&
    l>=frame[0]-w*.22&&r<=frame[2]+w*.22&&t>=frame[1]-h*.18&&b<=frame[3]+h*.18;
}

type CameraRows=NonNullable<Awaited<ReturnType<typeof observeDrawerNotchRows>>>;

async function rowsInFrontalCase(bytes:Buffer,outer:Box,size:FastImageSize,nominal:number,expected?:number) {
  const [l,t,r,b]=outer,w=r-l,h=b-t,ratio=w/h/nominal;
  if(ratio<.72||ratio>1.32)return;
  const evidence:{plane:Reading['facadeQuad'];rows:CameraRows;end:number}[]=[];
  for(const bottom of [.074,.028,-.025,-.066])for(const [left,right,top] of [[.10,.038,.004],[.076,.025,.012]]){
    const x=l+w*left,u=r-w*right,y=t+h*top,v=Math.min(size.height-1,b-h*bottom);
    const plane:Reading['facadeQuad']=[[x,y],[u,y],[u,v],[x,v]];
    const call=await rectifyReferencePlane(bytes,plane.map(([x,y])=>[1000*x/size.width,1000*y/size.height]));
    const openings=call&&await observeDrawerNotchRows(call,expected);
    const rows=call&&openings&&await refineFrontalDrawerSeams(call,openings);
    if(rows?.bottomConfirmed&&rows.topRatio<.085&&rows.bottomRatio>.83){
      const delimiters=[0,...rows.seams,1],heights=delimiters.slice(1).map((end,i)=>end-delimiters[i]);
      if(heights.at(-1)!>=Math.min(...heights.slice(0,-1))*.78)evidence.push({plane,rows,end:y+(v-y)*rows.bottomRatio});
    }
  }
  // The overview may end at the lower fascia or include the wheels. Never
  // turn the end of a crop into the last drawer's physical closing edge.
  return evidence.find((set,i)=>evidence.slice(i+1).some(other=>other.rows.count===set.rows.count&&
    Math.abs(other.end-set.end)<Math.max(2,h*.012)&&other.rows.seams.every((position,j)=>Math.abs(position-set.rows.seams[j])<.023)));
}

/** Read the actual facade plane on an oblique image; never turn the photographed side panel into a second bay. */
export async function readObliqueDrawerBank(input:WebTurnInput, layout:FastPerception, sizes:readonly FastImageSize[],ctx:StepContext) {
  const [body]=layout.blocks, image=layout.visualImage, target=input.images[image-1], size=sizes[image-1];
  if(layout.blocks.length!==1||!target||!size)return;
  const bodyOnly=requestsCabinetBodyOnly(input.text);
  const elevation=bodyOnly?drawerElevation(body.faces,input.text):undefined;
  if(bodyOnly&&!elevation)return;
  const [l,t,r,b]=body.bbox,w=r-l,h=b-t;
  const pixel=(box:Box):Box=>box.map((v,i)=>Math.min(i%2?size.height:size.width,Math.max(0,Math.round(v*(i%2?size.height:size.width)/1000)))) as Box;
  const front=body.faces.length?bounds(body.faces.map(face=>face.bbox)):body.bbox;
  const lower=selectsLowerDrawerBank(input.text);
  const search:Box=lower?[Math.max(0,l-w*.30),Math.max(0,Math.min(t-h*.16,420)),Math.min(1000,r+w*.76),
    Math.min(1000,b+Math.min(310,Math.max(h*.95,(1000-b)*.55)))]:body.bbox;
  const minHeight=lower?Math.min(h*.45,(search[3]-search[1])*.26):h*.45;
  const regions=lower?[pixel(search)]:[pixel([l-w*.12,t-h*.06,r+w*.08,b+h*.15]),
    ...(front[2]-front[0]<w*.78?[pixel([front[0]-w*.10,t,front[2]+w*.07,b])]:[]),
    ...(!bodyOnly?[pixel([l-w*.10,b-h*.22,r+w*.08,b+h*.20])]:[])];
  const key=checkpointKey(operation,image,target.contentHash??createHash('sha256').update(target.data).digest('hex'),regions,input.text);
  const bytes=Buffer.from(target.data,'base64'),known=explicitEnvelope(input.text),writtenCount=verifiedReferenceCounts(input.text).drawers;
  let checked=readTurnCheckpoint(key,reading);
  let local:Awaited<ReturnType<typeof rowsInFrontalCase>>;
  const examineFrontal=()=>{
    if(!known.width||!known.height)return;
    const recessed=body.faces.filter(face=>face.kind==='drawer'&&face.pull?.kind==='recessed')
      .reduce((sum,face)=>sum+(face.count??1),0);
    if(bodyOnly||recessed>=2&&(body.mounting?.casters||readConstructionInstructions(input.text).mounting?.casters===true))
      return rowsInFrontalCase(bytes,pixel(body.bbox),size,known.width/known.height,writtenCount);
  };
  if((!checked||elevation?.bottomRim)&&!lower)local=await examineFrontal();
  if(elevation?.bottomRim){
    if(!local||known.height===undefined)return;
    const [,top]=local.plane[0], [,bottom]=local.plane[3];
    const span=(bottom-top)*(local.rows.bottomRatio-local.rows.topRatio);
    if(!await readBottomCarcaseRim(bytes,local.plane,local.end,pixel(elevation.bottomRim),span/known.height))return;
  }
  if(!checked&&!local){
    const crops=await localizedConstructionDetails(input,sizes,regions.map(boundsPx=>({image,boundsPx})));
    if(!crops.length)return;
    const go=!input.modelId||input.modelId===DEFAULT_WEB_MODEL;
    const overview=await sharp(bytes,{limitInputPixels:40_000_000}).rotate().resize({width:1280,height:1280,
      fit:'inside',withoutEnlargement:true}).jpeg({quality:86}).toBuffer();
    const chosen=lower?crops[0]:undefined;
    const convert=(message:Parameters<typeof readStep>[0]):Reading=>{
      const decoded=decode(go?message.content:readStep(message,operation,z.record(z.unknown())),bodyOnly);
      if (!chosen || decoded.coordinateSpace!=='crop') return decoded;
      const [x,y,r,b]=chosen.boundsPx, {width,height}=chosen.size;
      const restore=([u,v]:[number,number]):[number,number]=>{
        if(u<0||v<0||u>width||v>height)throw Error('Point leaves the selected image crop');
        return [x+u*(r-x)/width,y+v*(b-y)/height];
      };
      const cabinet=decoded.cabinetBounds;
      return {...decoded,coordinateSpace:'source',facadeQuad:facadeQuadSchema.parse(decoded.facadeQuad.map(restore)),
        cabinetBounds:cabinet&&[...restore([cabinet[0],cabinet[1]]),...restore([cabinet[2],cabinet[3]])]};
    };
    ctx.report?.({stage:'detail',title:bodyOnly?'Уточняю видимые швы и выемки ящиков':'Уточняю реальные швы ящиков, вырезы и опоры'});
    let response:Parameters<typeof readStep>[0]|undefined;
    try{
      response=await ctx.call({session:ctx.session,deadline:Math.min(ctx.deadline,Date.now()+65_000),tools:go?[]:[bodyOnly?bodyTool:tool],retryConnection:false,
      ...(go?{jsonObject:true,outputValidator:{operation,validate:message=>validPlane(convert(message),search,size,minHeight)}}:{forceTool:operation}),
      messages:[{role:'system',content:[
        lower?'Заказчик явно выбрал ближний предмет внизу. Сначала найди его на широком фрагменте. Предварительная рамка может охватывать ДРУГОЙ экземпляр. '+
          (bodyOnly?'Привяжи все координаты только к выбранному нижнему переднему предмету.':
          'Сравни предметы и привяжи все координаты и опоры только к выбранному нижнему переднему предмету.'):
          'Смотри на выбранный пользователем один предмет. Ящики соседнего или верхнего выставочного образца не входят в него.',
        'Лицевая плоскость состоит из почти вертикальной узкой стороны, на которой находятся ящики. Гладкая наклонно уходящая боковина не является фасадом.',
        'Определи четыре угла всего фасадного ряда: слева сверху, справа сверху, справа снизу, слева снизу. Порядок сохраняй. Обязательно проверь границы на чистом общем фото и на крупных фрагментах.',
        'Измерь уровни каждого настоящего горизонтального шва ящиков как долю от верха до низа ВСЕХ фасадов на лицевой плоскости. В seams передай строго возрастающие числа 0…1, без границ 0 и 1. Не делай ящики одинаковыми по высоте, если сверху читается короткая группа, а ниже длинная.',
        'Центральная открытая выемка насквозь по верхней кромке даёт grip=top-notch. Глухая выборка сверху даёт top-recess. Не путай их с наружной ручкой или простой тёмной щелью. Если выемки одинаковы, оцени notchWidthRatio от ширины отдельного фасада и notchDropRatio от высоты отдельного фасада.',
        ...(!bodyOnly?['Посмотри на основание именно этого предмета. Роликовые опоры — support=casters. Если видно место контакта колеса с той же опорной поверхностью, оцени supportHeightRatio (от просвета к высоте корпуса), иначе пропусти.']:[]),
        bodyOnly?'В cabinetBounds=[left,top,right,bottom] отметь наружный корпус с видимой боковиной. Нижняя граница заканчивается на днище. В bodyCorner оцени только стык внешних плоскостей корпуса (straight, rounded или unclear).':
          'В cabinetBounds=[left,top,right,bottom] отметь наружный корпус с видимой боковиной, без колёс и тени. В bodyCorner оцени только стык внешних плоскостей корпуса (straight, rounded или unclear), а не форму вырезов ящиков.',
        'Укажи frontFit=inset только если видны передние торцы каркаса с обеих сторон и сверху/снизу вокруг подвижных фасадов. Если фасады на фото перекрывают эти торцы, frontFit=overlay. При неполном обзоре frontFit=unclear.',
        chosen?'Укажи facadeQuad и cabinetBounds в пикселях первого крупного кадра. Верни coordinateSpace="crop"; исходные координаты восстановит сервер.':
          'Укажи facadeQuad и cabinetBounds в исходных пикселях.',
        'Игнорируй ценники, наклейки, соседние товары. Напиши короткую basis по наблюдаемым признакам и верни один JSON с count, facadeQuad, seams, grip'+
          (bodyOnly?', frontFit':', support')+' и необязательными долями.'
      ].join('\n')},{role:'user',content:[{type:'text',text:'Задание: '+input.text+'\nИсходное фото №'+image+' '+size.width+'×'+size.height},
        ...(chosen?[{type:'text',text:'Первый кадр — деталь этого же фото '+chosen.size.width+'×'+chosen.size.height+
          ' пикс., зона обследования '+JSON.stringify(chosen.boundsPx)+' исходника. При отсчёте от левого верхнего угла детали координаты начинаются с 0.'},imageContent(chosen.file),
          {type:'text',text:'Второй кадр — тот же снимок целиком, только для выбора экземпляра.'},imageContent({mimeType:'image/jpeg',data:overview.toString('base64')})]:
          [{type:'text',text:'Первый снимок уменьшен для контекста. Предварительная рамка 0…1000 '+JSON.stringify(body.bbox)+'; она может включать боковину.'},
          imageContent({mimeType:'image/jpeg',data:overview.toString('base64')}),...constructionDetailContent(crops,[image])])]}]},'detail','split');
    }catch(error){
      if(!isProviderError(error)||error.code!=='MODEL_INVALID')throw error;
      local=await examineFrontal();
      if(!local)throw error;
    }
    if(response){
      try{checked=convert(response);}catch{ /* An independently recovered source geometry can still finish this read. */ }
      if(checked&&validPlane(checked,search,size,minHeight))await saveTurnCheckpoint(key,checked);
      else checked=undefined;
    }
  }
  if(!checked&&!local)local=await examineFrontal();
  if(local)checked={count:local.rows.count,facadeQuad:local.plane,seams:local.rows.seams,grip:'top-notch',support:bodyOnly?'unclear':'casters',
    basis:'Две кадрировки исходного фронта подтвердили одни и те же отдельные швы и верхние выемки.'};
  if(!checked)return;
  const approx=checked.facadeQuad, spanX=((approx[1][0]-approx[0][0])+(approx[2][0]-approx[3][0]))/2,
    spanY=((approx[3][1]-approx[0][1])+(approx[2][1]-approx[1][1]))/2;
  const earlierCount=body.faces.filter(face=>face.kind==='drawer').reduce((qty,face)=>qty+(face.count??1),0);
  let plane:[number,number][]=approx, optical:Awaited<ReturnType<typeof observeDrawerNotchRows>>=local?.rows;
  const measure=async(candidate:[number,number][])=>{
    const outline=candidate.map(([x,y]):[number,number]=>[1000*x/size.width,1000*y/size.height]);
    const rectified=await rectifyReferencePlane(bytes,outline);
    return rectified ? observeDrawerNotchRows(rectified,writtenCount) : undefined;
  };
  const tryNotches=checked.grip==='top-notch'||!bodyOnly&&checked.support==='casters';
  const candidates: {side:number;lower:number;upper:number;topShift:number;bottomShift:number}[]=[{side:0,lower:0,upper:0,topShift:0,bottomShift:0},
    ...[0,-.3,.3].map(bottomShift=>({side:.17,lower:.081,upper:0,topShift:0,bottomShift})),
    ...[.34,.54,.72].flatMap(upper=>[0,.15,.31].map(tilt=>({side:.17,lower:.13,upper,topShift:tilt,bottomShift:-tilt/2})))];
  const locate=async()=>{
    const [x0,y0,x1,y1]=checked.cabinetBounds??pixel(search), tower=spanY*.15;
    const scan:Box=[Math.min(x0,Math.min(...approx.map(p=>p[0])))-spanX*.28,
      Math.min(y0,Math.min(...approx.map(p=>p[1])))-tower,Math.max(x1,Math.max(...approx.map(p=>p[0])))+spanX*.18,
      Math.max(y1,Math.max(...approx.map(p=>p[1])))+tower];
    for(const candidate of await locateDrawerNotchPlanes(bytes,scan,writtenCount)){
      const measured=await measure(candidate);
      if(measured&&(!optical||measured.count>optical.count)){optical=measured;plane=candidate;}
      if(optical?.count===checked.count)break;
    }
  };
  // In a multi-item shot the positive short passages inside the requested window take precedence
  // over enlarging a coarse quad through the neighboring product or its support shelf.
  if(tryNotches&&lower&&!optical)await locate();
  if(tryNotches&&!optical)for(const {side,lower,upper,topShift,bottomShift} of candidates){
    if(optical&&upper&&Math.abs(earlierCount-checked.count)<=1&&optical.count>=checked.count&&optical.topRatio<.04)break;
    const candidate=approx.map(([x,y],i):[number,number]=>[
      Math.max(0,Math.min(size.width-1,x+spanX*((i===0||i===3?-side:side)+(i<2?topShift:bottomShift)))),
      Math.min(size.height-1,Math.max(0,y+(i>=2?spanY*lower:-spanY*upper))),
    ]);
    const measured=await measure(candidate);
    if(measured&&(!optical||measured.count>optical.count||optical.count!==checked.count&&measured.count===checked.count&&
      (earlierCount>checked.count||measured.count>=optical.count))){optical=measured;plane=candidate;}
  }
  if(tryNotches&&!lower&&(!optical||optical.count<Math.min(earlierCount,checked.count)))await locate();
  const seams=optical?.seams??(checked.seams.length===checked.count-1?checked.seams:undefined);
  if(!seams)return;
  if(!optical&&!bodyOnly&&body.faces.some(face=>face.kind!=='drawer'))return;
  if(!optical&&(writtenCount===undefined?Math.abs(earlierCount-checked.count)>1:writtenCount!==checked.count))return;
  if(!optical&&lower&&checked.grip==='top-notch'&&checked.cabinetBounds&&spanX>(checked.cabinetBounds[2]-checked.cabinetBounds[0])*.54)
    return;
  const result=structuredClone(layout), block=result.blocks[0];
  const outer=checked.cabinetBounds?normalize(checked.cabinetBounds,size):body.bbox;
  const shifted=lower&&Math.abs(center(outer,1)-center(body.bbox,1))>h*.32;
  if(shifted) {
    block.pockets=block.pockets?.filter(part=>center(part.opening,1)>=outer[1]&&center(part.opening,1)<=outer[3]);
    result.accessories=result.accessories.filter(part=>part.parentId!==block.id||center(part.bbox,0)>=outer[0]&&
      center(part.bbox,0)<=outer[2]&&center(part.bbox,1)>=outer[1]&&center(part.bbox,1)<=outer[3]);
    block.mounting=undefined;
  }
  if((shifted||checked.bodyCorner==='straight')&&block.frontCorners?.evidence!=='brief')block.frontCorners=undefined;
  function atHeight(ratio:number){return (plane[0][1]+plane[1][1])/2+ratio*((plane[2][1]+plane[3][1]-plane[0][1]-plane[1][1])/2);}
  const [left,top,right,bottom]=outer, width=right-left;
  const knownTop=optical?Math.max(0,Math.round(atHeight(optical.topRatio)*1000/size.height)):top;
  const knownBottom=optical?Math.min(1000,Math.round(atHeight(optical.bottomRatio)*1000/size.height)):bottom;
  block.bbox=[left,knownTop,right,knownBottom];
  const physicalHeight=knownBottom-knownTop;
  const yAt=[0,...seams,1].map(ratio=>Math.round(knownTop+ratio*physicalHeight));
  const writtenNoPull=/без\s+ручек|гладки\p{L}*\s+фасад\p{L}*\s+без\s+выем/iu.test(input.text);
  block.faces=yAt.slice(1).map((bottom,i)=>{
    const top=yAt[i], x=(left+right)/2, hand=checked!.grip==='top-notch'?.33:.72, gripWidth=optical?.notchWidth??checked!.notchWidthRatio??hand;
    const cut=optical?physicalHeight*optical.notchDepth:(bottom-top)*(checked!.notchDropRatio??.135);
    return {kind:'drawer',bbox:[left,top,right,bottom],...( !writtenNoPull && (optical||['top-notch','top-recess'].includes(checked!.grip)) &&{pull:{
      kind:'recessed',form:'recess',milling:'edge-open',openEdge:'top',evidence:'visual',
      ...((optical||checked!.grip==='top-notch')&&{throughNotch:true}),
      bbox:[Math.round(x-width*gripWidth/2),top,Math.round(x+width*gripWidth/2),Math.min(bottom-1,top+Math.max(2,Math.round(cut)))],
      basis:checked!.basis.slice(0,150)}})};
  });
  const gripCenters=optical?.centers.flatMap(point=>{const mapped=projectReferencePlane(plane,point);return mapped?[mapped]:[];});
  let casterPlacement:Awaited<ReturnType<typeof readPhotoCasterPlacement>>;
  if(!bodyOnly&&optical&&checked.support==='casters'&&known.width&&known.height&&known.depth){
    const envelope={width:known.width,height:known.height,depth:known.depth};
    // The last front can end above the sill. Undertake a small independent tyre-rim search below it.
    for(const padding of optical.bottomRatio>=.995?[0,.035,.064]:[0]){
      casterPlacement=await readPhotoCasterPlacement(bytes,plane,envelope,optical.bottomRatio+padding,right*size.width/1000,gripCenters);
      if(casterPlacement)break;
    }
  }
  const frontFit=requestedDrawerFrontFit(input.text)??(checked.frontFit==='unclear'?undefined:checked.frontFit);
  block.drawerBank={image,facadeQuad:facadeQuadSchema.parse(plane),regions,seams,...(casterPlacement&&{casterPlacement}),
    ...(frontFit&&{frontFit}),basis:optical?
    'Видимые выемки на одном фасаде локализованы; высоты рядов проверены по их относительным отметкам.':checked.basis};
  if(bodyOnly)delete block.mounting;
  else if(checked.support==='casters'||checked.support==='legs'){
    const height=checked.supportHeightRatio;
    const hasMeasuredGap=height!==undefined&&height<=.18&&knownBottom+Math.round(physicalHeight*height)<=1000;
    block.mounting={support:'legs', evidence:'visual',basis:checked.basis.slice(0,150),...(checked.support==='casters'&&{casters:true}),
      ...(hasMeasuredGap&&{gap:[left,knownBottom,right,knownBottom+Math.max(1,Math.round(physicalHeight*height!))]})};
    if(checked.support==='casters')result.accessories=result.accessories.filter(part=>{
      if(part.parentId!==block.id)return true;
      if(/^(?:cast[eo]rs?|wheels?|rollers?)(?:[-_]\d+)?$/iu.test(part.id))return false;
      const underbody=center(part.bbox,1)>=knownBottom-physicalHeight*.08;
      return !underbody||!/кол[её]с|ролик|cast[eo]r|wheel/iu.test(part.id+' '+(part.basis??''));
    });
  }
  if(optical&&/ближайш\p{L}*\s+экземпляр|только\s+(?:эту|одну)\s+тумб/iu.test(input.text))
    result.accessories=result.accessories.filter(part=>part.parentId!==block.id||!/(?:примыкающ|соседн|друг)\p{L}*\s+(?:тумб|предмет|корпус|издели)/iu.test(part.basis??''));
  if(optical)result.accessories=result.accessories.filter(part=>{
    if(part.parentId!==block.id||part.kind!=='shelf'||part.widthMm||part.depthMm||part.thicknessMm)return true;
    const [pl,pt,pr,pb]=part.bbox;
    const topPanel=/(?:верхн\p{L}*\s+(?:плит|панел)\p{L}*|крышк\p{L}*)\s+(?:закрыт\p{L}*\s+)?(?:корпус|каркас)\p{L}*|(?:top|upper)\s+(?:panel|board)\s+(?:of\s+)?(?:the\s+)?(?:carcase|cabinet)/iu;
    if(!topPanel.test(part.basis??'')||/отдельн|съемн|откидн|накладн|приподнят/iu.test((part.basis??'').replaceAll('ё','е')))return true;
    const shared=Math.min(pr,right)-Math.max(pl,left);
    return shared<width*.79||Math.abs(pt-knownTop)>physicalHeight*.09||pb-pt>physicalHeight*.10;
  });
  return result;
}
