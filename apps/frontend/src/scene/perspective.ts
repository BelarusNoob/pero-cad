import {Box3, MathUtils, Matrix4, PerspectiveCamera, Vector2, Vector3, type LineSegments, type Mesh} from 'three';

type Primitive = Mesh | LineSegments;

export const createViewCamera = (diagonal: number) =>
  new PerspectiveCamera(45, 1, diagonal / 1000, diagonal * 100);

const focalLength = (camera: PerspectiveCamera, height: number) =>
  height / (2 * Math.tan(MathUtils.degToRad(camera.fov) / 2));

// Три экранных пикселя на глубине центра в локальных метрах GLB.
export const lineThreshold = (camera: PerspectiveCamera, height: number, distance: number) =>
  3 * distance / (focalLength(camera, height) * 1000);

// В системе осей исходного ракурса проекция точки пропорциональна x/(d-z), y/(d-z).
// Крайние вершины запоминаем по узким слоям глубины, чтобы изменение окна не
// требовало повторного обхода всех треугольников модели. Вращение не меняет кадрирование.
export class PerspectiveFrame {
  private readonly closed = new Map<number,Box3>();
  private readonly moving = new Map<number,Box3>();
  private readonly basis: Matrix4;
  private readonly offset = new Vector2();
  private distance = 0;
  private initialZoom = 1;
  readonly pan = new Vector2();
  minDistance = 0;

  constructor(private readonly camera: PerspectiveCamera, private readonly center: Vector3, meshes: Primitive[]) {
    camera.updateMatrixWorld();
    this.basis = camera.matrixWorldInverse.clone().setPosition(center.clone().negate().applyQuaternion(camera.quaternion.clone().invert()));
    const transform = new Matrix4(), point = new Vector3();
    for (const mesh of meshes) {
      transform.multiplyMatrices(this.basis, mesh.matrixWorld);
      const positions = mesh.geometry.getAttribute('position');
      for (let i=0; i<positions.count; i++) {
        point.fromBufferAttribute(positions,i).applyMatrix4(transform);
        this.include(this.closed, point);
      }
    }
  }

  private include(layers: Map<number,Box3>, point: Vector3) {
    const key = Math.floor(point.z / (this.camera.near / 2));
    let box = layers.get(key);
    if (!box) layers.set(key, box = new Box3());
    box.expandByPoint(point);
    this.minDistance = Math.max(this.minDistance, point.length() + 2 * this.camera.near);
  }

  // Достаточно углов каждого движущегося элемента, а не общего пустого параллелепипеда.
  includeTravel(meshes: Primitive[]) {
    const transform = new Matrix4(), p = new Vector3();
    for (const mesh of meshes) {
      const geometry = mesh.geometry;
      if (!geometry.boundingBox) geometry.computeBoundingBox();
      if (!geometry.boundingBox || geometry.boundingBox.isEmpty()) continue;
      const {min,max} = geometry.boundingBox;
      transform.multiplyMatrices(this.basis, mesh.matrixWorld);
      for (let i=0; i<8; i++) {
        p.set(i & 1 ? max.x : min.x, i & 2 ? max.y : min.y, i & 4 ? max.z : min.z);
        this.include(this.moving, p.applyMatrix4(transform));
      }
    }
  }

  get zoom() {
    return this.distance ? this.distance / this.camera.position.distanceTo(this.center) : this.initialZoom;
  }
  get maxDistance() { return this.camera.far / 2; }

  resize(width: number, height: number, phone: boolean) {
    const zoom = this.zoom;
    const focal = focalLength(this.camera,height);
    const halfWidth = width * .45;
    const top = phone ? height/2 - Math.min(76,height*.21) : height * (height < 460 ? .3 : .39);
    const bottom = phone ? height/2 - Math.min(76,height*.24) : top;
    let left: number, right: number, above: number, below: number;
    const extend = (layers: Map<number,Box3>, d: number) => {
      for (const {min,max} of layers.values()) {
        const scale = focal / (d - max.z);
        left = Math.min(left, min.x * scale);
        right = Math.max(right, max.x * scale);
        above = Math.max(above, max.y * scale);
        below = Math.min(below, min.y * scale);
      }
    };
    const fits = (d: number) => {
      left = below = Infinity;
      right = above = -Infinity;
      extend(this.closed,d);
      // Оптический центр привязан к закрытому изделию, сохраняется при открывании.
      const x = (left + right) / 2, y = (above + below) / 2;
      this.offset.set(x,-y);
      extend(this.moving,d);
      return Math.max(right-x,x-left)<=halfWidth && above-y<=top && y-below<=bottom;
    };
    let lo = this.minDistance, hi = this.maxDistance;
    for (let i=0; i<22; i++) {
      const mid = (lo+hi)/2;
      if (fits(mid)) hi=mid; else lo=mid;
    }
    fits(hi);
    this.distance = hi;
    this.setZoom(zoom);
    this.project(width,height);
  }

  private project(width:number,height:number) {
    this.camera.setViewOffset(width,height,this.offset.x+this.pan.x,this.offset.y+this.pan.y,width,height);
    this.camera.updateMatrixWorld();
  }

  setZoom(factor: number) {
    this.initialZoom = factor;
    if (!this.distance) return;
    const d = MathUtils.clamp(this.distance / factor, this.minDistance, this.maxDistance);
    this.camera.position.sub(this.center).setLength(d).add(this.center);
    this.camera.updateMatrixWorld();
  }

  zoomStep(mode: 'zoom-in' | 'zoom-out') {
    this.setZoom(this.zoom * (mode==='zoom-in' ? 1.18 : 1/1.18));
  }

  reset() {
    this.pan.set(0,0);
    this.setZoom(1);
    const view=this.camera.view;
    if (view) this.project(view.fullWidth,view.fullHeight);
  }

  // Переводим движение цели OrbitControls в сдвиг плоскости изображения.
  // Дальнейшее вращение идёт вокруг неподвижного центра изделия.
  keepPivot(target: Vector3) {
    const view=this.camera.view;
    if (!view || target.equals(this.center)) return;
    const delta=target.clone().sub(this.center);
    this.camera.position.sub(delta);
    target.copy(this.center);
    delta.applyQuaternion(this.camera.quaternion.clone().invert());
    const scale=focalLength(this.camera,view.fullHeight)/this.camera.position.distanceTo(this.center);
    this.pan.x += delta.x * scale;
    this.pan.y -= delta.y * scale;
    this.project(view.fullWidth,view.fullHeight);
  }
}
