import type {HardwareCatalog,HardwareDefinition} from './hardware-catalog.js';

type Fit=Extract<HardwareDefinition['fit'],{box:unknown}>;
export type RunnerCard=Omit<Fit,'box'> & {
  maker:string;article:string;hardwareId?:string;
  box:Omit<Fit['box'],'bottom'>&{heightMm?:number;bottom:'insetRear'|'overlay'};
  notes?:readonly string[];
  travelStagesMm?:readonly number[];
};
export type RunnerCatalog={
  templates:readonly RunnerCard[];
  recheck:()=>Promise<void>;
  hardware?:HardwareCatalog;
};
