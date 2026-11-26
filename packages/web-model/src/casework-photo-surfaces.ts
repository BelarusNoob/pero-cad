export type ObservedCaseworkSurface = 'front' | 'top' | 'side' | 'bottom';

/** Legacy descriptions can identify a surface. Its position still has to agree with the image. */
export function describedCaseworkSurface(description: string): ObservedCaseworkSurface | undefined {
  const text = description.trim();
  if (/фальш[- ]?панел|накладк|планк|фронтальн\p{L}*\s+(?:полос|фасад|панел)|глух\p{L}*\s+фасад|front\s+(?:filler|fascia)/iu.test(text)) return 'front';
  if (/^(?:(?:лев|прав)\p{L}*\s+)?(?:боковин\p{L}*|боков\p{L}*\s+(?:торец|плоскость|стенк\p{L}*)|side\s+(?:panel|wall|face))/iu.test(text)) return 'side';
  if (/^(?:столешниц\p{L}*|верхн\p{L}*\s+(?:плоскость|крышк\p{L}*)|крышка(?:\s+(?:корпуса|тумбы|комода|шкафа))?|top\s+(?:panel|surface)|countertop)(?!\p{L})/iu.test(text)) return 'top';
  if (/^(?:цокол|дно\b|нижн\p{L}*\s+(?:плоскость|торец)|plinth|bottom\s+(?:panel|surface))|(?:тень|полос|стык|зазор)\p{L}*[^.!?]{0,55}(?:у|с)\s+пол(?:а|ом)(?!\p{L})/iu.test(text)) return 'bottom';
}
