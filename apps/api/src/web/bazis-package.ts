import { createHash } from 'node:crypto';
import { zipSync } from 'fflate';
import { buildNativeAppearancePlan, renderBazisAppearanceScript } from './bazis-appearance-script.js';
import { WebError } from './types.js';
import type { ImageMime, Scene } from './types.js';

type JsonObject = Record<string, unknown>;
type Material = Scene['materials'][number];

interface RevisionPackage {
  projectName: string;
  revisionId: string;
  revision: number;
  createdAt: Date;
  scene: Scene;
  glb: Buffer;
  b3d: Buffer;
}

interface ArchivedImage {
  file: string;
  mimeType: ImageMime;
  sha256: string;
  aliases: Set<string>;
  bytes: Buffer;
}

interface TextureUse {
  image: ArchivedImage;
  imageId?: string;
}

interface TextureBindings {
  parts: Map<string, TextureUse[]>;
  edges: Map<string, Map<string, TextureUse[]>>;
}

interface MaterialUse {
  materialId: string;
  materialName: string;
  nativeMat: string;
  baseMaterialId: string;
  baseMaterialName: string;
  color: string;
  thicknessMm: number;
  textureId: string | null;
  textureFile: string | null;
  rotationDeg: number | null;
  scaleMm: number | null;
  partIds: string[];
  edges: Array<{ partId: string; contourIndex: number; segmentIndex: number }>;
}

const PNG_HEADER = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const JPEG_END = Buffer.from([255, 217]);

function object(value: unknown): JsonObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : {};
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function nonnegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function at(items: unknown[], index: unknown): JsonObject {
  return object(items[nonnegative(index) ?? -1]);
}

function readGlb(buffer: Buffer) {
  const invalid = () => new WebError(422, 'Сохранённый GLB повреждён. B3D можно скачать отдельно.');
  if (buffer.length < 20 || buffer.toString('ascii', 0, 4) !== 'glTF' ||
      buffer.readUInt32LE(4) !== 2 || buffer.readUInt32LE(8) !== buffer.length) throw invalid();
  let cursor = 12;
  let document: JsonObject | undefined;
  let binary: Buffer | undefined;
  while (cursor < buffer.length) {
    if (cursor + 8 > buffer.length) throw invalid();
    const length = buffer.readUInt32LE(cursor);
    const type = buffer.toString('ascii', cursor + 4, cursor + 8);
    const start = cursor + 8;
    if (length % 4 || length > buffer.length - start || (!document && type !== 'JSON')) throw invalid();
    if (type === 'JSON') {
      if (document) throw invalid();
      try {
        document = object(JSON.parse(buffer.toString('utf8', start, start + length).trimEnd()));
      } catch {
        throw invalid();
      }
      if (object(document.asset).version !== '2.0') throw invalid();
    } else if (type === 'BIN\0') {
      if (binary) throw invalid();
      binary = buffer.subarray(start, start + length);
    }
    cursor = start + length;
  }
  if (!document) throw invalid();
  return { document, binary };
}

function picture(bytes: Buffer, mimeType: ImageMime) {
  if (mimeType === 'image/jpeg') {
    return bytes.length >= 12 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 &&
      bytes.lastIndexOf(JPEG_END) > 3;
  }
  if (bytes.length < 45 || !bytes.subarray(0, 8).equals(PNG_HEADER) ||
      bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR' ||
      bytes.readUInt32BE(16) === 0 || bytes.readUInt32BE(20) === 0) return false;
  let hasData = false;
  for (let cursor = 8; cursor + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(cursor);
    if (length > bytes.length - cursor - 12) return false;
    const kind = bytes.toString('ascii', cursor + 4, cursor + 8);
    if (kind === 'IDAT' && length) hasData = true;
    if (kind === 'IEND') return hasData && length === 0;
    cursor += length + 12;
  }
  return false;
}

function sha256(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex');
}

function archivedImages(document: JsonObject, binary?: Buffer) {
  const entries = array(document.images), views = array(document.bufferViews);
  const primary = object(array(document.buffers)[0]);
  const limit = nonnegative(primary.byteLength);
  const files = new Map<string, ArchivedImage>();
  const byIndex = new Map<number, TextureUse>();
  let skipped = 0;
  entries.forEach((entry, index) => {
    const source = object(entry);
    const view = at(views, source.bufferView);
    const offset = nonnegative(view.byteOffset ?? 0);
    const length = nonnegative(view.byteLength);
    const mimeType = source.mimeType;
    if (!binary || limit === undefined || limit > binary.length || primary.uri !== undefined ||
        source.uri !== undefined || view.buffer !== 0 || offset === undefined || !length ||
        offset > limit || length > limit - offset || (mimeType !== 'image/jpeg' && mimeType !== 'image/png')) {
      skipped++;
      return;
    }
    const bytes = binary.subarray(offset, offset + length);
    if (!picture(bytes, mimeType)) {
      skipped++;
      return;
    }
    const digest = sha256(bytes);
    let image = files.get(digest);
    if (!image) {
      image = {
        file: `textures/${digest}.${mimeType === 'image/png' ? 'png' : 'jpg'}`,
        mimeType, sha256: digest, bytes, aliases: new Set(),
      };
      files.set(digest, image);
    }
    const imageId = typeof source.name === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(source.name)
      ? source.name : undefined;
    if (imageId) image.aliases.add(imageId);
    byIndex.set(index, { image, imageId });
  });
  return { files, byIndex, skipped };
}

/** Retain the exact embedded texture bytes when deriving a newer viewer asset from an old revision. */
export function archivedPreviewTextures(glb: Buffer) {
  let saved: ReturnType<typeof readGlb>;
  try { saved = readGlb(glb); }
  catch { return undefined; } // Early placeholder assets had no embedded image data.
  const textures = new Map<string, Pick<ArchivedImage, 'mimeType' | 'bytes'>>();
  for (const image of archivedImages(saved.document, saved.binary).files.values()) for (const alias of image.aliases) {
    if (textures.has(alias)) throw new WebError(422, 'В сохранённом GLB повторяется название текстуры.');
    textures.set(alias, image);
  }
  return textures;
}

function textureBindings(document: JsonObject, scene: Scene, images: Map<number, TextureUse>): TextureBindings {
  const parts = new Map([...scene.panels, ...(scene.solids ?? [])].map((part) => [part.id, part]));
  const meshes = array(document.meshes), materials = array(document.materials), textures = array(document.textures);
  const bindings: TextureBindings = { parts: new Map(), edges: new Map() };

  function add(group: Map<string, TextureUse[]>, key: string, texture: TextureUse) {
    const current = group.get(key) ?? [];
    if (!current.some((use) => use.image === texture.image && use.imageId === texture.imageId)) current.push(texture);
    group.set(key, current);
  }

  for (const entry of array(document.nodes)) {
    const node = object(entry), extras = object(node.extras);
    const partId = extras.partId;
    if (typeof partId !== 'string') continue;
    const part = parts.get(partId);
    if (!part || (extras.materialId !== undefined && extras.materialId !== part.materialId)) continue;
    const edgeIds = new Set('edges' in part ? (part.edges ?? []).map((edge) => edge.materialId) : []);
    for (const value of array(at(meshes, node.mesh).primitives)) {
      const primitive = object(value);
      const edgeId = object(primitive.extras).edgeMaterialId;
      if (edgeId !== undefined && (typeof edgeId !== 'string' || !edgeIds.has(edgeId))) continue;
      const definition = at(materials, primitive.material);
      const glbId = object(definition.extras).materialId;
      if (glbId !== undefined && glbId !== (edgeId ?? part.materialId)) continue;
      const descriptor = object(object(definition.pbrMetallicRoughness).baseColorTexture);
      const source = nonnegative(at(textures, descriptor.index).source);
      const use = source === undefined ? undefined : images.get(source);
      if (!use) continue;
      if (typeof edgeId === 'string') {
        const byMaterial = bindings.edges.get(partId) ?? new Map<string, TextureUse[]>();
        add(byMaterial, edgeId, use);
        bindings.edges.set(partId, byMaterial);
      } else {
        add(bindings.parts, partId, use);
      }
    }
  }
  return bindings;
}

function nativeUse(
  material: Material, catalog: Map<string, Material>, texture: TextureUse | undefined, edge: boolean,
): MaterialUse {
  const baseMaterialId = material.baseMaterialId ?? material.id;
  const textureId = texture?.imageId ?? material.texture?.image ?? null;
  const defaultScale = textureId === 'cast-concrete' ? 220 : 390;
  return {
    materialId: material.id,
    materialName: material.name,
    nativeMat: !edge && material.baseMaterialId !== undefined ? `${material.name} [${material.id}]` : material.name,
    baseMaterialId,
    baseMaterialName: catalog.get(baseMaterialId)?.name ?? material.name,
    color: material.color,
    thicknessMm: material.thickness,
    textureId,
    textureFile: texture?.image.file ?? null,
    rotationDeg: material.texture?.rotationDeg ?? (texture ? 0 : null),
    scaleMm: material.texture?.scaleMm ?? (texture ? defaultScale : null),
    partIds: [],
    edges: [],
  };
}

function assignments(scene: Scene, uses: TextureBindings) {
  const catalog = new Map(scene.materials.map((material) => [material.id, material]));
  const collected = new Map<string, MaterialUse>();
  const appearances = new Map<string, Set<string>>();
  function useFor(materialId: string, texture?: TextureUse, edge = false) {
    const material = catalog.get(materialId);
    if (!material) return undefined;
    const key = JSON.stringify([materialId, texture?.image.file, texture?.imageId, edge]);
    let entry = collected.get(key);
    if (!entry) {
      entry = nativeUse(material, catalog, texture, edge);
      collected.set(key, entry);
      if (!edge) {
        const records = appearances.get(entry.nativeMat) ?? new Set();
        records.add(JSON.stringify([entry.textureFile, entry.color, entry.rotationDeg, entry.scaleMm]));
        appearances.set(entry.nativeMat, records);
      }
    }
    return entry;
  }
  for (const part of [...scene.panels, ...(scene.solids ?? [])]) {
    const textures = uses.parts.get(part.id);
    for (const texture of textures?.length ? textures : [undefined])
      useFor(part.materialId, texture)?.partIds.push(part.id);
    if ('edges' in part) {
      for (const edge of part.edges ?? []) {
        const textures = uses.edges.get(part.id)?.get(edge.materialId);
        for (const texture of textures?.length ? textures : [undefined])
          useFor(edge.materialId, texture, true)?.edges.push({
            partId: part.id, contourIndex: edge.contourIndex ?? 0, segmentIndex: edge.segmentIndex,
          });
      }
    }
  }
  return {
    materials: [...collected.values()],
    collisions: [...appearances].filter(([, styles]) => styles.size > 1).map(([nativeMat]) => nativeMat),
  };
}

export function buildBazisPackage(input: RevisionPackage): Buffer {
  const { b3d, glb, scene, projectName, revisionId, revision, createdAt } = input;
  const { document, binary } = readGlb(glb);
  const images = archivedImages(document, binary);
  const { materials, collisions } = assignments(scene, textureBindings(document, scene, images.byIndex));
  const native = buildNativeAppearancePlan(b3d, scene, revisionId, materials);
  const styleFile = 'apply-materials.js';
  const manual = [
    'Распакуйте архив и откройте model.b3d в БАЗИС-Мебельщике.',
    'Сопоставьте nativeMat из manifest.json с карточкой в локальной базе материалов БАЗИСа.',
    'Для варианта отделки используйте отдельное имя, цвет color и картинку textureFile, если она указана.',
    'Для привязки проверяйте partIds и пользовательское свойство PERO_PANEL_ID или PERO_SOLID_ID.',
  ];
  const instructions = native ? [
    manual[0],
    'В редакторе скриптов БАЗИСа откройте apply-materials.js и запустите его.',
    'В диалоге выберите папку этой распакованной редакции. Скрипт сверит активную модель и назначит ей отдельные варианты материалов PERO.',
    'После подтверждения сохраните оформленную копию под новым именем. Оставьте папку textures на месте.',
    'Отчёт о применении сохраняется рядом с manifest.json в apply-materials-result.json.',
    'Кромки и недоступные назначения перечислены в manifest.json. Параметры rotationDeg и scaleMm относятся к GLB.',
  ] : manual;
  const manifest = {
    format: 'pero-bazis-package',
    version: 1,
    projectName, revisionId, revision, createdAt: createdAt.toISOString(),
    modelFile: 'model.b3d',
    modelSha256: sha256(b3d),
    textures: [...images.files.values()].map(({ bytes, aliases, ...asset }) => ({
      ...asset, byteLength: bytes.length, imageIds: [...aliases],
    })),
    materials,
    nativeMaterialConflicts: collisions,
    skippedImages: images.skipped,
    application: native ? {
      mode: 'native-script', script: styleFile,
      partVariants: native.parts.flatMap(p=>p.variant?[{partId:p.id,nativeMat:p.nativeMat,variantMat:p.variant}]:[]),
      manualParts: native.skipped, manualEdges: materials.reduce((count,use)=>count+use.edges.length,0), instructions,
    } : { mode: 'local-material-database', instructions },
  };
  const files: Record<string, Uint8Array> = {
    'model.b3d': b3d,
    'manifest.json': Buffer.from(JSON.stringify(manifest, null, 2) + '\n'),
    'README-materials.txt': Buffer.from(instructions.join('\r\n')+'\r\n'),
  };
  if (native) files[styleFile]=renderBazisAppearanceScript(native);
  for (const image of images.files.values()) files[image.file] = image.bytes;
  const archive = zipSync(files, { level: 0, mtime: createdAt });
  return Buffer.from(archive.buffer, archive.byteOffset, archive.byteLength);
}
