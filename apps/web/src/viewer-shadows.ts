import * as T from 'three';
import { hasProjectiveTexture } from './three-projective-texture';

function sameMaterials(first: T.Material | T.Material[], second: T.Material | T.Material[]) {
  return first === second || Array.isArray(first) && Array.isArray(second) &&
    first.length === second.length && first.every((material, index) => material === second[index]);
}

export function createViewerShadows(renderer: T.WebGLRenderer, world: T.Scene, light: T.DirectionalLight,
  center: T.Vector3, floor: number, radius: number, coarsePointer: boolean) {
  const originalPosition = light.position.clone();
  const originalTarget = light.target.position.clone();
  const direction = originalPosition.clone().sub(originalTarget).normalize();
  const sources = new WeakMap<T.Mesh, { casts: boolean; receives: boolean }>();
  let enabled = false;
  let receiver: T.Mesh<T.PlaneGeometry, T.ShadowMaterial> | undefined;

  function invalidate() {
    if (enabled) renderer.shadowMap.needsUpdate = true;
  }

  return {
    get enabled() { return enabled; },
    get pending() { return enabled && renderer.shadowMap.needsUpdate; },
    setEnabled(next: boolean) {
      if (enabled === next) return;
      enabled = next;
      const map = renderer.shadowMap;
      map.enabled = enabled;
      map.autoUpdate = false;
      map.needsUpdate = enabled;
      light.castShadow = enabled;
      if (enabled) {
        map.type = T.PCFShadowMap;
        light.position.copy(center).addScaledVector(direction, radius * 2.5);
        light.target.position.copy(center);
        world.add(light.target);
        const size = coarsePointer ? 512 : 1024;
        light.shadow.mapSize.set(size, size);
        const reach = radius * 1.08;
        Object.assign(light.shadow.camera, { left: -reach, right: reach, top: reach, bottom: -reach,
          near: Math.max(.001, radius * .03), far: radius * 8 });
        light.shadow.camera.updateProjectionMatrix();
        light.shadow.normalBias = radius * .001;
        light.shadow.bias = -.00012;
        if (!receiver) {
          receiver = new T.Mesh(new T.PlaneGeometry(radius * 6, radius * 6),
            new T.ShadowMaterial({ opacity: .24, depthWrite: false }));
          receiver.receiveShadow = true;
          receiver.rotation.x = -Math.PI / 2;
          receiver.position.set(center.x, floor - .006, center.z);
          receiver.updateMatrix();
          receiver.matrixAutoUpdate = false;
          world.add(receiver);
        }
        receiver.visible = true;
      } else {
        light.position.copy(originalPosition);
        light.target.position.copy(originalTarget);
        light.target.removeFromParent();
        light.target.updateMatrixWorld(true);
        if (receiver) receiver.visible = false;
      }
      light.updateMatrix();
    },
    updateMesh(mesh: T.Mesh, previousVisible: boolean, previousMaterial: T.Material | T.Material[]) {
      if (!enabled) {
        const original = sources.get(mesh);
        if (original) {
          mesh.castShadow = original.casts;
          mesh.receiveShadow = original.receives;
          sources.delete(mesh);
        }
        return;
      }
      if (!sources.has(mesh)) sources.set(mesh, { casts: mesh.castShadow, receives: mesh.receiveShadow });
      const materials = (Array.isArray(mesh.material) ? mesh.material : [mesh.material]).filter(material => material.visible);
      const casts = materials.length > 0 && materials.every(material => !material.transparent && !material.alphaHash &&
        !((material.alphaTest > 0 || material.alphaToCoverage) && hasProjectiveTexture(material)));
      if (casts !== mesh.castShadow || mesh.visible !== previousVisible ||
          casts && mesh.visible && !sameMaterials(previousMaterial, mesh.material)) invalidate();
      for (const material of materials) if (material.clippingPlanes?.length) material.clipShadows = true;
      mesh.castShadow = casts;
      mesh.receiveShadow = materials.length > 0;
    },
    invalidate,
    close() {
      receiver?.removeFromParent();
      receiver?.geometry.dispose();
      receiver?.material.dispose();
      light.target.removeFromParent();
      light.shadow.dispose();
    },
  };
}
