import React, { forwardRef, useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { Check, ChevronDown, Search, X } from "lucide-react";
import { useAnchor } from "./useAnchor";
import { usePhone } from "../../utils/useMediaQuery";

interface OptionEntry {
  index: number;
  label: string;
  group?: string;
  disabled: boolean;
  /** Label without accents or case, for the filter. */
  haystack: string;
}

export interface SelectProps extends React.SelectHTMLAttributes<HTMLSelectElement> {
  /** Filter field. By default it appears past SEARCH_THRESHOLD options. */
  searchable?: boolean;
}

const SEARCH_THRESHOLD = 8;

const fold = (text: string) => text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

function readOptions(native: HTMLSelectElement): OptionEntry[] {
  return Array.from(native.options)
    .filter((option) => !option.hidden)
    .map((option) => {
      const parent = option.parentElement;
      const group = parent instanceof HTMLOptGroupElement ? parent.label : undefined;
      return {
        index: option.index,
        label: option.text,
        group,
        disabled: option.disabled || (parent instanceof HTMLOptGroupElement && parent.disabled),
        haystack: fold(`${option.text} ${group ?? ""}`),
      };
    });
}

/**
 * Drop-in replacement for <select>: same props, same <option>/<optgroup>
 * children, same change event (`e.target.value`).
 *
 * The real <select> stays in the DOM, out of sight, as the source of truth: it
 * carries the value, the form name and `required`, and choosing an entry fires
 * its native change event. Only the presentation is ours — a filterable list
 * anchored to the field, or a sheet with large targets on a phone.
 */
export const Select = forwardRef<HTMLSelectElement, SelectProps>(function Select(
  { className = "select", searchable, children, disabled, id, title, "aria-label": ariaLabel, ...rest },
  forwardedRef,
) {
  const { t } = useTranslation();
  const phone = usePhone();
  const listId = useId();
  const nativeRef = useRef<HTMLSelectElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const typed = useRef({ text: "", at: 0 });
  const [open, setOpen] = useState(false);
  const [options, setOptions] = useState<OptionEntry[]>([]);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(-1);
  const [shown, setShown] = useState({ index: -1, label: "", fieldLabel: "" });

  useImperativeHandle(forwardedRef, () => nativeRef.current!, []);

  // Runs after every render on purpose: the options come from arbitrary
  // children, and the native element is the only place where they are resolved.
  useLayoutEffect(() => {
    const native = nativeRef.current;
    if (!native) return;
    const before = native.parentElement?.previousElementSibling;
    const fieldLabel = ariaLabel
      ?? triggerRef.current?.labels?.[0]?.querySelector("span")?.textContent
      ?? (before instanceof HTMLLabelElement ? before.textContent : null)
      ?? title ?? "";
    const next = { index: native.selectedIndex, label: native.selectedOptions[0]?.text ?? "", fieldLabel: fieldLabel.trim() };
    setShown((prev) => (prev.index === next.index && prev.label === next.label && prev.fieldLabel === next.fieldLabel ? prev : next));
    if (open) {
      const fresh = readOptions(native);
      setOptions((prev) => (prev.length === fresh.length && prev.every((o, i) => o.label === fresh[i].label && o.disabled === fresh[i].disabled) ? prev : fresh));
    }
  });

  const close = useCallback((refocus = false) => {
    setOpen(false);
    setQuery("");
    if (refocus) triggerRef.current?.focus();
  }, []);
  const position = useAnchor(open && !phone, triggerRef, close, { minWidth: 200, wantedHeight: 340 });

  const openList = useCallback(() => {
    const native = nativeRef.current;
    if (!native || disabled) return;
    setOptions(readOptions(native));
    setActive(native.selectedIndex);
    setQuery("");
    setOpen(true);
  }, [disabled]);

  const withSearch = searchable ?? options.length > SEARCH_THRESHOLD;
  const visible = useMemo(() => {
    const words = fold(query).split(/\s+/).filter(Boolean);
    return words.length ? options.filter((o) => words.every((word) => o.haystack.includes(word))) : options;
  }, [options, query]);

  // Keep a highlighted entry that exists in the filtered list.
  useEffect(() => {
    if (!open) return;
    if (!visible.some((o) => o.index === active && !o.disabled)) {
      setActive(visible.find((o) => !o.disabled)?.index ?? -1);
    }
  }, [open, visible, active]);

  const isPlaced = phone || position !== null;
  useEffect(() => {
    if (!open || !isPlaced) return;
    document.getElementById(`${listId}-${active}`)?.scrollIntoView({ block: "nearest" });
  }, [open, active, listId, isPlaced]);

  const choose = useCallback((index: number) => {
    const native = nativeRef.current;
    close(true);
    if (!native || native.selectedIndex === index) return;
    native.selectedIndex = index;
    native.dispatchEvent(new Event("change", { bubbles: true }));
  }, [close]);

  useEffect(() => {
    if (!open || !isPlaced) return;
    // On a phone, focusing the filter would raise the keyboard over the list.
    if (withSearch && !phone) searchRef.current?.focus();
    else panelRef.current?.focus();
  }, [open, isPlaced, withSearch, phone]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Element;
      if (panelRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      close();
      // Beside a dialog, this click only leaves the list: the backdrop must not
      // take it as "close the dialog", which would lose the form.
      if (target.hasAttribute("data-backdrop")) {
        const swallow = (click: MouseEvent) => click.stopPropagation();
        window.addEventListener("click", swallow, { capture: true, once: true });
        window.setTimeout(() => window.removeEventListener("click", swallow, true), 600);
      }
    };
    // Capture phase on window: Escape must close the list, not the dialog
    // underneath, and Enter must not submit the form.
    const onKey = (event: KeyboardEvent) => {
      const enabled = visible.filter((o) => !o.disabled);
      const at = enabled.findIndex((o) => o.index === active);
      const go = (next: number) => { if (enabled.length) setActive(enabled[Math.max(0, Math.min(enabled.length - 1, next))].index); };
      switch (event.key) {
        case "Escape": close(true); break;
        case "ArrowDown": go(at + 1); break;
        case "ArrowUp": go(at - 1); break;
        case "PageDown": go(at + 8); break;
        case "PageUp": go(at - 8); break;
        case "Home": if (withSearch && query) return; go(0); break;
        case "End": if (withSearch && query) return; go(enabled.length - 1); break;
        case "Enter": if (active >= 0) choose(active); break;
        case "Tab": close(true); return; // from the field, Tab goes on to the next one
        default: {
          if (withSearch || event.key.length !== 1 || event.ctrlKey || event.metaKey || event.altKey) return;
          const now = Date.now();
          typed.current = { text: (now - typed.current.at < 700 ? typed.current.text : "") + fold(event.key), at: now };
          const hit = enabled.find((o) => fold(o.label).startsWith(typed.current.text));
          if (hit) setActive(hit.index);
        }
      }
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open, visible, active, withSearch, query, close, choose]);

  const onTriggerKeyDown = (event: React.KeyboardEvent) => {
    if (open) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      openList();
    }
  };

  const panel = open && isPlaced ? (
    <div
      ref={panelRef}
      tabIndex={-1}
      style={phone ? undefined : { left: position!.left, top: position!.top, bottom: position!.bottom, width: position!.width, maxHeight: position!.maxHeight }}
      className={phone ? "sheet-panel" : "floating-panel fixed z-[70] flex flex-col"}
      // The portal still bubbles React events to the field's ancestors
      // (clickable rows, forms): the list is nobody else's business.
      onClick={(event) => event.stopPropagation()}
    >
      {phone && (
        <div className="flex items-center justify-between gap-3 px-4 pt-3 pb-2">
          <span className="text-sm font-semibold text-text-100 truncate">{shown.fieldLabel || t("select.choose")}</span>
          <button type="button" className="icon-btn" onClick={() => close(true)} aria-label={t("tasks.close")}><X className="w-5 h-5" /></button>
        </div>
      )}
      {withSearch && (
        <div className="relative border-b border-surface-500 p-2">
          <Search className="absolute left-4 top-1/2 h-4 w-4 -translate-y-1/2 text-text-500" />
          <input
            ref={searchRef}
            type="text"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t("select.filter")}
            aria-label={t("select.filter")}
            aria-controls={listId}
            aria-activedescendant={active >= 0 ? `${listId}-${active}` : undefined}
            autoComplete="off"
            className="input !py-1.5 !pl-8"
          />
        </div>
      )}
      <div id={listId} role="listbox" aria-label={shown.fieldLabel || undefined} className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1">
        {visible.length === 0 && <div className="px-3 py-4 text-center text-sm text-text-500">{t("select.none")}</div>}
        {visible.map((option, position) => (
          <React.Fragment key={option.index}>
            {option.group && option.group !== visible[position - 1]?.group && (
              <div className="px-2.5 pb-1 pt-2.5 text-2xs font-semibold text-text-500">{option.group}</div>
            )}
            <div
              id={`${listId}-${option.index}`}
              role="option"
              aria-selected={option.index === shown.index}
              aria-disabled={option.disabled || undefined}
              onPointerMove={() => { if (!option.disabled && active !== option.index) setActive(option.index); }}
              onClick={() => { if (!option.disabled) choose(option.index); }}
              className={`flex min-h-[2.75rem] cursor-pointer items-center gap-2 rounded px-2.5 py-1.5 text-sm sm:min-h-[2.125rem] ${
                option.disabled ? "cursor-not-allowed text-text-500 opacity-60"
                  : option.index === active ? "bg-surface-600 text-text-100" : "text-text-200"
              }`}
            >
              <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{option.label || "\u00a0"}</span>
              {option.index === shown.index && <Check className="h-4 w-4 shrink-0 text-accent-blue-light" />}
            </div>
          </React.Fragment>
        ))}
      </div>
    </div>
  ) : null;

  return (
    <span className="contents">
      <button
        ref={triggerRef}
        id={id}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-label={shown.fieldLabel ? `${shown.fieldLabel}: ${shown.label}` : undefined}
        title={title ?? (shown.label.length > 24 ? shown.label : undefined)}
        disabled={disabled}
        onClick={() => (open ? close() : openList())}
        onKeyDown={onTriggerKeyDown}
        className={`${className} select-trigger ${open ? "!border-accent-blue" : ""}`}
      >
        <span className="min-w-0 flex-1 truncate text-left">{shown.label || "\u00a0"}</span>
        <ChevronDown className={`h-4 w-4 shrink-0 text-text-400 transition-transform ${open ? "rotate-180" : ""}`} />
      </button>
      <select
        {...rest}
        ref={nativeRef}
        disabled={disabled}
        tabIndex={-1}
        aria-hidden="true"
        className="native-select"
        // Reached only by form validation: show the visible field instead.
        onFocus={() => triggerRef.current?.focus()}
      >
        {children}
      </select>
      {panel && createPortal(
        phone ? <div className="sheet-backdrop" onClick={(event) => { event.stopPropagation(); close(); }}>{panel}</div> : panel,
        document.body,
      )}
    </span>
  );
});
