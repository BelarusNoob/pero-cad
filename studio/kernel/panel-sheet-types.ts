export type PanelBand={
  segment:number;material:string|null;thicknessMm:number;widthMm:number|null;
  clip:boolean|null;allowanceMm:number|null;overhungMm:number|null;
  lengthMm:number;holes:number|null;
};
export type PanelCard={
  panelId:number;sourceId:string|null;name:string;material:string|null;thicknessMm:number;
  textureDirection:number|null;textureAngleRad:number|null;segmentCount:number;
  bands:PanelBand[];catalogHoles:number|null;edgeHoles:number|null;
};
export type PanelSheet={coverage:'checked'|'partial'|'unavailable';panels:PanelCard[]};
