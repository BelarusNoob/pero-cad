import { assemblyOffset, type AssemblyPair, type AssemblyReport, type AssemblySample,
  type AssemblySelection } from './approval3d-assembly-api';

export type Fields = {
  sample?: AssemblySample; pairs: AssemblyPair[]; start: string; end: string;
  diameter?: string; projection?: string; insertion?: string; confirmed?: boolean;
};

export function canSelect(sample: AssemblySample, thickness: number) {
  return sample.faceMm === thickness && sample.edgeMm === thickness &&
    (sample.hasMesh ? !sample.acceptsEnvelope : sample.acceptsEnvelope === true && sample.secondaryStart === 'edge');
}

export function locations({ pairs, start, end }: Fields) {
  const startMm = assemblyOffset(start), endMm = assemblyOffset(end);
  if (!pairs.length || !startMm || (end.trim() && !endMm) ||
      pairs.length * (endMm ? 2 : 1) > 512) return;
  return { startMm, ...(endMm && { endMm }) };
}

export function measurements(fields: Fields) {
  const diameterMm = assemblyOffset(fields.diameter ?? '');
  const projectionMm = assemblyOffset(fields.projection ?? '', true);
  const insertionMm = assemblyOffset(fields.insertion ?? '');
  if (diameterMm && projectionMm !== undefined && insertionMm) return { diameterMm, projectionMm, insertionMm };
}

export function selectionFor(choices: AssemblyReport, fields: Fields): AssemblySelection | undefined {
  const { sample, pairs } = fields;
  const offsets = locations(fields);
  if (!offsets || !sample || !canSelect(sample, choices.carcassThicknessMm) ||
      !choices.samples.includes(sample) || !pairs.every(p => choices.pairs.includes(p))) return;
  const base = { choices, pairs, sample, offsets };
  if (sample.hasMesh) return base;
  const sizes = measurements(fields);
  if (sizes && fields.confirmed === true) return { ...base, envelope: { ...sizes, confirmed: true } };
}

export function editFields(prev: Fields, patch: Partial<Fields>): Fields {
  const next = { ...prev, ...patch };
  if ('sample' in patch || 'pairs' in patch || 'start' in patch || 'end' in patch)
    return { sample: next.sample, pairs: next.pairs, start: next.start, end: next.end };
  if ('diameter' in patch || 'projection' in patch || 'insertion' in patch) next.confirmed = false;
  return next;
}
