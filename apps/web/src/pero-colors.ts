export const pero = [
  '#FAF8F5', '#F3F0EC', '#E6E2DD', '#D3CEC8', '#ADA7A1',
  '#918A84', '#746E68', '#55514D', '#333130', '#0B1012',
] as const;

const lightSelection = { fill: pero[6], accent: pero[9], dimensionStroke: `${pero[9]}c7` };
const darkSelection = { fill: pero[4], accent: pero[1], dimensionStroke: `${pero[1]}c7` };

export function selectionColors(dark: boolean) {
  return dark ? darkSelection : lightSelection;
}
