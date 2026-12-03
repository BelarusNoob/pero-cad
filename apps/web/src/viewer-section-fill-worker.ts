import { buildSectionFill } from './viewer-section-fill';
import type { SectionFillBuffers, SectionFillRequest } from './viewer-section-fill';

const worker = self as unknown as {
  onmessage: (event: MessageEvent<SectionFillRequest>) => void;
  postMessage: (value: SectionFillBuffers | undefined, transfer?: Transferable[]) => void;
};

worker.onmessage = ({ data }) => {
  const fill = buildSectionFill(data.plane, data.slices);
  worker.postMessage(fill, fill ? [fill.positions.buffer, fill.indices.buffer] : []);
};
