import type {JointKit} from '../../studio/library/joint-catalog.js';

// Учебное соединение с условными размерами. В тесте нет записей из библиотеки предприятия.
export function jointFixture():JointKit{
  return {
    version:1,kind:'pero-face-edge-joints',units:'mm',releaseAllowed:false,containsHardwareMeshes:false,
    frame:{origin:'startAtEdgeMidThickness',X:'faceToEdge',Y:'edgeOuterNormalOnCupSide',Z:'XcrossY',
      quaternion:'xyzw',anchors:{start:0,center:0.5,end:1}},
    catalog:[
      {id:'F51',record:{Name:'Шкант 6х24\rA-57',DatumMode:3,ParamType:3,ParamOffset:16,
        MinX:7,MaxX:31,MinY:-3,MaxY:3,MinZ:-3,MaxZ:3,RotHoleIndex:-1,RotEdgeIndex:-1,Holes:[
          {X:16,Y:0,Z:0,DirX:1,DirY:0,DirZ:0,Radius:3,Depth:15,DrillMode:2},
          {X:16,Y:0,Z:0,DirX:-1,DirY:0,DirZ:0,Radius:3,Depth:9,DrillMode:2},
        ]}},
      {id:'F52',record:{Name:'Винт 5х36',DatumMode:3,ParamType:1,ParamOffset:18,
        MinX:0,MaxX:36,MinY:-3,MaxY:3,MinZ:-3,MaxZ:3,RotHoleIndex:-1,RotEdgeIndex:-1,Holes:[
          {X:0,Y:0,Z:0,DirX:1,DirY:0,DirZ:0,Radius:3,Depth:18,DrillMode:1},
          {X:18,Y:0,Z:0,DirX:1,DirY:0,DirZ:0,Radius:2,Depth:18,DrillMode:2},
        ]}},
      {id:'F53',record:{Name:'Стяжка 10/14\rB-97',DatumMode:2,ParamType:2,ParamOffset:16,
        MinX:-10,MaxX:28,MinY:-12,MaxY:0,MinZ:-5,MaxZ:5,RotHoleIndex:-1,RotEdgeIndex:-1,Holes:[
          {X:0,Y:-8,Z:0,DirX:1,DirY:0,DirZ:0,Radius:3,Depth:23,DrillMode:2},
          {X:23,Y:0,Z:0,DirX:0,DirY:-1,DirZ:0,Radius:5,Depth:12,DrillMode:2},
          {X:0,Y:-8,Z:0,DirX:-1,DirY:0,DirZ:0,Radius:2,Depth:10,DrillMode:2},
        ]}},
    ],
    schemes:[
      {id:'J41',scheme:{faceMm:16,edgeMm:16,owners:2,axes:4,cupOnPositiveY:false,mounts:[
        {catalog:'F51',anchor:'start',origin:[-16,0,31],rotation:[1,0,0,0],drills:[
          {panel:'B',entry:[0,0,31],direction:[1,0,0],diameter:6,depth:15,drillMode:2},
          {panel:'A',entry:[0,0,31],direction:[-1,0,0],diameter:6,depth:9,drillMode:2},
        ]},
        {catalog:'F51',anchor:'end',origin:[-16,0,-29],rotation:[0,0,0,1],drills:[
          {panel:'B',entry:[0,0,-29],direction:[1,0,0],diameter:6,depth:15,drillMode:2},
          {panel:'A',entry:[0,0,-29],direction:[-1,0,0],diameter:6,depth:9,drillMode:2},
        ]},
      ]}},
      {id:'J42',scheme:{faceMm:18,edgeMm:18,owners:1,axes:2,cupOnPositiveY:false,mounts:[
        {catalog:'F52',anchor:'center',origin:[-18,0,0],rotation:[0,0,0,1],drills:[
          {panel:'A',entry:[-18,0,0],direction:[1,0,0],diameter:6,depth:18,drillMode:1},
          {panel:'B',entry:[0,0,0],direction:[1,0,0],diameter:4,depth:18,drillMode:2},
        ]},
      ]}},
      {id:'J43',scheme:{faceMm:18,edgeMm:16,owners:1,axes:3,cupOnPositiveY:true,mounts:[
        {catalog:'F53',anchor:'start',origin:[0,8,33],rotation:[0,0,0,1],drills:[
          {panel:'B',entry:[0,0,33],direction:[1,0,0],diameter:6,depth:23,drillMode:2},
          {panel:'B',entry:[23,8,33],direction:[0,-1,0],diameter:10,depth:12,drillMode:2},
          {panel:'A',entry:[0,0,33],direction:[-1,0,0],diameter:4,depth:10,drillMode:2},
        ]},
      ]}},
    ],
  };
}
