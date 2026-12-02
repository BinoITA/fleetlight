'use client';

import { createContext, useContext, useEffect, useState } from 'react';

type Theme = 'light' | 'dark';
type Density = 'comfortable' | 'compact';

interface ThemeContextValue {
  theme: Theme;
  density: Density;
  setTheme: (t: Theme) => void;
  setDensity: (d: Density) => void;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

const THEME_KEY = 'fleetlight:theme';
const DENSITY_KEY = 'fleetlight:density';

export default function ThemeProvider({ children }: { children: React.ReactNode }) {
  const [theme, setThemeState] = useState<Theme>('light');
  const [density, setDensityState] = useState<Density>('comfortable');

  useEffect(() => {
    const t = (localStorage.getItem(THEME_KEY) as Theme | null);
    const d = (localStorage.getItem(DENSITY_KEY) as Density | null);
    if (t === 'dark') setThemeState('dark');
    if (d === 'compact') setDensityState('compact');
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    document.documentElement.setAttribute('data-density', density);
  }, [theme, density]);

  const setTheme = (t: Theme) => { localStorage.setItem(THEME_KEY, t); setThemeState(t); };
  const setDensity = (d: Density) => { localStorage.setItem(DENSITY_KEY, d); setDensityState(d); };

  return (
    <ThemeContext.Provider value={{ theme, density, setTheme, setDensity }}>
      {children}
    </ThemeContext.Provider>
  );
}

export function useTheme() {
  const ctx = useContext(ThemeContext);
  if (!ctx) throw new Error('useTheme must be used inside ThemeProvider');
  return ctx;
}
