import {expect,it} from 'vitest';
import {runnerLayout,runnerTargets,type RunnerOpening} from '../../studio/agent/runner-layout.js';
import type {RunnerCard} from '../../studio/library/runner-catalog.js';

const card:RunnerCard={
  maker:'Образец',article:'Учебный профиль',nominalMm:360,physicalDepthMm:370,minWidthExclusiveMm:194,
  supportThicknessMm:[16,18],facadeThicknessMm:20,facadeOffsetZMm:3,facadeInsetMm:12,
  baseOffsetYMm:20,meshMinY:-17,meshMaxY:42,meshMinZ:-364,reservedAboveWallMm:2,
  box:{bottom:'insetRear',gapMm:8,wallMm:12,bottomMm:10,riseMm:8,depthMm:350,travelMm:320},
};
const opening:RunnerOpening={leftX:30,rightX:530,frontZ:30,backZ:482,
  bottomY:40,topY:260,facadeBottomY:22,facadeTopY:250,wallHeight:150};

it('вычисляет четыре панели, внутреннюю сторону фасада и ход в координатах заданного проёма',()=>{
  const inputs=structuredClone({card,opening});
  const result=runnerLayout(card,opening);
  expect(result).toMatchObject({ok:true,releaseAllowed:false,blockers:[],
    workingBottomY:40,workingTopY:238,minWallHeight:42,maxWallHeight:176,
    wallHeight:150,wallHeightProposed:false,travel:320,delta:[0,0,-320],
    facade:{frontZ:7,backZ:27},
    parts:{
      leftSide:{min:[38,60,27],max:[50,210,377]},
      rightSide:{min:[510,60,27],max:[522,210,377]},
      bottom:{min:[50,68,27],max:[510,78,365]},
      rear:{min:[50,68,365],max:[510,210,377]},
    },
  });
  expect({card,opening}).toEqual(inputs);
  expect(result).toMatchObject(runnerTargets(card,opening));
});

it('предлагает свободную высоту до верхнего запаса, учитывает оба края фасада и отрицательные координаты',()=>{
  const moved={leftX:-100,rightX:300,frontZ:-40,backZ:330,bottomY:-50,topY:168,
    facadeBottomY:-34,facadeTopY:198};
  expect(runnerLayout(card,moved)).toMatchObject({ok:true,wallHeightProposed:true,wallHeight:168,
    workingBottomY:-22,workingTopY:168,minWallHeight:42,maxWallHeight:168,
    facade:{frontZ:-63,backZ:-43},parts:{
      leftSide:{min:[-92,-2,-43],max:[-80,166,307]},
      bottom:{min:[-80,6,-43],max:[280,16,295]},
    }});
  const fixed={...card,box:{...card.box,heightMm:130}};
  expect(runnerLayout(fixed,moved)).toMatchObject({ok:true,wallHeightProposed:false,wallHeight:130});
  expect(runnerLayout(fixed,{...moved,wallHeight:130}).ok).toBe(true);
  const conflict=runnerLayout(fixed,{...moved,wallHeight:129});
  expect(conflict.ok).toBe(false);
  expect(conflict.blockers.join(' ')).toContain('130');
});

it('для полностью накладного фасада учитывает чистую высоту корпуса и сохраняет ход при выборе высоты борта',()=>{
  const front={...opening,bottomY:18,topY:282,facadeBottomY:0,facadeTopY:300};
  for(const height of [60,155,242]){
    const result=runnerLayout(card,{...front,wallHeight:height});
    expect(result).toMatchObject({ok:true,workingBottomY:18,workingTopY:282,maxWallHeight:242,
      wallHeight:height,wallHeightProposed:false,delta:[0,0,-320],
      parts:{leftSide:{min:[38,38,27],max:[50,38+height,377]},rear:{max:[510,38+height,377]}}});
  }
});

it('не подгоняет высоту при конфликте, даёт допустимый диапазон и учитывает нижнюю часть профиля',()=>{
  for(const height of [42,176])expect(runnerLayout(card,{...opening,wallHeight:height}).ok).toBe(true);
  for(const height of [41,177]){
    const result=runnerLayout(card,{...opening,wallHeight:height});
    expect(result).toMatchObject({ok:false,releaseAllowed:false,minWallHeight:42,maxWallHeight:176});
    expect(result.blockers.join(' ')).toMatch(/42.*176/);
    expect(result).not.toHaveProperty('parts');
    expect(result).not.toHaveProperty('wallHeight');
    expect(runnerTargets(card,{...opening,wallHeight:height}).wallHeight).toBe(height);
  }
  expect(runnerLayout({...card,meshMinY:-21},opening).ok).toBe(false);
  const low=runnerLayout(card,{...opening,topY:103,wallHeight:undefined});
  expect(low.ok).toBe(false);
  expect(low.blockers.join(' ')).toMatch(/высот/i);
});

it('проверяет строгую ширину и глубину до короткой опоры или иного препятствия, включая сам короб',()=>{
  expect(runnerLayout(card,{...opening,rightX:224}).ok).toBe(false);
  expect(runnerLayout(card,{...opening,rightX:225,backZ:400}).ok).toBe(true);
  const short=runnerLayout(card,{...opening,backZ:399.5});
  expect(short.ok).toBe(false);
  expect(short.blockers.join(' ')).toMatch(/369[.,]5.*370/);
  const longer={...card,box:{...card.box,depthMm:420}};
  expect(runnerLayout(longer,{...opening,backZ:446}).ok).toBe(false);
  expect(runnerLayout(longer,{...opening,backZ:447}).ok).toBe(true);
});

it('не предлагает сборку при неизвестных параметрах, пустом проёме или неположительных размерах деталей',()=>{
  const results=[
    runnerLayout({...card,facadeInsetMm:undefined},opening),
    runnerLayout({...card,box:{...card.box,bottom:'overlay'}},opening),
    runnerLayout({...card,box:{...card.box,depthMm:12}},opening),
    runnerLayout({...card,minWidthExclusiveMm:10},{...opening,rightX:64}),
    runnerLayout({...card,box:{...card.box,riseMm:155}},opening),
    runnerLayout(card,{...opening,topY:20}),runnerLayout(card,{...opening,leftX:NaN}),
    runnerLayout(card,{...opening,facadeBottomY:245}),runnerLayout(card,{...opening,backZ:Infinity}),
    runnerLayout(card,{...opening,wallHeight:0}),runnerLayout(card,{...opening,backZ:30}),
    runnerLayout(card,{...opening,topY:Number.MAX_VALUE,facadeTopY:Number.MAX_VALUE}),
  ];
  for(const result of results){
    expect(result).toMatchObject({ok:false,releaseAllowed:false});
    expect(result.blockers.length).toBeGreaterThan(0);
    expect(result).not.toHaveProperty('parts');
    expect(result).not.toHaveProperty('delta');
  }
  expect(results[0].blockers.join(' ')).toMatch(/фасад/i);
});
