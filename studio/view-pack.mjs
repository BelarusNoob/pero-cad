import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

// Только для локальной сборки из отдельных проверенных редакций. В HTML нет
// программы построения, оригиналов референсов, чата или адреса хранилища.
export async function packArtifact(directory) {
  const read = (name) => readFile(join(directory, name));
  const [b3d, glb, document, record] = await Promise.all(
    ['model.b3d', 'model.glb', 'scene.json', 'report.json'].map(read),
  );
  const { hashes, issues, appearance = {} } = JSON.parse(record.toString('utf8'));
  const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
  if (hashes.b3d !== digest(b3d) || hashes.glb !== digest(glb) || hashes.scene !== digest(document)) {
    throw new Error('В редакции оказались файлы из разных сборок.');
  }
  if (b3d.toString('ascii', 0, 4) !== 'BZ85' || glb.toString('ascii', 0, 4) !== 'glTF') {
    throw new Error('Ожидались модель БАЗИСа и трёхмерная сцена GLB.');
  }
  const scene = JSON.parse(document.toString('utf8'));
  const surfaces = new Map(scene.materials.map((m) => [m.id, m]));
  const parts = [...scene.panels, ...(scene.solids ?? [])].map((p) => {
    const material = surfaces.get(p.materialId);
    if (!material) throw new Error('У детали отсутствует материал');
    const surface = appearance[material.sourceMaterialId];
    return {
      id: p.id,
      name: p.name,
      material: material.name,
      materialId: p.materialId,
      color: material.color,
      surface: surface === 'wood' || surface === 'metal' ? surface : undefined,
      min: p.min,
      max: p.max,
    };
  });
  // Сохраняем группы целиком. В одном движении могут участвовать и дверца, и ручка.
  const motions = (scene.motions ?? []).map(({ id, label, kind, base = 0, tracks }) => ({
    id, label, kind, base,
    tracks: tracks.map(({ type, partIds, offset, axis, pivot, angleDegrees }) => {
      if (type === 'slide') return { type, partIds, offset };
      if (type === 'hinge') return { type, partIds, axis, pivot, angleDegrees };
      throw new Error('Неизвестный вид движения.');
    }),
  }));
  return {
    title: scene.name,
    bounds: scene.bounds,
    parts,
    motions,
    issues,
    glb: glb.toString('base64'),
    b3d: b3d.toString('base64'),
    sha256: hashes.b3d,
  };
}

export async function embeddedArtifacts(directories) {
  if (!directories.length) return '';
  const materials = await Promise.all(directories.map(packArtifact));
  const safe = JSON.stringify(materials).replaceAll('<', '\\u003c');
  return '<script type="application/json" id="pero-artifacts">' + safe + '</script>';
}
