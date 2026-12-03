import { createContext, useContext, useEffect, useLayoutEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { Alert, Checkbox, createTheme, defaultVariantColorsResolver, MantineProvider, Radio, Switch } from '@mantine/core';
import type { CSSVariablesResolver, MantineColorsTuple, MantineTheme } from '@mantine/core';

type Appearance = 'light' | 'dark' | 'system';
type AppearanceState = { theme: Appearance; setTheme: (theme: Appearance) => void; dark: boolean };

const storageKey = 'pero-theme';
const systemQuery = '(prefers-color-scheme: dark)';
const AppearanceContext = createContext<AppearanceState | undefined>(undefined);
const primaryContrast = 'var(--mantine-primary-color-contrast)';

function primaryIndicatorContrast(theme: MantineTheme, { color, variant = 'filled', iconColor, autoContrast }: {
  color?: string; variant?: string; iconColor?: string; autoContrast?: boolean;
}) {
  return variant === 'filled' && !iconColor && (color ?? theme.primaryColor) === theme.primaryColor &&
    (autoContrast ?? theme.autoContrast) ? primaryContrast : undefined;
}

const pero: MantineColorsTuple = [
  '#FAF8F5', '#F3F0EC', '#E6E2DD', '#D3CEC8', '#ADA7A1',
  '#918A84', '#746E68', '#55514D', '#333130', '#0B1012',
];
const gray: MantineColorsTuple = [
  '#FAF8F5', '#EEEAE4', '#E7E2DC', '#DBD6D0', '#C9C7C4',
  '#A9A39D', '#7C7670', '#615C57', '#44403C', '#292725',
];
const graphite: MantineColorsTuple = [
  '#F5F3F0', '#DDD9D4', '#BCB7B1', '#A39D97', '#524E49',
  '#383633', '#282725', '#242321', '#202223', '#171615',
];
const theme = createTheme({
  fontFamily: "system-ui, 'Segoe UI', sans-serif",
  fontFamilyMonospace: "'Cascadia Mono', 'SFMono-Regular', Consolas, monospace",
  headings: { fontWeight: '650', sizes: { h3: { fontSize: '1.1875rem', lineHeight: '1.25' } } },
  radius: { xs: '2px', sm: '4px', md: '6px', lg: '8px', xl: '10px' },
  white: '#F5F3F0',
  black: pero[9],
  colors: { pero, gray, dark: graphite },
  primaryColor: 'pero',
  primaryShade: { light: 9, dark: 1 },
  autoContrast: true,
  variantColorResolver: input => {
    const variant = defaultVariantColorsResolver(input);
    if (input.variant === 'filled' && input.color === input.theme.primaryColor && (input.autoContrast ?? input.theme.autoContrast)) {
      // Текст учитывает оттенок заливки для текущей цветовой схемы.
      return { ...variant, color: primaryContrast };
    }
    return variant;
  },
  defaultRadius: 'sm',
  components: {
    Alert: Alert.extend({
      styles: (_theme, { color, variant }) => color === 'yellow' && (variant ?? 'light') === 'light'
        ? { title: { color: 'var(--pero-alert-warning-title, var(--alert-color))' } } : {},
    }),
    Checkbox: Checkbox.extend({
      vars: (theme, props) => {
        const contrast = primaryIndicatorContrast(theme, props);
        return { root: contrast ? { '--checkbox-icon-color': contrast } : {} };
      },
    }),
    Radio: Radio.extend({
      vars: (theme, props) => {
        const contrast = primaryIndicatorContrast(theme, props);
        return { root: contrast ? { '--radio-icon-color': contrast } : {} };
      },
    }),
    Switch: Switch.extend({
      classNames: (theme, { color }) => (color ?? theme.primaryColor) === theme.primaryColor
        ? { track: 'pero-primary-switch-track' } : {},
    }),
  },
});
const surfaceVariables = {
  '--mantine-color-body': 'var(--bg)',
  '--mantine-color-text': 'var(--text)',
  '--mantine-color-dimmed': 'var(--muted)',
  '--mantine-color-placeholder': 'var(--quiet)',
  '--mantine-color-anchor': 'var(--accent-ink)',
  '--mantine-color-default': 'var(--surface)',
  '--mantine-color-default-hover': 'var(--hover)',
  '--mantine-color-default-color': 'var(--text)',
  '--mantine-color-default-border': 'var(--line-strong)',
};
const colors: CSSVariablesResolver = () => ({
  variables: {},
  light: { ...surfaceVariables, '--pero-alert-warning-title': 'var(--warning)' },
  dark: surfaceVariables,
});

function initialAppearance(): Appearance {
  try {
    const saved = window.localStorage.getItem(storageKey);
    if (saved === 'dark' || saved === 'light' || saved === 'system') return saved;
  } catch {
    // Тема применяется в текущей вкладке и без локального хранилища.
  }
  return 'light';
}

export function isDarkAppearance(theme: Appearance, systemDark: boolean): boolean {
  return theme === 'dark' || (theme === 'system' && systemDark);
}

export function PeroAppearanceProvider({ children }: { children: ReactNode }) {
  const [appearance, setAppearance] = useState(initialAppearance);
  const [systemDark, setSystemDark] = useState(() => window.matchMedia(systemQuery).matches);
  const dark = isDarkAppearance(appearance, systemDark);
  const scheme = dark ? 'dark' : 'light';

  useEffect(() => {
    const media = window.matchMedia(systemQuery);
    const changed = () => setSystemDark(media.matches);
    changed();
    media.addEventListener('change', changed);
    return () => media.removeEventListener('change', changed);
  }, []);

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = scheme;
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? graphite[8] : pero[1]);
  }, [dark, scheme]);

  useEffect(() => {
    try {
      window.localStorage.setItem(storageKey, appearance);
    } catch {
      // Настройка продолжает действовать до закрытия вкладки.
    }
  }, [appearance]);

  return <AppearanceContext.Provider value={{ theme: appearance, setTheme: setAppearance, dark }}>
    <MantineProvider theme={theme} forceColorScheme={scheme} cssVariablesResolver={colors}>
      {children}
    </MantineProvider>
  </AppearanceContext.Provider>;
}

export function usePeroAppearance(): AppearanceState {
  const appearance = useContext(AppearanceContext);
  if (!appearance) throw new Error('Тема PERO недоступна.');
  return appearance;
}
