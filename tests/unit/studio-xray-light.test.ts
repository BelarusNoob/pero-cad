import {it,expect} from 'vitest';
import {ACESFilmicToneMapping,DirectionalLight,GridHelper,HemisphereLight,Light,LinearToneMapping,Scene} from 'three';
import {xrayLight} from '../../apps/frontend/src/scene/xray-light.js';

it('подсвечивает рентген без перекраски материалов и полностью возвращает освещение студии',()=>{
  const scene=new Scene(),grid=new GridHelper(1000,10);
  const a=new HemisphereLight(),b=new DirectionalLight();
  b.visible=false;
  grid.visible=false;
  grid.material.opacity=.26;
  scene.add(grid,a,b);
  const renderer={toneMapping:LinearToneMapping,toneMappingExposure:.91};
  const paint=xrayLight(scene,renderer,grid);
  const visible=()=>{
    const active:Light[]=[];
    scene.traverseVisible(obj=>{if(obj instanceof Light)active.push(obj);});
    return active;
  };
  expect(visible()).toEqual([a]);
  const count=scene.children.length;
  for(let i=0;i<3;i++){
    paint(true);
    paint(true);
    expect(visible().length).toBe(4);
    expect(visible().some(l=>l.castShadow)).toBe(false);
    expect(a.visible).toBe(false);
    expect([renderer.toneMapping,renderer.toneMappingExposure]).toEqual([ACESFilmicToneMapping,1.05]);
    expect(grid.visible).toBe(false);
    expect(grid.material.opacity).toBe(.18);
    paint(false);
    paint(false);
    expect(visible()).toEqual([a]);
    expect(b.visible).toBe(false);
    expect(renderer).toEqual({toneMapping:LinearToneMapping,toneMappingExposure:.91});
    expect(grid.material.opacity).toBe(.26);
    expect(scene.children).toHaveLength(count);
  }
  grid.dispose();
});
