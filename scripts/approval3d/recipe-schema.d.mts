import type { SectionAxis } from './section-axes.mjs';

// Поля фасада после развёртки секций и наследования от полосы и изделия.
interface ResolvedColumn {
  type: 'drawers' | 'open' | 'panel' | 'left' | 'right' | 'pair';
  handle?: 'none' | 'bar' | 'knob' | 'edge' | 'inset';
  handleAt?: 'center' | 'top' | 'bottom';
  ornament?: 'diamond' | 'none';
}

export function parseRecipe(value: unknown): {
  sectionAxes?: SectionAxis[];
  carcassThicknessMm?: number;
  bands: Array<{ columns: ResolvedColumn[] }>;
};
