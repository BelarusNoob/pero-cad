import { memo, useLayoutEffect, useRef, useState } from 'react';
import {
  Box3Helper, GridHelper, LineBasicMaterial, MathUtils, Mesh, Raycaster, Scene,
  Vector2, Vector3, WebGLRenderer,
} from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import type { CameraAction, ViewProps } from '../types.js';
import { createCabinet, selectablePart, slide, travel } from './cabinet.js';
import { dimensionLines } from './dimensions.js';
import { createViewCamera, frameOrtho, keepPivot, minZoom, maxZoom, phoneFrame, projectBounds, syncViewCamera, zoomStep } from './ortho.js';
import { decorate, grainTexture, lightStudio } from './studioLight.js';

const distance = 4200;

function mountScene(canvas: HTMLCanvasElement, labels: HTMLCanvasElement, initial: ViewProps) {
  let state = initial;
  const context = canvas.getContext('webgl2', { antialias: true, alpha: true });
  if (!context) return null;
  const renderer = new WebGLRenderer({ canvas, context, alpha: true });
  const scene = new Scene();
  const camera = createViewCamera(18000);
  const display = camera.clone();
  const center = new Vector3(0, 400, 0), pan = new Vector2();
  const controls = new OrbitControls(camera, canvas);
  controls.minZoom = minZoom;
  controls.maxZoom = maxZoom;
  controls.rotateSpeed = 0.72;
  const model = createCabinet();
  const grain = grainTexture();
  const shadow = lightStudio(scene);
  const grid = new GridHelper(4800, 48, 0x7d7a72, 0x918e85);
  grid.material.transparent = true;
  grid.material.opacity = 0.25;
  grid.material.depthWrite = false;
  scene.add(grid, model);

  const surfaces: Mesh[] = [];
  model.traverse(object => { if (object instanceof Mesh) surfaces.push(object); });
  const outlines = surfaces.filter(m => m.name !== 'metal').map(mesh => {
    mesh.geometry.computeBoundingBox();
    const outline = new Box3Helper(mesh.geometry.boundingBox!);
    mesh.add(outline);
    return { mesh, outline };
  });
  const drawers = model.children.filter(p => p.name.startsWith('drawer-')).map(part => ({
    part, from: 0, to: 0, start: 0,
  }));
  // Границы считаем один раз. Весь ход ящиков прямолинейный, поэтому
  // достаточно закрытого корпуса и крайнего положения выдвинутых деталей.
  const home = new Vector3(0.56, 0.32, 1);
  function aim(direction: Vector3) {
    controls.target.copy(center);
    camera.position.copy(direction).setLength(distance).add(center);
    controls.update();
  }
  aim(home);
  syncViewCamera(display, camera, center);
  model.updateMatrixWorld();
  const closed = projectBounds(display, surfaces);
  const sliding = surfaces.filter(mesh => mesh.parent?.name.startsWith('drawer-'));
  const shift = new Vector3(0, 0, travel).applyQuaternion(display.quaternion.clone().invert());
  const bounds = projectBounds(display, sliding).translate(shift).union(closed);
  const extent = new Vector2(2 * Math.max(-bounds.min.x, bounds.max.x), 2 * Math.max(-bounds.min.y, bounds.max.y));
  const mobile = phoneFrame(closed, bounds);
  const phone = window.matchMedia('(max-width:780px)');
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  let frame = 0;
  function schedule() {
    if (!frame) frame = requestAnimationFrame(render);
  }
  function render(now: number) {
    frame = 0;
    for (const d of drawers) {
      if (d.part.position.z === d.to * travel) continue;
      const t = reducedMotion.matches ? 1 : MathUtils.clamp((now - d.start) / 360, 0, 1);
      slide(d.part, t === 1 ? d.to : MathUtils.lerp(d.from, d.to, t * t * (3 - 2 * t)));
      if (t < 1) schedule();
    }
    syncViewCamera(display, camera, center);
    renderer.render(scene, display);
    if (state.dimensions) dimensionLines(labels, display, state.dark);
  }
  function view(mode: CameraAction) {
    if (mode === 'zoom-in' || mode === 'zoom-out') {
      camera.zoom = zoomStep(camera.zoom, mode);
      camera.updateProjectionMatrix();
      controls.update();
    } else {
      if (mode === 'home') {
        camera.zoom = 1;
        pan.set(0, 0);
        if (camera.view) frameOrtho(camera, extent, camera.view.fullWidth, camera.view.fullHeight, pan, phone.matches ? mobile : undefined);
      }
      const direction = mode === 'top' ? new Vector3(0, 1, 0.00001)
        : mode === 'front' ? new Vector3(0, 0, 1) : mode === 'side' ? new Vector3(1, 0, 0) : home;
      aim(direction);
    }
  }
  function resize() {
    const width = canvas.clientWidth, height = canvas.clientHeight;
    if (!width || !height) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (renderer.getPixelRatio() !== dpr) renderer.setPixelRatio(dpr);
    renderer.setSize(width, height, false);
    labels.width = Math.round(width * dpr);
    labels.height = Math.round(height * dpr);
    frameOrtho(camera, extent, width, height, pan, phone.matches ? mobile : undefined);
    schedule();
  }
  function update(next: ViewProps) {
    if (state.camera.seq !== next.camera.seq) view(next.camera.mode);
    state = next;
    for (const mesh of surfaces) decorate(mesh, grain, state);
    for (const { mesh, outline } of outlines) {
      const picked = state.selected.includes(mesh.parent!.name) && mesh.name === 'panel';
      outline.visible = picked || state.xray;
      if (!(outline.material instanceof LineBasicMaterial)) continue;
      outline.material.color.set(picked ? 0xcf512b : state.dark ? 0x9eb7c9 : 0x44647a);
      outline.material.transparent = true;
      outline.material.opacity = picked ? 1 : 0.65;
    }
    for (const d of drawers) {
      const to = state.opened.includes(d.part.name) ? 1 : 0;
      if (to === d.to) continue;
      d.from = d.part.position.z / travel;
      d.to = to;
      d.start = performance.now();
    }
    grid.visible = state.grid;
    shadow.visible = !state.xray;
    labels.hidden = !state.dimensions;
    schedule();
  }

  let press: PointerEvent | null = null;
  function down(event: PointerEvent) {
    press = event.isPrimary && event.button === 0 ? event : null;
    canvas.style.cursor = 'grabbing';
  }
  function move(event: PointerEvent) {
    if (press && Math.hypot(event.clientX - press.clientX, event.clientY - press.clientY) > 5) press = null;
  }
  function cancel() {
    press = null;
    canvas.style.cursor = 'grab';
  }
  function pick(event: PointerEvent) {
    move(event);
    const tap = press?.pointerId === event.pointerId;
    cancel();
    if (!tap) return;
    const rect = canvas.getBoundingClientRect();
    const pointer = new Vector2(2 * (event.clientX - rect.left) / rect.width - 1,
      1 - 2 * (event.clientY - rect.top) / rect.height);
    const ray = new Raycaster();
    ray.setFromCamera(pointer, display);
    const hit = ray.intersectObjects(surfaces, false)[0];
    const id = hit ? selectablePart(hit.object) : null;
    if (hit && !id) return;
    state.onSelect(id, event.shiftKey || event.ctrlKey || event.metaKey);
  }

  function changeView() {
    keepPivot(camera, center, controls.target, pan);
    schedule();
  }
  controls.addEventListener('change', changeView);
  phone.addEventListener('change', resize);
  canvas.addEventListener('webglcontextrestored', schedule);
  canvas.addEventListener('pointerdown', down);
  canvas.addEventListener('pointermove', move);
  canvas.addEventListener('pointercancel', cancel);
  canvas.addEventListener('pointerup', pick);
  const observer = new ResizeObserver(resize);
  observer.observe(canvas);
  resize();

  return {
    update,
    dispose() {
      observer.disconnect();
      cancelAnimationFrame(frame);
      controls.removeEventListener('change', changeView);
      phone.removeEventListener('change', resize);
      controls.dispose();
      canvas.removeEventListener('webglcontextrestored', schedule);
      canvas.removeEventListener('pointerdown', down);
      canvas.removeEventListener('pointermove', move);
      canvas.removeEventListener('pointercancel', cancel);
      canvas.removeEventListener('pointerup', pick);
      for (const { outline } of outlines) outline.dispose();
      for (const geometry of new Set(surfaces.map(m => m.geometry))) geometry.dispose();
      for (const mesh of surfaces) {
        if (!Array.isArray(mesh.material)) mesh.material.dispose();
      }
      grain.dispose();
      grid.dispose();
      shadow.geometry.dispose();
      shadow.material.map?.dispose();
      shadow.material.dispose();
      renderer.dispose();
    },
  };
}

export const FurnitureView = memo(function FurnitureView(props: ViewProps) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const labels = useRef<HTMLCanvasElement>(null);
  const viewer = useRef<ReturnType<typeof mountScene>>(null);
  const [unavailable, setUnavailable] = useState(false);
  useLayoutEffect(() => {
    const instance = mountScene(canvas.current!, labels.current!, props);
    if (!instance) {
      setUnavailable(true);
      return;
    }
    viewer.current = instance;
    return () => {
      viewer.current = null;
      instance.dispose();
    };
  }, []);
  useLayoutEffect(() => viewer.current?.update(props), [props]);

  if (unavailable) {
    return <div role="status" style={{ display: 'grid', height: '100%', placeItems: 'center', textAlign: 'center' }}>
      Для просмотра модели нужен браузер с поддержкой WebGL 2.
    </div>;
  }

  return <div style={{ position: 'relative', width: '100%', height: '100%', overflow: 'hidden' }}>
    <canvas ref={canvas} aria-label="Комод Линия. Перетаскивайте для вращения, нажмите на деталь для выбора"
      style={{ display: 'block', width: '100%', height: '100%', cursor: 'grab' }} />
    <canvas ref={labels} aria-hidden="true"
      style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', pointerEvents: 'none' }} />
  </div>;
});
