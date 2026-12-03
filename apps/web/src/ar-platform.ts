import {
  DirectionalLight, Group, HemisphereLight, Mesh, MeshBasicMaterial, PerspectiveCamera, RingGeometry, Scene, Vector3, WebGLRenderer,
} from 'three';
import type { ArModel, ArPlacementStatus } from './ar-types';

export { renderArUsdZ, supportsQuickLook } from './ar-quick-look';

function xrSystem() {
  return globalThis.isSecureContext && typeof navigator !== 'undefined' ? navigator.xr : undefined;
}

export async function supportsWebXr(): Promise<boolean> {
  try { return await xrSystem()?.isSessionSupported('immersive-ar') ?? false; }
  catch { return false; }
}

type PlacementOptions = {
  signal: AbortSignal;
  onStatus: (status: ArPlacementStatus) => void;
  overlay?: HTMLElement;
};

function placementView(model: ArModel, host: HTMLElement) {
  const renderer = new WebGLRenderer({ alpha: true, antialias: true });
  renderer.setClearColor(0, 0);
  renderer.xr.enabled = true;
  renderer.xr.setReferenceSpaceType('local-floor');
  const canvas = renderer.domElement;
  Object.assign(canvas.style, { display: 'block', width: '100%', height: '100%' });
  host.appendChild(canvas);

  const scene = new Scene();
  const camera = new PerspectiveCamera(65, 1, 0.02, 100);
  const sky = new HemisphereLight(0xffffff, 0xb4a799, 2);
  const key = new DirectionalLight(0xffffff, 2);
  key.position.set(1, 3, 2);

  const instance = new Group();
  instance.add(model.group.clone());
  instance.visible = false;
  const ring = new RingGeometry(0.054, 0.066, 36);
  ring.rotateX(-Math.PI / 2);
  const ringMaterial = new MeshBasicMaterial({ color: 0x167467, depthTest: false });
  const reticle = new Mesh(ring, ringMaterial);
  reticle.visible = false;
  reticle.renderOrder = 1;
  scene.add(instance, reticle, sky, key);

  return {
    renderer, scene, camera, instance, reticle,
    stopDrawing() {
      renderer.setAnimationLoop(null);
      canvas.remove();
    },
    dispose() {
      ring.dispose();
      ringMaterial.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
    },
  };
}

async function endSession(session: XRSession) {
  try { await session.end(); } catch { /* Система могла завершить сессию первой. */ }
}

function cancelHit(source?: XRHitTestSource) {
  try { source?.cancel(); } catch { /* После системного выхода поиск уже отменён. */ }
}

function suppressOverlaySelection(event: Event) {
  if (event.target instanceof Element && event.target.closest('button, a, input, select, textarea, [role="button"]')) {
    event.preventDefault();
  }
}

export async function startArPlacement(model: ArModel, host: HTMLElement, { signal, onStatus, overlay }: PlacementOptions) {
  signal.throwIfAborted();
  const system = xrSystem();
  if (!system) throw new Error('В этом браузере нет WebXR для дополненной реальности.');

  const session = await system.requestSession('immersive-ar', {
    requiredFeatures: ['hit-test', 'local-floor'],
    ...(overlay ? { optionalFeatures: ['dom-overlay'], domOverlay: { root: overlay } } : {}),
  });
  if (signal.aborted) {
    void endSession(session);
    signal.throwIfAborted();
  }

  let closed = false;
  let hitSource: XRHitTestSource | undefined;
  let view: ReturnType<typeof placementView> | undefined;
  let status: ArPlacementStatus | undefined;

  function report(next: ArPlacementStatus) {
    if (status === next) return;
    status = next;
    onStatus(next);
  }

  function selectSurface() {
    if (closed || !view?.reticle.visible) return;
    view.instance.position.copy(view.reticle.position);
    view.instance.quaternion.copy(view.reticle.quaternion);
    view.instance.visible = true;
    report('placed');
  }

  function resetSurface() {
    if (view) view.reticle.visible = false;
    if (view && !view.instance.visible && status) report('searching');
  }

  function finish(end: boolean) {
    if (closed) return;
    closed = true;
    signal.removeEventListener('abort', stop);
    session.removeEventListener('end', ended);
    session.removeEventListener('select', selectSurface);
    session.removeEventListener('visibilitychange', resetSurface);
    overlay?.removeEventListener('beforexrselect', suppressOverlaySelection);
    cancelHit(hitSource);
    view?.stopDrawing();
    // У Three есть собственный слушатель end, восстанавливающий framebuffer.
    if (end) void endSession(session).then(() => view?.dispose());
    else queueMicrotask(() => view?.dispose());
    report('ended');
  }

  function stop() { finish(true); }
  function ended() { finish(false); }
  function ensureActive() {
    signal.throwIfAborted();
    if (closed) throw new DOMException('Сессия AR уже завершилась.', 'AbortError');
  }

  signal.addEventListener('abort', stop, { once: true });
  session.addEventListener('end', ended, { once: true });
  session.addEventListener('select', selectSurface);
  session.addEventListener('visibilitychange', resetSurface);
  overlay?.addEventListener('beforexrselect', suppressOverlaySelection);

  try {
    const viewer = await session.requestReferenceSpace('viewer');
    ensureActive();
    const source = await session.requestHitTestSource?.({ space: viewer, entityTypes: ['plane'] });
    if (closed) cancelHit(source);
    ensureActive();
    if (!source) throw new Error('Устройство не предоставило поиск поверхности для AR.');
    hitSource = source;

    const output = placementView(model, host);
    view = output;
    await output.renderer.xr.setSession(session);
    ensureActive();
    const floor = output.renderer.xr.getReferenceSpace();
    if (!floor) throw new Error('Устройство не определило уровень пола для AR.');

    const normal = new Vector3();
    report('searching');
    ensureActive();
    output.renderer.setAnimationLoop((_time, frame) => {
      if (closed || !frame) return;
      const { reticle } = output;
      reticle.visible = false;
      for (const hit of frame.getHitTestResults(source)) {
        const pose = hit.getPose(floor);
        if (!pose) continue;
        const { position, orientation } = pose.transform;
        reticle.quaternion.set(orientation.x, orientation.y, orientation.z, orientation.w).normalize();
        normal.set(0, 1, 0).applyQuaternion(reticle.quaternion);
        if (normal.y < 0.95) continue;
        reticle.position.set(position.x, position.y, position.z);
        reticle.visible = true;
        break;
      }
      if (!output.instance.visible) report(reticle.visible ? 'surface-ready' : 'searching');
      if (!closed) output.renderer.render(output.scene, output.camera);
    });
    return { stop };
  } catch (error) {
    stop();
    throw error;
  }
}
