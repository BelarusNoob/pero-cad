import { describe, expect, it } from 'vitest';
import { applyDimensionCorrections, needsDimensionReviewImages, readDimensionCorrections } from '../src/dimension-review-edits.js';
import type { DimensionGroup } from '../src/dimension-review-types.js';

const groups:DimensionGroup[]=[
  {id:'product',label:'Перегородка',dimensions:[
    {id:'height',label:'Высота',valueMm:2500,source:'estimated',basis:'По двери',scale:{anchorId:'anchorDoorHeight',factor:1.25}},
    {id:'width',label:'Ширина',valueMm:1000,source:'estimated',basis:'Пропорция вида',scale:{anchorId:'height',factor:.4}},
    {id:'depth',label:'Глубина',valueMm:80,source:'assumed',basis:'Эскизный профиль'},
  ]},
  {id:'slats',label:'Рейки',dimensions:[
    {id:'slatWidth',label:'Ширина рейки',valueMm:32,source:'assumed',basis:'Эскиз'},
    {id:'slatPitch',label:'Шаг реек',valueMm:65,source:'estimated',basis:'Вид',scale:{anchorId:'width',factor:.065}},
  ]},
  {id:'scale-reference',label:'Ориентир масштаба',dimensions:[
    {id:'anchorDoorHeight',label:'Высота двери',valueMm:2000,source:'assumed',basis:'Видимая дверь'},
  ]},
];
const values=(g:DimensionGroup[])=>Object.fromEntries(g.flatMap(group=>group.dimensions.map(d=>[d.id,d.valueMm])));
describe('числовой ответ на карточку',()=>{
  it('разбирает ориентир и частную поправку, пересчитывает зависимости и сохраняет явный размер',()=>{
    const edits=readDimensionCorrections('Дверь на фото высотой 2100 мм, а рейки сделай по 40 мм',groups)!;
    const changed=applyDimensionCorrections(groups,edits);
    expect(values(changed)).toMatchObject({anchorDoorHeight:2100,height:2625,width:1050,slatWidth:40,depth:80});
    expect(changed[1].dimensions[0].source).toBe('user');
    expect(values(groups).height).toBe(2500);
  });
  it('обрабатывает единицы и сохраняет чужие размеры',()=>{
    const change=readDimensionCorrections('увеличь глубину на 2 см',groups)!;
    expect(values(applyDimensionCorrections(groups,change)).depth).toBe(100);
    expect(readDimensionCorrections('ширина 900, остальное верно',groups)?.[0]).toMatchObject({id:'width',valueMm:900});
    expect(readDimensionCorrections('ширина около 900 мм',groups)?.[0]).toMatchObject({id:'width',valueMm:900,source:'estimated'});
    expect(readDimensionCorrections('900 × 2600 × 85 мм',groups)?.map(x=>x.valueMm)).toEqual([900,2600,85]);
  });
  it('не угадывает диапазон, отрицание и не игнорирует дополнительное визуальное указание',()=>{
    for(const t of ['ширина 60 или 80','не 800 мм','ширина 900, и сравни с новой фотографией','почему ширина 900?'])
      expect(readDimensionCorrections(t,groups)).toBeUndefined();
  });
  it('загружает сохранённый кадр только при запросе нового визуального сравнения',()=>{
    expect(needsDimensionReviewImages('Оцени шаг по правой части второго фото',groups)).toBe(true);
    expect(needsDimensionReviewImages('Дверь на фото высотой 2100 мм, а рейки по 40 мм',groups)).toBe(false);
  });
});
