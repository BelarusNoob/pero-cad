import {
  CanvasTexture, DirectionalLight, EdgesGeometry, Float32BufferAttribute, HemisphereLight,
  LineBasicMaterial, LineSegments, Mesh, MeshBasicMaterial, MeshStandardMaterial, PlaneGeometry,
  Scene, Texture, Vector3, type BufferGeometry,
} from 'three';
import type { Artifact, ArtifactViewProps } from '../artifacts.js';
import type { prepareArtifact } from './artifact-model.js';
import { grainTexture } from './studioLight.js';
import { artifactAxes } from './artifact-model.js';
import { copyProjectiveTexture } from '../../../apps/web/src/three-projective-texture.js';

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

export function paintModel(model: Model) {
  let grain: ReturnType<typeof grainTexture> | undefined;
  const textures=new Set<Texture>();
  const maps=['map','normalMap','metalnessMap','roughnessMap','aoMap','emissiveMap','alphaMap'] as const;
  const wires=model.lines.map(({mesh,part})=>{
    if(!(mesh.material instanceof LineBasicMaterial))throw new Error('Неизвестный материал линий.');
    const line=mesh.material.clone();
    mesh.material=line;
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
    const edge = new LineSegments(new EdgesGeometry(mesh.geometry, 28), new LineBasicMaterial({
      transparent: true, depthWrite: false,
    }));
    mesh.add(edge);
    mesh.material = surface;
    const color = surface.color.clone();
    const images=maps.flatMap(key=>{
      const value=surface[key];
      if(!value)return [];
      textures.add(value);
      return [{key,value}];
    });
    return { mesh, surface, edge, images, original, color, id: part.id };
  });

  type PaintState = Pick<ArtifactViewProps,
    'selected' | 'xray' | 'dark' | 'hiddenIds' | 'transparentIds' | 'measuredIds'>;
  function update({ selected, xray, dark, hiddenIds, transparentIds, measuredIds }: PaintState) {
    for(const {mesh,line,id,color,opacity} of wires){
      mesh.visible=!hiddenIds?.has(id);
      line.color.copy(color);
      if(id===selected)line.color.set(0xc4542b);
      else if(measuredIds?.has(id))line.color.set(0x008993);
      else if(xray)line.color.set(dark?0xc2dfea:0x4c7187);
      line.opacity=transparentIds?.has(id)?opacity*.28:opacity;
      line.transparent=line.opacity<1;
    }
    for (const { mesh, surface, edge, images, original, color, id } of items) {
      const picked = id === selected;
      const measured = measuredIds?.has(id) ?? false;
      const accent = picked || measured;
      const ghost = transparentIds?.has(id) ?? false;
      const transparent = xray || ghost || original.transparent;
      mesh.visible = !hiddenIds?.has(id);
      mesh.castShadow = mesh.receiveShadow = mesh.visible && !transparent;
      if(surface.transparent!==transparent)surface.needsUpdate=true;
      for(const {key,value} of images){
        const texture=xray?null:value;
        if(surface[key]!==texture)surface.needsUpdate=true;
        surface[key]=texture;
      }
      surface.transparent = transparent;
      surface.polygonOffset = accent;
      surface.polygonOffsetFactor = 1;
      surface.polygonOffsetUnits = 1;
      surface.depthWrite = !xray && !ghost && original.depthWrite;
      surface.opacity = Math.min(original.opacity,ghost ? (xray ? 0.14 : 0.28) : xray ? (accent ? 0.62 : 0.22) : 1);
      surface.color.copy(color);
      if (xray) surface.color.set(dark ? 0xc3deea : 0x5a7a8a);
      surface.emissive.copy(original.emissive);
      if(accent)surface.emissive.set(picked?0xc65432:0x008993);
      surface.emissiveIntensity = accent ? 0.21 : xray ? 0 : original.emissiveIntensity;
      edge.visible = mesh.visible && (accent || ghost || xray);
      edge.material.color.set(picked ? 0xc4542b : measured ? 0x008993 : dark ? 0xc2dfea : 0x4c7187);
      edge.material.opacity = accent ? 1 : ghost ? 0.34 : 0.55;
    }
  }
  function dispose() {
    const bitmaps=new Set<ImageBitmap>();
    for(const texture of textures){
      if(typeof ImageBitmap!=='undefined' && texture.image instanceof ImageBitmap)bitmaps.add(texture.image);
      texture.dispose();
    }
    for(const bitmap of bitmaps)bitmap.close();
  }
  return { update, dispose };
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
