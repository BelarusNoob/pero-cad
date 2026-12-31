import {z} from 'zod';
import {isDeepStrictEqual} from 'node:util';
import {bearingSite} from './bearing-report.js';
import type {HardwareTrial} from './archive.js';

// Единый формат назначения используется в инструментах, при переносе
// и в проверке соответствия архивного B3D отчёту для сотрудника.
export const hingeEdges=['left','right'] as const;
export const sides=['front','back','left','right','top','bottom','n+','n-'] as const;
const keyFields={key:z.string().min(1),id:z.string().min(1),panel:z.string().min(1)};
const surfaceRequest=z.object({...keyFields,side:z.enum(sides),screwVariant:z.string().min(1).optional(),
  uMm:z.number().finite().optional(),
  vMm:z.number().finite().optional(),angleDeg:z.number().finite().optional()}).strict();
const pivotRequest=z.object({...keyFields,support:z.string().min(1),edge:z.enum(hingeEdges),
  fromTopMm:z.number().finite().positive()}).strict();
const bearingRequest=z.object({...keyFields,bearing:bearingSite}).strict();
export const request=z.union([surfaceRequest,pivotRequest,bearingRequest]);
export type Surface=z.infer<typeof surfaceRequest>;
export type Placement=z.infer<typeof request>;

export function pivotLimits(file?:HardwareTrial){
  const n=file?.unverifiedPivotPairs;
  if(!n)return {};
  return {unverifiedPivotPairs:n,pivotNote:'Не удалось проверить взаимное положение всех тел разных петель в закрытой позе. Пар без результата '+n+'.'};
}

export function storedPlacements(file:HardwareTrial,raw:unknown):Placement[]{
  const {revisionId,sha256,hardware,basis}=file;
  const data=z.object({
    revisionId:z.literal(revisionId),created:z.literal(true),releaseAllowed:z.literal(false),
    sha256:z.literal(sha256),baseCall:z.literal(basis?.callId??null),count:z.literal(hardware.items.length),
    placements:z.array(request).length(hardware.items.length),axes:z.literal(hardware.axes),
  }).parse(raw);
  if(!data.placements.every((p,i)=>{
    const item=hardware.items[i];
    if(item.id!==p.id||item.key!==p.key||item.panel!==p.panel)return false;
    if(('screwVariant'in p?p.screwVariant:undefined)!==item.through?.variantId)return false;
    if('bearing'in p)return !item.pivot&&isDeepStrictEqual(item.bearing,p.bearing);
    if(item.bearing)return false;
    const site=item.pivot;
    return 'support'in p?site?.support===p.support&&site.edge===p.edge&&site.fromTopMm===p.fromTopMm:!site;
  }))throw Error();
  return data.placements;
}
