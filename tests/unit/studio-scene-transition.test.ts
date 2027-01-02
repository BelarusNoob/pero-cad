import {readFileSync} from 'node:fs';
import {BoxGeometry, Color, Group, Mesh, MeshStandardMaterial, Texture} from 'three';
import {expect, it} from 'vitest';
import {prepareArtifact} from '../../apps/frontend/src/scene/artifact-model.js';
import {paintModel} from '../../apps/frontend/src/scene/artifact-light.js';
import type {LiveArtifact} from '../../apps/frontend/src/live/types.js';

function finish(color:string, sourceId='face', key='desk', previous?:Map<string,Color>, duplicate=false, texture=false) {
  const root=new Group();
  const door=new Mesh(new BoxGeometry(),new MeshStandardMaterial({map:texture?new Texture():null}));
  door.userData.partId='id-'+color;
  root.add(door);
  const bounds:LiveArtifact['bounds']={min:[0,0,0],max:[400,600,18]};
  const part={id:door.userData.partId,sourceId,name:'Фасад',material:'Эмаль',color,...bounds};
  const parts=duplicate?[part,{...part,id:'other'}]:[part];
  if(duplicate){
    const other=door.clone();
    other.userData.partId='other';
    root.add(other);
  }
  const model=prepareArtifact(root,{bounds,parts,motions:[]});
  const paint=paintModel(model,undefined,{key,parts,previous});
  return {paint,color:door.material.color};
}

it('плавно меняет отделку той же детали, прерывается на текущем цвете и прекращает отрисовку',()=>{
  const first=finish('#000000');
  const next=finish('#ffffff','face','desk',first.paint.finishes());
  expect(next.paint.blend(0)).toBe(true);
  expect(next.color.getHex()).toBe(0);
  expect(next.paint.blend(.5)).toBe(true);
  expect(next.color.r).toBeCloseTo(.5);
  const again=finish('#ff0000','face','desk',next.paint.finishes());
  expect(again.paint.blend(0)).toBe(true);
  expect(again.color.r).toBeCloseTo(.5);
  expect(again.paint.blend(1)).toBe(false);
  expect(again.color.getHex()).toBe(0xff0000);
  expect(again.paint.blend(0)).toBe(false);
});

it('не переносит цвет между изделиями, неоднозначными деталями и поверхностями с текстурой',()=>{
  const previous=finish('#111111').paint.finishes();
  expect(finish('#222222','face','desk',previous,true).paint.blend(0)).toBe(false);
  expect(finish('#222222','face','desk',previous,false,true).paint.blend(0)).toBe(false);
  expect(finish('#222222','face','kitchen',previous).paint.blend(0)).toBe(false);
  expect(finish('#222222','other','desk',previous).paint.blend(0)).toBe(false);
  expect(finish('#222222','id-#222222').paint.finishes().size).toBe(0);
  expect(finish('#222222','face','desk',undefined,true).paint.finishes().size).toBe(0);
});

it('использует общие интервалы для смены изделия и первого появления сцены на компьютере',()=>{
  const css=readFileSync('apps/frontend/src/live/studio.css','utf8');
  expect(css).toMatch(/work-pane[^{}]*\{[^}]*--motion-view/);
  expect(css).toMatch(/live-panel[^{}]*\{[^}]*--motion-panel/);
  expect(css).toContain('prefers-reduced-motion: no-preference');
});
