import { useEffect, useRef } from "react";
import RFB from "@novnc/novnc/lib/rfb";
import { api } from "@/api/client";
import { consoleWsUrl } from "./consoleWsUrl";
import { tr } from "@/lib/i18n";

/** Graphical console of a VM (VNC), relayed by the VDM. */
export default function VncConsole({ ticketPath, onError }: { ticketPath: string; onError: (message: string | null) => void }) {
  const hostRef = useRef<HTMLDivElement>(null);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  useEffect(() => {
    onErrorRef.current(null);
    let disposed = false;
    let rfb: RFB | null = null;
    void (async () => {
      try {
        const { ticket, password } = await api.post<{ ticket: string; password?: string }>(ticketPath);
        if (disposed || !hostRef.current) return;
        rfb = new RFB(hostRef.current, consoleWsUrl(ticket), password ? { credentials: { password } } : {});
        // Scaled only: changing the VM's resolution cuts the last lines of a text console.
        rfb.scaleViewport = true; rfb.resizeSession = false; rfb.background = "#000";
        rfb.addEventListener("securityfailure", (event) => { if (!disposed) onErrorRef.current(tr("VNC security error: {{reason}}", { reason: (event as CustomEvent<{ reason?: string }>).detail?.reason ?? tr("authentication refused") })); });
        rfb.addEventListener("disconnect", (event) => { if (!disposed && !(event as CustomEvent<{ clean?: boolean }>).detail?.clean) onErrorRef.current(tr("The graphical console connection was interrupted")); });
      } catch (e) { if (!disposed) onErrorRef.current(e instanceof Error ? e.message : tr("The console could not be opened")); }
    })();
    return () => { disposed = true; try { rfb?.disconnect(); } catch { /* noop */ } };
  }, [ticketPath]);

  return <div ref={hostRef} className="h-full w-full bg-black" />;
}
