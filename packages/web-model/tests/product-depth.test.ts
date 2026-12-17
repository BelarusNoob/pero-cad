import {describe,expect,it} from 'vitest';
import {compileScene} from '../src/scene.js';
import {material,webSpecSchema} from '../src/spec.js';
import {resolveProduct} from '../src/product-parameters.js';
import {editExisting} from '../src/edit-plan.js';

const moduleSpec=(props:Record<string,unknown>={})=>webSpecSchema.parse({name:'Детали корпуса',version:1,
  modules:[{id:'unit',name:'Модуль',width:761,height:980,depth:343,shelves:2,...props}]});
const depth=(part:{min:number[];max:number[]})=>Number((part.max[2]-part.min[2]).toFixed(1));

describe('Размерная цепь корпуса и полок',()=>{
  it('сохраняет доли миллиметра, исходный декор и толщину в ведомости и после повторного расчёта',()=>{
    const spec=moduleSpec({backThickness:4.5,shelfFrontInset:1.2,backMaterial:'back-white'});
    const scene=compileScene(spec);
    const rear=scene.panels.find(p=>p.role==='back')!;
    expect(depth(rear)).toBe(4.5);
    expect(scene.panels.filter(p=>p.role==='shelf').map(depth)).toEqual([337.3,337.3]);
    const entry=scene.materials.find(m=>m.id===rear.materialId)!;
    expect(entry).toMatchObject({kind:'back',color:material('back-white').color,thickness:4.5});
    expect(entry.name).toContain('4,5 мм');
    expect(material(rear.materialId)).toEqual(entry);
    expect(material('back-white').thickness).toBe(3);
    expect(compileScene(webSpecSchema.parse(JSON.parse(JSON.stringify(spec)))).panels).toEqual(scene.panels);
  });
  it('для одного корпуса восстанавливает заданную цепь при пропуске полей в ответе ИИ и фиксирует источник',()=>{
    const spec=moduleSpec();
    const result=resolveProduct({spec,rules:[],instruction:'Задняя стенка ХДФ 4 мм. Полки на всю глубину корпуса.'});
    expect(result.spec.modules[0]).toMatchObject({backThickness:4,shelfFrontInset:0});
    expect(result.parameters['unit.backThickness']).toMatchObject({value:4,source:'confirmed'});
    expect(result.parameters['unit.shelfFrontInset']).toMatchObject({value:0,source:'confirmed'});
    expect(result.scene.panels.filter(p=>p.role==='shelf').map(depth)).toEqual([339,339]);
    expect(result.scene.bounds.max[2]).toBe(343);
    expect(spec.modules[0]).not.toHaveProperty('backThickness');
    expect(()=>resolveProduct({spec:moduleSpec({backThickness:6}),rules:[],instruction:'Поменяй цвет',previous:result.parameters})).toThrow(/толщин/iu);
    const edited=resolveProduct({spec:result.spec,rules:[],instruction:'Задник ХДФ толщиной 6,5 мм',previous:result.parameters});
    expect(edited.parameters['unit.backThickness']).toMatchObject({value:6.5,source:'confirmed'});
  });
  it('не применяет размеры дна ящика и отрицания к заднику, не распространяет на соседние изделия',()=>{
    const spec=moduleSpec();
    const original=resolveProduct({spec,rules:[],instruction:'Дно ящика ХДФ 5 мм. Не делай полки на всю глубину.'});
    expect(depth(original.scene.panels.find(p=>p.role==='shelf')!)).toBe(337);
    spec.modules.push({...spec.modules[0],x:900,id:'second'});
    const both=resolveProduct({spec,rules:[],instruction:'В левом блоке задняя стенка 6 мм. Полки на всю глубину.'});
    expect(both.scene.panels.filter(p=>p.role==='back').map(depth)).toEqual([3,3]);
  });
  it('останавливает расчёт, если отступ поглотил полку или с задней стенкой возникло противоречие',()=>{
    expect(()=>compileScene(moduleSpec({shelfFrontInset:340}))).toThrow(/отступ/iu);
    expect(()=>compileScene(moduleSpec({back:false,backThickness:6}))).toThrow(/задн/iu);
    expect(()=>compileScene(moduleSpec({backThickness:0}))).toThrow();
    expect(()=>compileScene(moduleSpec({shelfFrontInset:-1}))).toThrow();
  });
  it('не принимает вопрос, длину панели или размер другого элемента за толщину задника',()=>{
    for (const instruction of ['Задник ХДФ 6 мм?', 'Задняя стенка 720 мм по высоте.',
      'Мягкая спинка 120 мм. Полки на всю глубину или на 20 мм меньше?', 'Без спинки 4 мм, лучше без неё.']){
      const {spec}=resolveProduct({spec:moduleSpec(),rules:[],instruction});
      expect(spec.modules[0].backThickness).toBeUndefined();
      expect(spec.modules[0].shelfFrontInset).toBeUndefined();
    }
  });
  it('учитывает отступ от передней кромки при наличии фасада и сохраняет семейство материала задника',()=>{
    const spec=moduleSpec({doors:1,shelves:1,backMaterial:'back-white'});
    const result=resolveProduct({spec,rules:[],instruction:'Задняя стенка из ХДФ толщиной 5 мм. Отступ полок от передней кромки 7,5 мм.'});
    expect(result.spec.modules[0].backMaterial).toBe('back-white');
    expect(result.parameters['unit.shelfFrontInset']).toMatchObject({value:7.5,source:'confirmed'});
    const front=depth(result.scene.panels.find(p=>p.role==='front')!);
    expect(depth(result.scene.panels.find(p=>p.role==='shelf')!)).toBe(343-front-5-7.5);
  });
  it('сохраняет подтверждения на существующем корпусе при добавлении нового модуля',()=>{
    const prior=resolveProduct({spec:moduleSpec(),rules:[],instruction:'Спинка ХДФ 6 мм. Полки на всю глубину.'});
    const spec=moduleSpec();
    spec.modules.push({...spec.modules[0],x:900,id:'another'});
    const result=resolveProduct({spec,rules:[],instruction:'Добавь второй корпус',previous:prior.parameters});
    expect(result.scene.panels.filter(p=>p.role==='back').map(depth)).toEqual([6,3]);
    expect(result.parameters['unit.shelfFrontInset'].source).toBe('confirmed');
  });
  it('удаляет толщину вместе с задней стенкой и позволяет продолжать работу с корпусом',()=>{
    const initial=resolveProduct({spec:moduleSpec(),rules:[],instruction:'Спинка ХДФ 4 мм. Полки на всю глубину.'});
    const edit=(params:object)=>({operations:[{action:'setParameters',target:{kind:'module',id:'unit'},params}]});
    const stripped=editExisting(initial.spec,edit({back:false}));
    const next=resolveProduct({spec:stripped.spec,rules:[],instruction:'Убери заднюю стенку',previous:initial.parameters});
    expect(next.parameters['unit.backThickness']).toBeUndefined();
    expect(next.spec.modules[0]).not.toHaveProperty('backThickness');
    const added=editExisting(next.spec,edit({shelves:3}));
    expect(added.scene.panels.filter(p=>p.role==='shelf').map(depth)).toEqual([343,343,343]);
    expect(added.scene.panels.some(p=>p.role==='back')).toBe(false);
    expect(depth(initial.scene.panels.find(p=>p.role==='back')!)).toBe(4);
    expect(()=>editExisting(initial.spec,edit({back:false,backThickness:5}))).toThrow(/задн/iu);
  });
});
