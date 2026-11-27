import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { appearanceTargets, verifyAndCorrectAppearance } from './appearance-review.js';
import { createStepContext } from './model-steps.js';
import type { DimensionReviewDraft } from './dimension-review-types.js';
import type { WebTurnInput, WebTurnResult } from './planner.js';
import { type Scene, modelError } from './spec.js';
import { verifyArtifactReference } from './verify-artifact-reference.js';
import { explicitEnvelope } from './dimensions.js';
import { verifyMeasuredKitchen } from './kitchen-photo-check.js';
import { verifyGlbParts } from './verify-glb.js';
import { expectedProfiledHandle } from './casework-profile-construction.js';
import { compileFastCasework } from './fast-casework.js';
import { compileScene } from './scene.js';

type Proposal=Extract<WebTurnResult,{kind:'propose'}>;
export type ArtifactReview = {method:'drawing'|'pixel-projection'|'visual-comparison'|'engineering-observations';
  image?:number; silhouetteIoU?:number; boundaryFraction?:number; features?:number; scope?:'visible-outline'};

function compareConstructionFeatures(proposal:Proposal, scene:Scene): number {
  const source=proposal.caseworkSource;
  if(source?.layout.blocks.length!==1)return 0;
  const [block]=source.layout.blocks;
  const must=(ok:boolean,description:string)=>{if(!ok)throw modelError('MODEL_INVALID','Сверка с референсом: '+description);};
  const parts=[...scene.panels,...scene.solids??[]], tracks=scene.motions??[];
  if(block.profiledFront){
    const {features}=block.profiledFront, kind=features.kind==='doors'?'door':'drawer';
    const belts=(panel:Scene['panels'][number])=>panel.milling?.filter(operation=>/^belt-\d+$/u.test(operation.id))??[];
    const machined=new Set(proposal.spec.objectEdits?.flatMap(edit=>edit.action==='replaceMilling'&&edit.target.kind==='part'&&
      edit.operations.some(operation=>/^belt-\d+$/u.test(operation.id))?[edit.target.id]:[])??[]);
    const fronts=scene.panels.filter(p=>p.role===(kind==='door'?'front':'drawer-front')&&(!machined.size||machined.has(p.id)));
    must(fronts.length===features.count,'число обработанных фасадов отличается от наблюдаемого.');
    if(!machined.size){
      const axis=features.arrangement==='x'?0:1, cross=axis===0?1:0;
      const centers=fronts.map(p=>(p.min[cross]+p.max[cross])/2);
      must(Math.max(...centers)-Math.min(...centers)<=(features.arrangement==='x'?scene.bounds.max[1]-scene.bounds.min[1]:
        scene.bounds.max[0]-scene.bounds.min[0])*.035,'направление ряда фасадов отличается от изображения.');
    }
    const authored=[source.brief,...(source.notes??[]).filter(note=>note.role==='specification'&&note.transcribed&&!note.needsOriginal)
      .flatMap(note=>note.requirements)].join('\n');
    const pull=expectedProfiledHandle(features,authored);
    for(const panel of fronts){
      const actual=belts(panel);
      must(actual.length===features.relief.rings && actual.every(c=>c.path.length>0 && c.profile.some(p=>p[1]>0)),
        'на фасаде «'+panel.name+'» потеряна наблюдаемая профильная выборка.');
      const related=tracks.filter(m=>m.kind===kind&&m.tracks.some(t=>t.partIds.includes(panel.id)));
      must(related.length===1,'не найдена независимая траектория фасада.');
      if(pull&&!panel.milling?.some(operation=>operation.id==='finger-pull'))must(related[0].tracks.some(t=>parts.some(p=>p.role==='handle' && t.partIds.includes(p.id))),
        'на одной из створок отсутствует наблюдаемая ручка.');
    }
    return fronts.length*(pull?3:2)+1;
  }
  if(block.shelfGrid){
    const n=block.shelfGrid.rows.reduce((sum,row)=>sum+row.dividers.length,0);
    must(scene.panels.filter(p=>p.role==='shelf').length===block.shelfGrid.rows.length-1,'потеряна граница между рядами полок.');
    must(scene.panels.filter(p=>p.role==='partition').length===n,'число стоек не совпадает с размеченными ячейками.');
    return n+block.shelfGrid.rows.length;
  }
  if(block.drawerBank){
    const fronts=scene.panels.filter(p=>p.role==='drawer-front');
    must(fronts.length===block.faces.filter(f=>f.kind==='drawer').reduce((sum,f)=>sum+(f.count??1),0),'число ящиков расходится с фасадным видом.');
    must(fronts.every(p=>tracks.some(m=>m.kind==='drawer'&&m.tracks.some(t=>t.partIds.includes(p.id)))),'ящик не связан с направляющими.');
    return fronts.length*2;
  }
  return 0;
}
export async function reviewBuiltArtifact(input:WebTurnInput, proposal:Proposal, scene:Scene, glb:Buffer,
  options:{approved:boolean;alreadyReviewed:boolean;sourcePixels?:ReadonlyMap<number,Buffer>;approvedDraft?:DimensionReviewDraft}):Promise<{proposal:Proposal;review:ArtifactReview}> {
  const kitchen=proposal.kitchenPhotoEvidence;
  if(kitchen){
    const sourceMatches=kitchen.images.length>=2&&kitchen.images.every(({image,sha256})=>{
      const original=options.sourcePixels?.get(image)??(input.images[image-1]&&Buffer.from(input.images[image-1].data,'base64'));
      return original&&createHash('sha256').update(original).digest('hex')===sha256;
    });
    const proof=sourceMatches&&verifyMeasuredKitchen(scene,proposal.spec,kitchen.overview,kitchen);
    if(!proof)throw modelError('MODEL_INVALID','Готовая кухня разошлась с проверенными фасадами, островом или приборами на исходных видах.');
    verifyGlbParts(glb,scene);
    return {proposal,review:{method:'engineering-observations',features:proof.fronts+proof.panes+5+(proof.veneeredFronts??0)}};
  }
  const source=proposal.caseworkSource;
  const draft = options.approvedDraft, snapshot = draft?.snapshot;
  if (source && draft && snapshot?.kind === 'casework') {
    const dimensions = draft.groups.find(group => group.id === 'product')?.dimensions ?? [];
    const axes = ['width', 'height', 'depth'] as const;
    const hasBindings = snapshot.bindings.length > 0 || axes.every(axis => dimensions.some(row => row.id === axis));
    let matches: boolean;
    if (hasBindings) {
      const approvedScene = compileScene(compileFastCasework(source).spec);
      matches = isDeepStrictEqual(approvedScene.panels, scene.panels) &&
        isDeepStrictEqual(approvedScene.solids ?? [], scene.solids ?? []) &&
        isDeepStrictEqual(approvedScene.motions ?? [], scene.motions ?? []);
    } else {
      // Older cards could store only the signed axes and the visible extent without per-part bindings.
      matches = dimensions.every(row => {
        const axis = axes.findIndex(candidate => candidate === row.id);
        if (axis < 0) return true;
        const actual = scene.bounds.max[axis] - scene.bounds.min[axis];
        return row.scale?.optical?.scope === 'visible-width' ? actual >= row.valueMm - .1 : Math.abs(actual - row.valueMm) <= .1;
      });
    }
    if (!matches)
      throw modelError('MODEL_INVALID', 'Габариты или состав деталей в сборке отличаются от согласованной карточки.');
  }
  const features=compareConstructionFeatures(proposal,scene);
  if(features&&source?.layout.blocks[0]?.profiledFront)verifyGlbParts(glb,scene);
  if (source?.views?.length) {
    const originals = new Map(options.sourcePixels);
    for (const { image } of source.views) {
      if (image && !originals.has(image) && input.images[image - 1])
        originals.set(image, Buffer.from(input.images[image - 1].data, 'base64'));
    }
    const checked = await verifyArtifactReference({ spec:proposal.spec,caseworkSource:source,scene,glb,images:originals,drawingsOnly:true });
    if (checked.kind === 'compared' && checked.drawingStrokes?.some(stroke => !stroke.insideInk))
      throw modelError('MODEL_INVALID', 'На размерном чертеже и в готовой модели расходится положение одной из измеренных деталей.');
    return { proposal, review:{ method:'drawing', features, ...(checked.kind === 'compared' && { image:checked.image }) } };
  }
  if (source || options.approved) return {proposal,review:{method:'engineering-observations',features,image:source?.layout.visualImage}};
  if (options.alreadyReviewed) return {proposal,review:{method:'visual-comparison'}};
  const targets=appearanceTargets(input,[]);
  if (!targets.length) return {proposal,review:{method:'engineering-observations'}};
  const ctx=createStepContext(input.modelId,input.sessionId!,Infinity,input.onActivity);
  const locked=explicitEnvelope(input.text);
  const repaired=await verifyAndCorrectAppearance(input,[],ctx,proposal,{
    targetImages:targets,publishedGlb:glb,
    observations:'Сопоставь детали мебели, их назначение, размеры, взаимное положение и стыки. Для перекрытых деталей сравни только наблюдаемые признаки.',
    validate:next=>{
      for(const mod of proposal.spec.modules) {
        const actual=next.spec.modules.find(m=>m.id===mod.id);
        for(const axis of ['width','height','depth'] as const)if(locked[axis] && (!actual||Math.abs(actual[axis]-mod[axis])>.1))
          throw modelError('MODEL_INVALID','Правка внешнего вида изменила заданный габарит корпуса.');
      }
      return next;
    },
  });
  return {proposal:repaired,review:{method:'visual-comparison'}};
}
