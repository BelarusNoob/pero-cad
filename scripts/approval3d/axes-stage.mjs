import * as T from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

const vector = values => new T.Vector3(...values);

function pose(panel) {
  const size = vector(panel.max).sub(vector(panel.min));
  const rotation = new T.Quaternion(...panel.rotation).normalize();
  const centre = vector(panel.min).addScaledVector(size, 0.5).applyQuaternion(rotation).add(vector(panel.origin));
  return new T.Matrix4().compose(centre, rotation, size);
}

function world(panel, point) {
  return vector(point).applyQuaternion(new T.Quaternion(...panel.rotation).normalize()).add(vector(panel.origin));
}

function surface(opacity, color) {
  return new T.MeshLambertMaterial({ color, transparent: true, opacity, depthWrite: false });
}

function lines(data, color, opacity) {
  const geometry = new T.BufferGeometry();
  geometry.setAttribute('position', new T.BufferAttribute(data, 3));
  return new T.LineSegments(geometry, new T.LineBasicMaterial({ color, opacity, transparent: true, depthWrite: false }));
}

// Боковины, полки и оси в мировых миллиметрах, Y вверх. Общие линии и плиты
// идут в GPU пакетами. Выбор меняет только одну плиту и проекцию отрезка.
export function axesStage(root, { panels, axes }, fail) {
  const canvas = root.querySelector('canvas');
  const overlay = root.querySelector('svg');
  const context = canvas.getContext('webgl2', { alpha: true, antialias: true });
  if (!context) return fail();
  canvas.addEventListener('webglcontextlost', fail, { once: true });
  const renderer = new T.WebGLRenderer({ canvas, context, alpha: true, antialias: true });
  renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
  const scene = new T.Scene();
  const light = new T.DirectionalLight(0xfffdf4, 1.8);
  light.position.set(1, 2, 1);
  scene.add(new T.AmbientLight(0xffffff, 1.9), light);

  const all = new T.Group();
  scene.add(all);
  const cube = new T.BoxGeometry();
  const edges = new T.EdgesGeometry(cube);
  const edge = edges.attributes.position;
  const vertices = new Float32Array(panels.length * edge.count * 3);
  const boxes = new T.InstancedMesh(cube, surface(0.17, 0x9caea8), panels.length);
  const bounds = new T.Box3(), point = new T.Vector3();
  panels.forEach((panel, i) => {
    const matrix = pose(panel);
    boxes.setMatrixAt(i, matrix);
    for (let j = 0; j < edge.count; j++) {
      point.fromBufferAttribute(edge, j).applyMatrix4(matrix).toArray(vertices, (i * edge.count + j) * 3);
      bounds.expandByPoint(point);
    }
  });
  const segments = new Float32Array(axes.length * 6);
  axes.forEach(({ start, end }, i) => {
    segments.set(start, 6 * i);
    segments.set(end, 6 * i + 3);
    bounds.expandByPoint(vector(start));
    bounds.expandByPoint(vector(end));
  });
  if (panels.length) all.add(boxes, lines(vertices, 0x576f69, 0.48));
  if (axes.length) all.add(lines(segments, 0x293d39, 0.87));

  const selected = new T.Mesh(cube, surface(0.56, 0x54a792));
  selected.renderOrder = 1;
  const border = new T.LineSegments(edges, new T.LineBasicMaterial({ color: 0x075542, transparent: true }));
  border.renderOrder = 2;
  selected.matrixAutoUpdate = false;
  selected.add(border);
  scene.add(selected);

  const span = Math.max(1, bounds.getSize(point).length());
  const camera = new T.OrthographicCamera(-1, 1, 1, -1, 0.01, span * 10);
  const controls = new OrbitControls(camera, canvas);
  controls.rotateSpeed = 0.76;
  controls.minPolarAngle = 0.01;
  controls.maxPolarAngle = Math.PI - 0.01;
  controls.enablePan = false;
  let width, height, frame, current = {}, close = false;

  function project(p) {
    const { x, y } = p.project(camera);
    return [(x + 1) * width / 2, (1 - y) * height / 2];
  }

  function draw() {
    frame = 0;
    renderer.render(scene, camera);
    const { axis, panel, hit } = current;
    // Размеры меток экранные. Положение концов, входа и выхода задаёт геометрия.
    if (axis) {
      const [x, y] = project(vector(axis.start));
      const [u, v] = project(vector(axis.end));
      overlay.querySelector('#track').setAttribute('d', `M${x} ${y}L${u} ${v}`);
      overlay.querySelector('#start').setAttribute('transform', `translate(${x} ${y})`);
    }
    if (hit) {
      const [x, y] = project(world(panel, hit.entry));
      const [u, v] = project(world(panel, hit.exit));
      overlay.querySelector('#inside').setAttribute('d', `M${x} ${y}L${u} ${v}`);
      overlay.querySelector('#entry').setAttribute('transform', `translate(${x} ${y})`);
      overlay.querySelector('#exit').setAttribute('transform', `translate(${u} ${v})`);
    }
    const scale = 75 / camera.zoom;
    const power = 10 ** Math.floor(Math.log10(scale));
    const mm = [5, 2, 1].find(n => n * power <= scale) * power;
    const bar = overlay.querySelector('#scale');
    bar.setAttribute('transform', `translate(16 ${height - 15})`);
    bar.querySelector('path').setAttribute('d', `M0 -5V0H${mm * camera.zoom}V-5`);
    bar.querySelector('text').textContent = Math.round(mm * 1e6) / 1e6 + ' мм';
  }

  function redraw() {
    if (!frame) frame = requestAnimationFrame(draw);
  }
  controls.addEventListener('change', redraw);

  function fit() {
    const { axis, panel } = current;
    const area = new T.Box3();
    const inverse = camera.quaternion.clone().invert();
    function include(p) { area.expandByPoint(p.applyQuaternion(inverse)); }
    if (close && axis) {
      include(vector(axis.start));
      include(vector(axis.end));
      area.expandByScalar(Math.max(1, axis.diameter));
    } else {
      if (all.visible || !panel) {
        area.copy(bounds).applyMatrix4(new T.Matrix4().makeRotationFromQuaternion(inverse));
      } else {
        for (let i = 0; i < edge.count; i++) include(point.fromBufferAttribute(edge, i).applyMatrix4(selected.matrix));
        if (axis) {
          include(vector(axis.start));
          include(vector(axis.end));
        }
      }
    }
    const extent = area.getSize(point);
    camera.zoom = 0.83 * Math.min(width / Math.max(1, extent.x), height / Math.max(1, extent.y));
    controls.minZoom = Math.min(camera.zoom, 0.2 * Math.min(width, height) / span);
    controls.maxZoom = Math.max(500, camera.zoom * 5);
    camera.updateProjectionMatrix();
    area.getCenter(controls.target).applyQuaternion(camera.quaternion);
    camera.position.set(0, 0, span * 4).applyQuaternion(camera.quaternion).add(controls.target);
    controls.update();
    redraw();
  }

  function resize() {
    width = Math.max(1, canvas.clientWidth);
    height = Math.max(1, canvas.clientHeight);
    renderer.setSize(width, height, false);
    Object.assign(camera, { left: -width / 2, right: width / 2, top: height / 2, bottom: -height / 2 });
    fit();
  }

  function home() {
    close = false;
    all.visible = true;
    camera.position.set(0.62, 0.46, 1);
    camera.lookAt(0, 0, 0);
    fit();
  }

  function zoom(factor) {
    camera.zoom = T.MathUtils.clamp(camera.zoom * factor, controls.minZoom, controls.maxZoom);
    camera.updateProjectionMatrix();
    redraw();
  }

  function focus() {
    // При взгляде вдоль оси отводим камеру вбок, сохраняя Y вверх.
    const { axis } = current;
    const direction = vector(axis.end).sub(vector(axis.start)).normalize().applyQuaternion(camera.quaternion.clone().invert());
    if (Math.abs(direction.z) > 0.86) {
      const offset = direction.x * direction.z > 0 ? -1 : 1;
      const eye = new T.Vector3(offset, 0, 1).applyQuaternion(camera.quaternion);
      camera.position.copy(eye);
      camera.lookAt(0, 0, 0);
    }
    close = true;
    fit();
  }

  canvas.onkeydown = event => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    const angle = new T.Spherical().setFromVector3(camera.position.sub(controls.target));
    angle.theta += (Number(event.key === 'ArrowLeft') - Number(event.key === 'ArrowRight')) * 0.16;
    angle.phi += (Number(event.key === 'ArrowDown') - Number(event.key === 'ArrowUp')) * 0.16;
    camera.position.setFromSpherical(angle).add(controls.target);
    controls.update();
  };
  resize();
  home();
  new ResizeObserver(resize).observe(canvas);
  return {
    home, zoom, focus,
    isolate(value) { all.visible = !value; close = false; fit(); },
    show(selection) {
      current = selection;
      selected.visible = !!current.panel;
      if (selected.visible) selected.matrix.copy(pose(current.panel));
      if (!current.panel) all.visible = true;
      if (!current.axis) close = false;
      overlay.querySelector('#axis').setAttribute('visibility', current.axis ? 'visible' : 'hidden');
      overlay.querySelector('#hit').setAttribute('visibility', current.hit ? 'visible' : 'hidden');
      overlay.querySelector('#exit').setAttribute('visibility',
        current.hit && current.hit.kind !== 'touch' ? 'visible' : 'hidden');
      fit();
    },
  };
}
