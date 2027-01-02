import {MathUtils, Vector2, type Vector3, type OrthographicCamera} from 'three';

export const minZoom = .1, maxZoom = 16;

export function zoomStep(zoom: number, mode: 'zoom-in' | 'zoom-out') {
  return MathUtils.clamp(zoom * (mode === 'zoom-in' ? 1.18 : 1 / 1.18), minZoom, maxZoom);
}

// Один раз при загрузке учитываем и неподвижный корпус, и крайние точки полного хода.
export function fitExtent(camera: OrthographicCamera, targets: Vector3[]) {
  camera.updateMatrixWorld();
  const extent = new Vector2(1, 1);
  for (const point of targets) {
    const p = point.clone().applyMatrix4(camera.matrixWorldInverse);
    extent.x = Math.max(extent.x, 2 * Math.abs(p.x));
    extent.y = Math.max(extent.y, 2 * Math.abs(p.y));
  }
  return extent;
}

export function frameOrtho(camera: OrthographicCamera, extent: Vector2, width: number, height: number, pan: Vector2) {
  const scale = Math.max(extent.x / (width * .9), extent.y / (height * (height < 460 ? .6 : .78)));
  camera.right = width * scale / 2;
  camera.left = -camera.right;
  camera.top = height * scale / 2;
  camera.bottom = -camera.top;
  camera.setViewOffset(width, height, pan.x, pan.y, width, height);
}

// OrbitControls смещает камеру вместе с целью. Переносим этот сдвиг на плоскость
// экрана, чтобы следующая дуга вращения шла вокруг неподвижного центра изделия.
export function keepPivot(camera: OrthographicCamera, center: Vector3, target: Vector3, pan: Vector2) {
  const frame = camera.view;
  if (!frame || target.equals(center)) return;
  const delta = target.clone().sub(center);
  camera.position.sub(delta);
  target.copy(center);
  delta.applyQuaternion(camera.quaternion.clone().invert());
  const {fullWidth:w, fullHeight:h} = frame;
  pan.x += delta.x * camera.zoom * w / (camera.right - camera.left);
  pan.y -= delta.y * camera.zoom * h / (camera.top - camera.bottom);
  camera.setViewOffset(w, h, pan.x, pan.y, w, h);
  camera.updateMatrixWorld();
}

// Три экранных пикселя в локальных метрах GLB.
export const lineThreshold = (camera: OrthographicCamera, height: number) =>
  3 * (camera.top - camera.bottom) / (camera.zoom * height * 1000);
