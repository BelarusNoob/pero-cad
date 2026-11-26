import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { glbParts, glbTriangles, readGlbArtifact } from '../../packages/web-model/src/glb-artifact.ts';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const srgb = linear => Math.round(255 * (linear <= .0031308 ? 12.92 * linear : 1.055 * linear ** (1 / 2.4) - .055));
const rgbDistance = (a, b) => Math.max(...a.map((value, i) => Math.abs(value - b[i])));

function swatch(rgb, palette) {
  let best = -1, distance = 4;
  for (const [i, target] of palette.entries()) {
    const delta = rgbDistance(rgb, target);
    if (delta < distance) { best = i; distance = delta; }
  }
  return best;
}

function colourRuns(samples) {
  const runs = [];
  for (let i = 0; i < samples.length; i++) {
    const colour = samples[i];
    if (colour < 0) continue;
    const last = runs.at(-1);
    if (last?.colour === colour && last.end === i) last.end++;
    else runs.push({ colour, start: i, end: i + 1 });
  }
  return runs;
}

function projectedTriangles(glb, camera, palette) {
  const [[sx, xy, xz, ox], [yx, sy, yz, oy], [wx, wy, wz, w]] = camera;
  assert(sx > 0 && sy < 0 && w === 1 && [xy, xz, yx, yz, wx, wy, wz].every(n => n === 0),
    'The material drawing requires a registered, front orthographic view.');
  const asset = readGlbArtifact(glb), triangles = [];
  for (const part of glbParts(asset)) {
    for (const primitive of part.primitives) {
      const material = asset.doc.materials[primitive.material]?.pbrMetallicRoughness;
      // Texture-only materials cannot certify the solid swatch in a flat-colour drawing.
      const colour = material?.baseColorTexture ? -1 : swatch((material?.baseColorFactor ?? [1,1,1]).slice(0,3).map(srgb), palette);
      for (const points of glbTriangles(asset, { ...part, primitives: [primitive] })) {
        const [a,b,c] = points.map(([x,y,z]) => [sx*x+ox, sy*y+oy, z]);
        const det = (b[1]-c[1])*(a[0]-c[0]) + (c[0]-b[0])*(a[1]-c[1]);
        if (Math.abs(det) < 1e-8) continue;
        triangles.push({ a,b,c,det,colour,
          minX: Math.min(a[0],b[0],c[0]), maxX: Math.max(a[0],b[0],c[0]),
          minY: Math.min(a[1],b[1],c[1]), maxY: Math.max(a[1],b[1],c[1]) });
      }
    }
  }
  return triangles;
}

function nearestFinish(triangles, x, y) {
  let nearest = Infinity, colour = -1;
  for (const t of triangles) {
    if (x < t.minX || y < t.minY || x > t.maxX || y > t.maxY) continue;
    const {a,b,c,det} = t;
    const u = ((b[1]-c[1])*(x-c[0])+(c[0]-b[0])*(y-c[1]))/det;
    const v = ((c[1]-a[1])*(x-c[0])+(a[0]-c[0])*(y-c[1]))/det;
    if (u < -1e-8 || v < -1e-8 || u+v > 1+1e-8) continue;
    const z = c[2]+u*(a[2]-c[2])+v*(b[2]-c[2]);
    if (z < nearest) { nearest = z; colour = t.colour; }
  }
  return colour;
}

/** Compare exposed bands, door trim and flat face colours in the source raster and downloaded mesh. */
export async function verifyElevationFinish({ source, glb, calibration, scan }) {
  assert.equal(digest(source), calibration.imageSha256, 'The colour drawing does not match its calibration.');
  const { data, info } = await sharp(source).removeAlpha().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
  assert.equal(info.width, calibration.imageSize.width);
  assert.equal(info.height, calibration.imageSize.height);
  assert.equal(info.channels, 3);
  const colourAt = (x,y) => {
    assert(Number.isInteger(x) && Number.isInteger(y) && x>=0 && y>=0 && x<info.width && y<info.height, 'Source probe outside the drawing.');
    const at = (info.width*y+x)*3;
    return [...data.subarray(at,at+3)];
  };
  const palette = scan.swatches.map(([x,y])=>colourAt(x,y));
  assert(palette.length >= 2 && palette.every((rgb,i) => palette.slice(i+1).every(other => rgbDistance(rgb,other) > 3)),
    'Distinct source swatches are required.');
  const triangles = projectedTriangles(glb, calibration.camera, palette);
  const points = calibration.contours.flat();
  const lines = [];
  for (const axis of ['x','y']) {
    const axisIndex = axis==='x' ? 0 : 1;
    const extent = Math.max(...points.map(p=>p[axisIndex]))-Math.min(...points.map(p=>p[axisIndex]));
    assert(extent >= 100 && scan[axis]?.length, 'The drawing has no usable registered scan lines.');
    for (const cross of scan[axis]) {
      const actual = [], expected = [];
      for (let i=0; i<(axis==='x'?info.width:info.height); i++) {
        const [x,y] = axis==='x' ? [i,cross] : [cross,i];
        expected.push(swatch(colourAt(x,y),palette));
        actual.push(nearestFinish(triangles,x+.5,y+.5));
      }
      const wanted = colourRuns(expected), seen = colourRuns(actual);
      const matched = wanted.length === seen.length && wanted.length > 0 &&
        wanted.every((run,i)=>run.colour===seen[i].colour);
      const boundaryFraction = matched ? Math.max(...wanted.map((run,i)=>
        Math.max(Math.abs(run.start-seen[i].start),Math.abs(run.end-seen[i].end))/extent)) : null;
      lines.push({ axis, cross, wanted, seen, boundaryFraction, pass: matched && boundaryFraction <= .01 });
    }
  }
  return { pass:lines.every(line=>line.pass), sourceSha256:digest(source), glbSha256:digest(glb), palette, lines };
}
