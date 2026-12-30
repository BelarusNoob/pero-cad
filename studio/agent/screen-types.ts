// В историю референсов попадают только вложения пользователя.
// Кадр рабочего окна связан с файлом и сообщением независимо от них.
export type ViewFrame={
  jpeg?:string;
  xray:boolean;
  grid:boolean;
  dimensions:boolean;
  selected?:{id:string;sourceId?:string;name:string};
  hidden?:string[];
  transparent?:string[];
  motions?:{id:string;open:number}[];
};

export type ScreenContext={
  revisionId:string;
  source:'assembly'|'sketch';
  sha256:string;
  // jobId указывает файл на экране. targetJobId сохраняет монтаж,
  // когда пользователь временно рассматривает его эскиз.
  jobId?:string;
  targetJobId?:string;
  turnSeq:number;
  frame?:ViewFrame;
};
