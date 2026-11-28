import sharp from 'sharp';
import type { CompoundPhotoPlan } from './compound-design.js';
import type { WebTurnInput } from './planner.js';
import { referencesFitInline } from './reference-budget.js';
import { imageContent } from './reference-context.js';
import { assemblySchema, finishOptions, freeGroupSchema, freePanelSchema, freeSolidSchema, materialOptions,
  modelError, moduleSchema, type Frame, type Scene, type WebSpec } from './spec.js';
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
  const owners = new Set(plan.input.nodes.filter(node => node.kind === 'casework').map(node => node.id));
  const fronts = scene.panels.filter(part => owners.has(part.moduleId) &&
    ['front','drawer-front','fixed-fascia'].includes(part.role));
  const centers = fronts.flatMap(part => {
    const center = part.min.map((value, axis) => (value + part.max[axis]) / 2);
    const [u,v,w] = camera.map(row => row[3] + center.reduce((sum,value,axis) => sum + value * row[axis],0));
    return w > 1e-7 && [u,v,w].every(Number.isFinite) ? [[part.id,Math.round(u/w),Math.round(v/w)]] : [];
  });
  const cameraPosition = solveProjectionLeastSquares(camera.map(row => row.slice(0,3)),camera.map(row => -row[3]));
  return { image, imageSize, ...(cameraPosition?.every(Number.isFinite) && {cameraPosition:mm(cameraPosition)}),
    centers:boundedRows(centers,5000,value => value) };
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
  'compound.frontProjection показывает положение камеры исходника в мм и проекции центров текущих фасадов [id,u,v] в пикселях исходника. Эти точки показывают порядок фасадов в кадре и сами по себе не подтверждают их видимость.',
].join('\n');

export async function semanticRevisionContent(input: WebTurnInput, spec: WebSpec, scene: Scene) {
  const history = input.history.slice(-12).map(message => [message.role,message.text.slice(0,1800)]);
  const sourceHash = input.revisionCompound?.sourceHash;
  const originalImage = sourceHash && input.revisionSources ? input.images.findIndex(image =>
    image.source === 'project' && image.contentHash === sourceHash) + 1 : undefined;
  return [
    {type:'text',text:'Последнее сообщение пользователя\n' + input.text},
    {type:'text',text:'История для разрешения ссылок и ответов на уточнения\n' + JSON.stringify(history)},
    {type:'text',text:'Индекс сохранённой редакции\n' + indexColumns + '\n' + JSON.stringify(revisionCadIndex(spec,scene,input.revisionCompound,originalImage))},
    ...await revisionPictures(input),
  ];
}
