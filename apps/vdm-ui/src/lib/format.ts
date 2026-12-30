import { lang } from "@/lib/i18n";

export function formatBytes(bytes: number | null | undefined): string {
  if (!bytes || bytes < 0) return "—";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return `${value >= 100 || unit < 2 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

/** 0 to 100, or null when the total is unknown. */
export function percentOf(used: number | undefined, total: number | undefined): number | null {
  return total && total > 0 && used !== undefined ? Math.max(0, Math.min(100, (used / total) * 100)) : null;
}

export const formatMemoryMb = (mb: number | undefined) => (mb ? formatBytes(mb * 1024 * 1024) : "—");

// The region set in the browser when it speaks the language of the page.
const LOCALE = navigator.language.toLowerCase().startsWith(lang) ? navigator.language : lang;
const DATE_TIME = new Intl.DateTimeFormat(LOCALE, { dateStyle: "medium", timeStyle: "short" });
const DATE = new Intl.DateTimeFormat(LOCALE, { dateStyle: "medium" });

function show(format: Intl.DateTimeFormat, value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === "") return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : format.format(date);
}

export const formatDateTime = (value: string | number | null | undefined) => show(DATE_TIME, value);
export const formatDate = (value: string | number | null | undefined) => show(DATE, value);
