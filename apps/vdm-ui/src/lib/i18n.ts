import { fr } from "@/lang/fr";

export type Lang = "en" | "fr";

const STORAGE_KEY = "vdm-lang";

function initialLang(): Lang {
  const stored = window.localStorage.getItem(STORAGE_KEY);
  if (stored === "en" || stored === "fr") return stored;
  return /^fr\b/i.test(navigator.language) ? "fr" : "en";
}

/** Fixed for the life of the page: changing it reloads, so texts kept in constants follow too. */
export const lang: Lang = initialLang();

export function changeLang(next: Lang): void {
  if (next === lang) return;
  window.localStorage.setItem(STORAGE_KEY, next);
  window.location.reload();
}

/**
 * Translates a text written in English in the page itself: the English text is
 * the key, shown as is when a language lacks it. Values go in as {{name}}, never
 * by joining strings, so that each language places them where its grammar wants.
 */
export function tr(text: string, values?: Record<string, string | number | null | undefined>): string {
  const found = lang === "fr" ? fr[text] ?? text : text;
  return values ? found.replace(/\{\{(\w+)\}\}/g, (whole, name: string) => (name in values ? String(values[name] ?? "") : whole)) : found;
}

/** Singular or plural by the count, which is {{count}} in both texts. In French, zero is singular. */
export function trn(count: number, one: string, many: string, values?: Record<string, string | number>): string {
  const singular = lang === "fr" ? Math.abs(count) < 2 : count === 1;
  return tr(singular ? one : many, { ...values, count });
}
