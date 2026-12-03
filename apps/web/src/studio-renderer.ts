import * as T from 'three';
import { cameraDirection, floorY, viewerDepthSign } from './geometry';
import { disposeScene, loadLocalGlb } from './three-assets';
import type { CameraAngle } from './three-assets';
import { copyProjectiveTexture } from './three-projective-texture';
import type { Scene } from './types';

const passes = [
  { width: 2048, height: 1536, enhanced: true },
  { width: 1280, height: 960, enhanced: false },
] as const;
const warmCabinetLight = 0xffb16e;

export interface StudioImage {
  blob: Blob;
  width: number;
  height: number;
}

function fitCamera(box: T.Box3, angle: CameraAngle, aspect: number) {
  const center = box.getCenter(new T.Vector3());
  const distance = Math.max(box.getSize(new T.Vector3()).length() * 2, .2);
  const direction = new T.Vector3(...angle.direction).normalize();
  const camera = new T.OrthographicCamera(-1, 1, 1, -1, .001, distance * 8);
  camera.position.copy(center).addScaledVector(direction, distance);
  camera.up.set(...angle.up).normalize();
  camera.lookAt(center);
  camera.updateMatrixWorld();
  let half = .01;
  for (const x of [box.min.x, box.max.x]) for (const y of [box.min.y, box.max.y]) for (const z of [box.min.z, box.max.z]) {
    const corner = new T.Vector3(x, y, z).applyMatrix4(camera.matrixWorldInverse);
    half = Math.max(half, Math.abs(corner.x) / aspect, Math.abs(corner.y));
  }
  half *= 1.19;
  camera.left = -half * aspect;
  camera.right = half * aspect;
  camera.top = half;
  camera.bottom = -half;
  camera.updateProjectionMatrix();
  return camera;
}

function studioLights(world: T.Scene, box: T.Box3, floor: number) {
  const center = box.getCenter(new T.Vector3());
  const radius = Math.max(box.getSize(new T.Vector3()).length() * .5, .05);
  const key = new T.DirectionalLight(0xfff7ed, 2.15);
  key.position.copy(center).addScaledVector(new T.Vector3(-.8, 1.7, 1.1), radius * 1.8);
  key.target.position.copy(center);
  const reach = radius * 1.35;
  Object.assign(key.shadow.camera, { left: -reach, right: reach, top: reach, bottom: -reach, near: .001, far: radius * 8 });
  key.shadow.camera.updateProjectionMatrix();
  key.shadow.normalBias = radius * .0007;
  key.shadow.bias = -.00008;
  key.shadow.radius = 5.5;
  const fill = new T.DirectionalLight(0xf7f9ff, .56);
  fill.position.copy(center).add(new T.Vector3(3, 1, 3));
  fill.target.position.copy(center);
  const rim = new T.DirectionalLight(0xffffff, .65);
  rim.position.copy(center).add(new T.Vector3(1.3, 4, -4));
  rim.target.position.copy(center);
  const platform = new T.Mesh(new T.PlaneGeometry(Math.max(radius * 80, 20), Math.max(radius * 80, 20)),
    new T.MeshStandardMaterial({ color: 0xe8e7e5, roughness: 1, emissive: 0xd2ceca, emissiveIntensity: .16 }));
  platform.rotation.x = -Math.PI / 2;
  platform.position.set(center.x, floor - radius * .001, center.z);
  platform.receiveShadow = true;
  world.add(key, key.target, fill, fill.target, rim, rim.target, platform, new T.HemisphereLight(0xf3f7ff, 0xd3ccc2, .64));
  return key;
}

function reflectionStudio() {
  const studio = new T.Scene();
  studio.background = new T.Color().setRGB(.26, .28, .32);
  const cards = [
    { position: [-6, -1.6, 8], width: 3.1, height: 6.4, color: 0xfff5e8, brightness: 3.0 },
    { position: [7, 1.5, 6], width: 2.1, height: 5.2, color: 0xf0f6ff, brightness: 1.65 },
    { position: [-2, 8, -4], width: 6, height: 3.6, color: 0xffffff, brightness: 2.5 },
  ] as const;
  for (const card of cards) {
    const mesh = new T.Mesh(new T.PlaneGeometry(card.width, card.height), new T.MeshBasicMaterial({
      color: new T.Color(card.color).multiplyScalar(card.brightness), toneMapped: false,
    }));
    mesh.position.fromArray(card.position);
    mesh.lookAt(0, 0, 0);
    studio.add(mesh);
  }
  return studio;
}

export function cabinetLighting(world: T.Scene, frame:T.Group, scene?: Scene) {
  const fixtures=new Map<string,T.Object3D>();
  frame.traverse(object=>{
    if(typeof object.userData.partId==='string')fixtures.set(object.userData.partId,object);
  });
  const led = new Set(scene?.materials.filter(material => (material.baseMaterialId ?? material.id) ===
    'component-light-diffuser').map(material => material.id));
  const covers=new Map(scene?.solids?.filter(part=>part.role==='light-cover').map(part=>[part.id,part]));
  for (const strip of scene?.solids ?? []) {
    const cover=strip.role==='lighting'&&strip.geometry.kind==='extrusion'&&strip.geometry.contours[0]?.[0]?.type==='circle'
      ? covers.get(strip.id.replace(strip.geometry.contours.length===2?/-ring\/solid$/u:/\/solid$/u,'-cover/solid')) : undefined;
    if(cover){
      const asset=fixtures.get(strip.id);
      // New GLBs already contain the oriented light under its fixture. Historical
      // GLBs used a short-range point below the fixture; replace only that light.
      if(asset?.children.some(child=>child instanceof T.SpotLight&&child.userData.fixture==='round-flush'))continue;
      asset?.children.forEach(child=>{if(child instanceof T.PointLight)child.visible=false;});
      const direction=new T.Vector3(0,0,-1).applyQuaternion(new T.Quaternion(...cover.frame.rotation));
      direction.z*=-1;
      const [x,y,z]=cover.frame.origin;
      const light=new T.SpotLight(warmCabinetLight,1.35,.75,1.02,1-.31/1.02,2);
      light.position.set(x*.001,y*.001,-z*.001).addScaledVector(direction,.003);
      light.target.position.copy(light.position).add(direction);
      world.add(light,light.target);
      continue;
    }
    if (!led.has(strip.materialId)) continue;
    const center = new T.Vector3((strip.min[0] + strip.max[0]) * .0005, strip.min[1] * .001 - .012,
      -(strip.min[2] + strip.max[2]) * .0005);
    const width = (strip.max[0] - strip.min[0]) * .001;
    const depth = (strip.max[2] - strip.min[2]) * .001;
    const along = width > depth ? new T.Vector3(width, 0, 0) : new T.Vector3(0, 0, depth);
    const length = Math.max(width, depth);
    const samples = length > .42 ? [-.31, 0, .31] : [0];
    for (const offset of samples) {
      const light = new T.SpotLight(warmCabinetLight, length * .55 / samples.length, .6, Math.PI / 2.65, .72, 2);
      light.position.copy(center).addScaledVector(along, offset);
      light.target.position.copy(light.position).add(new T.Vector3(0, -.18, 0));
      world.add(light, light.target);
    }
  }
}

function glassMaterials(frame: T.Group, scene?: Scene) {
  const glazing = new Set(scene?.materials.filter(material => (material.baseMaterialId ?? material.id).startsWith('front-glass-'))
    .map(material => material.id));
  const panes = new Set(scene?.panels.filter(panel => glazing.has(panel.materialId)).map(panel => panel.id));
  const adapted = new Map<T.MeshStandardMaterial, T.MeshPhysicalMaterial>();
  const originals = new Map<T.Mesh, T.Mesh['material']>();
  const white = new T.Color(0xffffff);
  frame.traverse(object => {
    if (!(object instanceof T.Mesh)) return;
    const materials: T.Material[] = Array.isArray(object.material) ? object.material : [object.material];
    object.castShadow = materials.some(material => !material.transparent || material.alphaTest > 0);
    object.receiveShadow = true;
    let part: T.Object3D | null = object;
    while (part && typeof part.userData.partId !== 'string') part = part.parent;
    const paintedGlass = panes.has(part?.userData.partId);
    const replacement = materials.map(source => {
      if (!(source instanceof T.MeshStandardMaterial) || source instanceof T.MeshPhysicalMaterial || !source.transparent ||
          source.opacity >= 1 || !(paintedGlass || (!scene && /^стекло(?:\s|$)/iu.test(source.name)))) return source;
      const known = adapted.get(source);
      if (known) return known;
      const glass = new T.MeshPhysicalMaterial({
        name: source.name, side: source.side, color: source.color.clone().lerp(white, 1 - source.opacity), map: source.map,
        normalMap: source.normalMap, normalScale: source.normalScale.clone(), roughnessMap: source.roughnessMap,
        ior: 1.5, roughness: Math.min(source.roughness, .065), transmission: .97, thickness: .006,
      });
      copyProjectiveTexture(source, glass);
      adapted.set(source, glass);
      return glass;
    });
    if (replacement.some((material, index) => material !== materials[index])) {
      originals.set(object, object.material);
      object.material = Array.isArray(object.material) ? replacement : replacement[0];
    }
  });
  return () => {
    for (const [object, material] of originals) object.material = material;
    for (const material of adapted.values()) material.dispose();
  };
}

function png(canvas: HTMLCanvasElement) {
  return new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => {
    if (blob?.size) resolve(blob);
    else reject(new Error('Браузер не создал PNG.'));
  }, 'image/png'));
}

async function renderPass(world: T.Scene, key: T.DirectionalLight, box: T.Box3, angle: CameraAngle, pass: typeof passes[number], signal: AbortSignal): Promise<StudioImage> {
  const renderer = new T.WebGLRenderer({ antialias: pass.enhanced, preserveDrawingBuffer: true, powerPreference: pass.enhanced ? 'high-performance' : 'default' });
  let generator: T.PMREMGenerator | undefined;
  let environment: T.WebGLRenderTarget | undefined;
  try {
    const gl = renderer.getContext();
    const bufferLimit = gl.getParameter(gl.MAX_RENDERBUFFER_SIZE) as number;
    const viewportLimit = gl.getParameter(gl.MAX_VIEWPORT_DIMS) as Int32Array;
    const scale = Math.min(1, bufferLimit / pass.width, viewportLimit[0] / pass.width, viewportLimit[1] / pass.height);
    if (!Number.isFinite(scale) || scale <= 0) throw new Error('Недоступен графический холст.');
    const width = Math.floor(pass.width * scale);
    const height = Math.floor(pass.height * scale);
    renderer.setSize(width, height, false);
    renderer.outputColorSpace = T.SRGBColorSpace;
    renderer.toneMapping = T.AgXToneMapping;
    renderer.toneMappingExposure = 1.12;
    renderer.transmissionResolutionScale = pass.enhanced ? .8 : .5;
    key.castShadow = pass.enhanced;
    if (pass.enhanced) {
      renderer.shadowMap.enabled = true;
      renderer.shadowMap.type = T.PCFShadowMap;
      const shadowSize = Math.min(2048, bufferLimit);
      key.shadow.mapSize.set(shadowSize, shadowSize);
      generator = new T.PMREMGenerator(renderer);
      const lighting = reflectionStudio();
      try { environment = generator.fromScene(lighting, .028); }
      finally { disposeScene(lighting); }
      world.environment = environment.texture;
      world.environmentIntensity = .62;
    }
    signal.throwIfAborted();
    renderer.render(world, fitCamera(box, angle, width / height));
    if (gl.isContextLost()) throw new Error('Потерян графический контекст.');
    const blob = await png(renderer.domElement);
    signal.throwIfAborted();
    return { blob, width, height };
  } finally {
    world.environment = null;
    environment?.dispose();
    generator?.dispose();
    key.shadow.dispose();
    renderer.dispose();
    renderer.forceContextLoss();
  }
}

export async function renderStudio(url: string, scene: Scene | undefined, angle: CameraAngle | undefined, signal: AbortSignal): Promise<StudioImage> {
  const asset = await loadLocalGlb(url, signal);
  const world = new T.Scene();
  const frame = new T.Group();
  frame.scale.z = viewerDepthSign(scene);
  frame.add(asset.scene);
  world.add(frame);
  let restoreMaterials: (() => void) | undefined;
  try {
    signal.throwIfAborted();
    const box = new T.Box3().setFromObject(frame, true);
    if (box.isEmpty() || box.getSize(new T.Vector3()).lengthSq() < 1e-12) throw new Error('В файле GLB нет геометрии для рендера.');
    if (!angle && asset.cameras.length > 0) {
      const camera = asset.cameras[0];
      camera.updateWorldMatrix(true, false);
      angle = { direction: camera.getWorldDirection(new T.Vector3()).negate().toArray(),
        up: new T.Vector3(0, 1, 0).transformDirection(camera.matrixWorld).toArray() };
    }
    angle ??= { direction: scene ? cameraDirection(scene, 'iso') : [1.13, .78, 1.57], up: [0, 1, 0] };
    restoreMaterials = glassMaterials(frame, scene);
    world.background = new T.Color(0xe1e5e7);
    const floor = scene ? floorY(scene, box.min.y * 1000) / 1000 : Math.min(0, box.min.y);
    const key = studioLights(world, box, floor);
    cabinetLighting(world, frame, scene);
    for (const pass of passes) {
      try { return await renderPass(world, key, box, angle, pass, signal); }
      catch { signal.throwIfAborted(); }
    }
    throw new Error('Графика браузера недоступна для создания PNG.');
  } finally {
    restoreMaterials?.();
    disposeScene(world);
  }
}
