import { useSyncExternalStore } from "react";

/** False where matchMedia does not exist (tests), so callers get the wide layout. */
export function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const list = window.matchMedia?.(query);
      list?.addEventListener("change", onChange);
      return () => list?.removeEventListener("change", onChange);
    },
    () => window.matchMedia?.(query).matches ?? false,
  );
}

/** Below 1024px the sidebar is a drawer. */
export const NARROW_LAYOUT = "(max-width: 1023.98px)";

/** Phone layout: below Tailwind's `sm`. */
export const usePhone = () => useMediaQuery("(max-width: 639px)");
