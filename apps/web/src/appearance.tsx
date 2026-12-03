import { createContext, useContext, useEffect, useLayoutEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { Alert, createTheme, MantineProvider } from '@mantine/core';
import type { CSSVariablesResolver, MantineColorsTuple } from '@mantine/core';

type Appearance = 'light' | 'dark' | 'system';
type AppearanceState = { theme: Appearance; setTheme: (theme: Appearance) => void; dark: boolean };

const storageKey = 'pero-theme';
const systemQuery = '(prefers-color-scheme: dark)';
const AppearanceContext = createContext<AppearanceState | undefined>(undefined);

const pero: MantineColorsTuple = [
  '#eef3ed', '#e1e9df', '#c4d4c7', '#a8c0af', '#8db29b',
  '#739b84', '#577861', '#3b5848', '#314c3f', '#223a2d',
];
const theme = createTheme({
  fontFamily: "'Segoe UI', system-ui, sans-serif",
  fontFamilyMonospace: "'Cascadia Mono', 'SFMono-Regular', Consolas, monospace",
  colors: { pero },
  primaryColor: 'pero',
  primaryShade: { light: 7, dark: 4 },
  defaultRadius: 'sm',
  components: {
    Alert: Alert.extend({
      styles: (_theme, { color, variant }) => color === 'yellow' && (variant ?? 'light') === 'light'
        ? { title: { color: 'var(--pero-alert-warning-title, var(--alert-color))' } } : {},
    }),
  },
});
const colors: CSSVariablesResolver = () => ({
  variables: {},
  light: {
    '--mantine-color-body': '#F3F0EC',
    '--mantine-color-text': '#242824',
    '--pero-alert-warning-title': 'var(--warning)',
  },
  dark: {
    '--mantine-color-body': '#14181c',
    '--mantine-color-text': '#edf1f4',
  },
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
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#14181c' : '#F3F0EC');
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
