import { Box3, Group, Mesh, Vector3 } from 'three';
import type { Object3D } from 'three';
import type { GLTF } from 'three/addons/loaders/GLTFLoader.js';
import { applyArAppearance, type ArAppearanceMesh } from './ar-appearance';
import { readArGlb } from './ar-glb';
import { arAwait, collectArResources, releaseArResources } from './ar-resources';
import type { ArContext, ArModel, ArScope } from './ar-types';
import { groupHierarchy, sceneParts } from './geometry';
import { isPrimaryGlbPrimitive, loadLocalGlb } from './three-assets';
import type { Part, Scene } from './types';

const maxParts = 5000;
const maxGroups = 6000;
const maxDepth = 64;
const maxMetres = 1000;

function isRoom(part: Part): boolean {
  return part.moduleId === 'room-context' || part.role === 'room-wall' || part.role === 'room-floor';
}

function unique<T extends { id: string }>(items: readonly T[]): Map<string, T> {
  const found = new Map<string, T>(), repeated = new Set<string>();
  for (const item of items) {
    if (found.has(item.id)) {
      found.delete(item.id);
      repeated.add(item.id);
    } else if (!repeated.has(item.id)) found.set(item.id, item);
  }
  return found;
}

export function createArScopes(scene: Scene): ArScope[] {
  const source = sceneParts(scene), sourceGroups = scene.groups ?? [];
  if (source.length > maxParts || sourceGroups.length > maxGroups || scene.modules.length > maxParts) return [];
  const parts = [...unique(source).values()].filter(part => part.id && !isRoom(part) &&
    !('primitive' in part && part.primitive === 'lines'));
  if (!parts.length) return [];
  const product = { id: 'product', label: 'Всё изделие', partIds: parts.map(part => part.id) };
  const modules = unique(scene.modules), groups = unique(sourceGroups);
  for (const group of groups.values()) if (!modules.has(group.moduleId) || group.moduleId === 'room-context') groups.delete(group.id);
  const parents = new Map([...groups.values()].map(group => [group.id,
    group.parentId && groups.get(group.parentId)?.moduleId === group.moduleId ? group.parentId : undefined]));
  const ancestors = new Map<string, string[]>();
  const moduleParts = new Map<string, string[]>(), groupParts = new Map<string, string[]>();
  function add(map: Map<string, string[]>, scopeId: string, partId: string) {
    const members = map.get(scopeId);
    if (members) members.push(partId);
    else map.set(scopeId, [partId]);
  }
  for (const part of parts) {
    if (modules.has(part.moduleId)) add(moduleParts, part.moduleId, part.id);
    const group = part.groupId ? groups.get(part.groupId) : undefined;
    if (!group || group.moduleId !== part.moduleId) continue;
    let chain = ancestors.get(group.id);
    if (!chain) {
      chain = groupHierarchy(parents, group.id);
      if (chain.length > maxDepth || parents.get(chain[chain.length - 1])) chain = [group.id];
      ancestors.set(group.id, chain);
    }
    for (const id of chain) add(groupParts, id, part.id);
  }
  const scopes: ArScope[] = [product], compositions = new Set([JSON.stringify(product.partIds)]);
  function append(id: string, label: string, partIds?: string[]) {
    if (!partIds?.length) return;
    const composition = JSON.stringify(partIds);
    if (compositions.has(composition)) return;
    compositions.add(composition);
    scopes.push({ id, label, partIds });
  }
  for (const module of modules.values()) append(`module:${module.id}`, module.name, moduleParts.get(module.id));
  for (const group of groups.values()) append(`group:${group.id}`, group.name, groupParts.get(group.id));
  return scopes;
}

const boundsError = () => new Error('В выбранном узле не удалось подтвердить размеры AR в метрах.');
const meshError = () => new Error('В сохранённой GLB не удалось подтвердить все детали выбранного узла.');

function rootsOf(asset: GLTF): Object3D[] {
  return [asset.scene, ...asset.scenes];
}

function anchorOf(object: Object3D): Object3D | undefined {
  for (let node: Object3D | null = object; node; node = node.parent) {
    if (typeof node.userData.partId === 'string') return node;
  }
}

function selectedMeshes(asset: GLTF, scope: ArScope, group: Group): ArAppearanceMesh[] {
  const ids = new Set(scope.partIds), seen = new Map<string, Object3D>(), records: ArAppearanceMesh[] = [];
  asset.scene.updateMatrixWorld(true);
  asset.scene.traverse(object => {
    const mesh = object as Mesh;
    if (!mesh.isMesh) return;
    const anchor = anchorOf(mesh);
    if (!anchor || !ids.has(anchor.userData.partId)) return;
    const id = anchor.userData.partId as string;
    const current = seen.get(id);
    if (current && current !== anchor) throw meshError();
    const position = mesh.geometry.getAttribute('position');
    const determinant = mesh.matrixWorld.determinant();
    if (!position || position.count < 3 || !mesh.matrixWorld.elements.every(Number.isFinite) ||
      !Number.isFinite(determinant) || determinant === 0 || mesh.morphTargetInfluences?.length ||
      'isSkinnedMesh' in mesh || 'isInstancedMesh' in mesh) throw meshError();
    const target = new Mesh(mesh.geometry, mesh.material);
    target.name = mesh.name;
    target.userData = { ...mesh.userData, partId: id };
    target.renderOrder = mesh.renderOrder;
    // Сохраняем полную мировую матрицу, включая вложенные неравномерные преобразования.
    target.matrixAutoUpdate = false;
    target.matrix.copy(mesh.matrixWorld);
    group.add(target);
    seen.set(id, anchor);
    records.push({ id, source: mesh, target, primary: isPrimaryGlbPrimitive(asset, mesh) });
  });
  if (seen.size !== ids.size) throw meshError();
  return records;
}

export async function prepareArModel(context: ArContext, scope: ArScope, signal: AbortSignal): Promise<ArModel> {
  signal.throwIfAborted();
  const authorized = createArScopes(context.scene).find(candidate => candidate.id === scope.id);
  if (!authorized || authorized.partIds.length !== scope.partIds.length ||
    authorized.partIds.some((id, index) => id !== scope.partIds[index])) throw new Error('Выберите узел из сохранённой модели.');
  const { url, bytes } = await readArGlb(context.glbUrl, signal, context.preloadedGlb);
  signal.throwIfAborted();
  const asset = await arAwait(loadLocalGlb(url, signal, bytes), signal, late => {
    releaseArResources(collectArResources(rootsOf(late)));
  });
  const owned = collectArResources(rootsOf(asset));
  try {
    signal.throwIfAborted();
    const group = new Group();
    const records = selectedMeshes(asset, authorized, group);
    const bounds = new Box3().setFromObject(group, true);
    const size = bounds.getSize(new Vector3()).toArray();
    if (bounds.isEmpty() || !size.every(value => Number.isFinite(value) && value <= maxMetres) ||
      !size.some(value => value > 0) || ![...bounds.min, ...bounds.max].every(value => Number.isFinite(value) && Math.abs(value) <= maxMetres))
      throw boundsError();
    const degraded = context.appearance?.size
      ? await applyArAppearance(context.scene, records, context.appearance, signal, owned) : false;
    signal.throwIfAborted();
    const center = bounds.getCenter(new Vector3());
    group.position.set(-center.x, -bounds.min.y, -center.z);
    group.updateMatrixWorld(true);
    releaseArResources(owned, collectArResources([group]));
    let disposed = false;
    function dispose() {
      if (disposed) return;
      disposed = true;
      signal.removeEventListener('abort', dispose);
      releaseArResources(owned);
      group.clear();
    }
    signal.addEventListener('abort', dispose, { once: true });
    if (signal.aborted) { dispose(); signal.throwIfAborted(); }
    return { group, sizeM: size, dispose, ...(degraded && {
      note: 'Для части деталей в AR использован исходный сохранённый материал. Архивный декор требует сверки.',
    }) };
  } catch (error) {
    releaseArResources(owned);
    throw error;
  }
}
