import { useSyncExternalStore } from "react";

/** Live CSS media query, e.g. useMediaQuery("(max-width: 639px)"). */
export function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(
    (notify) => {
      const list = window.matchMedia(query);
      list.addEventListener("change", notify);
      return () => list.removeEventListener("change", notify);
    },
    () => window.matchMedia(query).matches,
  );
}

/** Phone layout: below Tailwind's `sm`. */
export const usePhone = () => useMediaQuery("(max-width: 639px)");
/** The sidebar is a permanent column from Tailwind's `lg` up, a drawer below. */
export const useWideLayout = () => useMediaQuery("(min-width: 1024px)");
