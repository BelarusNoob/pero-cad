import { useLayoutEffect, useMemo, useState } from 'react';
import type { MouseEvent } from 'react';
import { sketchViewDrawing } from '../../../packages/web-model/src/approval-sketch-svg.js';
import type { SketchMark, SketchPoint, SketchSheet, SketchView } from '../../../packages/web-model/src/approval-sketch-types.js';

export type SketchTool = 'horizontal' | 'vertical' | 'callout';
export type SketchCoordinate = number | string;

export type SketchMarkFields = {
  from: [SketchCoordinate, SketchCoordinate];
  to: [SketchCoordinate, SketchCoordinate];
  offsetMm: SketchCoordinate;
  text: string;
};

export const maximumSketchOffset = (view: SketchView) => Math.min(1_000_000, Math.max(20, Math.max(view.widthMm, view.heightMm) * .33));

export function validSketchPoint(view: SketchView, values: readonly SketchCoordinate[]): SketchPoint | undefined {
  const [x, y] = values;
  if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y) ||
    x < 0 || y < 0 || x > view.widthMm || y > view.heightMm) return undefined;
  return [x, y];
}

export function pickSketchPoint(view: SketchView, point: SketchPoint, radiusMm: number): SketchPoint | undefined {
  if (!validSketchPoint(view, point)) return undefined;
  let closest: SketchPoint | undefined;
  let distance = radiusMm;
  for (const anchor of view.anchors) {
    const gap = Math.hypot(anchor[0] - point[0], anchor[1] - point[1]);
    if (gap <= distance) { closest = anchor; distance = gap; }
  }
  if (closest) return closest;
  const round = (value: number, limit: number) => Math.min(Math.round(value * 10) / 10, limit);
  return [round(point[0], view.widthMm), round(point[1], view.heightMm)];
}

export function createSketchMark(view: SketchView, tool: SketchTool, fields: SketchMarkFields, id: string): SketchMark | undefined {
  const from = validSketchPoint(view, fields.from), to = validSketchPoint(view, fields.to);
  if (!from || !to) return undefined;
  if (tool === 'callout') {
    const text = fields.text.trim();
    if (!text || text.length > 240 || Math.hypot(to[0] - from[0], to[1] - from[1]) <= 1e-6) return undefined;
    return { kind: 'callout', id, from, to, text };
  }
  const offsetMm = fields.offsetMm, axis = tool === 'horizontal' ? 0 : 1;
  if (typeof offsetMm !== 'number' || !Number.isFinite(offsetMm) || Math.abs(offsetMm) > maximumSketchOffset(view) ||
    Math.abs(to[axis] - from[axis]) <= 1e-6) return undefined;
  return { kind: 'dimension', id, axis: tool, from, to, offsetMm };
}

export function ApprovalSketchView({ view, sheet, from, to, editable, onPoint }: {
  view: SketchView;
  sheet: SketchSheet;
  from?: SketchPoint;
  to?: SketchPoint;
  editable: boolean;
  onPoint: (point: SketchPoint) => void;
}) {
  const artwork = useMemo(() => {
    const { box, markup } = sketchViewDrawing(view, sheet);
    const viewBox = `${box.x} ${box.y} ${box.width} ${box.height}`;
    return { box, viewBox, svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}">${markup}</svg>` };
  }, [view, sheet]);
  const [preview, setPreview] = useState<{ artwork: typeof artwork; url: string }>();
  useLayoutEffect(() => {
    const url = URL.createObjectURL(new Blob([artwork.svg], { type: 'image/svg+xml;charset=utf-8' }));
    setPreview({ artwork, url });
    return () => URL.revokeObjectURL(url);
  }, [artwork]);

  function choose(event: MouseEvent<SVGSVGElement>) {
    if (!editable) return;
    const matrix = event.currentTarget.getScreenCTM();
    if (!matrix) return;
    const scale = Math.hypot(matrix.a, matrix.b);
    if (!Number.isFinite(scale) || scale <= 0) return;
    const local = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
    const point = pickSketchPoint(view, [local.x, local.y], 8 / scale);
    if (point) onPoint(point);
  }

  const { box } = artwork;
  const radius = Math.max(box.width, box.height) * .008;
  return <svg className="approval-sketch-viewport" data-editable={editable || undefined} role="img" aria-label="Лист эскиза"
    width={box.width} height={box.height} viewBox={artwork.viewBox} onClick={choose}>
    <rect x={box.x} y={box.y} width={box.width} height={box.height} fill="#fff" />
    {preview?.artwork === artwork && <image x={box.x} y={box.y} width={box.width} height={box.height} href={preview.url} />}
    {editable && <g className="approval-sketch-points" aria-hidden="true">
      {from && to && <path d={`M${from[0]} ${from[1]}L${to[0]} ${to[1]}`} strokeDasharray="4 3" fill="none" />}
      {from && <circle cx={from[0]} cy={from[1]} r={radius} />}
      {to && <circle cx={to[0]} cy={to[1]} r={radius} />}
    </g>}
  </svg>;
}
