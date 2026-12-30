import { useEffect, useRef, useState } from "react";
import { tr } from "@/lib/i18n";
import { createPortal } from "react-dom";
import { Z_MODAL } from "@/components/ui/ContextMenu";

// ── Icon ────────────────────────────────────────────────────────────────────
function Icon({ path, className = "w-4 h-4" }: { path: string; className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5}>
      <path strokeLinecap="round" strokeLinejoin="round" d={path} />
    </svg>
  );
}

const ICONS = {
  warning: "M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126ZM12 15.75h.007v.008H12v-.008Z",
  info: "m11.25 11.25.041-.02a.75.75 0 0 1 1.063.852l-.708 2.836a.75.75 0 0 0 1.063.853l.041-.021M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Zm-9-3.75h.008v.008H12V8.25Z",
};

// ── Modal (base) ────────────────────────────────────────────────────────────
/** Open dialogs, the last one on top: only that one reacts to Escape and Tab. */
const openModals: symbol[] = [];

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function Modal({ open, onClose, children, maxWidth = "max-w-md", closeOnBackdrop = true, className = "p-4 sm:p-5 space-y-4", label }: {
  open: boolean; onClose: () => void; children: React.ReactNode; maxWidth?: string;
  /** Off for long forms: a tap beside the dialog would throw away what was typed. */
  closeOnBackdrop?: boolean;
  /** Padding and spacing of the panel. */
  className?: string;
  label?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const id = Symbol("modal");
    openModals.push(id);
    const before = document.activeElement as HTMLElement | null;
    // autoFocus fields have already taken the focus.
    if (!ref.current?.contains(document.activeElement)) ref.current?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (openModals[openModals.length - 1] !== id) return;
      if (e.key === "Escape") { closeRef.current(); return; }
      const panel = ref.current;
      // Focus outside the panel: a list opened from one of its fields.
      if (e.key !== "Tab" || !panel?.contains(document.activeElement)) return;
      const items = [...panel.querySelectorAll<HTMLElement>(FOCUSABLE)];
      if (items.length === 0) { e.preventDefault(); return; }
      const first = items[0], last = items[items.length - 1];
      if (e.shiftKey && (document.activeElement === first || document.activeElement === panel)) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      openModals.splice(openModals.indexOf(id), 1);
      if (before?.isConnected) before.focus({ preventScroll: true });
    };
  }, [open]);

  if (!open) return null;
  // Portalled on <body> with an explicit z-index above the context-menu layer:
  // a dialog opened from a context menu entry must always paint on top, no
  // matter which clipped/stacking ancestor the trigger lived in.
  return createPortal(
    <div
      data-backdrop
      className="fixed inset-0 flex items-center justify-center bg-black/60 p-2 sm:p-4"
      style={{ zIndex: Z_MODAL }}
      // The right-click must not reach the row this dialog was opened from (React
      // events cross portals); the app-wide Copy/Paste menu still opens.
      onContextMenu={(e) => e.stopPropagation()}
      onMouseDown={(e) => { if (closeOnBackdrop && e.target === e.currentTarget) onClose(); }}
    >
      <div ref={ref} role="dialog" aria-modal="true" aria-label={label} tabIndex={-1} className={`vdm-card vdm-modal w-full ${maxWidth} ${className}`}>
        {children}
      </div>
    </div>,
    document.body,
  );
}

// ── ConfirmDialog (replaces native confirm()) ──────────────────────────────
export function ConfirmDialog({ open, title, message, confirmLabel = tr("Confirm"), tone = "danger", onConfirm, onClose }: {
  open: boolean; title: string; message: React.ReactNode;
  confirmLabel?: string; tone?: "danger" | "primary" | "warning";
  onConfirm: () => void; onClose: () => void;
}) {
  const btnCls = { danger: "vdm-btn-danger", primary: "vdm-btn-primary", warning: "vdm-btn-warning" }[tone];
  return (
    <Modal open={open} onClose={onClose} maxWidth="max-w-sm">
      <div className="flex items-start gap-3">
        <div className={`mt-0.5 w-8 h-8 rounded-lg flex items-center justify-center flex-shrink-0 ${tone === "danger" ? "bg-vdm-danger/10 text-vdm-danger" : tone === "warning" ? "bg-vdm-warning/10 text-vdm-warning" : "bg-vdm-accent/10 text-vdm-accent"}`}>
          <Icon path={tone === "primary" ? ICONS.info : ICONS.warning} className="w-4 h-4" />
        </div>
        <div className="flex-1 min-w-0">
          <h3 className="text-base font-semibold text-vdm-text break-words">{title}</h3>
          <div className="text-sm text-vdm-textMuted mt-1 break-words">{message}</div>
        </div>
      </div>
      <div className="flex gap-2 justify-end">
        <button className="vdm-btn-ghost" onClick={onClose}>{tr("Cancel")}</button>
        <button className={btnCls} onClick={onConfirm}>{confirmLabel}</button>
      </div>
    </Modal>
  );
}

// ── PromptDialog (replaces native prompt()) ────────────────────────────────
export function PromptDialog({ open, title, label, placeholder, confirmLabel = "OK", onSubmit, onClose }: {
  open: boolean; title: string; label?: string; placeholder?: string;
  confirmLabel?: string; onSubmit: (value: string) => void; onClose: () => void;
}) {
  const [value, setValue] = useState("");
  useEffect(() => { if (open) setValue(""); }, [open]);
  return (
    <Modal open={open} onClose={onClose} maxWidth="max-w-sm">
      <h3 className="text-base font-semibold text-vdm-text">{title}</h3>
      {label && <label className="vdm-label">{label}</label>}
      <input
        autoFocus
        className="vdm-input"
        value={value}
        placeholder={placeholder}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Enter" && value.trim()) onSubmit(value.trim()); }}
      />
      <div className="flex gap-2 justify-end">
        <button className="vdm-btn-ghost" onClick={onClose}>{tr("Cancel")}</button>
        <button className="vdm-btn-primary" disabled={!value.trim()} onClick={() => onSubmit(value.trim())}>{confirmLabel}</button>
      </div>
    </Modal>
  );
}
