import { decodeLabelFrame } from './label-reader-core';
import type { LabelFrame } from './label-reader-frame';

const decoder = self as unknown as {
  onmessage: (event: MessageEvent<LabelFrame>) => void;
  postMessage: (value: string | null) => void;
};

decoder.onmessage = ({ data }) => decoder.postMessage(decodeLabelFrame(data));
