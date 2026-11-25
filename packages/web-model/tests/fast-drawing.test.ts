import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { readDimensionedViews, type DrawingWord } from '../src/fast-drawing.js';

const word = (text: string, left: number, top: number, width: number, height: number, rotation: 0 | 90 = 0): DrawingWord =>
  ({ text, left, top, width, height, rotation, confidence: 95 });
const horizontal = (text: string, x: number, y: number) => word(text, x - 15, y - 19, 30, 17);
const vertical = (text: string, x: number, y: number) => word(text, x - 18, y - 18, 16, 36, 90);

function straightView() {
  const lines = [
    // Carcass, paired faces of horizontal boards, and outer floor.
    'M80 100H344V580H80Z M84 100V560 M210 180V560 M214 180V560 M340 100V560',
    'M80 104H344 M80 176H344 M80 180H344 M80 452H344 M80 456H344 M80 560H344',
    // Long dimension guides and short extensions connecting their projected faces.
    'M80 620H344 M80 616V624 M344 616V624 M84 554H340',
    'M48 100V580 M46 100H77 M46 180H77 M46 560H77 M46 580H77',
    'M70 104V176 M68 104H77 M68 176H77 M103 456V560 M99 456H110 M99 560H110',
  ];
  const image = `<svg xmlns="http://www.w3.org/2000/svg" width="540" height="660" shape-rendering="crispEdges">
    <rect width="540" height="660" fill="#fff"/>
    ${lines.map((d, i) => `<path d="${d}" fill="none" stroke="${i < 2 ? '#111' : '#999'}" stroke-width="1"/>`).join('')}
  </svg>`;
  const words = [
    word('1', 187, 601, 9, 17), word('320', 200, 601, 30, 17),
    horizontal('630', 147, 554), horizontal('630', 277, 554),
    vertical('400', 48, 140), vertical('1.900', 48, 370), vertical('100', 48, 570),
    vertical('360', 70, 140), vertical('520', 103, 508),
  ];
  return { image, words };
}

describe('Локальное чтение размерных видов', () => {
  it.each(['png', 'jpeg'] as const)('привязывает подписи к ортогональной геометрии %s', async format => {
    const { image, words } = straightView();
    const bytes = await sharp(Buffer.from(image)).toFormat(format).toBuffer();
    const [view, extra] = await readDimensionedViews(bytes, words, { stockThicknessMm: 20,
      envelopes: [{ widthMm: 1320, heightMm: 2400, depthMm: 580 }] });
    expect(extra).toBeUndefined();
    expect(view).toMatchObject({ widthMm: 1320, heightMm: 2400, depthMm: 580, plinthMm: 100,
      topBox: { heightMm: 400, bottomMm: 2000, clearHeightMm: 360 } });
    expect(view.bounds.left).toBeCloseTo(80, -1);
    expect(view.columns.map(col => [col.leftMm, col.rightMm, col.clearWidthMm, col.topMm])).toEqual([
      [20, 650, 630, 2400], [670, 1300, 630, 2400],
    ]);
    expect(view.shells).toEqual([{ leftMm: 0, rightMm: 1320, widthMm: 1320, clearWidthMm: 1280, topMm: 2400 }]);
    expect(view.columns[0].shelves).toContainEqual({ levelMm: 620, toMm: 640, confirmed: true });
    expect(view.columns[1].shelves[0].confirmed).toBe(false);
    expect(view.measurements.some(mark => mark.valueMm === 1320 && mark.axis === 'x')).toBe(true);
    expect(view.measurements.some(mark => mark.valueMm === 1900 && mark.axis === 'y')).toBe(true);
  });

  it('игнорирует отдельные цифры на карточке и размерные подсказки без линий корпуса', async () => {
    const card = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="550" height="660">
      <rect width="550" height="660" fill="#fff"/><text x="90" y="150" font-size="24">Cabinet 1320 × 2400 × 580</text>
      <path d="M40 190H470 M40 304H470 M40 395H470" fill="none" stroke="#333"/>
    </svg>`);
    expect(await readDimensionedViews(await sharp(card).png().toBuffer(), [word('1320', 165, 132, 57, 19)],
      { stockThicknessMm: 20, envelopes: [{ widthMm: 1320, heightMm: 2400, depthMm: 580 }] })).toEqual([]);
  });

  it('возвращает габарит отдельно от неподтверждённых чистых пролётов', async () => {
    const { image, words } = straightView();
    const result = await readDimensionedViews(await sharp(Buffer.from(image)).png().toBuffer(),
      words.filter(label => label.text !== '630'), { stockThicknessMm: 20, envelopes: [{ widthMm: 1320, heightMm: 2400 }] });
    expect(result[0]).toMatchObject({ widthMm: 1320, heightMm: 2400, columns: [], shells: [] });
    expect(result[0].unresolved.some(item => item.includes('Чистые ширины'))).toBe(true);
  });

  it('восстанавливает один непрочитанный размер внутри отдельного подписанного корпуса', async () => {
    const { image, words } = straightView();
    const raster = image.replace('M210 180V560 M214 180V560',
      'M144 180V560 M148 180V560 M208 100V560 M212 100V580 M216 100V560 M276 180V560 M280 180V560')
      .replace('M84 554H340', 'M84 554H340 M84 77H340');
    const ocr = [
      ...words.filter(mark => mark.text !== '630'),
      horizontal('620', 146, 77), horizontal('620', 278, 77),
      horizontal('300', 114, 554), horizontal('300', 178, 554), horizontal('300', 246, 554),
    ];
    const [view] = await readDimensionedViews(await sharp(Buffer.from(raster)).png().toBuffer(), ocr,
      { stockThicknessMm: 20, envelopes: [{ widthMm: 1320, heightMm: 2400 }] });
    expect(view.shells.map(shell => [shell.widthMm, shell.clearWidthMm])).toEqual([[660, 620], [660, 620]]);
    expect(view.columns.map(col => [col.leftMm, col.clearWidthMm, col.clearWidthSource])).toEqual([
      [20, 300, 'label'], [340, 300, 'label'], [680, 300, 'label'], [1000, 300, 'closed-chain'],
    ]);
  });

  it.each([
    { markedAt: 178, face: 'center', expected: 1370, discrepancy: false },
    { markedAt: 180, face: 'min', expected: 1360, discrepancy: true },
  ] as const)('различает ось и нижнюю пласть по короткой выноске $markedAt', async row => {
    const { image, words } = straightView();
    const raster = image.replace('</svg>', `<path d="M103 ${row.markedAt}V452 M95 ${row.markedAt}H109 M95 452H109"
      fill="none" stroke="#222" stroke-width="1"/></svg>`);
    const [view] = await readDimensionedViews(await sharp(Buffer.from(raster)).png().toBuffer(),
      [...words, vertical('1370', 103, (row.markedAt + 452) / 2)], { stockThicknessMm: 20,
        envelopes: [{ widthMm: 1320, heightMm: 2400 }] });
    const constraint = view.columns[0].verticalConstraints?.find(mark => mark.valueMm === 1370);
    expect(constraint).toMatchObject({ upper: { part: 'tier-floor', face: row.face },
      lower: { part: 'shelf', face: 'max', shelfIndex: 0 }, projectedMm: row.expected });
    expect(view.columns[0].shelves[0]).toEqual({ levelMm: 620, toMm: 640, confirmed: !row.discrepancy });
    expect(view.unresolved.some(issue => issue.includes('на 10 мм'))).toBe(row.discrepancy);
  });

  it.each([
    { end: 456, label: '310', face: 'min' },
    { end: 452, label: '290', face: 'max' },
  ] as const)('сохраняет размер интервала по подписанной пласти $face', async row => {
    const { image, words } = straightView();
    const raster = image.replace('M80 452H344', 'M80 390H344 M80 394H344 M80 452H344')
      .replace('</svg>', `<path d="M137 394V${row.end} M130 394H145 M130 ${row.end}H145"
        fill="none" stroke="#888" stroke-width="1"/></svg>`);
    const [view] = await readDimensionedViews(await sharp(Buffer.from(raster)).png().toBuffer(),
      [...words, vertical(row.label, 137, (394 + row.end) / 2)], { stockThicknessMm: 20,
        envelopes: [{ widthMm: 1320, heightMm: 2400 }] });
    expect(view.columns[0].shelfLevelsMm).toEqual([620, 930]);
    expect(view.columns[0].verticalConstraints?.find(mark => mark.valueMm === Number(row.label))).toMatchObject({
      upper: { part: 'shelf', shelfIndex: 1, face: 'min' }, lower: { part: 'shelf', shelfIndex: 0, face: row.face },
      projectedMm: Number(row.label),
    });
    expect(view.columns[0].verticalConstraints?.find(mark => mark.valueMm === 520)).toMatchObject({
      lower: { part: 'plinth', face: 'max' }, projectedMm: 520,
    });
  });

  it('распределяет невязку только при явно выбранном чтении одинаковых целых подписей', async () => {
    const { image, words } = straightView();
    const rows = [260, 264, 344, 348, 428, 432, 512, 516].map(y => `M80 ${y}H344`).join(' ');
    const raster = image.replace('M80 452H344 M80 456H344', rows)
      .replace('M103 456V560 M99 456H110 M99 560H110', 'M103 180V560');
    const marks = [...words.filter(entry => entry.text !== '520'), vertical('219', 103, 538),
      ...[472, 388, 304, 220].map(y => vertical('400', 103, y))];
    const bytes = await sharp(Buffer.from(raster)).png().toBuffer();
    const args = { stockThicknessMm: 20, envelopes: [{ widthMm: 1320, heightMm: 2400 }] };
    const [strict] = await readDimensionedViews(bytes, marks, args);
    expect(strict.columns[0].shelfLevelsMm).toEqual([319, 739, 1159, 1579]);
    expect(strict.columns[0].verticalConstraints?.map(mark => mark.projectedMm)).toContain(401);
    const [atPrintResolution] = await readDimensionedViews(bytes, marks, { ...args, allowIntegerLabelRounding: true });
    expect(atPrintResolution.columns[0].shelfLevelsMm).toEqual([319, 739.25, 1159.5, 1579.75]);
    const compared = atPrintResolution.columns[0].verticalConstraints!;
    expect(compared.find(mark => mark.valueMm === 219)).toMatchObject({ projectedMm: 219 });
    expect(compared.filter(mark => mark.valueMm === 400)).toHaveLength(4);
    expect(compared.filter(mark => mark.valueMm === 400).every(mark => mark.projectedMm === 400.25 &&
      mark.interpretation === 'integer-label-resolution')).toBe(true);
    expect(atPrintResolution.unresolved.some(item => item.includes('400,25 мм каждый'))).toBe(true);
    const higherPrecision = marks.map((entry, index) => index === marks.length - 1 ? { ...entry, text: '400.0' } : entry);
    const [locked] = await readDimensionedViews(bytes, higherPrecision, { ...args, allowIntegerLabelRounding: true });
    expect(locked.columns[0].verticalConstraints?.some(mark => mark.interpretation !== undefined)).toBe(false);
    expect(locked.unresolved.some(item => item.includes('на 1 мм'))).toBe(true);
  });
});
