import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {expect,it} from 'vitest';
import {Canvas} from '../../apps/frontend/src/live/Canvas.js';
import {acceptCheckpoint,acceptPreview,revisionView,workingPreview} from '../../apps/frontend/src/live/assembly.js';
import type {CanvasProps,LiveArtifact} from '../../apps/frontend/src/live/types.js';

const panels:LiveArtifact['bounds']={min:[-300,20,0],max:[300,320,520]};
const artifact:LiveArtifact={
  title:'Верхняя секция',sourceFormat:'b3d',sha256:'a'.repeat(64),b3d:'',glb:'AA==',
  bounds:{min:[-300,20,-26.981],max:[300,320,520]},motions:[],issues:[],
  parts:[{id:'p',sourceId:'a',name:'Фасад',min:[-300,20,0],max:[300,320,18],material:'Плита',color:'#AACCFF'}],
};
const target={jobId:'job',revisionId:'r'};
const render=(input:LiveArtifact,extra:Partial<CanvasProps>={})=>renderToStaticMarkup(createElement(Canvas,{
  itemId:'item',artifact:input,dark:false,loading:false,active:false,revisions:[{...target,id:'r',parentId:null,seq:1}],
  revisionId:'r',onRevision:()=>{},onPin:()=>{},chatHidden:false,onToggleChat:()=>{},...extra,
}));

it('предлагает оба способа открыть изделие при пустом просмотре',()=>{
  const html=render(artifact,{artifact:undefined,revisionId:undefined,revisions:[],viewer:true});
  expect(html).toContain('Откройте файл B3D или SKP');
  expect(html).toContain('выберите изделие из списка');
});

it('показывает размеры панелей и полную глубину на разных строках, не приписывает выступы ручкам',()=>{
  const measured={...artifact,panelBounds:panels,...target};
  expect(acceptPreview(measured,target)).toBe(true);
  const html=render(measured,{assembly:{ref:target,label:'1',showing:true,loading:false}});
  expect(html).toContain('600 × 520 × 300 мм по панелям');
  expect(html).toContain('С выступами глубина 546,981 мм');
  expect(html).not.toMatch(/с ручками|без ручек|[·•]/iu);
  expect(html.match(/aria-label="Габариты изделия"/gu)).toHaveLength(1);
  expect(html).toContain('aria-label="Размеры"');
  expect(html).toContain('aria-label="Сведения о модели"');
  expect(measured.bounds).toEqual({min:[-300,20,-26.981],max:[300,320,520]});
});

it('полная тройка сохраняет ширину, высоту и глубину с выступами в порядке Ш × Г × В',()=>{
  const bounds:LiveArtifact['bounds']={min:[-310,0,-26.981],max:[300,320,520]};
  const model={...artifact,bounds,panelBounds:panels};
  expect(render(model)).toContain('610 × 546,981 × 320 мм с выступами');
  const legs={...model,bounds:{...bounds,min:[-300,0,0] as [number,number,number]}};
  expect(render(legs)).toContain('600 × 520 × 320 мм с выступами');
  expect(render(legs)).toContain('600 × 520 × 300 мм по панелям');
});

it('выводит общие размеры один раз при отсутствии второго габарита, округлении или повреждении данных',()=>{
  for(const panelBounds of [undefined,artifact.bounds,{...artifact.bounds,min:[-300,20,-26.98099]},
    {min:[0,0],max:[1,1]},{...panels,max:[NaN,320,520]},{...panels,max:[300,-1,520]},
    {...panels,max:[320,320,520]},{...panels,min:[-305,20,0],max:[292,320,520]}]){
    const value={...artifact,panelBounds};
    const html=render(value as LiveArtifact);
    expect(html.match(/600 × 546,981 × 300 мм/gu)).toHaveLength(1);
    expect(html).not.toMatch(/по панелям|с выступами|NaN|undefined/iu);
  }
});

it('передаёт оба габарита для промежуточного результата, просмотра редакции и открытого файла',()=>{
  const checkpoint={...target,checkpointSeq:12,stage:'hardware' as const};
  const working={...artifact,panelBounds:panels,...checkpoint};
  expect(acceptCheckpoint(working,checkpoint)).toBe(true);
  const active=render(workingPreview(checkpoint,working)!,{working:checkpoint,active:true,chatHidden:true});
  expect(active).toContain('Добавлена фурнитура');
  const viewer=render(revisionView('r',true,{id:'r',viewer:true,value:working})!,{viewer:true,dark:true});
  const imported=render(working,{viewer:true,revisions:[],openFile:()=>{},closingFile:()=>{}});
  for(const html of [active,viewer,imported]){
    expect(html).toContain('600 × 520 × 300 мм по панелям');
    expect(html).toContain('С выступами глубина 546,981 мм');
    expect(html).toContain('Верхняя секция');
  }
});
