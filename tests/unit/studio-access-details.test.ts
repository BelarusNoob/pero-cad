import {it,expect} from 'vitest';
import * as access from '../../studio/kernel/access-details.js';
import type {JointAccessIssue,JointAccessReport} from '../../studio/kernel/joint-access.js';

const item={result:{scene:{panels:[
  {id:'a',name:'Вертикаль'},{id:'b',name:'Опора'},{id:'c',name:'Планка'},
]}}};
const issue:JointAccessIssue={sourceId:'a',panelId:3,ownerId:9,obstacleId:5,
  kind:'panel',distanceMm:0,overlapMm:2,mateSourceId:'b',obstacleSourceId:'c',
  cup:{entry:[10,20,30],outward:[0,1,0],diameterMm:10,depthMm:8,axisBlocked:false}};
const report:JointAccessReport={coverage:'checked',examined:1,issues:[issue],notes:[]};

it('соотносит замечание с чашкой, двумя деталями стыка и отдельным препятствием',()=>{
  const shown=access.explainAccess(report,item);
  expect(shown.issues[0]).toMatchObject({finding:'cup-rim',panel:'Вертикаль',sourceId:'a',
    matePanel:'Опора',mateSourceId:'b',obstaclePanel:'Планка',obstacleSourceId:'c',cup:issue.cup});
  expect(shown.notes.join(' ')).toContain('БАЗИС');
  expect(issue).not.toHaveProperty('finding');
  expect(report.notes).toEqual([]);
});

it('различает затронутую ось, устье, подход и видимость независимо от названия',()=>{
  const unknown={...issue,cup:{...issue.cup,axisBlocked:null},mateSourceId:null,obstacleSourceId:'other'};
  const result=access.explainAccess({...report,coverage:'partial',examined:5,issues:[
    {...issue,cup:{...issue.cup,axisBlocked:true}},unknown,
    {...issue,distanceMm:12},{...issue,kind:'profile',distanceMm:0,overlapMm:null},
    {...issue,kind:'front',distanceMm:0,overlapMm:null},
  ]},item);
  expect(result.coverage).toBe('partial');
  expect(result.issues.map(i=>i.finding)).toEqual(['cup-axis','cup-entry','approach','approach','visible']);
  expect(result.issues[1]).toMatchObject({matePanel:null,obstaclePanel:null});
  expect(result.issues[3].obstaclePanel).toBeNull();
  expect(result.issues[4].obstaclePanel).toBeNull();
  expect(access.explainAccess({...report,coverage:'unavailable',issues:[],examined:0},item)).toEqual(
    {...report,coverage:'unavailable',issues:[],examined:0});
});
