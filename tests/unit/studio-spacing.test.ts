import {expect,it} from 'vitest';
import {spacing} from '../../apps/frontend/src/live/spacing.js';
const left={min:[0,0,-12],max:[18,740,380]} as const;
it('измеряет чистый проём между габаритами без толщины боковин',()=>{
  const right={min:[462,0,0],max:[480,740,380]} as const;
  expect(spacing(left,right)).toEqual({width:444,height:0,depth:0,distance:444});
  expect(spacing(right,left)).toEqual(spacing(left,right));
});
it('различает расстояния по трём осям и не называет перекрытие габаритов коллизией',()=>{
  expect(spacing(left,{min:[21,744,392],max:[40,764,432]})).toEqual({width:3,height:4,depth:12,distance:13});
  expect(spacing(left,left).distance).toBe(0);
  expect(spacing(left,{min:[18,10,5],max:[38,300,305]}).distance).toBe(0);
});
