import { Suspense, lazy, useEffect, useRef, useState } from "react";
import { tr } from "@/lib/i18n";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { RdpConsolePanel } from "@/components/RdpConsolePanel";

// Each protocol brings its own library (750 kB together): loaded when a console
// of that kind opens, not with the inventory page.
const TextConsole = lazy(() => import("@/components/consoles/TextConsole"));
const VncConsole = lazy(() => import("@/components/consoles/VncConsole"));
const SpiceConsole = lazy(() => import("@/components/SpiceConsole").then((m) => ({ default: m.SpiceConsole })));

type ConsoleType = "vms" | "lxc" | "docker";
export type ConsoleMode = "term" | "vnc" | "spice" | "rdp";

export function ConsoleModal({ open, onClose, type, node, name, title, mode, standalone = false }: {
  open: boolean; onClose: () => void; type: ConsoleType; node: string; name: string; title: string; mode: ConsoleMode; standalone?: boolean;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [fullscreen, setFullscreen] = useState(false);

  useEffect(() => {
    const changed = () => setFullscreen(document.fullscreenElement === panelRef.current);
    document.addEventListener("fullscreenchange", changed);
    return () => document.removeEventListener("fullscreenchange", changed);
  }, []);

  if (!open) return null;
  const label = mode === "vnc" ? tr("Graphical console") : mode === "spice" ? tr("SPICE console") : mode === "rdp" ? tr("RDP console") : tr("Terminal");
  const guest = `/api/vdm/${type}/${encodeURIComponent(node)}/${encodeURIComponent(name)}`;
  const openWindow = () => {
    const query = new URLSearchParams({ type, node, name, title, mode });
    const popup = window.open(`/console?${query}`, `vdm-console-${node}-${name}-${mode}`, "popup,width=1440,height=900,resizable=yes");
    if (!popup) { setError(tr("The browser blocked the console window: allow pop-ups for this site")); return; }
    if (!standalone) onClose();
  };
  const toggleFullscreen = async () => {
    // Refused outside a click, absent on iPhone.
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await panelRef.current?.requestFullscreen?.();
    } catch { setError(tr("Fullscreen was refused by the browser")); }
  };
  return (
    <div className={`${standalone ? "fixed inset-0" : "fixed inset-0 z-50 p-2 md:p-4"} flex items-center justify-center bg-black/80`} onMouseDown={(e) => { if (!standalone && e.target === e.currentTarget) onClose(); }}>
      <div ref={panelRef} className="vdm-card flex h-full w-full max-w-none flex-col overflow-hidden p-2 md:p-3">
        <div className="flex flex-wrap items-center justify-between gap-x-2 pb-1 sm:gap-y-2 sm:pb-2">
          <h3 className="min-w-0 truncate text-sm font-semibold text-vdm-text">{label} · {title} <span className="ml-2 font-mono text-xs text-vdm-textMuted">{node}</span></h3>
          <div className="flex items-center gap-1 sm:gap-2">
            {!standalone && <button className="vdm-btn-ghost text-xs" onClick={openWindow}>{tr("Open in a window")}</button>}
            <button className="vdm-btn-ghost text-xs" onClick={() => void toggleFullscreen()}>{fullscreen ? tr("Leave full screen") : tr("Full screen")}</button>
            <button className="vdm-btn-ghost text-xs" onClick={standalone ? () => window.close() : onClose}>{tr("Close")}</button>
          </div>
        </div>
        {error && <div className="mb-2 rounded-lg border border-vdm-danger/40 bg-vdm-danger/10 px-3 py-2 text-sm text-vdm-danger">{error}</div>}
        <div className="min-h-0 flex-1 overflow-hidden rounded-lg bg-black">
          <ErrorBoundary>
            <Suspense fallback={<div className="flex h-full items-center justify-center text-sm text-vdm-textMuted">{tr("Loading the console…")}</div>}>
              {mode === "vnc" ? <VncConsole ticketPath={`${guest}/vnc-ticket`} onError={setError} />
                : mode === "spice" ? <SpiceConsole ticketPath={`${guest}/spice-ticket`} />
                  : mode === "rdp" ? <RdpConsolePanel node={node} name={name} />
                    : <TextConsole ticketPath={`${guest}/console-ticket`} onError={setError} />}
            </Suspense>
          </ErrorBoundary>
        </div>
      </div>
    </div>
  );
}
