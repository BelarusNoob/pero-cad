import { rotateY, yawMatrix } from '@bazis/geometry';
import sharp from 'sharp';
import type { CompoundPhotoPlan } from './compound-design.js';
import { lowerCompoundAssembly } from './compound-geometry.js';
import type { WebTurnInput } from './planner.js';
import { referencesFitInline } from './reference-budget.js';
import { imageContent } from './reference-context.js';
import { compileScene } from './scene.js';
import { assemblySchema, finishOptions, freeGroupSchema, freePanelSchema, freeSolidSchema, materialOptions,
  modelError, moduleSchema, type Frame, type Scene, type Vec3, type WebSpec } from './spec.js';
import { listTextureAssets } from './texture-library.js';
import { solveProjectionLeastSquares } from './verify-photo-projection.js';

function boundedRows<T, R>(values: readonly T[], limit: number, describe: (value:T, index:number) => R) {
  const rows: R[] = [];
  let used = 0;
  for (const [index, value] of values.entries()) {
    const row = describe(value, index);
    const size = JSON.stringify(row).length + 1;
    if (used + size > limit) break;
    used += size;
    rows.push(row);
  }
  return { rows, omitted: values.length - rows.length };
}

const mm = (values: readonly number[]) => values.map(value => Math.round(value * 1000) / 1000);
const spatialFrame = (frame: Frame | undefined) => frame && [mm(frame.origin), frame.rotation.map(value => Math.round(value * 1e6) / 1e6)];

function projectCompoundFronts(plan: CompoundPhotoPlan, scene: Scene, image: number) {
  const {camera,imageSize} = plan.evidence;
  if (!camera || !imageSize) return;
  const blocks = plan.input.nodes.filter(node => node.kind === 'casework');
  const owners = new Set(blocks.map(node => node.id));
  const fronts = scene.panels.filter(part => owners.has(part.moduleId) &&
    ['front','drawer-front','fixed-fascia'].includes(part.role));
  function pixel(center: readonly number[]) {
    const [u,v,w] = camera.map(row => row[3] + center.reduce((sum,value,axis) => sum + value * row[axis],0));
    return w > 1e-7 && [u,v,w].every(Number.isFinite) ? [Math.round(u/w),Math.round(v/w)] : undefined;
  }
  const centers = fronts.flatMap(part => {
    const xy = pixel(part.min.map((value, axis) => (value + part.max[axis]) / 2));
    return xy ? [[part.id,...xy]] : [];
  });
  const calibration = solveProjectionLeastSquares(camera.map(row => row.slice(0,3)),camera.map(row => -row[3]));
  const cameraPosition = calibration?.every(Number.isFinite) ? calibration : undefined;
  const layout = blocks.map(node => {
    const {x = 0,y,z,yaw,bays} = node.block;
    const rotation = yawMatrix(yaw);
    const front = rotateY([0,0,-1],rotation);
    const origin: Vec3 = [x,y,z];
    let from = 0;
    const sections = bays.flatMap(bay => {
      const [u,v,w] = rotateY([from + bay.width / 2,node.block.height / 2,0],rotation);
      from += bay.width;
      const xy = pixel([x+u,y+v,z+w]);
      const kinds = bay.front && bay.front.kind !== 'open' ? [bay.front.kind] :
        bay.zones.map(zone => zone.front?.kind ?? 'open');
      return xy ? [{id:bay.id,name:bay.name,kinds,pixel:xy}] : [];
    }).sort((a,b) => a.pixel[0]-b.pixel[0]);
    const visibleSide = cameraPosition && front.reduce((sum,value,axis) => sum + value * (cameraPosition[axis]-origin[axis]),0);
    const observed = plan.evidence.regions.find(region => region.nodeId === node.id)?.facadeKinds;
    return { id:node.id, frontNormal:front, ...(visibleSide !== undefined && {frontFacingCamera:visibleSide > 0}),
      sections, ...(observed && {observedFacadeKinds:observed}) };
  });
  return { image, imageSize, ...(cameraPosition && {cameraPosition:mm(cameraPosition)}),
    centers:boundedRows(centers,5000,value => value), layout };
}

function approvedCompoundImage(input: WebTurnInput, plan: CompoundPhotoPlan) {
  if (!input.revisionSources) return;
  const index = input.images.findIndex(image => image.source === 'project' && image.originalReference !== false &&
    image.contentHash === plan.sourceHash);
  return index < 0 ? undefined : index + 1;
}

const observedKind = { doors:'door',drawers:'drawer',mirror:'mirror',flap:'flap',fixed:'fixed',open:'open' } as const;

/** Verify order and facing of the observed sections using the camera calibrated to the approved photo. */
export function checkRevisionReferenceOrientation(input: WebTurnInput, plan: CompoundPhotoPlan, scene: Scene,
  nodeId: string, image: number, leftToRightBayIds: readonly string[]) {
  if (image !== approvedCompoundImage(input,plan) || leftToRightBayIds.length < 2 ||
      new Set(leftToRightBayIds).size !== leftToRightBayIds.length) return;
  const projection = projectCompoundFronts(plan,scene,image);
  const current = projection?.layout.find(block => block.id === nodeId);
  if (!projection || !current?.frontFacingCamera || !current.observedFacadeKinds?.length) return;
  const observed = new Set(current.observedFacadeKinds);
  const ordered = current.sections.filter(section => leftToRightBayIds.includes(section.id));
  const {width,height} = projection.imageSize;
  if (ordered.length !== leftToRightBayIds.length || ordered.some(({id,kinds,pixel:[u,v]},index) =>
    id !== leftToRightBayIds[index] || u < 0 || u >= width || v < 0 || v >= height ||
    index > 0 && u <= ordered[index - 1].pixel[0] || !kinds.some(kind => observed.has(observedKind[kind])))) return;
  const evidenceRoles = new Set(['front','drawer-front','fixed-fascia','side-l','side-r','back']);
  const belongs = (part:Scene['panels'][number]) => part.moduleId === nodeId && evidenceRoles.has(part.role);
  const template = compileScene(lowerCompoundAssembly(plan.input)).panels.filter(belongs);
  const actual = new Map(scene.panels.filter(belongs).map(part => [part.id,part]));
  if (!template.length || template.length !== actual.size || template.some(part => {
    const built = actual.get(part.id);
    return !built || built.role !== part.role || part.min.some((value,i) =>
      Math.abs(value-built.min[i]) > .1 || Math.abs(part.max[i]-built.max[i]) > .1);
  })) return;
  return 'Сверил расположение секций по исходному фото. Слева направо — ' + ordered.map(section => section.name).join(', ') + '.';
}

function compoundIndex(plan: CompoundPhotoPlan, scene: Scene, originalImage: number | undefined) {
  return {
    nodes: plan.input.nodes.map(node => node.kind === 'casework' ?
      [node.id,node.name,node.kind,{width:node.block.width,height:node.block.height,depth:node.block.depth,yaw:node.block.yaw,
        bays:node.block.bays.map(bay => [bay.id,bay.name,bay.width])}] : [node.id,node.name,node.kind]),
    relations: plan.input.relations,
    anchor: plan.input.anchor,
    frontProjection: originalImage ? projectCompoundFronts(plan,scene,originalImage) : undefined,
  };
}

/** Published part addresses and a single set of shared field names. */
export function revisionCadIndex(spec: WebSpec, scene: Scene, compound?: CompoundPhotoPlan, originalImage?: number) {
  const materials = new Map([...materialOptions(), ...finishOptions(), ...scene.materials].map(item => [item.id, item]));
  const sourceParameters = { assembly: assemblySchema, module: moduleSchema,
    panel: freePanelSchema, solid: freeSolidSchema, group: freeGroupSchema };
  return {
    name: scene.name,
    units: scene.units,
    bounds: [mm(scene.bounds.min),mm(scene.bounds.max)],
    modules: scene.modules.map(item => [item.id,item.name]),
    groups: boundedRows(scene.groups ?? [], 17_000, group => [group.id,group.name,group.moduleId,group.parentId,group.properties]),
    panels: boundedRows(scene.panels, 49_000, panel => [panel.id,panel.name,panel.role,panel.moduleId,panel.groupId,
      panel.materialId,mm(panel.min),mm(panel.max),panel.plane, spatialFrame(panel.frame),
      panel.frame && [panel.frame.width,panel.frame.height,panel.frame.thickness], panel.bend ??
        (panel.contours ? panel.contours.map(loop => loop.length) : 'rectangle'),
      panel.edges?.length ? panel.edges.slice(0,12).map(({contourIndex,segmentIndex,materialId,thickness}) => [contourIndex,segmentIndex,materialId,thickness]) : undefined,
      panel.holes?.length ? panel.holes.slice(0,12).map(({center,diameter,depth,face}) => [mm(center),diameter,depth,face]) : undefined,
      panel.milling?.length ? panel.milling.slice(0,6).map(({id,name,face}) => [id,name,face]) : undefined]),
    solids: boundedRows(scene.solids ?? [], 22_000, part => [part.id,part.name,part.role,part.moduleId,part.groupId,part.materialId,
      mm(part.min),mm(part.max),part.geometry.kind,spatialFrame(part.frame),part.sku,
      'height' in part.geometry ? part.geometry.height : undefined]),
    motions: boundedRows(scene.motions ?? [], 16_000, motion => [motion.id,motion.label,motion.kind,motion.base,motion.requiresOpen,
      motion.tracks.map(({partIds,...transform}) => [transform,partIds.length,partIds.slice(0,16)])]),
    materials: [...materials.values()].map(({id,name,kind,thickness,color,baseMaterialId,texture}) => [id,name,kind,thickness,color,baseMaterialId,texture]),
    textures: listTextureAssets().map(({id,name}) => [id,name]),
    sources: {
      assembly: spec.assemblies?.map(({id,template,configuration,handlePlacement}) => [id,template,configuration,handlePlacement]),
      module: spec.modules.map(({id,width,height,depth,x,y,z,yaw,shelves,doors,drawers,boardMaterial,frontMaterial,frontHandle}) =>
        [id,width,height,depth,x,y,z,yaw,shelves,doors,drawers,boardMaterial,frontMaterial,frontHandle]),
      panel: spec.panels.map(({id}) => id),
      solid: spec.solids?.map(({id}) => id),
      group: spec.groups?.map(({id}) => id),
    },
    sourceParameterNames: Object.fromEntries(Object.entries(sourceParameters).map(([kind,schema]) =>
      [kind,Object.keys(schema.shape).filter(key => key !== 'id')])),
    recordedEdits: boundedRows(spec.objectEdits ?? [], 12_000, ({action,target,...params},index) =>
      [index,action,target,JSON.stringify(params).length <= 350 ? params : Object.keys(params)]),
    compound: compound && compoundIndex(compound,scene,originalImage),
  };
}

type ProductImage = WebTurnInput['images'][number];

async function revisionImageBatch(input: WebTurnInput) {
  const indices = input.images.map((_,index) => index + 1);
  if (referencesFitInline(input,indices)) return input.images;
  for (const side of [1600,1200,800,480]) {
    const images: ProductImage[] = [];
    for (const image of input.images) {
      const pixels = await sharp(Buffer.from(image.data,'base64'),{limitInputPixels:40_000_000}).rotate()
        .resize(side,side,{fit:'inside',withoutEnlargement:true}).flatten({background:'white'}).jpeg({quality:82}).toBuffer();
      images.push({mimeType:'image/jpeg',data:pixels.toString('base64'),byteLength:pixels.length});
    }
    if (referencesFitInline({images},indices)) return images;
  }
  throw modelError('PROVIDER_CONTEXT_LIMIT','Даже после сжатия весь набор изображений не помещается в один запрос на правку.');
}

type PictureRole = 'original' | 'current' | 'historical';
const pictureRoles: Record<PictureRole,string> = {
  original:'Исходное утверждённое изображение сохранённой редакции. Ориентир для сверки её с исходным замыслом.',
  current:'Вложение к текущему сообщению. Может показывать текущую модель и её дефект. Цель правки определяется по указанию пользователя и истории.',
  historical:'Вложение из истории проекта. Его назначение следует из переписки.',
};

async function revisionPictures(input: WebTurnInput) {
  const images = await revisionImageBatch(input);
  return input.images.flatMap((original,index) => {
    const role: PictureRole = original.source === 'project'
      ? input.revisionSources && original.originalReference !== false ? 'original' : 'historical'
      : 'current';
    const label = 'Изображение №' + (index + 1) + (original.name ? ' «' + original.name + '». ' : '. ') + pictureRoles[role];
    return [{type:'text',text:label},imageContent(images[index])];
  });
}

const indexColumns = [
  'Координаты X (ширина), Y (высота), Z (глубина), миллиметры. min/max — мировые границы. Для панелей xy/xz/yz заданы локальные U,V; вращение задаёт кватернион [x,y,z,w].',
  'modules = [id,имя]. groups = [id,имя,moduleId,parentId,свойства].',
  'panels = [id,имя,роль,moduleId,groupId,materialId,min,max,plane,[origin,rotation],[U,V,толщина],форма,кромки,отверстия,фрезеровка]. Отверстия [центр UV,диаметр,глубина,пласть] указаны в порядке индексов от 0.',
  'solids = [id,имя,роль,moduleId,groupId,materialId,min,max,вид геометрии,[origin,rotation],артикул,высота].',
  'motions = [id,имя,тип,базовое состояние (0 закрыто, 1 открыто),предпосылки,траектории с числом и id деталей].',
  'materials = [id,имя,тип,толщина,цвет,основной материал,текстура]. textures = [id,имя].',
  'sources.module = [id,ширина,высота,глубина,x,y,z,yaw,полок,створок,ящиков,материал корпуса,материал фасадов,ручка]. sources содержит точные id исходных узлов; part всегда адресуется по индексу готовой геометрии.',
  'recordedEdits = [индекс,действие,адрес,параметры]. omitted означает, что в данном разделе есть дополнительные элементы.',
  'compound.frontProjection показывает положение камеры и проекции фасадов [id,u,v] в пикселях исходника. layout.sections перечисляет текущие отсеки слева направо в этой камере. frontFacingCamera указывает, обращены ли фасады к камере; детали могут быть перекрыты. observedFacadeKinds перечисляет распознанные типы фасадов и проёмов исходника, без гарантии порядка. Сравни расположение с самим фото, прежде чем физически менять ориентацию.',
].join('\n');

export async function semanticRevisionContent(input: WebTurnInput, spec: WebSpec, scene: Scene) {
  const history = input.history.slice(-12).map(message => [message.role,message.text.slice(0,1800)]);
  const originalImage = input.revisionCompound && approvedCompoundImage(input,input.revisionCompound);
  return [
    {type:'text',text:'Последнее сообщение пользователя\n' + input.text},
    {type:'text',text:'История для разрешения ссылок и ответов на уточнения\n' + JSON.stringify(history)},
    {type:'text',text:'Индекс сохранённой редакции\n' + indexColumns + '\n' + JSON.stringify(revisionCadIndex(spec,scene,input.revisionCompound,originalImage))},
    ...await revisionPictures(input),
  ];
}
