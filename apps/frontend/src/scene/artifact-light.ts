import {
  BufferGeometry, CanvasTexture, DirectionalLight, EdgesGeometry, Float32BufferAttribute, HemisphereLight,
  LineBasicMaterial, LineSegments, Mesh, MeshBasicMaterial, MeshStandardMaterial, PlaneGeometry,
  Scene, Texture, Vector3, type BufferAttribute, type Color, type Object3D,
} from 'three';
import type { Artifact, ArtifactViewProps } from '../artifacts.js';
import type { prepareArtifact } from './artifact-model.js';
import { grainTexture } from './studioLight.js';
import { artifactAxes } from './artifact-model.js';
import { copyProjectiveTexture } from '../../../web/src/three-projective-texture.js';

type Model = ReturnType<typeof prepareArtifact>;

// Проекция волокон только для древесных материалов без собственной текстуры.
// Не меняем сетку или общие материалы соседних деталей при смене выделения.
function woodUV(geometry: BufferGeometry) {
  geometry.computeBoundingBox();
  const size = geometry.boundingBox!.getSize(new Vector3()).toArray();
  const [long, middle, short] = [0, 1, 2].sort((a, b) => size[b] - size[a]);
  const { position, normal } = geometry.attributes;
  const uv = new Float32Array(position.count * 2);
  for (let i = 0; i < position.count; i++) {
    const end = Math.abs(normal.getComponent(i, long)) > 0.8;
    const side = Math.abs(normal.getComponent(i, middle)) > 0.8;
    uv[i * 2] = position.getComponent(i, end ? middle : long) / 1.6;
    uv[i * 2 + 1] = position.getComponent(i, end || side ? short : middle) / 0.8;
  }
  geometry.setAttribute('uv', new Float32BufferAttribute(uv, 2));
}

type Outline = LineSegments<BufferGeometry, LineBasicMaterial>;
const hardware = new Set(['fastener', 'hardware', 'hardware_proxy']);

function surfaceOwner(mesh: Mesh) {
  for (let node: Object3D | null = mesh; node; node = node.parent) {
    if (typeof node.userData.partId === 'string') return node;
  }
  throw new Error('В 3D отсутствует владелец поверхности.');
}

// Рёбра остаются в локальной системе детали. Они двигаются вместе с ней
// и освобождаются при общем обходе сцены, но не попадают в выбор лучом.
function outline(parent: Object3D, geometry: BufferGeometry): Outline {
  const edge = new LineSegments(geometry, new LineBasicMaterial({transparent:true, depthWrite:false}));
  edge.visible = false;
  parent.add(edge);
  return edge;
}

type Finishes = {
  key: string;
  parts: (Artifact['parts'][number] & {sourceId?: string})[];
  previous?: ReadonlyMap<string,Color>;
};

// Берём только однозначную ссылку программы и прежние габариты. Нативный ID
// может принадлежать другой детали после переоткрытия файла.
function finishKeys({key,parts}: Finishes) {
  const seen = new Set(parts.map(p=>p.id));
  const unique = new Map<string,string>();
  for (const {id,sourceId} of parts) {
    if (!sourceId) continue;
    if (seen.has(sourceId)) unique.delete(sourceId);
    else unique.set(sourceId,id);
    seen.add(sourceId);
  }
  const keys = new Map<string,string>();
  for (const {id,sourceId,min,max} of parts)
    if (sourceId && unique.get(sourceId)===id) keys.set(id,JSON.stringify([key,sourceId,min,max]));
  return keys;
}

export function paintModel(model: Model, nativeEdges: ReadonlyMap<Object3D, BufferAttribute | null> = new Map(),
  finishes?: Finishes) {
  const keys = finishes && finishKeys(finishes);
  const colors = new Map<string,Color>();
  const fades: {color: Color; from: Color; to: Color}[] = [];
  let grain: ReturnType<typeof grainTexture> | undefined;
  const textures = new Set<Texture>();
  const maps = ['map','normalMap','metalnessMap','roughnessMap','aoMap','emissiveMap','alphaMap'] as const;
  const contours = new Map<Object3D, {id:string; edge:Outline}>();
  const wires = model.lines.map(({mesh,part}) => {
    if (!(mesh.material instanceof LineBasicMaterial)) throw new Error('Неизвестный материал линий.');
    const line = mesh.material.clone();
    mesh.material = line;
    return {mesh,line,id:part.id,color:line.color.clone(),opacity:line.opacity};
  });
  const items = model.surfaces.map(({ mesh, part }) => {
    const original = mesh.material;
    if (!(original instanceof MeshStandardMaterial)) throw new Error('Неизвестный материал.');
    const surface = original.clone();
    copyProjectiveTexture(original,surface);
    // У кромки свой материал GLB. Стилизуем только поверхность с совпавшим ID.
    const main = !part.materialId || original.userData.materialId === part.materialId;
    if (!surface.map && main) surface.color.set(part.color);
    if (main && part.surface === 'wood' && !surface.map) {
      grain ??= grainTexture();
      if (!mesh.geometry.attributes.uv) woodUV(mesh.geometry);
      surface.map = grain;
      surface.color.multiplyScalar(1.2);
    }
    if (main && part.surface === 'metal') {
      surface.metalness = 0.28;
      surface.roughness = 0.31;
    }
    // У текстуры GLB собственная окраска. Для простых материалов меняется
    // только основной цвет, отдельно от подсветки и состояния механизма.
    const key = main && !original.map && keys?.get(part.id);
    if (key) {
      colors.set(key,surface.color);
      const from = finishes?.previous?.get(key);
      if (from && !from.equals(surface.color))
        fades.push({color:surface.color,from,to:surface.color.clone()});
    }
    mesh.material = surface;
    for (const key of maps) {
      const texture = surface[key];
      if (texture) textures.add(texture);
    }
    const owner = surfaceOwner(mesh);
    const positions = nativeEdges.get(owner);
    if (positions && !contours.has(owner)) {
      const geometry = new BufferGeometry().setAttribute('position', positions);
      contours.set(owner, {id:part.id,edge:outline(owner,geometry)});
    }
    return {
      mesh, surface, original, id:part.id, hardware:hardware.has(owner.userData.role),
      component:owner.userData.role==='component',
      // null означает гладкую сетку без авторских линий. При отсутствии
      // записи можно вычислить контур по углам между гранями.
      derive:positions===undefined,
      regular:undefined as Outline | undefined,
      xray:undefined as Outline | undefined,
    };
  });

  type PaintState = Pick<ArtifactViewProps,
    'selected' | 'xray' | 'dark' | 'hiddenIds' | 'transparentIds' | 'measuredIds' | 'inspection'>;
  function update({ selected, xray, dark, hiddenIds, transparentIds, measuredIds, inspection }: PaintState) {
    if (inspection) {
      selected = inspection.partIds[0];
      measuredIds = new Set([inspection.partIds[1]]);
    }
    function showEdge(edge:Outline,id:string) {
      const picked = id===selected;
      const measured = measuredIds?.has(id);
      edge.visible = true;
      edge.material.color.set(picked ? 0xc4542b : measured ? 0x008993 : xray ? 0x322e29 : dark ? 0xc2dfea : 0x4c7187);
      edge.material.opacity = picked || measured ? 1 : .34;
    }
    // Самостоятельные линии модели сохраняют исходную окраску в обоих режимах.
    for (const {mesh,line,id,color,opacity} of wires) {
      mesh.visible = !hiddenIds?.has(id);
      line.color.copy(color);
      if (id===selected) line.color.set(0xc4542b);
      else if (measuredIds?.has(id)) line.color.set(0x008993);
      line.opacity = transparentIds?.has(id) ? opacity*.28 : opacity;
      line.transparent = line.opacity<1;
    }
    for (const {edge,id} of contours.values()) {
      if (xray && !hiddenIds?.has(id)) showEdge(edge,id);
      else edge.visible = false;
    }
    for (const item of items) {
      const {mesh,surface,original,id} = item;
      const picked = id===selected;
      const measured = measuredIds?.has(id) ?? false;
      const accent = picked || measured;
      const ghost = transparentIds?.has(id) ?? false;
      // В проверяемой паре петля может быть нативным компонентом, а фасад
      // должен просвечивать независимо от порядка выделения двух деталей.
      const opaqueSelection = inspection ? accent && item.component : picked;
      const faded = xray && !item.hardware && !opaqueSelection;
      const transparent = faded || ghost || original.transparent;
      mesh.visible = !hiddenIds?.has(id);
      mesh.castShadow = mesh.receiveShadow = mesh.visible && !xray && !transparent;
      if (surface.transparent!==transparent) surface.needsUpdate = true;
      surface.transparent = transparent;
      surface.polygonOffset = accent;
      surface.polygonOffsetFactor = 1;
      surface.polygonOffsetUnits = 1;
      surface.depthWrite = !faded && !ghost && original.depthWrite;
      surface.opacity = Math.min(original.opacity,ghost ? (xray ? .14 : .28) : faded ? .22 : 1);
      surface.emissive.copy(original.emissive);
      if (accent) surface.emissive.set(picked?0xc65432:0x008993);
      surface.emissiveIntensity = accent ? .21 : original.emissiveIntensity;

      // В обычном режиме оставляем прежнюю обводку выделения. Вычисляем
      // каждый вариант только при первом показе и повторно используем.
      if (item.regular) item.regular.visible = false;
      if (item.xray) item.xray.visible = false;
      if (!mesh.visible) continue;
      // У гладкой фурнитуры авторские линии могут отсутствовать даже в GLB
      // с разметкой. Для проверяемой пары временно обводим и саму геометрию.
      if (xray && (item.derive || inspection && accent)) {
        item.xray ??= outline(mesh,new EdgesGeometry(mesh.geometry,26));
        showEdge(item.xray,id);
      } else if (!xray && (accent || ghost)) {
        item.regular ??= outline(mesh,new EdgesGeometry(mesh.geometry,28));
        showEdge(item.regular,id);
      }
    }
  }
  function dispose() {
    const bitmaps = new Set<ImageBitmap>();
    for (const texture of textures) {
      if (typeof ImageBitmap!=='undefined' && texture.image instanceof ImageBitmap) bitmaps.add(texture.image);
      texture.dispose();
    }
    textures.clear();
    for (const bitmap of bitmaps) bitmap.close();
  }
  function blend(t:number) {
    const mix=t*t*(3-2*t);
    for (const {color,from,to} of fades) {
      if (t===1) color.copy(to);
      else color.lerpColors(from,to,mix);
    }
    if (t===1) fades.length=0;
    return fades.length>0;
  }
  // При быстром переключении берём последний отрисованный цвет без хранения 3D-объектов.
  return { update, dispose, blend,
    finishes:()=>new Map([...colors].map(([key,color])=>[key,color.clone()])) };
}

// Мягкое рассеяние на полу и контактные тени по опорным пятнам текущего изделия.
// Границы и положение каждой опоры берём из измерений, без предположений о форме.
function floorShadow(artifact: Artifact, size: Vector3) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 768;
  const ctx = canvas.getContext('2d')!;
  const scale = Math.max(size.x, size.z, size.y * 0.5);
  const side = scale * 2;
  ctx.translate(384, 384);
  ctx.scale(768 / side, 768 / side);
  function blur(x: number, z: number, rx: number, rz: number, strength: number) {
    ctx.save();
    ctx.translate(x, z);
    ctx.scale(rx, rz);
    const gradient = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
    gradient.addColorStop(0, `rgba(33,22,12,${strength})`);
    gradient.addColorStop(0.55, `rgba(33,22,12,${strength * 0.42})`);
    gradient.addColorStop(1, 'rgba(33,22,12,0)');
    ctx.fillStyle = gradient;
    ctx.fillRect(-1, -1, 2, 2);
    ctx.restore();
  }
  const [x0, floor, z0] = artifact.bounds.min;
  const axes=artifactAxes(artifact);
  blur(scale * 0.055, -scale * 0.065, size.x * 0.65 + scale * 0.18, size.z * 0.6 + scale * 0.18, 0.26);
  for (const { min, max } of artifact.parts) {
    if (min[1] > floor + 1) continue;
    const x = axes.x*((min[0] + max[0] - size.x) / 2 - x0);
    const z = axes.z*((min[2] + max[2] - size.z) / 2 - z0);
    const w = Math.max((max[0] - min[0]) / 2, scale * 0.01);
    const d = Math.max((max[2] - min[2]) / 2, scale * 0.01);
    blur(x + scale * 0.025, z - scale * 0.02, w + scale * 0.13, d + scale * 0.08, 0.28);
    blur(x, z, w + scale * 0.014, d + scale * 0.014, 0.72);
  }
  const shadow = new Mesh(new PlaneGeometry(side, side), new MeshBasicMaterial({
    map: new CanvasTexture(canvas), transparent: true, depthWrite: false,
  }));
  shadow.rotation.x = -Math.PI / 2;
  shadow.position.y = -scale * 0.0004;
  return shadow;
}

export function illuminate(scene: Scene, artifact: Artifact, size: Vector3) {
  const radius = size.length();
  const shadow = floorShadow(artifact, size);
  const key = new DirectionalLight(0xfff9f0, 2.45);
  key.target.position.y = size.y / 2;
  key.position.set(-1.3, 1.7, 1.8).multiplyScalar(radius).add(key.target.position);
  key.castShadow = true;
  const range = radius * 0.78;
  Object.assign(key.shadow.camera, { left: -range, right: range, bottom: -range, top: range,
    near: radius, far: radius * 5 });
  key.shadow.camera.updateProjectionMatrix();
  key.shadow.mapSize.set(1024, 1024);
  key.shadow.normalBias = radius * 0.0015;
  key.shadow.bias = -0.00016;
  const rim = new DirectionalLight(0xfffafa, 0.85);
  rim.position.set(1, 0.65, -1);
  scene.add(key, key.target, rim, shadow, new HemisphereLight(0xfffcf8, 0xd7d3ce, 1.85));
  return { key, shadow };
}
