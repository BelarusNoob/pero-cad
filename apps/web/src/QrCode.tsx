import qrcode from 'qrcode-generator';
import { useMemo } from 'react';

const quietZone = 4;

function qrGraphic(value: string) {
  const matrix = qrcode(0, 'M');
  matrix.addData(value, 'Byte');
  matrix.make();
  const count = matrix.getModuleCount();
  const path: string[] = [];
  for (let row = 0; row < count; row++) {
    let start = 0;
    for (let column = 0; column <= count; column++) {
      if (column < count && matrix.isDark(row, column)) continue;
      if (column > start) {
        const run = column - start;
        path.push(`M${start + quietZone} ${row + quietZone}h${run}v1h-${run}z`);
      }
      start = column + 1;
    }
  }
  return { size: count + quietZone * 2, path: path.join('') };
}

export function qrCodeSvg(value: string): string {
  const { size, path } = qrGraphic(value);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size * 8}" height="${size * 8}" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><rect width="${size}" height="${size}" fill="#fff"/><path fill="#000" d="${path}"/></svg>`;
}

export function QrCode({ value, label, className }: { value: string; label: string; className?: string }) {
  const { size, path } = useMemo(() => qrGraphic(value), [value]);
  return <svg role="img" aria-label={label} className={className} width={144} height={144}
    viewBox={`0 0 ${size} ${size}`} shapeRendering="crispEdges">
    <rect width={size} height={size} fill="#fff" />
    <path d={path} fill="#000" />
  </svg>;
}
