import React, { useEffect, useId, useRef, useState } from "react";
import ReactDOM from "react-dom";
import { useTranslation } from "react-i18next";
import { X } from "lucide-react";

interface ModalProps {
  open: boolean;
  onClose: () => void;
  title: string;
  children: React.ReactNode;
  size?: "sm" | "md" | "lg" | "xl";
  footer?: React.ReactNode;
}

const sizes = {
  sm: "max-w-sm",
  md: "max-w-md",
  lg: "max-w-lg",
  xl: "max-w-2xl",
};

const FOCUSABLE = "a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])";

/** Dialog; a sheet at the bottom of the screen on a phone. The body scrolls,
 *  the title and the buttons stay visible whatever the length of the form. */
export function Modal({ open, onClose, title, children, size = "md", footer }: ModalProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const { t } = useTranslation();
  // Callers pass inline functions: the effect below must not rerun for them.
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const before = document.activeElement as HTMLElement | null;
    const dialog = dialogRef.current;
    if (dialog && !dialog.contains(document.activeElement)) dialog.focus();
    const onKey = (event: KeyboardEvent) => {
      const dialogs = document.querySelectorAll("[data-modal]");
      if (dialogs[dialogs.length - 1] !== dialogRef.current) return; // a dialog above this one
      if (event.key === "Escape") closeRef.current();
      if (event.key !== "Tab" || !dialogRef.current) return;
      const items = Array.from(dialogRef.current.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => el.offsetParent !== null);
      if (!items.length) return;
      const edge = event.shiftKey ? items[0] : items[items.length - 1];
      if (document.activeElement === edge || !dialogRef.current.contains(document.activeElement)) {
        event.preventDefault();
        (event.shiftKey ? items[items.length - 1] : items[0]).focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      before?.focus?.();
    };
  }, [open]);

  if (!open) return null;

  return ReactDOM.createPortal(
    <div className="fixed inset-0 z-50 flex items-end justify-center sm:items-center sm:p-4">
      <div data-backdrop className="absolute inset-0 bg-black/70" onClick={onClose} />
      <div
        ref={dialogRef}
        data-modal
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className={`relative z-10 flex max-h-[92dvh] w-full flex-col rounded-t-2xl border border-surface-500 bg-surface-700 shadow-2xl outline-none animate-fade-in sm:max-h-[calc(100dvh-2rem)] sm:rounded-lg ${sizes[size]} max-sm:max-w-none`}
      >
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-surface-500 px-4 py-2.5">
          <h2 id={titleId} className="min-w-0 truncate text-sm font-semibold text-text-100">{title}</h2>
          <button type="button" onClick={onClose} className="icon-btn -mr-2" aria-label={t("tasks.close")}><X className="h-5 w-5" /></button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4">{children}</div>
        {footer && <div className="flex shrink-0 flex-wrap justify-end gap-2 border-t border-surface-500 px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">{footer}</div>}
      </div>
    </div>,
    document.body
  );
}

export interface ConfirmModalProps {
  open: boolean;
  onClose?: () => void;
  onCancel?: () => void;
  onConfirm: () => void;
  title: string;
  message: string;
  confirmLabel?: string;
  dangerous?: boolean;
  danger?: boolean;
  loading?: boolean;
  errorMessage?: string;
  /** Text to type before the button opens: for what cannot be undone. */
  requireText?: string;
  children?: React.ReactNode;
}

export function ConfirmModal({
  open,
  onClose,
  onCancel,
  onConfirm,
  title,
  message,
  confirmLabel,
  dangerous = false,
  danger = false,
  loading = false,
  errorMessage,
  requireText,
  children,
}: ConfirmModalProps) {
  const { t } = useTranslation();
  const [typed, setTyped] = useState("");
  // The caller's mutation keeps its last error: only show one raised since this dialog opened.
  const [tried, setTried] = useState(false);
  useEffect(() => { setTyped(""); setTried(false); }, [open, requireText]);
  const confirm = () => { setTried(true); onConfirm(); };
  const armed = !requireText || typed.trim() === requireText;
  const handleClose = onCancel ?? onClose ?? (() => {});
  const isDangerous = dangerous || danger;
  return (
    <Modal
      open={open}
      onClose={handleClose}
      title={title}
      size="sm"
      footer={
        <>
          <button onClick={handleClose} className="btn-secondary" disabled={loading}>{t("action.cancel")}</button>
          <button
            onClick={confirm}
            className={isDangerous ? "btn-danger" : "btn-primary"}
            disabled={loading || !armed}
          >
            {loading ? "…" : confirmLabel ?? t("action.confirm")}
          </button>
        </>
      }
    >
      <div className="space-y-3">
        <p className="text-sm text-text-300 [overflow-wrap:anywhere]">{message}</p>
        {children}
        {requireText && (
          <label className="block space-y-1.5 text-sm text-text-300">
            <span>{t("modal.typeToConfirm")} <strong className="select-all font-mono text-text-100 [overflow-wrap:anywhere]">{requireText}</strong></span>
            <input
              className="input"
              value={typed}
              onChange={(event) => setTyped(event.target.value)}
              onKeyDown={(event) => { if (event.key === "Enter" && armed && !loading) confirm(); }}
              autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false}
            />
          </label>
        )}
        {errorMessage && tried && !loading && (
          <p className="text-sm text-red-300 border border-red-900/60 bg-red-950/30 rounded px-3 py-2">
            {errorMessage}
          </p>
        )}
      </div>
    </Modal>
  );
}
