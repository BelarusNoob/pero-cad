type Vector = [number, number, number];

export type SceneAuxiliaryObject =
  | { id: string; kind: 'point'; positionMm: Vector }
  | { id: string; kind: 'guide'; positionMm: Vector; direction: Vector };
