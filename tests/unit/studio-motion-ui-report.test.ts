import {expect,it} from 'vitest';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {MotionResults} from '../../apps/frontend/src/live/AssemblyMotion';
import type {AssemblyView} from '../../apps/frontend/src/live/assembly';
import {inspectedPose,motionReport} from '../../apps/frontend/src/live/assembly-motion';
import type {MountReport} from '../../apps/frontend/src/live/types';

const target={jobId:'job',revisionId:'revision',sha256:'c'.repeat(64)};
function sample():MountReport{
  return {...target,coverage:'partial',examined:4,tested:23,unverified:1,notes:['Проверены отдельные положения.'],
    parts:[{id:'a',name:'Ручка',kind:'hardware'},{id:'b',name:'Стенка',kind:'panel',sourceId:'side'}],
    motions:['door','drawer','other'].map((id,i)=>({id,label:id,kind:'drawer',tested:4,
      requiresOpen:i===1?['door']:[]})),
    findings:[{partIds:['a','b'],kind:'travel',motionId:'drawer',fraction:.421875,
      intersection:'volume',volumeMm3:19.996996},
      {partIds:['a','b'],kind:'seat',fraction:0,intersection:'crossing'}]};
}

function active():AssemblyView{
  return {...target,title:'Контроль',issues:[],glb:'mesh',b3d:'',sourceFormat:'b3d',
    bounds:{min:[0,0,0],max:[900,600,520]},
    parts:sample().parts.map(({id,name,sourceId})=>({id,sourceId:sourceId??id,name,color:'#987654',
      min:[0,0,0],max:[50,50,50],material:'Отделка'})),
    motions:sample().motions.map(({id,label})=>({id,label,kind:'drawer',base:1,
      tracks:[{type:'slide',partIds:[id==='drawer'?'a':id],offset:[0,0,-200]}]}))};
}

it('привязывает ход к конкретной выдаче, открывает зависимую дверь и закрывает прочие механизмы',()=>{
  const artifact=active(),report=motionReport(sample(),target);
  expect(report).toBeDefined();
  const pose=inspectedPose(report!,0,artifact)!;
  expect(pose.artifact).toBe(artifact);
  expect(pose.partIds).toEqual(['a','b']);
  expect(Object.fromEntries(pose.positions)).toEqual({door:1,drawer:.421875,other:0});
  expect(Object.fromEntries(inspectedPose(report!,1,artifact)!.positions)).toEqual({door:0,drawer:0,other:0});
});

it('не переносит запоздавший ответ между файлами, редакциями и заданиями с теми же номерами деталей',()=>{
  const report=sample(),artifact=active();
  for(const changed of [{sha256:'d'.repeat(64)},{jobId:'old'},{revisionId:'previous'}]){
    expect(motionReport({...report,...changed},target)).toBeUndefined();
    expect(inspectedPose(report,0,{...artifact,...changed})).toBeUndefined();
  }
  expect(inspectedPose(report,0,{...artifact,parts:artifact.parts.slice(1)})).toBeUndefined();
  expect(inspectedPose(report,0,{...artifact,motions:artifact.motions.slice(1)})).toBeUndefined();
  expect(inspectedPose(report,0,{...artifact,sourceFormat:'skp'})).toBeUndefined();
  expect(inspectedPose(report,15,artifact)).toBeUndefined();
});

it('отклоняет чужие связи, несогласованные результаты и выдуманные объёмы',()=>{
  const report=sample(),hit=report.findings[0],motion=report.motions[0];
  const bad=(changes:unknown)=>expect(motionReport(changes,target)).toBeUndefined();
  for(const invalid of [{fraction:-.001},{fraction:1.005},{motionId:'absent'},{motionId:undefined},
    {intersection:'crossing'},{volumeMm3:undefined},{volumeMm3:-1},{partIds:['a','a']},{partIds:['a','ghost']}])
    bad({...report,findings:[{...hit,...invalid}]});
  for(const requiresOpen of [['ghost'],['door'],['drawer'],['other','other']])
    bad({...report,motions:[{...motion,requiresOpen},...report.motions.slice(1)]});
  bad({...report,parts:[...report.parts,report.parts[0]]});
  bad({...report,coverage:'unavailable'});
  bad({...report,tested:-1});
});

it('различает помеху, пересечение поверхностей и посадку до вычета сверлений',()=>{
  const report=sample(),artifact=active();
  report.findings.push({...report.findings[0],beforeDrilling:true});
  const html=renderToStaticMarkup(createElement(MotionResults,{report,inspection:{artifact,show:()=>{}}}));
  expect(html).toContain('Возможные помехи (1)');
  expect(html).toContain('Сверить посадку и работу узла (2)');
  expect(html).toContain('Поверхности пересекаются. Объём не подтверждён.');
  expect(html).toContain('Объём пересечения до вычета сверлений 19,997 мм³');
  expect(html).toContain('42,2% (84,375 мм)');
  expect(html).toContain('Точных замеров');
  expect(html).not.toContain('42,1875%');
  expect(html).toContain('Открывание проверено частично');
  expect(html).not.toContain('не найдено');
  const past=renderToStaticMarkup(createElement(MotionResults,{report}));
  expect(past).not.toContain('<button');
  expect(past).toContain('сначала нажмите');
});

it('поясняет отсутствие пар и отличает малое пересечение от нуля',()=>{
  const report=sample();
  report.findings[0].volumeMm3=.0001;
  expect(renderToStaticMarkup(createElement(MotionResults,{report}))).toContain('&lt;0,001 мм³');
  const empty={...report,findings:[],parts:[],examined:0,tested:0,unverified:0,
    notes:['Часть деталей без собственной 3D-геометрии.']};
  const html=renderToStaticMarkup(createElement(MotionResults,{report:empty}));
  expect(html).toContain('В проверенных положениях нет пар для точного замера пересечения');
  expect(html).toContain('Часть деталей без собственной 3D-геометрии.');
  expect(html).not.toContain('Точных замеров');
  expect(html).not.toContain('не найдено');
});
