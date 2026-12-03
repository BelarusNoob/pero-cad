import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import {
  calculateProductionSheet, createAssemblyDocumentRenderer, createPartDrawing, listPanelDrawings,
  renderPartDrawingSvg, type Scene,
} from '@bazis/web-model';
import {
  offlineAssemblyPath, offlineAssemblySvgByteLimit, offlineDrawingPath, offlineTexturePath, type OfflineAssignment,
} from '../../../../packages/web-model/src/assembly-offline-contract.js';
import { checkOfflineZipMinimum, streamOfflineZip, type OfflineZipEntry } from './cad-offline-zip.js';
import type { CadOwnerAppearance, CadOwnerAppearanceImage } from './cad-store.js';
import { WebError } from './types.js';

type OfflinePackageInput = {
  assignment: OfflineAssignment;
  scene: Scene;
  glb: Buffer;
  appearance: CadOwnerAppearance[];
  readTexture: (sha256: string) => Promise<CadOwnerAppearanceImage>;
  assertCurrent: () => Promise<void>;
  gzipAssemblySvg?: boolean;
};

const mib = 1024 * 1024;
const maxJsonBytes = 32 * mib;
const maxGlbBytes = 96 * mib;
const maxSvgBytes = 6 * mib;
const maxTextureBytes = 8 * mib;
const partViews = ['face-a', 'face-b', 'machining'] as const;
const compressSvg = promisify(gzip);

function jsonFile(path: string, value: unknown): OfflineZipEntry {
  const data = Buffer.from(JSON.stringify(value));
  if (data.length > maxJsonBytes) throw new WebError(413, 'Данные редакции слишком велики для офлайн-комплекта.');
  return { path, mime: 'application/json', data };
}

function svgFile(path: string, svg: string | undefined, maxBytes = maxSvgBytes): OfflineZipEntry | undefined {
  if (!svg || Buffer.byteLength(svg) > maxBytes) return;
  return { path, mime: 'image/svg+xml', data: Buffer.from(svg) };
}

export function buildOfflineAssemblyPackage({
  assignment, scene, glb, appearance, readTexture, assertCurrent, gzipAssemblySvg,
}: OfflinePackageInput) {
  if (!glb.length || glb.length > maxGlbBytes) throw new WebError(413, '3D-модель слишком велика для офлайн-комплекта.');
  const { revision } = assignment;
  const revisionId = revision.id;
  const parts = listPanelDrawings(scene);
  const { plan, render } = createAssemblyDocumentRenderer(scene, glb);
  const textures = new Set(appearance.map(item => item.imageSha256));
  const core: OfflineZipEntry[] = [
    jsonFile('scene.json', scene), { path: 'model.glb', mime: 'model/gltf-binary', data: glb },
    jsonFile('appearance.json', { overrides: appearance }),
    jsonFile('production-sheet.json', { revisionId, sheet: calculateProductionSheet(scene) }),
    jsonFile('drawings/index.json', { revisionId, parts }),
    jsonFile('assembly/index.json', { revisionId, plan }),
  ];
  checkOfflineZipMinimum(core, textures.size);

  async function* entries(): AsyncGenerator<OfflineZipEntry> {
    yield* core;
    for (const sha256 of textures) {
      const texture = await readTexture(sha256);
      if (!texture.bytes.length || texture.bytes.length > maxTextureBytes ||
          createHash('sha256').update(texture.bytes).digest('hex') !== sha256) {
        throw new WebError(503, 'Сохранённая текстура комплекта недоступна.');
      }
      yield { path: offlineTexturePath(sha256), mime: texture.mimeType, data: texture.bytes };
    }
    for (const [index, panel] of parts.entries()) {
      for (const view of partViews) {
        const drawing = createPartDrawing(scene, panel.partId, view);
        const file = svgFile(offlineDrawingPath(index, view), drawing && renderPartDrawingSvg(drawing, revision));
        if (file) yield file;
      }
      for (const edge of panel.edges) {
        const drawing = createPartDrawing(scene, panel.partId, 'edge', edge.index);
        const file = svgFile(offlineDrawingPath(index, 'edge', edge.index), drawing && renderPartDrawingSvg(drawing, revision));
        if (file) yield file;
      }
    }
    for (const [scopeIndex, scope] of plan.scopes.entries()) {
      for (const [viewIndex, view] of scope.views.entries()) {
        const path = offlineAssemblyPath(scopeIndex, viewIndex);
        const file = svgFile(path, render(scope, view, revision), offlineAssemblySvgByteLimit);
        if (!file) continue;
        if (gzipAssemblySvg) yield { path, mime: 'application/gzip', data: await compressSvg(file.data) };
        else yield file;
      }
    }
  }

  return streamOfflineZip(assignment, entries(), assertCurrent);
}
