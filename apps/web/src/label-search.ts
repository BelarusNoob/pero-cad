import { parseCadLabelKey, type ParsedCadLabelKey } from '../../../packages/web-model/src/cad-label-key.js';
import { arcAngles, panelAxes, sceneParts } from './geometry';
import type { PartLabelCandidate, PartLabelSearchResult, PartLabelSearchScope } from './label-scan-types';
import type { Panel, Part, Scene, Segment, Vec2, Vec3 } from './types';

const maxCodeLength = 512;
const maxGeometryMm = 2_000_000;
const maxContourSegments = 4096;
const qrBatchSize = 32;
const reservedQr = /^[po]\.(?:[0-9a-f]{8}-|[^.]{36}\.[^.]{36}\.)/iu;
const urlStart = /^(?:[a-z][a-z0-9+.-]*:\/\/|(?:https?|ftp|file|data|blob|javascript|mailto|tel):|[/\\?])/iu;
const labelUrl = /^(?:https?:\/\/[^/?#\\]+)?\/\?label=([a-z0-9.-]+)$/iu;
const unexpectedControls = /[\u0000-\u0008\u000e-\u001f\u007f-\u009f]/u;

type CandidatesByText = Map<string, PartLabelCandidate[]>;
type DrawingSegment = { start: Vec2; end: Vec2; twiceArea: number };

function normalText(value: string) {
  return value.trim().replace(/\s+/gu, ' ').normalize('NFC').toLowerCase().normalize('NFC');
}

function sourceNumber(part: Part): string | undefined {
  const number = part.sourcePartNumber;
  if (typeof number !== 'string' || number.length > 120 || /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(number)) return;
  return number.trim() || undefined;
}

function localSize(panel: Panel): Vec3 | undefined {
  let size: Vec3;
  if (panel.bend) {
    size = [panel.bend.outerRadius * Math.abs(panel.bend.arcDegrees) * Math.PI / 180,
      panel.max[1] - panel.min[1], panel.bend.thickness];
  } else if (panel.frame) {
    size = [panel.frame.width, panel.frame.height, panel.frame.thickness];
  } else {
    if (panel.plane !== 'xy' && panel.plane !== 'xz' && panel.plane !== 'yz') return;
    const [u, v, t] = panelAxes(panel.plane);
    size = [panel.max[u] - panel.min[u], panel.max[v] - panel.min[v], panel.max[t] - panel.min[t]];
  }
  return size.every(value => Number.isFinite(value) && value > 0 && value <= maxGeometryMm) ? size : undefined;
}

const validPoint = (point: Vec2) => Array.isArray(point) && point.length === 2 &&
  point.every(value => Number.isFinite(value) && Math.abs(value) <= maxGeometryMm);
const distance = ([x, y]: Vec2, [u, v]: Vec2) => Math.hypot(u - x, v - y);

function drawableSegment(segment: Segment): DrawingSegment | undefined {
  if (!segment) return;
  if (segment.type === 'circle') {
    const { center, radius } = segment;
    if (!validPoint(center) || !Number.isFinite(radius) || radius <= 0 || radius > maxGeometryMm) return;
    const point: Vec2 = [center[0] + radius, center[1]];
    return { start: point, end: point, twiceArea: 2 * Math.PI * radius ** 2 };
  }
  const { start, end } = segment;
  if (!validPoint(start) || !validPoint(end)) return;
  const [[x, y], [u, v]] = [start, end];
  if (segment.type === 'line') return distance(start, end) > 0 ? { start, end, twiceArea: x * v - y * u } : undefined;
  const center = segment.center;
  if (!validPoint(center)) return;
  const radius = distance(start, center);
  if (!radius || Math.abs(radius - distance(end, center)) > .05) return;
  const { sweep } = arcAngles(segment);
  return { start, end, twiceArea: center[0] * (v - y) - center[1] * (u - x) + radius ** 2 * sweep };
}

function hasDrawingContour(contours: Panel['contours']): boolean {
  if (contours === undefined) return true;
  if (!Array.isArray(contours) || !contours.length || contours.length > 64 ||
      contours.some(contour => !Array.isArray(contour)) ||
      contours.reduce((count, contour) => count + contour.length, 0) > maxContourSegments) return false;
  return contours.every(contour => {
    if (!contour.length) return false;
    const segments = contour.map(drawableSegment);
    return segments.every((segment): segment is DrawingSegment => segment !== undefined) &&
      segments.every((segment, index) => distance(segment.end, segments[(index + 1) % segments.length].start) <= .01) &&
      Math.abs(segments.reduce((area, segment) => area + segment.twiceArea, 0)) > 0;
  });
}

function knownOrigin(origin: string): string | undefined {
  try {
    const url = new URL(origin);
    if ((url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password) return url.origin;
  } catch {
    return undefined;
  }
}

function qrPayload(value: string, origin: string | undefined): ParsedCadLabelKey | 'unsupported' | undefined {
  const bare = parseCadLabelKey(value);
  if (bare) return bare;
  if (!urlStart.test(value)) return reservedQr.test(value) ? 'unsupported' : undefined;
  const match = labelUrl.exec(value);
  if (!origin || !match || /[\s\\]/u.test(value)) return 'unsupported';
  const label = parseCadLabelKey(match[1]);
  if (!label) return 'unsupported';
  try {
    const url = new URL(value, origin);
    return url.origin === origin && !url.username && !url.password && url.search === `?label=${match[1]}` ? label : 'unsupported';
  } catch {
    return 'unsupported';
  }
}

function append(index: CandidatesByText, key: string, candidate: PartLabelCandidate) {
  if (!key) return;
  const existing = index.get(key);
  if (existing) existing.push(candidate);
  else index.set(key, [candidate]);
}

async function digestIndex(
  candidates: readonly PartLabelCandidate[], projectId: string, revisionId: string,
): Promise<CandidatesByText> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('В браузере недоступна проверка QR-кода.');
  const encoder = new TextEncoder();
  const indexed: CandidatesByText = new Map();
  for (let start = 0; start < candidates.length; start += qrBatchSize) {
    const entries = await Promise.all(candidates.slice(start, start + qrBatchSize).map(async candidate => {
      const tuple = JSON.stringify([projectId, revisionId, candidate.partId]);
      const bytes = new Uint8Array(await subtle.digest('SHA-256', encoder.encode(tuple))).subarray(0, 16);
      const id = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
      return { id, candidate };
    }));
    for (const { id, candidate } of entries) append(indexed, id, candidate);
  }
  return indexed;
}

export function createPartLabelSearch(scene: Scene, scope: PartLabelSearchScope): (value: string) => Promise<PartLabelSearchResult> {
  const projectId = scope.projectId.toLowerCase(), revisionId = scope.revisionId.toLowerCase();
  const origin = knownOrigin(scope.origin);
  const panels = new Map(scene.panels.map(panel => [panel.id, panel]));
  const groups = new Map(scene.groups?.map(group => [group.id, group]));
  const parts = sceneParts(scene);
  const counts = new Map<string, number>();
  for (const { id } of parts) counts.set(id, (counts.get(id) ?? 0) + 1);
  const names: CandidatesByText = new Map(), numbers: CandidatesByText = new Map();
  const candidates: PartLabelCandidate[] = [];
  for (const [index, part] of parts.entries()) {
    if (!part.id || counts.get(part.id) !== 1 || part.moduleId === 'room-context' ||
        part.role === 'room-wall' || part.role === 'room-floor') continue;
    const panel = panels.get(part.id);
    const group = part.groupId ? groups.get(part.groupId) : undefined;
    const number = sourceNumber(part), sizeMm = panel && localSize(panel);
    const candidate: PartLabelCandidate = {
      partId: part.id, name: part.name, modelIndex: index + 1, ...(number && { number }),
      ...(group?.moduleId === part.moduleId && { groupName: group.name }),
      ...(sizeMm && { sizeMm }),
      drawingAvailable: Boolean(sizeMm && panel && hasDrawingContour(panel.contours)),
    };
    candidates.push(candidate);
    append(names, normalText(part.name), candidate);
    if (number) append(numbers, normalText(number), candidate);
  }
  let byDigest: Promise<CandidatesByText> | undefined;
  return async value => {
    if (typeof value !== 'string' || value.length > maxCodeLength || unexpectedControls.test(value))
      return { status: 'unsupported-code' };
    const text = value.trim();
    if (!text) return { status: 'no-match' };
    const label = qrPayload(text, origin);
    if (label === 'unsupported') return { status: 'unsupported-code' };
    if (label) {
      if (label.projectId !== projectId || label.revisionId !== revisionId) return { status: 'different-revision' };
      if (label.kind === 'offcut') return { status: 'offcut' };
      const pending = byDigest ??= digestIndex(candidates, projectId, revisionId);
      try {
        const found = (await pending).get(label.id);
        return found ? { status: 'found', candidates: found } : { status: 'no-match' };
      } catch {
        if (byDigest === pending) byDigest = undefined;
        return { status: 'unsupported-code' };
      }
    }
    const normalized = normalText(text), found = numbers.get(normalized) ?? names.get(normalized);
    return found ? { status: 'found', candidates: found } : { status: 'no-match' };
  };
}
