import type {JointAccessIssue,JointAccessReport} from './joint-access.js';

type AssemblyNames={result:{scene:{panels:readonly {id:string;name:string}[]}}};

function classify(issue:JointAccessIssue){
  if(issue.kind==='front')return 'visible';
  if(issue.kind==='profile'||issue.distanceMm>0)return 'approach';
  if(issue.cup.axisBlocked===null)return 'cup-entry';
  return issue.cup.axisBlocked?'cup-axis':'cup-rim';
}

// Названия нужны для чтения отчёта. Менять стык следует по устойчивым ID
// деталей в редакции, так как новый монтаж может перенумеровать крепления.
export function explainAccess(report:JointAccessReport,snapshot:AssemblyNames){
  const names=new Map(snapshot.result.scene.panels.map(p=>[p.id,p.name]));
  const name=(key:string|null)=>key===null?null:names.get(key)??null;
  const issues=report.issues.map(issue=>({
    ...issue,finding:classify(issue),panel:name(issue.sourceId),matePanel:name(issue.mateSourceId),
    obstaclePanel:issue.kind==='panel'?name(issue.obstacleSourceId):null,
  }));
  const notes=[...report.notes];
  if(issues.length){
    notes.push('Проверены чашки эксцентриков. Для правки стыка edge = sourceId у чашки, face = mateSourceId у ответной детали. obstacleSourceId обозначает препятствие. Сверяй пару с раскладкой. Координаты cup.entry и нормаль cup.outward даны в БАЗИСе, ось X направлена противоположно X студии.');
    notes.push('cup-rim означает перекрытие края чашки при незакрытой этим препятствием оси, cup-axis — перекрыта и ось, cup-entry — вход перекрыт, положение оси не подтверждено. Проверь другую раскладку или отступы стыка. approach указывает на помеху подходу, visible — на видимость чашки спереди. Не делай вывод о доступности инструмента только по оси.');
  }
  return {...report,issues,notes};
}
