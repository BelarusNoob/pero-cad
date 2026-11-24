import { describe, expect, it, vi } from 'vitest';
import type { ModelCall } from '../src/go.js';
import type { SourceNote } from '../src/reference-context.js';
import { actualInventory, specifiedStorageInventory, verifiedStorageComposition } from '../src/storage-inventory.js';
import { buildStorageComposition } from '../src/storage-composition.js';

const card = (requirements: string[]): SourceNote => ({ role:'specification', image:2, subject:'Карточка комплектации',
  measured:[], layout:[], uncertainty:[], requirements });

describe('сверка ведомости шкафов', () => {
  it('выделяет только явное количество, отделяет настенные полки и комплектацию разных предметов', () => {
    expect(specifiedStorageInventory('', [card(['Наполнение: 6 внутренних полок, 3 штанги и один выдвижной ящик.',
      'Две откидные секции, 3 зеркальные двери, вешалка на 7 крючков.', '1 настенная полка 900 × 220 × 24 мм.'])]))
      .toEqual({shelves:6, rods:3, drawers:1, flaps:2, mirrors:3, hooks:7});
    expect(specifiedStorageInventory('В каждой секции по 2 штанги. Примерно 6 крючков.', [card(['2 штанги']), card(['1 штанга'])])).toEqual({});
    expect(specifiedStorageInventory('', [card(['В левом блоке 3 штанги. Правый шкаф — 2 выдвижных ящика.'])])).toEqual({});
  });
  it('считает отдельное зеркало поверх реек независимо от зеркальных дверей', () => {
    const note = card(['Вставки: 2 зеркальные двери, настенное зеркало, вешалка.']);
    expect(specifiedStorageInventory('',[note])).toEqual({mirrors:2,wallMirrors:1});
    const result=buildStorageComposition({name:'Прихожая',blocks:[{id:'cabinet',name:'Шкаф',width:600,height:900,depth:400,
      bays:[{id:'box',name:'Отделение',width:600,zones:[{id:'main',name:'Основное',height:900,front:{kind:'mirror',count:2}}]}]}],
      wallPanels:[{id:'rack',name:'Панель',x:700,width:600,height:800,materialId:'board-oak',
        slats:{count:10,width:15,projection:8,materialId:'board-oak'},mirrors:[{id:'glass',name:'Зеркало',x:200,y:150,width:300,height:450}]}]});
    expect(actualInventory(result.spec)).toMatchObject({mirrors:2,wallMirrors:1});
    expect(result.spec.panels.find(p=>p.name==='Зеркало')).toMatchObject({z:-12,thickness:4,x:900,y:150});
  });
  it('исправляет число настоящих створок короткой операцией и сохраняет параметры корпуса', async () => {
    const args = { name:'Шкаф с антресолью', blocks:[{id:'section',name:'Шкаф',width:800,height:1200,depth:380,
      bays:[{id:'bay',name:'Основная секция',width:800,zones:[{id:'lower',name:'Открытая ниша',height:900}]}],
      topTier:{id:'top',name:'Антресоль',height:300,front:{kind:'flap',count:2}},
    }] };
    const call = vi.fn(async (request: ModelCall) => {
      expect(request.forceTool).toBe('furniture_adjust_storage');
      return {role:'assistant' as const,tool_calls:[{id:'repair',type:'function',function:{name:'furniture_adjust_storage',
        arguments:JSON.stringify({changes:[{action:'set',path:['blocks',0,'topTier','front','count'],value:1}]})}}]};
    });
    const repaired=await verifiedStorageComposition(args,'',[card(['Одна откидная секция'])],{session:'test',deadline:Infinity,call});
    expect(call).toHaveBeenCalledTimes(1);
    expect(repaired.spec.motions).toHaveLength(1);
    expect(repaired.spec.modules[0]).toMatchObject({width:800,height:1200,depth:380});
    expect(args.blocks[0].topTier.front.count).toBe(2);
  });
});
