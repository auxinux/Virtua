import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Z_POPOVER } from "@/components/ui/ContextMenu";

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

/** Up to this many entries the platform's own list is the best one (keyboard, screen reader, phone wheel). */
export const NATIVE_SELECT_MAX = 15;

/** Every typed word must appear, in any order: "debian arm" finds "debian bookworm (arm64)". */
export function filterOptions(options: SelectOption[], query: string): SelectOption[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return options;
  return options.filter((option) => {
    const label = option.label.toLowerCase();
    return words.every((word) => label.includes(word));
  });
}

/**
 * One choice in a list of any length: a native select while the list is short,
 * a searchable list when it is long (container templates, ISO libraries…).
 */
export function SearchSelect({ options, value, onChange, placeholder, ariaLabel, disabled, className = "", emptyText = "Nothing matches" }: {
  options: SelectOption[];
  value: string;
  onChange: (value: string) => void;
  /** Shown when nothing is chosen; also the entry that clears the choice. */
  placeholder?: string;
  ariaLabel?: string;
  disabled?: boolean;
  className?: string;
  emptyText?: string;
}) {
  if (options.length <= NATIVE_SELECT_MAX) {
    return (
      <select className={`vdm-input ${className}`} aria-label={ariaLabel} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
        {placeholder !== undefined && <option value="">{placeholder}</option>}
        {options.map((o) => <option key={o.value} value={o.value} disabled={o.disabled}>{o.label}</option>)}
      </select>
    );
  }
  return <Combobox {...{ options, value, onChange, placeholder, ariaLabel, disabled, className, emptyText }} />;
}

function Combobox({ options, value, onChange, placeholder, ariaLabel, disabled, className, emptyText }: {
  options: SelectOption[]; value: string; onChange: (value: string) => void;
  placeholder?: string; ariaLabel?: string; disabled?: boolean; className: string; emptyText: string;
}) {
  const id = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [box, setBox] = useState<{ left: number; width: number; top?: number; bottom?: number; maxHeight: number } | null>(null);

  const all = placeholder !== undefined ? [{ value: "", label: placeholder }, ...options] : options;
  const visible = query.trim() ? filterOptions(options, query) : all;
  const selected = options.find((o) => o.value === value);

  const show = () => {
    setQuery("");
    setActive(Math.max(0, all.findIndex((o) => o.value === value)));
    setOpen(true);
  };
  const close = (refocus = true) => {
    setOpen(false);
    if (refocus) triggerRef.current?.focus();
  };
  const choose = (option: SelectOption | undefined) => {
    if (!option || option.disabled) return;
    onChange(option.value);
    close();
  };

  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const rect = triggerRef.current?.getBoundingClientRect();
      if (!rect) return;
      // visualViewport: what the on-screen keyboard leaves visible.
      const height = window.visualViewport?.height ?? window.innerHeight;
      const below = height - rect.bottom - 12;
      const above = rect.top - 12;
      const upward = below < 220 && above > below;
      setBox({
        left: rect.left,
        width: rect.width,
        ...(upward ? { bottom: window.innerHeight - rect.top + 4 } : { top: rect.bottom + 4 }),
        maxHeight: Math.max(160, Math.min(360, upward ? above : below)),
      });
    };
    place();
    const onScroll = (e: Event) => { if (!popoverRef.current?.contains(e.target as Node)) place(); };
    const onPointerDown = (e: Event) => {
      const target = e.target as Node;
      if (!popoverRef.current?.contains(target) && !triggerRef.current?.contains(target)) close(false);
    };
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", place);
    window.visualViewport?.addEventListener("resize", place);
    document.addEventListener("mousedown", onPointerDown, true);
    return () => {
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", place);
      window.visualViewport?.removeEventListener("resize", place);
      document.removeEventListener("mousedown", onPointerDown, true);
    };
  }, [open]);

  useEffect(() => {
    if (open) listRef.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView?.({ block: "nearest" });
  }, [open, active, box]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") { e.preventDefault(); setActive((i) => Math.min(visible.length - 1, i + 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setActive((i) => Math.max(0, i - 1)); }
    else if (e.key === "Enter") { e.preventDefault(); choose(visible[active]); }
    else if (e.key === "Tab") close();
    // Escape closes the list only, not the dialog it sits in.
    else if (e.key === "Escape") { e.preventDefault(); e.nativeEvent.stopImmediatePropagation(); close(); }
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        className={`vdm-input vdm-select-trigger ${className}`}
        onClick={() => (open ? close() : show())}
        onKeyDown={(e) => { if (!open && (e.key === "ArrowDown" || e.key === "ArrowUp")) { e.preventDefault(); show(); } }}
      >
        <span className={`block truncate ${selected ? "" : "text-vdm-textMuted"}`}>{selected?.label ?? (value || placeholder || "Select…")}</span>
      </button>
      {open && box && createPortal(
        <div
          ref={popoverRef}
          className="fixed flex flex-col overflow-hidden rounded-lg border border-vdm-border bg-vdm-surface shadow-xl"
          style={{ left: box.left, width: box.width, top: box.top, bottom: box.bottom, maxHeight: box.maxHeight, zIndex: Z_POPOVER }}
        >
          <div className="border-b border-vdm-border p-2">
            <input
              autoFocus
              className="vdm-input"
              role="combobox"
              aria-expanded
              aria-controls={`${id}-list`}
              aria-activedescendant={visible[active] ? `${id}-${active}` : undefined}
              aria-label={`Search${ariaLabel ? ` ${ariaLabel}` : ""}`}
              placeholder={`Search ${options.length} entries…`}
              value={query}
              onChange={(e) => { setQuery(e.target.value); setActive(0); }}
              onKeyDown={onKeyDown}
            />
          </div>
          <div ref={listRef} id={`${id}-list`} role="listbox" aria-label={ariaLabel} className="flex-1 overflow-y-auto overscroll-contain py-1">
            {visible.length === 0 && <div className="px-3 py-3 text-sm text-vdm-textMuted">{emptyText}</div>}
            {visible.map((option, index) => (
              <div
                key={option.value || "\u0000"}
                id={`${id}-${index}`}
                data-index={index}
                role="option"
                aria-selected={option.value === value}
                aria-disabled={option.disabled || undefined}
                className={`vdm-option ${index === active ? "bg-vdm-surfaceHover" : ""} ${option.value === value ? "text-vdm-accentHover" : option.disabled ? "text-vdm-textMuted/50" : "text-vdm-text"}`}
                onMouseMove={() => { if (index !== active) setActive(index); }}
                onClick={() => choose(option)}
              >
                {option.label}
              </div>
            ))}
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}
