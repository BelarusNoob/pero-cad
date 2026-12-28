export const minPolarAngle = 0.01;
const maxElevation = Math.PI / 2 - minPolarAngle;

export function initialView({ view, size }) {
  const azimuth = view?.azimuth ?? 0.55;
  const elevation = view?.elevation ?? (size[0] > size[1] * 1.75 ? 0.39 : 0.29);
  // Применяем предел OrbitControls до установки камеры, чтобы у полюсов сохранялся азимут.
  return { azimuth, elevation: Math.max(-maxElevation, Math.min(maxElevation, elevation)) };
}
