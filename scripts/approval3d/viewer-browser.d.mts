import type { ApprovalScene } from './geometry.mjs';

export function renderViewer(scene: ApprovalScene, element: HTMLElement, options?: { guest?: boolean }): () => void;
