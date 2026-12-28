import * as T from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { initialView, minPolarAngle } from './initial-view.mjs';
import { lightStudio, partFactory } from './viewer-materials.mjs';
import { drawDimensions } from './viewer-dimensions.mjs';
import { drawControlDimension } from './viewer-control-lines.mjs';

// Смотрим сбоку только при едином направлении всех подвижных фасадов.
// У ящика проверяем крайнюю панель по ходу выдвижения, у двери — саму створку.
export function frontAzimuth({ motions, parts }) {
  let side = 0;
  for (const motion of motions) {
    const slide = motion.kind === 'slide';
    if (slide && (motion.delta[1] || motion.delta[2])) return 0;
    let face, best = -Infinity;
    for (const part of parts) {
      if (part.motion !== motion.id || part.role === 'handle') continue;
      const score = slide ? part.center[0] * motion.delta[0] : Math.abs(part.center[2] - motion.pivot[2]);
      if (score > best) { face = part; best = score; }
    }
    if (!face) return 0;
    const axis = face.size.indexOf(Math.min(...face.size));
    const normal = new T.Vector3().setComponent(axis, 1);
    if (face.rotation) normal.applyEuler(new T.Euler(...face.rotation));
    if (Math.abs(normal.x) < 1 - 1e-6) return 0;
    // Начальное смещение X при вращении вокруг Y зависит от плеча по Z.
    const sign = Math.sign(slide ? motion.delta[0] : (face.center[2] - motion.pivot[2]) * motion.angle);
    if (!sign || (side && side !== sign)) return 0;
    side = sign;
  }
  return side * Math.PI / 2;
}

export function createStage(scene, labels, canvas, svg, onToggle, onOrbit) {
  const context = canvas.getContext('webgl2', { alpha: true, antialias: true });
  if (!context) return null;
  const renderer = new T.WebGLRenderer({ canvas, context, alpha: true, antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  const world = new T.Scene();
  const model = new T.Group();
  world.add(model);
  const groups = new Map();
  for (const motion of scene.motions) {
    const group = new T.Group();
    if (motion.kind === 'hinge') group.position.fromArray(motion.pivot);
    model.add(group);
    groups.set(motion.id, { motion, group, at: 0, target: 0 });
  }
  const makePart = partFactory(scene.materials);
  const meshes = scene.parts.map(part => {
    const mesh = makePart(part);
    const parent = groups.get(part.motion)?.group ?? model;
    mesh.position.sub(parent.position);
    parent.add(mesh);
    mesh.geometry.computeBoundingBox();
    return mesh;
  });
  const cleanLights = lightStudio(renderer, world, model, scene.size);
  const span = Math.max(...scene.size);
  const camera = new T.OrthographicCamera(-1, 1, 1, -1, 0.1, span * 30);
  const controls = new OrbitControls(camera, canvas);
  controls.minPolarAngle = minPolarAngle;
  controls.maxPolarAngle = Math.PI - minPolarAngle;
  controls.zoomSpeed = 1.1;
  controls.rotateSpeed = 0.76;
  const measureStart = new T.Vector3(...labels.map(label => label.start));
  const measureEnd = new T.Vector3(...labels.map(label => label.end));
  let width, height, measures = false, dimension = null, frame = 0, animation = 0;

  function redraw() {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      renderer.render(world, camera);
      if (dimension) drawControlDimension(svg, camera, dimension, width, height);
      if (measures) drawDimensions(svg, camera, labels, width, height);
    });
  }
  controls.addEventListener('change', redraw);

  // Проецируем углы отдельных деталей, включая повёрнутые створки и выдвинутые короба.
  // Единый охватывающий параллелепипед оставил бы много пустого места по краям.
  function fit() {
    const bounds = new T.Box3();
    const inverse = camera.quaternion.clone().invert();
    const point = new T.Vector3();
    model.updateMatrixWorld(true);
    function include(min, max, matrix) {
      for (let i = 0; i < 8; i++) {
        point.set(i & 1 ? min.x : max.x, i & 2 ? min.y : max.y, i & 4 ? min.z : max.z);
        if (matrix) point.applyMatrix4(matrix);
        bounds.expandByPoint(point.applyQuaternion(inverse));
      }
    }
    for (const mesh of meshes) {
      const { min, max } = mesh.geometry.boundingBox;
      include(min, max, mesh.matrixWorld);
    }
    if (measures) include(measureStart, measureEnd);
    const extent = bounds.getSize(new T.Vector3());
    const pad = measures ? (width < 600 ? 52 : 70) + (labels[2].note ? 6 : 0) : 0;
    // У одного замера выноски могут сменить сторону. На низком холсте
    // оставляем под модель минимум 70% высоты, даже при длинной подписи.
    const space = (n, factor) => Math.min(n * factor, dimension
      ? Math.max(n * 0.7, n - 68)
      : Math.max(n * 0.36, n - 2 * pad));
    const zoom = Math.min(space(width, width < 600 ? 0.88 : 0.82) / extent.x, space(height, 0.91) / extent.y);
    controls.minZoom = zoom * 0.32;
    controls.maxZoom = zoom * 12;
    camera.zoom = zoom;
    camera.updateProjectionMatrix();
    bounds.getCenter(controls.target).applyQuaternion(camera.quaternion);
    camera.position.set(0, 0, span * 5).applyQuaternion(camera.quaternion).add(controls.target);
    controls.update();
    redraw();
  }
  function preset(front) {
    const { azimuth, elevation } = front ? { azimuth: frontAzimuth(scene), elevation: 0 } : initialView(scene);
    camera.position.setFromSphericalCoords(span * 5, Math.PI / 2 - elevation, azimuth);
    camera.lookAt(0, 0, 0);
    fit();
  }
  function resize() {
    width = Math.max(1, canvas.clientWidth);
    height = Math.max(1, canvas.clientHeight);
    renderer.setSize(width, height, false);
    Object.assign(camera, { left: -width / 2, right: width / 2, top: height / 2, bottom: -height / 2 });
    fit();
  }
  resize();
  preset(false);
  const observer = new ResizeObserver(resize);
  observer.observe(canvas);

  function setPosition(state, at) {
    const { group, motion } = state;
    state.at = at;
    if (motion.kind === 'hinge') group.rotation.y = motion.angle * at;
    else group.position.fromArray(motion.delta).multiplyScalar(at);
  }
  function clearControl() {
    if (!dimension) return;
    dimension = null;
    svg.replaceChildren();
    svg.removeAttribute('data-control-id');
    svg.setAttribute('aria-label', 'Габариты');
  }
  function control(value) {
    clearControl();
    if (value) {
      cancelAnimationFrame(animation);
      for (const state of groups.values()) setPosition(state, 0);
      measures = false;
      svg.replaceChildren();
      dimension = value;
    }
    fit();
  }

  function open(ids) {
    clearControl();
    cancelAnimationFrame(animation);
    const start = performance.now();
    const duration = matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 490;
    for (const state of groups.values()) {
      state.from = state.at;
      state.target = Number(ids.has(state.motion.id));
    }
    function step(now) {
      const t = duration ? T.MathUtils.clamp((now - start) / duration, 0, 1) : 1;
      for (const state of groups.values()) {
        setPosition(state, T.MathUtils.lerp(state.from, state.target, t * t * (3 - 2 * t)));
      }
      fit();
      if (t < 1) animation = requestAnimationFrame(step);
    }
    step(start);
  }

  const ray = new T.Raycaster();
  const pointer = new T.Vector2();
  function pick(e) {
    const rect = canvas.getBoundingClientRect();
    pointer.set((e.clientX - rect.left) / rect.width * 2 - 1, 1 - (e.clientY - rect.top) / rect.height * 2);
    ray.setFromCamera(pointer, camera);
    return ray.intersectObjects(meshes, false)[0]?.object.userData.motion;
  }
  let down;
  canvas.onpointerdown = e => {
    down = e.isPrimary && e.button === 0 ? new T.Vector2(e.clientX, e.clientY) : null;
  };
  canvas.onpointercancel = () => { down = null; };
  canvas.onpointermove = e => {
    if (down && Math.hypot(e.clientX - down.x, e.clientY - down.y) > 5) {
      down = null;
      onOrbit();
    }
    canvas.style.cursor = e.buttons ? 'grabbing' : pick(e) ? 'pointer' : 'grab';
  };
  canvas.onpointerup = e => {
    const motion = down && pick(e);
    down = null;
    canvas.style.cursor = motion ? 'pointer' : 'grab';
    if (motion) onToggle(motion);
  };

  return {
    preset, fit, open, control,
    measure(value) {
      clearControl();
      measures = value;
      if (!measures) svg.replaceChildren();
      fit();
    },
    zoom(factor) {
      camera.zoom = T.MathUtils.clamp(camera.zoom * factor, controls.minZoom, controls.maxZoom);
      camera.updateProjectionMatrix();
      redraw();
    },
    dispose() {
      cancelAnimationFrame(animation);
      cancelAnimationFrame(frame);
      observer.disconnect();
      controls.dispose();
      cleanLights();
      const materials = new Set(), maps = new Set();
      world.traverse(mesh => {
        if (!mesh.isMesh) return;
        mesh.geometry.dispose();
        materials.add(mesh.material);
        if (mesh.material.map) maps.add(mesh.material.map);
      });
      for (const asset of [...maps, ...materials]) asset.dispose();
      renderer.dispose();
    },
  };
}
