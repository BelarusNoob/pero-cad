// В историю референсов попадают только вложения пользователя.
// Кадр рабочего окна связан с файлом и сообщением независимо от них.
export type ViewFrame={
  jpeg?:string;
  xray:boolean;
  grid:boolean;
  dimensions:boolean;
  selected?:{id:string;sourceId?:string;name:string};
  inspectionPair?:[string,string];
  hidden?:string[];
  transparent?:string[];
  motions?:{id:string;open:number}[];
};

export type WorkStage='shape'|'runners'|'joints'|'hardware';
export type ScreenContext={
  revisionId:string;
  source:'assembly'|'sketch'|'working';
  checkpointSeq?:number;
  sha256:string;
  // jobId указывает файл на экране. targetJobId сохраняет монтаж,
  // когда пользователь временно рассматривает его эскиз.
  jobId?:string;
  targetJobId?:string;
  turnSeq:number;
  frame?:ViewFrame;
};
