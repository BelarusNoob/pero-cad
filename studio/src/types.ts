export const finishes = ['oak', 'walnut', 'ivory', 'sage'] as const;
export type Finish = typeof finishes[number];
export const partNames: Record<string, string> = {
  'drawer-1': 'Верхний левый фасад',
  'drawer-2': 'Верхний правый фасад',
  'drawer-3': 'Средний левый фасад',
  'drawer-4': 'Средний правый фасад',
  'drawer-5': 'Нижний левый фасад',
  'drawer-6': 'Нижний правый фасад',
  top: 'Крышка',
  left: 'Левая боковина',
  right: 'Правая боковина',
  divider: 'Центральная перегородка',
  base: 'Дно',
  back: 'Задняя стенка',
  legs: 'Опоры',
};

export type CameraAction = 'home' | 'front' | 'zoom-in' | 'zoom-out' | 'top' | 'side';
export type ViewProps = {
  finish: Finish;
  accents: Record<string, Finish>;
  opened: string[];
  selected: string[];
  onSelect: (id: string | null, additive: boolean) => void;
  grid: boolean;
  xray: boolean;
  dimensions: boolean;
  dark: boolean;
  camera: { mode: CameraAction; seq: number };
};
