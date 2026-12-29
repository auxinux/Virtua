import React, { useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, X } from "lucide-react";

export type ToastKind = "success" | "error";
interface ToastEntry { id: number; kind: ToastKind; text: string; detail?: string }

const EVENT = "virtua-toast";
const LIFETIME_MS: Record<ToastKind, number> = { success: 4_000, error: 10_000 };
let nextId = 1;

/** Shows a short message whatever the page. Errors stay longer. */
export function toast(kind: ToastKind, text: string, detail?: string) {
  window.dispatchEvent(new CustomEvent<ToastEntry>(EVENT, { detail: { id: nextId++, kind, text, detail } }));
}

/** onError handler for a mutation without its own error display. */
export const toastError = (error: unknown) => toast("error", error instanceof Error ? error.message : String(error));

export function Toaster() {
  const [entries, setEntries] = useState<ToastEntry[]>([]);
  const dismiss = (id: number) => setEntries((list) => list.filter((entry) => entry.id !== id));

  useEffect(() => {
    const timers = new Set<number>();
    const onToast = (event: Event) => {
      const entry = (event as CustomEvent<ToastEntry>).detail;
      setEntries((list) => [...list.filter((e) => e.text !== entry.text || e.kind !== entry.kind), entry].slice(-4));
      const timer = window.setTimeout(() => { timers.delete(timer); dismiss(entry.id); }, LIFETIME_MS[entry.kind]);
      timers.add(timer);
    };
    window.addEventListener(EVENT, onToast);
    return () => {
      window.removeEventListener(EVENT, onToast);
      timers.forEach((timer) => window.clearTimeout(timer));
    };
  }, []);

  return (
    <div aria-live="polite" className="pointer-events-none fixed inset-x-3 bottom-[calc(4.5rem+env(safe-area-inset-bottom))] z-[80] flex flex-col items-end gap-2 lg:bottom-4 lg:left-auto lg:right-4">
      {entries.map((entry) => (
        <div key={entry.id} role={entry.kind === "error" ? "alert" : "status"} className="floating-panel pointer-events-auto flex w-full max-w-sm items-start gap-2.5 px-3 py-2.5 text-sm">
          {entry.kind === "error" ? <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-red-400" /> : <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-state-running" />}
          <div className="min-w-0 flex-1">
            <div className="text-text-100 [overflow-wrap:anywhere]">{entry.text}</div>
            {entry.detail && <div className="mt-0.5 text-xs text-text-400 [overflow-wrap:anywhere]">{entry.detail}</div>}
          </div>
          <button type="button" onClick={() => dismiss(entry.id)} className="p-0.5 text-text-500 hover:text-text-200" aria-label="×"><X className="h-4 w-4" /></button>
        </div>
      ))}
    </div>
  );
}
