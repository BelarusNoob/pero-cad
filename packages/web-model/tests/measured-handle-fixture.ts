import sharp from 'sharp';
import type { CaseworkInput } from '../src/fast-casework.js';
import type { FastSources } from '../src/fast-sources.js';
import type { PendingMeasuredPulls } from '../src/measured-casework-photo-facts.js';

export function measuredHandleFixture(withChoices = false) {
  const pixelSize = { width: 1000, height: 800 };
  const sources: FastSources = {
    roles: ['drawing', 'appearance'], sizes: [pixelSize, pixelSize], hints: [], notes: [],
    views: [[1160, 1440, 470], [650, 1350, 430]].map(([widthMm, heightMm, depthMm], i) => ({
      image: 1, widthMm, heightMm, depthMm, measurements: [], columns: [], unresolved: [],
      shells: [{ leftMm: 0, rightMm: widthMm, widthMm, topMm: heightMm }], imageSize: pixelSize,
      bounds: { left: 75 + 400 * i, top: 50, right: 420 + 380 * i, bottom: 720 }, mmPerPixel: 2,
      profile: { aspect: widthMm / heightMm, steps: [] },
    })),
  };
  const input: CaseworkInput & Pick<FastSources, 'views'> = {
    brief: 'Собери два шкафа по чертежу и фотографии.', requestText: 'Собери два шкафа по чертежу и фотографии.',
    views: sources.views, closurePlacement: 'measured-slots',
    layout: { visualImage: 2, sources: [{ image: 1, role: 'drawing' }, { image: 2, role: 'appearance' }], accessories: [], blocks: [
      { id: 'wide', name: 'Двустворчатый шкаф', kind: 'cabinet', bbox: [60, 100, 580, 850],
        dimensions: { widthMm: 1160, heightMm: 1440, depthMm: 470 }, faces: [
          { kind: 'door', bbox: [60, 100, 320, 850], surface: 'front' },
          { kind: 'door', bbox: [320, 100, 580, 850], surface: 'front' },
        ] },
      { id: 'narrow', name: 'Узкий шкаф', kind: 'cabinet', bbox: [650, 150, 940, 850],
        dimensions: { widthMm: 650, heightMm: 1350, depthMm: 430 }, faces: [
          { kind: 'door', bbox: [650, 150, 940, 850], surface: 'front',
            pull: { kind: 'bar', form: 'projecting', evidence: 'visual', bbox: [680, 410, 687, 550] } },
        ] },
    ] },
  };
  const pending: PendingMeasuredPulls = { image: 2, pixelSize, items: [{ item: 1, unit: 'wide', declaredSlot: 'west', faceIndex: 0,
    kind: 'bar', hint: [302, 258, 338, 445], nearby: [
      { slot: 'west', faceIndex: 0, bbox: [60, 80, 320, 680] },
      { slot: 'east', faceIndex: 1, bbox: [320, 80, 580, 680] },
    ], choices: withChoices ? [
      { slot: 'west', faceIndex: 0, bbox: [309, 265, 316, 427] },
      { slot: 'east', faceIndex: 1, bbox: [328, 265, 335, 427] },
    ] : [],
  }] };
  return { input, sources, pending };
}

export function handleReferencePng(handle: 'left' | 'right' | 'none', seed: number) {
  const random = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
  const dots = [70, 345, 660].flatMap(start => Array.from({ length: 170 }, () => {
    const x = start + Math.floor(random() * 180), y = 105 + Math.floor(random() * 540);
    const shade = 112 + Math.floor(random() * 110), length = 4 + Math.floor(random() * 23);
    return `<path d="M ${x},${y} h ${length} l -2,5 v 4" fill="none" stroke="rgb(${shade},${shade},${shade})" stroke-width="2"/>`;
  })).join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="800">
    <rect width="1000" height="800" fill="#a6a6a6"/>
    <rect x="60" y="80" width="520" height="600" fill="#cecbc3"/>
    <rect x="650" y="120" width="290" height="560" fill="#cecbc3"/>
    <path d="M 320,80 v 600 M 60,175 h 520" stroke="#3e3830" stroke-width="2"/>
    ${dots}${handle === 'none' ? '' : `<rect x="${handle === 'left' ? 309 : 328}" y="266" width="7" height="162" fill="#392d24"/>`}
  </svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}
