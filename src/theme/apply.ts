import { makeTheme, RECORD } from './colour';

export function applyColours(background: string, lines: string): void {
  const t = makeTheme(background, lines);
  const root = document.documentElement;
  for (const key of ['bg', 'text', 'soft', 'panel', 'edge', 'line', 'wave', 'accent'] as const) root.style.setProperty(`--${key}`, t[key]);
  root.style.setProperty('--record', RECORD);
  root.style.colorScheme = t.dark ? 'dark' : 'light';
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', t.bg);
}
