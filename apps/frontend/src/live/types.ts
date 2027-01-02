import type { Artifact } from '../artifacts.js';
import type { PanelSheet } from '../../../../studio/kernel/panel-sheet-types.js';
import type { ViewFrame } from '../../../../studio/agent/screen-types.js';
import type { ProviderIssue } from '../../../../studio/provider/issue.js';

export type Revision = {id:string;parentId:string|null;jobId:string;seq:number};
export type ImageData = {type:'image';mimeType:string;data:string};
export type Pin = {revisionId:string;partId:string;name:string};
export type Note = {revisionId:string;partId:string;text:string};
export type Input = {text?:string;images?:ImageData[];notes?:Note[];answers?:{question:string;answer:string}[]};
export type Question = {question:string; options?:string[]; imageIndex?:number; view?:'front'|'top'|'corner'|'side'};
export type Activity = {type:'turn'|'text'|'tool_start'|'tool_end'|'error';id?:string;tool?:string;
  label?:string;delta?:string;ok?:boolean;message?:string;durationMs?:number};
export type EventRow = {seq:number;at:string;kind:'input'|'start'|'stop'|'end'|'progress'|'checkpoint';
  stage?:import('../../../../studio/agent/screen-types.js').WorkStage;
  id?:string;mode?:'now'|'queue';jobId?:string;revisionId?:string;status?:'questions'|'completed'|'failed'|'unknown'|'cancelled';
  issue?:ProviderIssue;providerPaused?:boolean;recoveryBlocked?:boolean;recoverySeq?:number;resumeJobId?:string;
  discardPending?:boolean; join?:string|null;
  hasAssembly?:boolean;baseJobId?:string;assemblyJobId?:string;assemblyCleared?:boolean;mountPending?:boolean;
  input?:Omit<Input,'images'> & {images?:{index:number;mimeType:string}[]};activity?:Activity;
  questions?:Question[];answer?:string;profile?:string;parentId?:string|null;baseRevisionId?:string};
export type ItemSummary = {id:string;title:string;updatedAt:string;revisionId?:string;access:'owner'|'editor'|'viewer'|'admin'};
export type AgentProfile = {id:string;title:string;reasoning?:string};
export type ContactReport = {
  coverage:'checked'|'partial'|'unavailable';
  examined:number;
  notes:string[];
  pairs:{partIds:[string,string];axis:'x'|'y'|'z';areaMm2:number;gapMm:number}[];
  unconnected:string[];
  islands?:string[][];
};
export type MotionReport = {
  coverage:'checked'|'partial'|'unavailable';
  examined:number;
  notes:string[];
  motions:{id:string;label:string;kind:string;tested:number}[];
  findings:{motionId:string;partIds:[string,string];fraction:number;volumeMm3:number}[];
};
export type GeometryReview = {
  contacts?:ContactReport;
  motion?:MotionReport;
  coverage:'checked'|'partial'|'unavailable';
  examined:number;
  notes:string[];
  findings:{kind:'overlap'|'duplicate';partIds:[string,string];volumeMm3:number}[];
};
export type LiveArtifact = Omit<Artifact,'b3d'|'parts'> & {
  b3d:string;parts:(Artifact['parts'][number]&{sourceId:string})[];
  geometryReview?:GeometryReview;
  panelSheet?:PanelSheet;
};
export type AssemblyRef={revisionId:string;jobId:string;sha256?:string};
export type MotionTarget={jobId:string;revisionId:string;sha256:string};
export type MountFinding={
  partIds:[string,string];kind:'travel'|'closed'|'seat'|'mechanism';motionId?:string;
  fraction:number;volumeMm3?:number;intersection:'volume'|'crossing';
  beforeDrilling?:true;
};
export type MountReport=MotionTarget&{
  coverage:'checked'|'partial'|'unavailable';examined:number;tested:number;unverified:number;notes:string[];
  parts:{id:string;name:string;sourceId?:string;kind:'panel'|'solid'|'hardware'}[];
  motions:{id:string;label:string;kind:string;tested:number;requiresOpen:string[]}[];
  findings:MountFinding[];
};
export type Inspection={
  artifact:LiveArtifact&AssemblyRef;finding:MountFinding;positions:ReadonlyMap<string,number>;partIds:[string,string];
};
export type InspectionActions={artifact:LiveArtifact&AssemblyRef;current?:Inspection;show:(value:Inspection)=>void};
export type CaptureView=(artifact:LiveArtifact)=>ViewFrame|undefined;
export type RecoveryPhase='paused'|'waiting'|'active'|'blocked';
export type ChatProps={
  recovery?:{phase:RecoveryPhase;checkpoint?:{checkpointSeq:number}};
  inspection?:InspectionActions;
  onPreview?:(ref:AssemblyRef)=>void;
  assemblyJobId?:string;otherAssembly?:boolean;
  itemId:string;
  events:EventRow[]; active:boolean; sending:boolean; pins:Pin[]; paused?:boolean;
  profiles:AgentProfile[]; profile:string; onProfile?:(id:string)=>void;
  onRemovePin:(pin:Pin)=>void;
  onSend:(input:Input,mode:'now'|'queue')=>Promise<void>;
  onStop:()=>void;
  imageUrl:(messageId:string,index:number)=>string;
  onView:(view:'front'|'top'|'corner'|'side')=>void;
  onRevision:(id:string)=>void;
  version?:number;
  partLabel?:(id:string,revisionId:string)=>string;
};
export type CanvasProps={
  recoveryBlocked?:boolean;
  inspection?:Inspection;
  onEndInspection?:()=>void;
  capture?:{current:CaptureView|undefined};
  assembly?:{ref:AssemblyRef;label:string;showing:boolean;loading:boolean};
  working?:{jobId:string;checkpointSeq:number;stage:import('../../../../studio/agent/screen-types.js').WorkStage;paused?:boolean};
  canPin?:(part:LiveArtifact['parts'][number])=>boolean;
  itemId:string;
  viewer?:boolean;
  openFile?:()=>void;
  closingFile?:()=>void;
  importing?:boolean;
  referenceUrls?:string[];
  waitingForReply?:boolean;
  artifact:LiveArtifact|null; dark:boolean; loading:boolean; active:boolean;
  revisions:Revision[]; revisionId?:string; onRevision:(id:string)=>void;
  onPin:(pin:Pin)=>void; events?:readonly EventRow[];
  requestedView?:{mode:'front'|'top'|'corner'|'side';seq:number};
  chatHidden:boolean; onToggleChat:()=>void;
};
