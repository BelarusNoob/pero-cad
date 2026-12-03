export const offlineBundleFormat = 'pero-assembly-v1';
export const offlineChunkBytes = 4 * 1024 * 1024;
export const offlineBundleByteLimit = 512 * 1024 * 1024;
export const offlineAssemblySvgByteLimit = 6 * 1024 * 1024;
export const offlineEntryLimit = 32_768;
export const offlineManifestPath = 'manifest.json';
export const offlineArchiveFormatHeader = 'x-pero-offline-archive';
export const offlineGzipAssemblySvg = 'gzip-assembly-svg';

export type OfflineAssignment = {
  id: string;
  projectId: string;
  projectName: string;
  revision: { id: string; number: number };
  assignedAt: string;
};

export type OfflineMime = 'application/json' | 'application/gzip' | 'model/gltf-binary' | 'image/svg+xml' | 'image/jpeg' | 'image/png' | 'image/webp';
export type OfflineFile = { path: string; mime: OfflineMime; bytes: number; chunkSha256: string[] };
export type OfflineManifest = { format: typeof offlineBundleFormat; assignment: OfflineAssignment; files: OfflineFile[] };

export type OfflinePackageRecord = {
  id: string;
  accountKey: string;
  manifest: OfflineManifest;
  downloadedAt: number;
  lastOpenedAt?: number;
};

export type OfflineIdentity = { key: string; organization: { id: string; name: string } };

export const offlineCoreFiles = [
  'scene.json', 'model.glb', 'appearance.json', 'production-sheet.json', 'drawings/index.json', 'assembly/index.json',
] as const;

export function offlineDrawingPath(index: number, view: 'face-a' | 'face-b' | 'machining' | 'edge', edge?: number) {
  return `drawings/${index}/${view === 'edge' ? `edge-${edge}` : view}.svg`;
}

export const offlineAssemblyPath = (scopeIndex: number, viewIndex: number) => `assembly/${scopeIndex}/${viewIndex}.svg`;
export const offlineTexturePath = (sha256: string) => `textures/${sha256}`;

export function isOfflineAssemblySvgPath(path: string) {
  return /^assembly\/\d{1,5}\/\d{1,5}\.svg$/u.test(path);
}

export function isOfflineFilePath(path: string) {
  return offlineCoreFiles.some(file => file === path) || isOfflineAssemblySvgPath(path) ||
    /^(?:drawings\/\d{1,5}\/(?:face-a|face-b|machining|edge-\d{1,5})\.svg|textures\/[a-f0-9]{64})$/u.test(path);
}
