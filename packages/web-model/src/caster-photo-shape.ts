import type { HoodedCaster, VisibleCasterAxle } from './photo-caster-profile.js';
import type { Vec2, Vec3 } from './spec.js';

type Projection = (point: Vec3) => Vec2 | undefined;
const rim = Array.from({ length: 48 }, (_, i): Vec2 => [Math.cos(i * Math.PI / 24), Math.sin(i * Math.PI / 24)]);
const hoodArc = rim.filter(([y]) => y >= -.26);

function convexOutline(points: Vec2[]) {
  const sorted = points.sort((a,b) => a[0] - b[0] || a[1] - b[1]);
  const half = (list: Vec2[]) => {
    const out: Vec2[] = [];
    for (const p of list) {
      while (out.length >= 2) {
        const a = out[out.length - 2], b = out[out.length - 1];
        if ((b[0] - a[0]) * (p[1] - a[1]) > (b[1] - a[1]) * (p[0] - a[0])) break;
        out.pop();
      }
      out.push(p);
    }
    return out.slice(0,-1);
  };
  return [...half(sorted), ...half(sorted.reverse())];
}

/** Project the physically related tire, protective hood and crossover shaft separately. */
export function casterPhotoOutlines(project: Projection, profile: HoodedCaster, axle: VisibleCasterAxle, height: number, shaft = false) {
  const radius = profile.diameterMm / 2, span = profile.axleSpanMm ?? profile.treadWidthMm;
  const cap = profile.cap, offset = cap?.projectionMm ?? 0;
  const gap = profile.axleSpanMm === undefined ? span / 8 : (span - profile.treadWidthMm - 2 * offset) / 2;
  const fillet = Math.min(1.8, (span / 2 - gap - offset) * .18);
  const yaw = axle.directionDeg * Math.PI / 180, a = Math.cos(yaw), b = Math.sin(yaw);
  const mapped = (x: number, y: number, z: number) => project([axle.xMm + a*x - b*z, y, axle.zMm + b*x + a*z]);
  const ring = (axial: number, radial: number, angles = rim) => angles.flatMap(([y,z]) => {
    const pixel = mapped(axial, radius + y*radial, z*radial);
    return pixel ? [pixel] : [];
  });
  const wheel = (side: number) => convexOutline([
    ...(cap ? ring(side*span/2,cap.radiusMm) : []),
    ...ring(side*(span/2-offset),radius-fillet), ...ring(side*(span/2-offset-fillet),radius),
    ...ring(side*(gap+fillet),radius), ...ring(side*gap,radius-fillet),
  ]);
  const outer = profile.hoodOuterRadiusMm ?? radius + 2.8;
  const inset = profile.coverInsetMm ?? Math.min(2.8, (span/2-gap-offset)*.25);
  const shell = convexOutline([-1,1].flatMap(side => ring(side*(span/2-inset),outer,hoodArc)));
  const wheels = [wheel(-1),wheel(1),shell];
  if (!shaft) return wheels;
  const pivot = profile.trailMm, stemRadius = Math.min(profile.plateWidthMm*.19, (outer-pivot)/2);
  const bottom = radius + Math.sqrt(Math.max(0,outer**2-pivot**2)) - .8;
  const top = height - Math.min(2.1,profile.plateWidthMm*.062);
  return [...wheels,convexOutline([bottom,top].flatMap(y => rim.flatMap(([a,b]) => {
    const pixel = mapped(a*stemRadius,y,pivot+b*stemRadius);
    return pixel ? [pixel] : [];
  })))];
}

export function outlineExtent(outlines: readonly Vec2[][], at: number, axis: 0 | 1): Vec2 | undefined {
  const cross = axis === 0 ? 1 : 0;
  let minimum = Infinity, maximum = -Infinity;
  for (const loop of outlines) for (let i=0; i<loop.length; i++) {
    const a = loop[i], b = loop[(i+1)%loop.length];
    if ((a[cross] > at) === (b[cross] > at)) continue;
    const position = a[axis] + (at - a[cross]) * (b[axis] - a[axis]) / (b[cross] - a[cross]);
    minimum = Math.min(minimum,position);
    maximum = Math.max(maximum,position);
  }
  return minimum < maximum ? [minimum,maximum] : undefined;
}
