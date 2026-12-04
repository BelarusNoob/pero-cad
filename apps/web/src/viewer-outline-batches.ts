import * as T from 'three';

const minSources = 16;
const maxVertices = 0xffff;

interface OutlineInput { line: T.LineSegments; generated: boolean }
interface SortKey { groupOrder: number; renderOrder: number; z: number; id: number }
interface RenderItem extends SortKey { object: T.Object3D; group: { materialIndex?: number } | null }
interface Source {
  line: T.LineSegments;
  mask: number;
  offset: number;
  vertices: Float32Array;
  indices?: Uint16Array;
  matches: boolean;
  suppressed: boolean;
  frame: number;
}
interface Entry extends SortKey {
  line: T.LineSegments;
  geometry: T.BufferGeometry;
  bounds: T.Sphere;
  center: T.Vector4;
  source?: Source;
  ancestorsVisible: boolean;
  ancestorGeneration: number;
}

export interface ViewerOutlineBatches {
  flush(camera: T.Camera, enabled: boolean, reuseAncestors?: boolean): void;
  close(): void;
}

function transparentOrder(a: SortKey, b: SortKey): number {
  if (a.groupOrder !== b.groupOrder) return a.groupOrder - b.groupOrder;
  if (a.renderOrder !== b.renderOrder) return a.renderOrder - b.renderOrder;
  if (a.z !== b.z) return b.z - a.z;
  return a.id - b.id;
}

function transparentPaint(paint: T.Material) {
  return paint.visible && paint.transparent && !(paint instanceof T.MeshPhysicalMaterial && paint.transmission > 0);
}

function transparent(material: T.Material | T.Material[]) {
  return Array.isArray(material) ? material.some(transparentPaint) : transparentPaint(material);
}

function sourceVertices(line: T.LineSegments, parent: T.Object3D): Float32Array | undefined {
  const { geometry } = line;
  const position = geometry.getAttribute('position');
  const base = T.Object3D.prototype;
  if (line.constructor !== T.LineSegments || !(geometry instanceof T.EdgesGeometry) || line.layers.mask !== 1 ||
      !line.matrixWorld.equals(parent.matrixWorld) || line.onBeforeRender !== base.onBeforeRender || line.onAfterRender !== base.onAfterRender ||
      geometry.index || geometry.groups.length || Object.keys(geometry.attributes).length !== 1 ||
      !(position instanceof T.BufferAttribute) || !(position.array instanceof Float32Array) || position.normalized ||
      position.itemSize !== 3 || !position.count || position.count % 2 !== 0 || !position.array.every(Number.isFinite) ||
      geometry.drawRange.start !== 0 || (geometry.drawRange.count !== Infinity && geometry.drawRange.count !== position.count)) return;
  return position.array;
}

export function createViewerOutlineBatches(renderer: Pick<T.WebGLRenderer, 'setTransparentSort' | 'sortObjects'>,
  parent: T.Group, paint: T.LineBasicMaterial, inputs: readonly OutlineInput[]): ViewerOutlineBatches | undefined {
  const sources: Source[] = [];
  const entries: Entry[] = [];
  let vertices = 0;
  for (const { line, generated } of inputs) {
    const position = generated ? sourceVertices(line, parent) : undefined;
    let source: Source | undefined;
    if (position && vertices + position.length / 3 <= maxVertices) {
      source = { line, mask: line.layers.mask, offset: vertices, vertices: position, matches: true, suppressed: false, frame: 0 };
      sources.push(source);
      vertices += position.length / 3;
    }
    entries.push({ line, geometry: line.geometry, bounds: new T.Sphere(), center: new T.Vector4(),
      groupOrder: 0, renderOrder: 0, z: 0, id: line.id, source, ancestorsVisible: false, ancestorGeneration: 0 });
  }
  if (sources.length < minSources) return;

  function refreshBounds() {
    for (const entry of entries) {
      const { line, geometry, center, bounds, source } = entry;
      if (geometry !== line.geometry) return false;
      if (!geometry.boundingSphere) geometry.computeBoundingSphere();
      const sphere = geometry.boundingSphere;
      if (!sphere) return false;
      bounds.copy(sphere).applyMatrix4(line.matrixWorld);
      if (!Number.isFinite(bounds.radius + bounds.center.x + bounds.center.y + bounds.center.z)) return false;
      center.set(sphere.center.x, sphere.center.y, sphere.center.z, 1).applyMatrix4(line.matrixWorld);
      if (source) source.matches = line.matrixWorld.equals(parent.matrixWorld);
    }
    return true;
  }
  if (!refreshBounds()) return;

  const positions = new Float32Array(vertices * 3);
  const vertexIndices = new Uint16Array(vertices);
  for (let index = 0; index < vertices; index++) vertexIndices[index] = index;
  for (const source of sources) {
    positions.set(source.vertices, source.offset * 3);
    source.indices = vertexIndices.subarray(source.offset, source.offset + source.vertices.length / 3);
  }
  const indices = new Uint16Array(vertices);
  const index = new T.BufferAttribute(indices, 1).setUsage(T.DynamicDrawUsage);
  const geometry = new T.BufferGeometry().setAttribute('position', new T.BufferAttribute(positions, 3)).setIndex(index);
  const materials: T.LineBasicMaterial[] = [];
  const proxy = new T.LineSegments(geometry, materials);
  proxy.matrixAutoUpdate = false;
  proxy.frustumCulled = false;
  proxy.visible = false;
  parent.add(proxy);
  proxy.updateWorldMatrix(true, false);

  const sorted: Entry[] = [];
  const groupStarts: SortKey[] = [];
  const groupPool: T.BufferGeometry['groups'] = [];
  const order: Source[] = [];
  const previous: Source[] = [];
  const projection = new T.Matrix4();
  const frustum = new T.Frustum();
  let current = true;
  let ancestorGeneration = 0;
  let cachedLayerMask: number | undefined;
  let frame = 0;
  let closed = false;

  function key(item: RenderItem): SortKey {
    return item.object === proxy ? (groupStarts[item.group?.materialIndex ?? -1] ?? item) : item;
  }

  function sorter(a: RenderItem, b: RenderItem) { return transparentOrder(key(a), key(b)); }

  function setSuppressed(source: Source, hidden: boolean) {
    if (source.suppressed === hidden) return;
    source.suppressed = hidden;
    source.line.layers.mask = hidden ? 0 : source.mask;
  }

  function restore() {
    if (!proxy.visible) return;
    proxy.visible = false;
    renderer.setTransparentSort(null);
    for (const source of sources) setSuppressed(source, false);
  }

  function readAncestors(entry: Entry, layers: number) {
    let groupOrder = 0, groupFound = false, node = entry.line.parent;
    while (node?.visible) {
      if (!groupFound && node instanceof T.Group && (layers & node.layers.mask)) {
        groupOrder = node.renderOrder;
        groupFound = true;
      }
      node = node.parent;
    }
    entry.ancestorsVisible = !node;
    entry.groupOrder = groupOrder;
    entry.ancestorGeneration = ancestorGeneration;
  }

  function renderItems(camera: T.Camera, reuseAncestors: boolean) {
    camera.updateWorldMatrix(true, false);
    projection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    frustum.setFromProjectionMatrix(projection, camera.coordinateSystem);
    const m = projection.elements;
    const layers = camera.layers.mask;
    // Порядок групп зависит от маски камеры и состояния дерева, отсечение и глубина зависят от ракурса.
    if (!reuseAncestors || layers !== cachedLayerMask) {
      cachedLayerMask = layers;
      ancestorGeneration++;
    }
    sorted.length = 0;
    for (const entry of entries) {
      const { line, source, center } = entry;
      if (entry.geometry !== line.geometry) return false;
      const mask = source?.suppressed ? source.mask : line.layers.mask;
      if (!(layers & mask) || !line.visible || !transparent(line.material) ||
          line.frustumCulled && !frustum.intersectsSphere(entry.bounds)) continue;
      if (entry.ancestorGeneration !== ancestorGeneration) readAncestors(entry, layers);
      if (!entry.ancestorsVisible) continue;
      // Three.js сравнивает однородную координату clip.z, без перспективного деления.
      entry.z = m[2] * center.x + m[6] * center.y + m[10] * center.z + m[14] * center.w;
      entry.renderOrder = line.renderOrder;
      if (!Number.isFinite(entry.z + entry.groupOrder + entry.renderOrder)) return false;
      sorted.push(entry);
    }
    sorted.sort(transparentOrder);
    return true;
  }

  function packGroups() {
    groupStarts.length = 0;
    order.length = 0;
    let offset = 0, first = 0, count = 0, start = 0;
    // У каждой группы тот же материал. Границу ставит любой исходный вызов между её элементами.
    for (let at = 0; at <= sorted.length; at++) {
      const entry = sorted[at];
      const source = entry?.source;
      if (source?.matches && entry.line.material === paint) {
        if (!count) { first = at; start = offset; }
        offset += source.indices!.length;
        order.push(source);
        count++;
      } else if (count) {
        if (count > 1) {
          const ordinal = groupStarts.length;
          const group = groupPool[ordinal] ??= { start: 0, count: 0, materialIndex: ordinal };
          group.start = start;
          group.count = offset - start;
          geometry.groups[ordinal] = group;
          groupStarts.push(sorted[first]);
        } else {
          order.pop();
          offset = start;
        }
        count = 0;
      }
    }
    geometry.groups.length = groupStarts.length;
    materials.length = groupStarts.length;
    materials.fill(paint);
    geometry.setDrawRange(0, offset);
    return offset;
  }

  return {
    flush(camera, enabled, reuseAncestors = false) {
      if (closed) return;
      if (!enabled || !renderer.sortObjects || !camera.layers.test(proxy.layers)) {
        current = false;
        cachedLayerMask = undefined;
        restore();
        return;
      }
      if (!current) {
        parent.updateWorldMatrix(true, true);
        current = refreshBounds();
      }
      if (!current || !renderItems(camera, reuseAncestors)) { restore(); return; }
      const used = packGroups();
      if (!used) { restore(); return; }
      if (!proxy.visible) renderer.setTransparentSort(sorter);
      proxy.visible = true;
      frame++;
      let changed = order.length !== previous.length;
      for (let at = 0; at < order.length; at++) {
        const source = order[at];
        source.frame = frame;
        changed ||= source !== previous[at];
      }
      for (const source of sources) setSuppressed(source, source.frame === frame);
      if (!changed) return;
      previous.length = 0;
      let at = 0;
      for (const source of order) {
        const range = source.indices!;
        indices.set(range, at);
        at += range.length;
        previous.push(source);
      }
      index.clearUpdateRanges();
      index.addUpdateRange(0, used);
      index.needsUpdate = true;
    },
    close() {
      if (closed) return;
      closed = true;
      restore();
      proxy.removeFromParent();
      geometry.dispose();
    },
  };
}
