import * as T from 'three';

const { updateWorldMatrix } = T.Object3D.prototype;
const { getAttribute } = T.BufferGeometry.prototype;
const { getVertexPosition } = T.Mesh.prototype;
const { getX, getY, getZ } = T.BufferAttribute.prototype;

function packedPositions(node: T.Object3D, geometry: unknown): Float32Array | undefined {
  if (!(geometry instanceof T.BufferGeometry) || geometry.getAttribute !== getAttribute ||
      ('isInstancedMesh' in node && node.isInstancedMesh === true)) return;
  if (node instanceof T.Mesh) {
    if (node.constructor !== T.Mesh || node.getVertexPosition !== getVertexPosition || geometry.morphAttributes.position?.length) return;
  } else if (node.constructor !== T.Line && node.constructor !== T.LineSegments &&
      node.constructor !== T.LineLoop && node.constructor !== T.Points) return;

  const position = geometry.getAttribute('position');
  if (!(position instanceof T.BufferAttribute) || !(position.array instanceof Float32Array) ||
      position.itemSize !== 3 || position.normalized || position.count * 3 !== position.array.length ||
      position.getX !== getX || position.getY !== getY || position.getZ !== getZ) return;
  return position.array;
}

// Точные габариты в мировых осях. Учитываем все вершины, включая скрытые объекты.
export function packedModelBounds(root: T.Object3D): T.Box3 | undefined {
  const pending = [root];
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  while (pending.length) {
    const node = pending.pop()!;
    if (node.updateWorldMatrix !== updateWorldMatrix) return;
    node.updateWorldMatrix(false, false);
    const geometry = 'geometry' in node ? node.geometry : undefined;
    if (geometry !== undefined) {
      const positions = packedPositions(node, geometry);
      if (!positions) return;
      const [xx, yx, zx, wx, xy, yy, zy, wy, xz, yz, zz, wz, tx, ty, tz, wt] = node.matrixWorld.elements;
      if (wx !== 0 || wy !== 0 || wz !== 0 || wt !== 1) return;
      for (let offset = 0; offset < positions.length; offset += 3) {
        const x = positions[offset], y = positions[offset + 1], z = positions[offset + 2];
        const worldX = xx * x + xy * y + xz * z + tx;
        const worldY = yx * x + yy * y + yz * z + ty;
        const worldZ = zx * x + zy * y + zz * z + tz;
        minX = Math.min(minX, worldX);
        minY = Math.min(minY, worldY);
        minZ = Math.min(minZ, worldZ);
        maxX = Math.max(maxX, worldX);
        maxY = Math.max(maxY, worldY);
        maxZ = Math.max(maxZ, worldZ);
      }
    }
    for (let index = node.children.length - 1; index >= 0; index--) pending.push(node.children[index]);
  }
  if (![minX, minY, minZ, maxX, maxY, maxZ].every(Number.isFinite)) return;
  return new T.Box3(new T.Vector3(minX, minY, minZ), new T.Vector3(maxX, maxY, maxZ));
}
