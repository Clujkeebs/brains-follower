// Theme choice: follow the device, or force light or dark. Saved on this device only.

export type ThemeChoice = 'auto' | 'light' | 'dark';
const KEY = 'signaldesk-theme';

export function loadTheme(): ThemeChoice {
  try {
    const v = localStorage.getItem(KEY);
    return v === 'light' || v === 'dark' || v === 'auto' ? v : 'dark';
  } catch {
    return 'dark';
  }
}

export function applyTheme(choice: ThemeChoice): void {
  const light = choice === 'light' || (choice === 'auto' && window.matchMedia('(prefers-color-scheme: light)').matches);
  document.documentElement.dataset.theme = light ? 'light' : 'dark';
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', light ? '#e9eff3' : '#17212b');
}

export function saveTheme(choice: ThemeChoice): void {
  try {
    localStorage.setItem(KEY, choice);
  } catch {
    /* Private browsing: the choice lasts until reload. */
  }
  applyTheme(choice);
}
