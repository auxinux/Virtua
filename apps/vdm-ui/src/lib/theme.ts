export type AppTheme = "dark" | "light";

const STORAGE_KEY = "auxinux-theme";
const CHANGED = "vdm-theme-change";

export function getStoredTheme(): AppTheme {
  return window.localStorage.getItem(STORAGE_KEY) === "light" ? "light" : "dark";
}

export function applyTheme(theme: AppTheme): void {
  document.documentElement.dataset.theme = theme;
  window.localStorage.setItem(STORAGE_KEY, theme);
  window.dispatchEvent(new CustomEvent(CHANGED, { detail: theme }));
}

export function onThemeChange(listener: (theme: AppTheme) => void): () => void {
  const handle = (event: Event) => listener((event as CustomEvent<AppTheme>).detail);
  window.addEventListener(CHANGED, handle);
  return () => window.removeEventListener(CHANGED, handle);
}
