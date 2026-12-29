import React, { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";
import { useAnchor } from "./useAnchor";
import { usePhone } from "../../utils/useMediaQuery";

interface PopoverProps {
  /** Content of the trigger button. */
  trigger: React.ReactNode;
  label: string;
  triggerClassName?: string;
  width?: number;
  children: (close: () => void) => React.ReactNode;
}

/** Button opening a panel anchored to it (a bottom sheet on a phone). */
export function Popover({ trigger, label, triggerClassName = "icon-btn", width = 240, children }: PopoverProps) {
  const phone = usePhone();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  const position = useAnchor(open && !phone, triggerRef, close, { minWidth: width, align: "end", wantedHeight: 560 });
  const isPlaced = phone || position !== null;

  useEffect(() => {
    if (!open || !isPlaced) return;
    panelRef.current?.focus();
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Element;
      // A Select inside the panel renders its list in its own portal.
      if (panelRef.current?.contains(target) || triggerRef.current?.contains(target) || target.closest?.("[role=listbox], .sheet-backdrop")) return;
      close();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        close();
        triggerRef.current?.focus();
        return;
      }
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      const items = Array.from(panelRef.current?.querySelectorAll<HTMLElement>("[data-menu-item]") ?? []);
      if (!items.length) return;
      event.preventDefault();
      const at = items.indexOf(document.activeElement as HTMLElement);
      items[(at + (event.key === "ArrowDown" ? 1 : -1) + items.length + (at < 0 && event.key === "ArrowUp" ? 1 : 0)) % items.length].focus();
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [open, isPlaced, close]);

  const panel = (
    <div
      ref={panelRef}
      tabIndex={-1}
      role="dialog"
      aria-label={label}
      style={phone ? undefined : { left: position?.left, top: position?.top, bottom: position?.bottom, width: position?.width, maxHeight: position?.maxHeight }}
      className={phone ? "sheet-panel overflow-y-auto" : "floating-panel fixed z-[60] overflow-y-auto"}
    >
      {children(close)}
    </div>
  );

  return (
    <>
      <button ref={triggerRef} type="button" className={triggerClassName} aria-haspopup="dialog" aria-expanded={open} aria-label={label} title={label} onClick={() => setOpen((v) => !v)}>
        {trigger}
      </button>
      {open && isPlaced && createPortal(
        phone ? <div className="sheet-backdrop" onClick={(event) => { if (event.target === event.currentTarget) close(); }}>{panel}</div> : panel,
        document.body,
      )}
    </>
  );
}

const ITEM = "flex w-full min-h-[2.75rem] sm:min-h-[2.25rem] items-center gap-3 rounded px-2.5 text-left text-sm text-text-200 hover:bg-surface-600 focus:bg-surface-600 focus:outline-none";

export function MenuItem({ icon, children, to, onClick, danger, trailing, unavailable }: {
  icon?: React.ReactNode;
  children: React.ReactNode;
  to?: string;
  onClick?: () => void;
  danger?: boolean;
  trailing?: React.ReactNode;
  /** Why the action cannot be used now: shown under it, and the entry is off. */
  unavailable?: string;
}) {
  const content = (
    <>
      <span className={`flex h-4 w-4 shrink-0 items-center justify-center ${danger ? "" : "text-text-400"}`}>{icon}</span>
      <span className="min-w-0 flex-1"><span className="block truncate">{children}</span>{unavailable && <span className="block pb-1 text-xs text-text-500">{unavailable}</span>}</span>
      {trailing}
    </>
  );
  const className = danger ? `${ITEM} !text-red-400` : ITEM;
  return to
    ? <Link data-menu-item to={to} onClick={onClick} className={className}>{content}</Link>
    : <button data-menu-item type="button" onClick={onClick} disabled={!!unavailable} className={`${className} disabled:cursor-not-allowed disabled:opacity-60`}>{content}</button>;
}
