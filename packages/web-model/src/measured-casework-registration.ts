import sharp from 'sharp';
import { openCv } from './facade-line-plane.js';
import { photoSeam, type PhotoRaster } from './photo-raster-edges.js';

export type MeasuredCaseworkBox = [number, number, number, number];
export type RegisteredMeasuredGrid = { frame: MeasuredCaseworkBox; slotBoxes: Map<string, MeasuredCaseworkBox> };
type MeasuredUnit = { id: string; view: { widthMm: number; heightMm: number } };
type Line = { at: number; start: number; end: number };
type Candidate = RegisteredMeasuredGrid & { xScale: number; yScale: number };

const near = (a: number, b: number, tolerance: number) => Math.abs(a - b) <= tolerance;
const width = (box: MeasuredCaseworkBox) => box[2] - box[0];
const height = (box: MeasuredCaseworkBox) => box[3] - box[1];
const length = (line: Line) => line.end - line.start;

async function straightPhotoLines(photo: PhotoRaster) {
  const scale = Math.min(1, 1600 / Math.max(photo.width, photo.height));
  const w = Math.round(photo.width * scale), h = Math.round(photo.height * scale);
  const grey = await sharp(photo.data, { raw: { width: photo.width, height: photo.height, channels: 3 } })
    .greyscale().resize(w, h, { fit: 'fill' }).raw().toBuffer();
  const sx = photo.width / w, sy = photo.height / h;
  const { cv } = await openCv();
  const mat = cv.matFromArray(h, w, cv.CV_8UC1, grey), edges = new cv.Mat(), segments = new cv.Mat();
  const horizontal: Line[] = [], vertical: Line[] = [];
  try {
    const shortest = Math.min(w, h);
    for (const [low, high] of [[12, 36], [22, 54]]) {
      cv.Canny(mat, edges, low, high, 3, true);
      cv.HoughLinesP(edges, segments, 1, Math.PI / 360, Math.max(22, Math.round(shortest * .038)),
        Math.round(shortest * .17), Math.max(8, Math.round(shortest * .017)));
      for (let i = 0; i < segments.data32S.length; i += 4) {
        const [x, y, X, Y] = segments.data32S.subarray(i, i + 4);
        const dx = Math.abs(X - x), dy = Math.abs(Y - y);
        if (dx > (dy + 1) * 34) horizontal.push({ at: (y + Y) * sy / 2, start: Math.min(x, X) * sx, end: Math.max(x, X) * sx });
        if (dy > (dx + 1) * 34) vertical.push({ at: (x + X) * sx / 2, start: Math.min(y, Y) * sy, end: Math.max(y, Y) * sy });
      }
    }
  } finally { segments.delete(); edges.delete(); mat.delete(); }
  return { horizontal, vertical };
}

function sameGrid(a: RegisteredMeasuredGrid, b: RegisteredMeasuredGrid) {
  const tolerance = Math.max(3, Math.min(6, Math.min(width(a.frame), height(a.frame)) * .012));
  const matches = (box: MeasuredCaseworkBox, other?: MeasuredCaseworkBox) => !!other && box.every((value, index) => near(value, other[index], tolerance));
  return matches(a.frame, b.frame) && a.slotBoxes.size === b.slotBoxes.size &&
    [...a.slotBoxes].every(([slot, box]) => matches(box, b.slotBoxes.get(slot)));
}

function validGrid(photo: PhotoRaster, grid: RegisteredMeasuredGrid) {
  const validBox = (box: MeasuredCaseworkBox) => box.every(Number.isFinite) && box[0] >= 0 && box[1] >= 0 &&
    box[2] <= photo.width && box[3] <= photo.height && width(box) > 0 && height(box) > 0;
  return validBox(grid.frame) && grid.slotBoxes.size > 0 && [...grid.slotBoxes.values()].every(validBox);
}

function terminatesAtFloor(photo: PhotoRaster, frame: MeasuredCaseworkBox) {
  const [, , , floor] = frame;
  const band = height(frame) * .045;
  if (floor + band >= photo.height || frame[0] < 4 || frame[2] >= photo.width - 4) return false;
  return [frame[0], frame[2]].every(side => {
    const x = Math.round(side);
    const above = photoSeam(photo, 0, x, floor - band * 3, floor - band).strength;
    const below = photoSeam(photo, 0, x, floor + 3, floor + band).strength;
    return below < Math.max(7, above * .68);
  });
}

function floorCandidates(photo: PhotoRaster, horizontals: Line[], sides: readonly Line[]) {
  const minWidth = photo.height * .25;
  const floors = horizontals.filter(line => line.start > 4 && line.end < photo.width - 5 && length(line) > minWidth);
  const ends: Line[] = [];
  for (const side of sides) {
    if (length(side) > photo.height * .3 && side.at > 4 && side.at < photo.width - 5 &&
        !ends.some(other => near(other.at, side.at, 4) && near(other.end, side.end, 4))) ends.push(side);
  }
  // Hough can omit a short lower rim while it still finds both terminating uprights.
  // Read the missing edge from the intervening source pixels, including the space between bodies.
  for (const left of ends) for (const right of ends) {
    const span = right.at - left.at, y = Math.round((left.end + right.end) / 2);
    if (span <= minWidth || !near(left.end, right.end, 5) ||
        floors.some(line => near(line.at, y, 6) && near(line.start, left.at, 5) && near(line.end, right.at, 5))) continue;
    for (let at = y - 2; at <= y + 4; at++) {
      const support = Array.from({ length: 12 }, (_, i) => photoSeam(photo, 1, at,
        left.at + span * (.022 + i * .956 / 12), left.at + span * (.022 + (i + 1) * .956 / 12)));
      if (support.every(edge => edge.coverage >= .74 && edge.strength >= 10)) {
        floors.push({ at, start: left.at, end: right.at });
        break;
      }
    }
  }
  return floors;
}

function candidatesFor<U extends MeasuredUnit>(photo: PhotoRaster, unit: U, floorLines: readonly Line[], sides: readonly Line[],
  checkGrid: (photo: PhotoRaster, hint: MeasuredCaseworkBox, unit: U) => RegisteredMeasuredGrid | undefined) {
  const candidates: Candidate[] = [];
  for (const floor of floorLines) {
    const projectedHeight = length(floor) * unit.view.heightMm / unit.view.widthMm;
    const sideRadius = Math.max(7, length(floor) * .028);
    const tops: number[] = [];
    for (const side of sides) {
      if (!near(side.at, floor.start, sideRadius) && !near(side.at, floor.end, sideRadius)) continue;
      const span = floor.at - side.start;
      if (length(side) < projectedHeight * .35 || span < projectedHeight * .8 || span > projectedHeight * 1.18 ||
          tops.some(top => near(top, side.start, 5))) continue;
      tops.push(side.start);
    }
    for (const top of tops) {
      const hint = [floor.start, top, floor.end, floor.at].map(Math.round) as MeasuredCaseworkBox;
      const grid = checkGrid(photo, hint, unit);
      if (!grid || !validGrid(photo, grid) || !near(grid.frame[3], floor.at, Math.max(6, projectedHeight * .012)) ||
          !near(grid.frame[0], floor.start, sideRadius) || !near(grid.frame[2], floor.end, sideRadius) ||
          !terminatesAtFloor(photo, grid.frame) || candidates.some(other => sameGrid(other, grid))) continue;
      candidates.push({ ...grid, xScale: width(grid.frame) / unit.view.widthMm, yScale: height(grid.frame) / unit.view.heightMm });
    }
  }
  return candidates;
}

function shareProjection(a: Candidate, b: Candidate) {
  const gap = Math.max(a.frame[0], b.frame[0]) - Math.min(a.frame[2], b.frame[2]);
  return gap >= 0 && near(a.frame[3], b.frame[3], Math.max(5, Math.min(height(a.frame), height(b.frame)) * .018)) &&
    near(a.xScale, b.xScale, Math.min(a.xScale, b.xScale) * .075) &&
    near(a.yScale, b.yScale, Math.min(a.yScale, b.yScale) * .075);
}

/** Locate independently dimensioned units in a front-facing photo with a shared floor. */
export async function registerMeasuredCaseworkUnits<U extends MeasuredUnit>(photo: PhotoRaster, units: readonly U[],
  checkGrid: (photo: PhotoRaster, hint: MeasuredCaseworkBox, unit: U) => RegisteredMeasuredGrid | undefined):
  Promise<Map<string, RegisteredMeasuredGrid> | undefined> {
  if (units.length < 2 || new Set(units.map(unit => unit.id)).size !== units.length ||
      units.some(unit => !Number.isFinite(unit.view.widthMm) || !Number.isFinite(unit.view.heightMm) ||
        unit.view.widthMm <= 0 || unit.view.heightMm <= 0) ||
      !Number.isInteger(photo.width) || !Number.isInteger(photo.height) || photo.width < 80 || photo.height < 80 ||
      photo.data.length !== photo.width * photo.height * 3) return;
  const lines = await straightPhotoLines(photo).catch(() => undefined);
  if (!lines) return;
  const { horizontal, vertical } = lines;
  const floors = floorCandidates(photo, horizontal, vertical);
  const choices = units.map(unit => ({ id: unit.id, candidates: candidatesFor(photo, unit, floors, vertical, checkGrid) }))
    .sort((a, b) => a.candidates.length - b.candidates.length);
  if (!choices[0].candidates.length) return;
  let solution: Map<string, RegisteredMeasuredGrid> | undefined;
  const selected = new Map<string, Candidate>();
  function visit(index: number): boolean {
    if (index === choices.length) {
      if (solution) return false;
      solution = new Map([...selected].map(([id, { frame, slotBoxes }]) => [id, { frame, slotBoxes }]));
      return true;
    }
    const choice = choices[index];
    for (const candidate of choice.candidates) {
      if (![...selected.values()].every(other => shareProjection(candidate, other))) continue;
      selected.set(choice.id, candidate);
      if (!visit(index + 1)) return false;
      selected.delete(choice.id);
    }
    return true;
  }
  return visit(0) ? solution : undefined;
}
