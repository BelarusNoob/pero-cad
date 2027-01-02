import {Box3, MathUtils, Matrix4, OrthographicCamera, Vector2, Vector3, type LineSegments, type Mesh} from 'three';

export const minZoom = .1, maxZoom = 16;

export const createViewCamera = (far: number) => new OrthographicCamera(-1, 1, 1, -1, 0, far);

const quarter = Math.PI / 2;
const aligned = MathUtils.degToRad(1.5);
const free = MathUtils.degToRad(6);

// Орбита хранит каждый шаг мыши или пальца. Выравниваем только изображение
// текущего кадра, без обратной связи с управлением и без движения по таймеру.
export function syncViewCamera(view: OrthographicCamera, orbit: OrthographicCamera, center: Vector3) {
  view.copy(orbit, false);
  const x = orbit.position.x - center.x, z = orbit.position.z - center.z;
  const yaw = Math.atan2(x, z);
  const axis = Math.round(yaw / quarter) * quarter;
  const delta = yaw - axis;
  if ((x || z) && Math.abs(delta) < free) {
    const angle = axis + delta * MathUtils.smoothstep(Math.abs(delta), aligned, free);
    const radius = Math.hypot(x, z);
    view.position.x = center.x + radius * Math.sin(angle);
    view.position.z = center.z + radius * Math.cos(angle);
    view.lookAt(center);
  }
  view.updateMatrixWorld();
}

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

// Для закрытого изделия нужны крайние вершины в плоскости камеры. У общего
// параллелепипеда угловой кухни крайние углы могут находиться в пустоте.
export function projectBounds(camera: OrthographicCamera, meshes: (Mesh|LineSegments)[]) {
  const bounds = new Box3(), matrix = new Matrix4(), point = new Vector3();
  for (const mesh of meshes) {
    matrix.multiplyMatrices(camera.matrixWorldInverse, mesh.matrixWorld);
    const position = mesh.geometry.getAttribute('position');
    for (let i=0; i<position.count; i++)
      bounds.expandByPoint(point.fromBufferAttribute(position,i).applyMatrix4(matrix));
  }
  return bounds;
}

export function phoneFrame(closed: Box3, travel: Box3) {
  const center=closed.getCenter(new Vector3());
  return {
    center, halfWidth:Math.max(center.x-travel.min.x,travel.max.x-center.x,.5),
    above:Math.max(.5,travel.max.y-center.y), below:Math.max(.5,center.y-travel.min.y),
  };
}

export function frameOrtho(camera: OrthographicCamera, extent: Vector2, width: number, height: number,
  pan: Vector2, phone?: ReturnType<typeof phoneFrame>) {
  // Высота холста уже исключает шапку и основное действие. Оставляем место
  // для габаритов и панели инструментов. Ручной сдвиг задаётся отдельно.
  const scale = phone ? Math.max(
    phone.halfWidth/(width*.45),
    phone.above/(height/2-Math.min(76,height*.21)),
    phone.below/(height/2-Math.min(76,height*.24)),
  ) : Math.max(extent.x / (width * .9), extent.y / (height * (height < 460 ? .6 : .78)));
  const x = phone?.center.x ?? 0, y = phone?.center.y ?? 0;
  camera.right = x + width * scale / 2;
  camera.left = x - width * scale / 2;
  camera.top = y + height * scale / 2;
  camera.bottom = y - height * scale / 2;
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
