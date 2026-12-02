import { describe, expect, it } from 'vitest';
import { glbParts, readGlbArtifact } from '../src/glb-artifact.js';
import { makeGlb } from '../src/glb.js';
import type { Scene } from '../src/spec.js';

describe('GLB пустой планировки', () => {
  it('пишет сохранённую сцену без объектов и пустого бинарного блока', () => {
    const empty: Scene = {
      name: 'Черновик', units: 'mm', bounds: { min: [0, 0, 0], max: [4000, 2600, 2400] },
      modules: [], materials: [], panels: [],
    };
    const bytes = makeGlb(empty);
    const jsonLength = bytes.readUInt32LE(12);
    expect(bytes.length).toBe(20 + jsonLength);
    const document = JSON.parse(bytes.toString('utf8', 20, 20 + jsonLength));
    expect(document.scenes).toEqual([{ name: empty.name }]);
    expect(document.nodes).toBeUndefined();
    expect(document.buffers).toBeUndefined();
    expect([...glbParts(readGlbArtifact(bytes))]).toEqual([]);
  });
});
