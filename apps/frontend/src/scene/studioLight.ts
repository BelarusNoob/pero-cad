import {
  DataTexture, DirectionalLight, HemisphereLight, LinearFilter, LinearMipmapLinearFilter,
  Mesh, MeshBasicMaterial, MeshStandardMaterial, PlaneGeometry, RepeatWrapping, Scene,
} from 'three';
import type { Finish, ViewProps } from '../types.js';
import { feet } from './cabinet.js';

// Периодическое поле. Фиксированный рисунок позволяет сравнивать редакции и повторы.
export function grainTexture() {
  let seed = 41;
  function sample() {
    seed = Math.imul(1664525, seed) + 1013904223 | 0;
    return seed / 2147483648;
  }
  function noise(cols: number, rows: number) {
    const grid = Float32Array.from({ length: cols * rows }, sample);
    return (u: number, v: number) => {
      const x = u * cols, y = (v + 1) * rows;
      const i = Math.floor(x), j = Math.floor(y);
      const ix = (i + 1) % cols, a = (j % rows) * cols, b = ((j + 1) % rows) * cols;
      const tx = x - i, ty = y - j;
      const low = grid[a + i] * (1 - tx) + grid[a + ix] * tx;
      const high = grid[b + i] * (1 - tx) + grid[b + ix] * tx;
      return low + (high - low) * ty;
    };
  }
  const warp = noise(6, 9), curl = noise(11, 37), heart = noise(3, 21);
  const fiber = noise(5, 135), lines = noise(14, 415), pore = noise(142, 607);
  const width = 1536, height = 768;
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let y = 0, index = 0; y < height; y++) {
    for (let x = 0; x < width; x++, index += 4) {
      const u = x / width, v = y / height;
      const along = v + 0.021 * warp(u, v) + 0.0028 * curl(u, v);
      const strand = fiber(u, along);
      const ring = Math.max(0, Math.sin(2 * Math.PI * (along * 77 + 0.35 * strand)));
      const pit = Math.max(0, pore(u, along));
      const grain = 202 + 34 * heart(u, along) + 36 * strand
        + 36 * lines(u, along) - 29 * ring * ring * ring * ring
        - 82 * pit * pit * pit + 9 * sample();
      pixels[index] = grain + 5;
      pixels[index + 1] = grain;
      pixels[index + 2] = grain - 8;
      pixels[index + 3] = 255;
    }
  }
  const map = new DataTexture(new Uint8Array(pixels.buffer), width, height);
  map.wrapS = map.wrapT = RepeatWrapping;
  map.magFilter = LinearFilter;
  map.minFilter = LinearMipmapLinearFilter;
  map.generateMipmaps = true;
  map.anisotropy = 4;
  map.needsUpdate = true;
  return map;
}

const palette: Record<Finish, number> = {
  oak: 0xe9bd88, walnut: 0x996543, sage: 0x96a890, ivory: 0xf3eadd,
};

export function decorate(mesh: Mesh, map: DataTexture, state: ViewProps) {
  const part = mesh.parent!.name;
  const picked = state.selected.includes(part);
  const finish = mesh.name === 'interior' ? 'oak' : state.accents[part] ?? state.finish;
  const metal = mesh.name === 'metal';
  const material: MeshStandardMaterial = mesh.material as MeshStandardMaterial;
  const wood = !metal && (finish === 'oak' || finish === 'walnut');
  const texture = wood && !state.xray ? map : null;
  if (material.map !== texture || material.transparent !== state.xray) material.needsUpdate = true;
  material.map = texture;
  material.vertexColors = !metal && !state.xray;
  material.color.set(state.xray ? (state.dark ? 0xbcd8ee : 0x4e7388) : metal ? 0x292827 : palette[finish]);
  material.roughness = metal ? 0.4 : 0.67;
  material.metalness = metal && !state.xray ? 0.42 : 0;
  material.transparent = state.xray;
  material.depthWrite = !state.xray;
  material.opacity = state.xray ? (picked || metal ? 0.68 : 0.28) : 1;
  material.emissive.set(picked ? 0xcd5d2f : 0);
  material.emissiveIntensity = picked && (mesh.name === 'panel' || part === 'legs' || state.xray) ? 0.17 : 0;
}

// Неподвижная тень корпуса и отдельная контактная тень каждой ножки.
// Одна полупрозрачная плоскость, без карты теней и постобработки на каждом кадре.
export function lightStudio(scene: Scene) {
  const sky = new HemisphereLight(0xfffcf8, 0xead8c7, 1.68);
  const key = new DirectionalLight(0xfff9f4, 2.45);
  key.position.set(-2.2, 3.8, 3.4);
  const fill = new DirectionalLight(0xfafcff, 0.67);
  fill.position.set(3.2, 2.4, -3.7);
  const width = 768, height = 384;
  const pixels = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const x = (i % width - width / 2) * 3, z = (height / 2 - Math.floor(i / width)) * 3;
    const dx = Math.max(0, Math.abs(x - 65) - 465), dz = Math.max(0, Math.abs(z + 76) - 54);
    let density = 0.33 * Math.exp(-((dx / 277) ** 2 + (dz / 226) ** 2));
    density += 0.14 * Math.exp(-((x / 470) ** 4 + ((z + 70) / 143) ** 2));
    for (const [px, , pz] of feet) {
      const distance = (x - px) ** 2 + (z - pz) ** 2;
      density += 1.5 * Math.exp(-distance / 248) + 0.33 * Math.exp(-distance / 2400);
      density += 0.21 * Math.exp(-(((x - px - 23) / 93) ** 2 + ((z - pz + 25) / 54) ** 2));
    }
    pixels[i * 4] = pixels[i * 4 + 1] = pixels[i * 4 + 2] = 255;
    pixels[i * 4 + 3] = Math.round(255 * (1 - Math.exp(-density)));
  }
  const map = new DataTexture(pixels, width, height);
  map.magFilter = map.minFilter = LinearFilter;
  map.needsUpdate = true;
  const shadow = new Mesh(new PlaneGeometry(width * 3, height * 3),
    new MeshBasicMaterial({ map, color: 0x291e13, transparent: true, depthWrite: false }));
  shadow.rotation.x = -Math.PI / 2;
  shadow.position.y = -0.5;
  scene.add(sky, key, fill, shadow);
  return shadow;
}
