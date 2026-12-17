import {it,expect,vi} from 'vitest';
import {CadPlannerStore} from '../../../apps/api/src/web/cad-planner-store.js';
import type {Pool} from 'pg';

it('показывает фактическое название сохранённого изделия, число панелей и незавершённые задания',async()=>{
  const base={name:'Новое изделие',updated_at:new Date(1),is_product:true};
  const query=vi.fn().mockResolvedValue({rows:[
    {...base,id:'a',model_name:'  Модуль с дверцей  ',panel_count:'8',model_status:'review'},
    {...base,id:'b',model_name:'Стол',name:'Офисный комплект',panel_count:'6',model_status:'checked'},
    {...base,id:'c',model_name:null,panel_count:null,model_status:null},
    {...base,id:'d',is_product:false,name:'Кабинет'},
  ]});
  const result=await new CadPlannerStore({query} as unknown as Pool).list('owner');
  expect(result[0]).toMatchObject({name:'Модуль с дверцей',productInfo:{status:'review',panels:8}});
  expect(result[1]).toMatchObject({name:'Офисный комплект',productInfo:{status:'checked',panels:6}});
  expect(result[2]).toMatchObject({productInfo:{status:'empty'}});
  expect(result[3]).not.toHaveProperty('productInfo');
  expect(query.mock.calls[0][1]).toEqual(['owner']);
});
