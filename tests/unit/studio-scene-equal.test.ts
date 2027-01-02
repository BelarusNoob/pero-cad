import {expect,it} from 'vitest';
import {sceneEqual} from '../../apps/frontend/src/scene/ArtifactView.js';
import type {ArtifactViewProps} from '../../apps/frontend/src/artifacts.js';

const props:ArtifactViewProps={
  artifact:{title:'Тумба',glb:'',b3d:'',sha256:'',bounds:{min:[0,0,0],max:[600,800,400]},parts:[],motions:[],issues:[]},
  grid:false,xray:false,dark:false,dimensions:false,opened:new Set(['d']),selected:null,
  onSelect:()=>{},camera:{mode:'home',seq:0},
};

it('новый обработчик, равные наборы и повторное чтение команды не требуют кадра',()=>{
  expect(sceneEqual(props,{...props,onSelect:()=>{},opened:new Set(['d']),hiddenIds:new Set(),camera:{...props.camera}})).toBe(true);
});

it('изменение вида и проверяемой пары не пропускается',()=>{
  const changes:Partial<ArtifactViewProps>[]=[{selected:'p'},{opened:new Set(['a'])},{hiddenIds:new Set(['x'])},
    {transparentIds:new Set(['x'])},{measuredIds:new Set(['x'])},{grid:true},{xray:true},{dark:true},{dimensions:true},
    {artifact:{...props.artifact}},{viewKey:'new'},{camera:{mode:'home',seq:1}}];
  for(const change of changes)expect(sceneEqual(props,{...props,...change})).toBe(false);
  const pose=(v:number,id='b'):ArtifactViewProps=>({...props,inspection:{positions:new Map([['d',v]]),partIds:['a',id]}});
  expect(sceneEqual(pose(.5),pose(.5))).toBe(true);
  expect(sceneEqual(pose(.5),pose(.8))).toBe(false);
  expect(sceneEqual(pose(.5),pose(.5,'c'))).toBe(false);
});
