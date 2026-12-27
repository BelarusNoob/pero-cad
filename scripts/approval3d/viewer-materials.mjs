import * as T from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

// Бесшовное поле яркости. Узоры повторяются при каждом открытии файла.
function noiseField() {
  let seed = 7463;
  const samples = Float32Array.from({ length: 65536 }, () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2147483648 - 1;
  });
  const mix = (a, b, t) => a + (b - a) * t * t * (3 - 2 * t);
  return (u, v, cols, rows) => {
    const x = u * cols, y = v * rows;
    const i = Math.floor(x), j = Math.floor(y);
    const a = i & (cols - 1), b = (i + 1) & (cols - 1);
    const c = (j & (rows - 1)) * cols, d = ((j + 1) & (rows - 1)) * cols;
    return mix(mix(samples[c + a], samples[c + b], x - i),
      mix(samples[d + a], samples[d + b], x - i), y - j);
  };
}

function surface(kind) {
  const noise = noiseField();
  const width = 1024, height = 1024;
  const pixels = new Uint8Array(width * height * 4);
  for (let y = 0, i = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const u = x / width, v = y / height;
      let value;
      if (kind === 'wood') {
        const warp = v + 0.03 * noise(u, v, 4, 8) + 0.004 * noise(u, v, 8, 32);
        const ring = 0.5 + 0.5 * Math.sin(2 * Math.PI * (warp * 50 + 0.65 * noise(u, warp, 4, 32)));
        const fibre = noise(u, warp, 32, 512) * 0.65 + noise(u, v, 128, 512) * 0.35;
        value = 220 + 16 * noise(u, warp, 4, 16) + 10 * noise(u, warp, 4, 128)
          - 15 * ring ** 6 + 26 * fibre + 8 * noise(u, v, 256, 256);
      } else {
        const vein = noise(u, v + 0.08 * noise(u, v, 16, 16), 4, 4);
        value = 222 + 11 * vein + 8 * noise(u, v, 32, 32) + 20 * noise(u, v, 256, 256)
          - 24 * Math.exp(-Math.abs(vein) * 70);
      }
      pixels.fill(Math.min(255, Math.round(value)), i, i + 3);
      pixels[i + 3] = 255;
      i += 4;
    }
  }
  const map = new T.DataTexture(pixels, width, height);
  map.wrapS = map.wrapT = T.RepeatWrapping;
  map.colorSpace = T.SRGBColorSpace;
  map.anisotropy = 4;
  map.generateMipmaps = true;
  map.magFilter = T.LinearFilter;
  map.minFilter = T.LinearMipmapLinearFilter;
  map.needsUpdate = true;
  return map;
}

// Поворачиваем развёртку каждой грани в локальных осях детали.
// Масштаб волокон не зависит от размеров панели.
function orientMap(geometry, part, wood) {
  const uv = geometry.attributes.uv;
  const grain = part.grain ? 'xyz'.indexOf(part.grain) : part.size.indexOf(Math.max(...part.size));
  const offset = [...part.id].reduce((n, c) => (Math.imul(n, 31) + c.charCodeAt(0)) >>> 0, 0);
  const faces = [[2, 1], [0, 2], [0, 1]];
  for (let i = 0; i < uv.count; i++) {
    let [a, b] = faces[Math.floor(3 * i / uv.count)];
    if (part.shape === 'prism') {
      const {normal} = geometry.attributes;
      const face = [0, 1, 2].map(j => Math.abs(normal.getComponent(i, j)));
      [a, b] = faces[face.indexOf(Math.max(...face))];
    }
    const s = geometry.attributes.position.getComponent(i, a);
    const t = geometry.attributes.position.getComponent(i, b);
    const transpose = wood && (grain === b || (grain !== a && part.size[b] > part.size[a]));
    uv.setXY(i, (transpose ? t : s) / (wood ? 1750 : 800) + (offset % 239) / 239,
      (transpose ? s : t) / 800 + (offset % 163) / 163);
  }
}

// В three r178 нормали RoundedBoxGeometry рассчитываются в единичном кубе.
// Переносим центры скруглений к углам панели, сохраняя радиус и нормали.
function panel(size, radius) {
  const r = Math.min(radius, Math.min(...size) / 2);
  if (!r) return new T.BoxGeometry(...size);
  const geometry = new RoundedBoxGeometry(1, 1, 1, r > 3 ? 4 : 1, 0.1);
  const { position, normal } = geometry.attributes;
  for (let i = 0; i < position.count; i++) {
    for (let j = 0; j < 3; j++) {
      const side = Math.sign(position.getComponent(i, j));
      position.setComponent(i, j, side * (size[j] / 2 - r) + normal.getComponent(i, j) * r);
    }
  }
  return geometry;
}

export function partFactory(materials) {
  const maps = new Map(), finishes = new Map();
  function finish(id) {
    if (finishes.has(id)) return finishes.get(id);
    const { color, texture, roughness } = materials[id];
    const metal = texture === 'metal', glass = texture === 'glass';
    const mapped = texture === 'wood' || texture === 'stone';
    if (mapped && !maps.has(texture)) maps.set(texture, surface(texture));
    const tint = new T.Color(color).multiplyScalar(mapped ? 1.32 : 1);
    // В линейном RGB оставляем запас под освещение белых матовых поверхностей.
    const neutral = Math.min(tint.r, tint.g, tint.b);
    if ((!texture || texture === 'plain') && neutral > 0.65) {
      tint.multiplyScalar((0.65 + (neutral - 0.65) * 0.35) / neutral);
    }
    const material = new T.MeshStandardMaterial({
      color: tint,
      map: maps.get(texture) ?? null,
      roughness: roughness ?? (metal ? 0.27 : glass ? 0.12 : 0.62),
      metalness: metal ? 0.83 : 0,
      transparent: glass, opacity: glass ? 0.32 : 1, depthWrite: !glass,
    });
    finishes.set(id, material);
    return material;
  }
  return part => {
    const [w, h, d] = part.size;
    const material = finish(part.material);
    let geometry;
    if (part.shape === 'cylinder') {
      geometry = new T.CylinderGeometry(0.5, 0.5, 1, 40).scale(w, h, d);
    } else if (part.shape === 'sphere') {
      geometry = new T.SphereGeometry(0.5, 32, 20).scale(w, h, d);
    } else {
      if (part.shape === 'prism') {
        const path = new T.Shape(part.outline.map(([x, z]) => new T.Vector2(x, -z)));
        geometry = new T.ExtrudeGeometry(path, { depth: h, bevelEnabled: false });
        geometry.rotateX(-Math.PI / 2).translate(0, -h / 2, 0);
      } else {
        const radius = part.radius ?? Math.min(1.05, Math.min(w, h, d) * 0.12);
        geometry = panel(part.size, radius);
      }
      if (material.map) orientMap(geometry, part, materials[part.material].texture === 'wood');
    }
    const mesh = new T.Mesh(geometry, material);
    mesh.castShadow = mesh.receiveShadow = !material.transparent;
    mesh.position.fromArray(part.center);
    if (part.rotation) mesh.rotation.set(...part.rotation);
    mesh.userData.motion = part.motion;
    return mesh;
  };
}

export function floorFootprint(mesh) {
  const prism = mesh.geometry.type === 'ExtrudeGeometry';
  const bounds = new T.Box3().setFromObject(mesh, prism);
  if (!prism || bounds.min.y > 5) return bounds;

  // У наклонной стойки на полу видна тень нижнего среза, а не всего пролёта.
  const foot = new T.Box3(), point = new T.Vector3();
  const vertices = mesh.geometry.attributes.position;
  for (let i = 0; i < vertices.count; i++) {
    point.fromBufferAttribute(vertices, i).applyMatrix4(mesh.matrixWorld);
    if (point.y <= bounds.min.y + 0.01) foot.expandByPoint(point);
  }
  return foot;
}

function floorShade(model, [w, h, d]) {
  const pad = Math.max(w, d) * 0.35;
  const factor = 800 / (Math.max(w, d) + 2 * pad);
  const canvas = document.createElement('canvas');
  canvas.width = (w + 2 * pad) * factor;
  canvas.height = (d + 2 * pad) * factor;
  const pen = canvas.getContext('2d');
  pen.scale(factor, factor);
  pen.translate(pad, pad);
  pen.fillStyle = '#000';
  const shadow = (x, z, width, depth, blur, opacity) => {
    pen.filter = `blur(${blur * factor}px)`;
    pen.globalAlpha = opacity;
    pen.fillRect(x, z, width, depth);
  };
  shadow(0, 0, w, d, pad * 0.47, 0.14);
  model.traverse(mesh => {
    if (!mesh.isMesh || mesh.userData.motion) return;
    const { min, max } = floorFootprint(mesh);
    if (min.y > h * 0.22) return;
    const blur = Math.max(4, min.y * 0.55);
    shadow(min.x, min.z, max.x - min.x, max.z - min.z, blur + pad * 0.08, 0.11);
    shadow(min.x, min.z, max.x - min.x, max.z - min.z, blur, min.y < 5 ? 0.38 : 0.08);
  });
  const shade = new T.Mesh(new T.PlaneGeometry(w + 2 * pad, d + 2 * pad),
    new T.MeshBasicMaterial({ map: new T.CanvasTexture(canvas), transparent: true, depthWrite: false }));
  shade.rotation.x = -Math.PI / 2;
  shade.position.set(w / 2, -1.5, d / 2);
  return shade;
}

export function lightStudio(renderer, world, model, size) {
  const pmrem = new T.PMREMGenerator(renderer);
  const room = new RoomEnvironment();
  const env = pmrem.fromScene(room, 0.04);
  world.environment = env.texture;
  world.environmentIntensity = 0.38;
  room.dispose();
  pmrem.dispose();

  const span = Math.max(...size);
  const sun = new T.DirectionalLight(0xfffaf5, 1.55);
  sun.target.position.fromArray(size).multiplyScalar(0.5);
  sun.position.copy(sun.target.position).addScaledVector(new T.Vector3(-0.9, 1.8, 1.25), span);
  sun.castShadow = true;
  Object.assign(sun.shadow.camera, { left: -span, right: span, top: span, bottom: -span, near: 1, far: span * 5 });
  sun.shadow.mapSize.set(1536, 1536);
  sun.shadow.bias = -0.00012;
  sun.shadow.normalBias = span / 1800;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = T.PCFSoftShadowMap;
  const rim = new T.DirectionalLight(0xf4f8ff, 0.56);
  rim.position.set(1, 1, -2);
  world.add(sun, sun.target, rim, new T.HemisphereLight(0xfffdfa, 0xded7cd, 1.02), floorShade(model, size));
  return () => { env.dispose(); sun.shadow.dispose(); };
}
