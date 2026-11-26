import { applySceneEdits } from './scene-edits.js';
import type { SceneEdit } from './scene-edits-schema.js';
import type { Scene, Segment, Vec2 } from './spec.js';

export const tonalPullMaterial = 'component-tonal-pull';
export const tonalPullDimensions = { width:12, projection:22, clearDepth:18, flange:3, stem:2 } as const;

/** The stem is nearest the seam. The lip leaves an approach from the same facade's open field. */
export function tonalPullSection(width:number,projection:number,stemOnRight:boolean):Segment[] {
  const {stem,flange}=tonalPullDimensions;
  const points:Vec2[]=[[width-stem,0],[width,0],[width,projection],[0,projection],[0,projection-flange],[width-stem,projection-flange]];
  const outline=stemOnRight?points:points.map(([x,y]):Vec2=>[width-x,y]).reverse();
  return outline.map((start,i)=>({type:'line',start,end:outline[(i+1)%outline.length]}));
}

/** Colour is inherited from the materialized facade, including edits to the retained original door. */
export function tintTonalPulls(scene:Scene):Scene {
  const materials=new Map(scene.materials.map(material=>[material.id,material]));
  const facades=new Map<string,string>();
  for(const panel of scene.panels){
    if(!panel.groupId||(panel.role!=='front'&&panel.role!=='drawer-front'))continue;
    facades.set(panel.groupId,facades.has(panel.groupId)?'':panel.materialId);
  }
  const edits:SceneEdit[]=[];
  for(const solid of scene.solids??[]){
    if(solid.role!=='handle'||solid.materialId!==tonalPullMaterial||!solid.groupId)continue;
    const finish=materials.get(facades.get(solid.groupId)??'');
    if(finish)edits.push({action:'setAppearance',target:{kind:'part',id:solid.id},color:finish.color,
      ...(finish.texture&&{texture:finish.texture})});
  }
  return applySceneEdits(scene,edits);
}
