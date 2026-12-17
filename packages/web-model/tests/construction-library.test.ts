import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { readNativePreviewModel } from '../src/native-artifact.js';
import { extractConstruction } from '../src/construction-reader.js';
import { compileScene } from '../src/scene.js';
import { webSpecSchema } from '../src/spec.js';
import { exportB3dBytesForTest, hasB3dExporter } from './b3d-test-helper.js';

describe('Библиотека инженерных аналогов', () => {
  it.runIf(hasB3dExporter)('собирает вложенные группы и различает перемещение детали и всей сборки', async () => {
    const { collectLibrary } = await import('../src/construction-library.js');
    const scene=compileScene(webSpecSchema.parse({ version:1,name:'Образец',modules:[{
      id:'closet',name:'Шкаф',width:600,height:720,depth:400,shelves:1,
    }] }));
    const doc=extractConstruction(readNativePreviewModel(exportB3dBytesForTest(scene)));
    const original=doc.panels;
    const originalGroup=doc.groups[0];
    const copy=(id:string, x:number, delta=0)=>original.map((p,i)=>{
      const shift=(point:number[])=>[point[0]+x,point[1]+(i===2?delta:0),point[2]] as [number,number,number];
      return {...p,path:id+'.0.'+i,group:id+'.0',shape:{...p.shape,min:shift(p.shape.min),max:shift(p.shape.max)}};
    });
    doc.panels=[...copy('0',0),...copy('1',800),...copy('2',1600,25)];
    doc.groups=['0','1','2'].flatMap(path=>[{...originalGroup,path,name:'Шкаф'},
      {...originalGroup,path:path+'.0',group:path,name:'Наполнение'}]);
    const db=new DatabaseSync(':memory:');
    try {
      const cards=collectLibrary(db,[{id:'a',project:'p',ext:'b3d',sha256:'f'.repeat(64)}],()=>doc);
      const units=cards.filter(c=>c.family==='Шкаф'&&c.scope==='assembly');
      expect(units).toHaveLength(3);
      expect(units[0].boxes.length).toBe(original.length);
      expect(units[0].pattern).toEqual(units[1].pattern);
      expect(units[0].pattern).not.toEqual(units[2].pattern);
    } finally {db.close();}
  });

  it.runIf(hasB3dExporter)('сохраняет источники локально, ищет панели и не выдаёт персональные сведения', async () => {
    const { collectLibrary, searchConstructions } = await import('../src/construction-library.js');
    const scene = compileScene(webSpecSchema.parse({ version:1,name:'Частные сведения',modules:[{
      id:'case',name:'Шкаф клиента 777777',width:600,height:720,depth:400,shelves:2,doors:2,
    }] }));
    const doc = extractConstruction(readNativePreviewModel(exportB3dBytesForTest(scene)));
    const ref = {id:'private-file-id',product:'private-product',project:'secret-project',ext:'b3d',status:'DONE',sha256:'f'.repeat(64)};
    const db = new DatabaseSync(':memory:');
    try {
      const library = collectLibrary(db,[ref,{...ref,id:'another-attachment'}],()=>doc);
      expect(db.prepare('select count(*) as n from sources').get()?.n).toBe(2);
      expect(db.prepare('select count(*) as n from models').get()?.n).toBe(1);
      expect(db.prepare('select count(*) as n from panels').get()?.n).toBe(scene.panels.length);
      expect(JSON.stringify(library)).not.toMatch(/private|secret|777777|клиента|Частные|f{64}/u);
      const hits = searchConstructions(library,{query:'шкаф',width:600});
      expect(hits.length).toBeGreaterThan(0);
      expect(hits[0].completed).toBe(true);
      expect(searchConstructions(library,{query:'шкаф',exclude:[hits[0].source]})).toEqual([]);
      expect(searchConstructions(library,{query:'совсемнетакогоматериала'})).toEqual([]);
    } finally {db.close();}
  });

  it('обозначает компоненты SKP как справочные, пропуски сохраняет в описи',async()=>{
    const { collectLibrary } = await import('../src/construction-library.js');
    const db = new DatabaseSync(':memory:');
    try {
      const ref={id:'a',product:'p',project:'k',ext:'skp',status:'PRODUCTION',sha256:'a'.repeat(64)};
      const cards=collectLibrary(db,[ref,{...ref,id:'b',sha256:'b'.repeat(64)}],key=>key===ref.sha256?
        {components:[{index:0,sizeMm:[600,18,450],name:'Полка'}],placements:[],coverage:'partial'}:undefined);
      expect(cards).toHaveLength(1);
      expect(cards[0]).toMatchObject({kind:'skp',completed:false,coverage:'partial'});
      expect(db.prepare("select count(*) as n from models where coverage='unavailable'").get()?.n).toBe(1);
    } finally {db.close();}
  });
});
