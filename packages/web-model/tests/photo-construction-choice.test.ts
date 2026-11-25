import {expect,it,vi} from 'vitest';
import {drawerTopSketchNote} from '../src/construction-evidence.js';
import {buildReviewedCasework,emptyDimensionSources,prepareCaseworkDimensions} from '../src/dimension-casework.js';
import {answerDimensionReview} from '../src/dimension-review.js';
import type {FastPerception} from '../src/fast-perception.js';
import {choosePhotoConstruction} from '../src/photo-construction-choice.js';
import type {PhotoDimensionPerception} from '../src/photo-dimension-perception.js';
import {compileScene} from '../src/scene.js';

function proposal(){
  const face={kind:'drawer',count:3,repeat:'y',bbox:[0,0,1000,1000],
    pull:{kind:'recessed',form:'recess',milling:'edge-open',openEdge:'top',basis:drawerTopSketchNote}} as const;
  const source:FastPerception={visualImage:1,sources:[{image:1,role:'appearance'}],
    blocks:[{id:'cabinet',kind:'cabinet',bbox:[0,0,1000,1000],faces:[{...face,bbox:[0,0,1000,1000]}]}],accessories:[]};
  const photo={kind:'cabinet',subject:'Комод',sources:source.sources,overview:{image:1,pose:'front',framing:'full',
    quad:[[0,0],[400,0],[400,500],[0,500]]},cabinet:{faces:[{...face,bbox:[0,0,400,500]}]},
    constructionUncertainty:[drawerTopSketchNote]} satisfies PhotoDimensionPerception;
  return prepareCaseworkDimensions(source,'Комод 800 × 900 × 450 мм.',{...emptyDimensionSources(),sizes:[{width:401,height:501}]},photo);
}

it('меняет эскизный захват и подвес в карточке, сохраняет размеры и не вызывает модель',async()=>{
  const draft=proposal(),call=vi.fn();
  const reply=await answerDimensionReview({text:'Ящики — от нажатия. Корпус подвесной, зазор от пола 90 мм.',
    history:[],images:[],current:null,dimensionReview:{action:'revise',draft}},call);
  expect(reply.kind).toBe('clarify');
  if(reply.kind!=='clarify'||!reply.dimensionReview)throw Error('Нет карточки');
  const updated=reply.dimensionReview,scene=compileScene(buildReviewedCasework(updated).spec);
  expect(reply.execution).toBe('local-parameters');
  expect(updated.groups).toEqual(draft.groups);
  expect(scene.bounds.min[1]).toBeCloseTo(90);
  expect(scene.motions.filter(m=>m.kind==='drawer')).toHaveLength(3);
  expect(scene.panels.some(p=>p.milling?.some(op=>op.id==='finger-pull'))).toBe(false);
  expect(call).not.toHaveBeenCalled();
  const alternate=choosePhotoConstruction(updated,'Лицевой паз');
  expect(alternate).toBeDefined();
  const made=compileScene(buildReviewedCasework(alternate!.draft).spec);
  const fronts=made.panels.filter(p=>p.role==='drawer-front');
  expect(fronts).toHaveLength(3);
  expect(fronts.every(p=>p.milling?.some(op=>op.id==='finger-pull'&&op.boundary!=='edge-open'))).toBe(true);
});

it('передаёт вопрос, противоречие и смешанное неразобранное распоряжение обычному обработчику',()=>{
  for(const text of ['Подвесной или напольный','Подвесной?','Корпус подвесной, переставь полку налево']){
    expect(choosePhotoConstruction(proposal(),text)).toBeUndefined();
  }
});
