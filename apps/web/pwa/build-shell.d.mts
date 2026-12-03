import type { Plugin } from 'vite';

type ShellOutput = { type: 'asset'; source: string | Uint8Array } | { type: 'chunk'; code: string };
type ShellFile = { path: string; integrity: string };

export const publicShellAssets: readonly string[];

export function buildPwaShell(
  worker: string, publicFiles: ReadonlyMap<string, string | Uint8Array>, bundle: Record<string, ShellOutput>,
): { revision: string; files: ShellFile[]; code: string };

export function pwaShellPlugin(): Plugin;
