import { useCallback, useEffect, useLayoutEffect, useState, type RefObject } from "react";

export interface AnchorPosition {
  left: number;
  top?: number;
  bottom?: number;
  width: number;
  maxHeight: number;
}

const MARGIN = 8;
const GAP = 4;

/**
 * Places a floating panel (rendered in a portal) next to its trigger: below
 * when there is room, above otherwise, never outside the viewport. Follows the
 * trigger while an ancestor scrolls and closes once the trigger left the screen.
 */
export function useAnchor(
  open: boolean,
  anchor: RefObject<HTMLElement>,
  onClose: () => void,
  { minWidth = 0, align = "start", wantedHeight = 320 }: { minWidth?: number; align?: "start" | "end"; wantedHeight?: number } = {},
): AnchorPosition | null {
  const [position, setPosition] = useState<AnchorPosition | null>(null);

  const place = useCallback(() => {
    const rect = anchor.current?.getBoundingClientRect();
    if (!rect) return;
    if (rect.bottom < 0 || rect.top > window.innerHeight) { onClose(); return; }
    const width = Math.min(Math.max(rect.width, minWidth), window.innerWidth - 2 * MARGIN);
    const wantedLeft = align === "end" ? rect.right - width : rect.left;
    const left = Math.max(MARGIN, Math.min(wantedLeft, window.innerWidth - width - MARGIN));
    const below = window.innerHeight - rect.bottom - GAP - MARGIN;
    const above = rect.top - GAP - MARGIN;
    const goesUp = below < Math.min(wantedHeight, 200) && above > below;
    const next = {
      left,
      width,
      top: goesUp ? undefined : rect.bottom + GAP,
      bottom: goesUp ? window.innerHeight - rect.top + GAP : undefined,
      maxHeight: Math.min(wantedHeight, goesUp ? above : below),
    };
    // Same place: same object, so that nothing depending on it runs again.
    setPosition((prev) => (prev && (Object.keys(next) as Array<keyof AnchorPosition>).every((key) => prev[key] === next[key]) ? prev : next));
  }, [align, anchor, minWidth, onClose, wantedHeight]);

  useLayoutEffect(() => {
    if (open) place();
    else setPosition(null);
  }, [open, place]);

  useEffect(() => {
    if (!open) return;
    let frame = 0;
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(place);
    };
    window.addEventListener("scroll", schedule, true);
    window.addEventListener("resize", schedule);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", schedule, true);
      window.removeEventListener("resize", schedule);
    };
  }, [open, place]);

  return position;
}
