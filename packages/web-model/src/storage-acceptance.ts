import { compileScene } from './scene.js';
import type { WebTurnInput } from './planner.js';
import type { StepContext } from './model-steps.js';
import { imageContent, type SourceNote } from './reference-context.js';
import { referencesFitInline } from './reference-budget.js';
import { reviewStorageDimensions, type StorageDimensionBinding } from './storage-dimensions.js';
import { reviewStorageAppearance } from './storage-visual-review.js';
import { actualInventory, specifiedStorageInventory } from './storage-inventory.js';
import { storageOrder } from './storage-order.js';
import type { WebSpec } from './spec.js';

/** This callback runs inside generation. Only a rebuilt, remeasured candidate can exit the turn. */
export function storageAcceptance(input: WebTurnInput, notes: readonly SourceNote[], ctx: StepContext) {
  let bindings: StorageDimensionBinding[]=[];
  const visualIds=notes.filter(n=>n.role==='appearance' || n.role==='mixed').map(n=>n.image);
  const order=storageOrder(input.text,notes);
  return async (spec: WebSpec) => {
    ctx.report?.({stage:'validation',title:'Измеряю готовые детали по чертежу'});
    let dimensions=await reviewStorageDimensions(input,notes,ctx,spec,bindings);
    const unbound=[...dimensions.unresolvedRequired,...dimensions.unresolved];
    if (unbound.length) {
      const relevant=new Set(unbound.flatMap(line=>{
        const n=/Изображение №(\d+)/u.exec(line);
        return n ? [Number(n[1])] : [];
      }));
      const original=notes.filter(n=>relevant.has(n.image) && input.images[n.image-1]);
      if (original.length && referencesFitInline(input,original.map(n=>n.image))) {
        const withDrawing:StepContext={ ...ctx,call:(request,stage,mode)=>ctx.call({...request,messages:[...request.messages,{
          role:'user',content:[{type:'text',text:'Для ранее не привязанных подписей проследи размерные и выносные линии на этих источниках. Обозначь соответствующие физические грани по их назначению.'},
            ...original.flatMap(n=>[{type:'text',text:'Источник №'+n.image},imageContent(input.images[n.image-1])])],
        }]},stage,mode)};
        dimensions=await reviewStorageDimensions(input,notes,withDrawing,spec,dimensions.bindings);
      }
    }
    bindings=dimensions.bindings;
    const issues=[...dimensions.issues,...dimensions.unresolvedRequired.map(name=>
      name+' — в геометрии не подтверждена соответствующая размерная цепочка. Сохрани подписанное значение и устройство отсека.')];
    if (issues.length) return {issues};
    const appearance=await reviewStorageAppearance(input,notes,ctx,spec);
    if (appearance.issues.length) return appearance;
    const actual=actualInventory(spec), expected=specifiedStorageInventory(input.text,notes);
    const captions={shelves:'Внутренние полки', rods:'Штанги', drawers:'Ящики', flaps:'Откидные секции',
      mirrors:'Зеркальные дверцы',wallMirrors:'Настенные зеркала',hooks:'Крючки'};
    const counts=(Object.keys(expected) as (keyof typeof actual)[]).map(k=>captions[k]+' — '+actual[k]);
    const summary:string[]=[];
    if (dimensions.verified.length) summary.push('Размеры, сверенные по готовым деталям, — '+dimensions.verified.length+'.');
    if (dimensions.unresolved.length)
      summary.push('На чертеже остались подписи без однозначных опорных граней: '+dimensions.unresolved.join(', ')+'.');
    if (counts.length) summary.push(counts.join(', ')+'.');
    if (order.boardMaterial || order.frontMaterial) {
      const mats=compileScene(spec).materials;
      const named=[order.boardMaterial,order.frontMaterial].flatMap(id=>mats.find(m=>m.id===id)?.name??[]);
      if (named.length) summary.push('Материалы по карточке — '+named.join(', ')+'.');
    }
    if (order.brand && (order.pushFlap || order.pushDrawer))
      summary.push('Марка механизмов — '+order.brand+'. Открывание нажатием указано в свойствах подвижных групп.');
    if (visualIds.length) summary.push('Внешний вид сверен с '+(visualIds.length===1?'изображением №':'изображениями №')+visualIds.join(', №')+'.');
    return {issues:[],summary:summary.join(' ')};
  };
}
