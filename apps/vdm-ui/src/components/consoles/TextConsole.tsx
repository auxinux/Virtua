import { useEffect, useRef } from "react";
import { Terminal as XTerm } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { api } from "@/api/client";
import { consoleWsUrl } from "./consoleWsUrl";
import { tr } from "@/lib/i18n";

/** Text terminal of a guest, relayed by the VDM. */
export default function TextConsole({ ticketPath, onError }: { ticketPath: string; onError: (message: string | null) => void }) {
  const hostRef = useRef<HTMLDivElement>(null);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  useEffect(() => {
    onErrorRef.current(null);
    let disposed = false;
    let ws: WebSocket | null = null;
    let term: XTerm | null = null;
    let ro: ResizeObserver | null = null;
    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    void (async () => {
      try {
        const { ticket } = await api.post<{ ticket: string }>(ticketPath);
        if (disposed) return;
        const termHost = hostRef.current;
        if (!termHost) return;
        // NOT convertEol: the far end is a real PTY that already emits CRLF, and
        // forcing a carriage return on every LF garbles anything that moves the
        // cursor down without resetting the column (prompts, progress bars).
        term = new XTerm({ theme: { background: "#0b0e14", foreground: "#c1c2c5", cursor: "#228be6" }, fontFamily: "JetBrains Mono, Fira Code, monospace", fontSize: 14, cursorBlink: true, scrollback: 5000, convertEol: false });
        const fit = new FitAddon(); term.loadAddon(fit); term.open(termHost);
        /** Fit only once the host has a box, else xterm computes 0 cols. */
        const safeFit = () => {
          if (disposed || termHost.clientWidth === 0 || termHost.clientHeight === 0) return;
          try { fit.fit(); } catch { /* detached mid-measure */ }
        };
        const sendResize = () => {
          if (ws?.readyState === WebSocket.OPEN && term && term.cols > 0 && term.rows > 0) {
            ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
          }
        };
        safeFit();
        ws = new WebSocket(consoleWsUrl(ticket)); ws.binaryType = "arraybuffer";
        ws.onopen = () => {
          // The node spawns the PTY at a fixed 80x24. Without this first resize
          // the shell wraps at the wrong column for the whole session, which is
          // what makes the output look interleaved and unreadable.
          safeFit();
          sendResize();
          term?.write(`\x1b[32m${tr("Connected")}\x1b[0m\r\n`);
        };
        ws.onmessage = (ev) => {
          const raw = typeof ev.data === "string" ? ev.data : new TextDecoder().decode(ev.data as ArrayBuffer);
          try { const msg = JSON.parse(raw) as { type: string; data: string }; if (msg.type === "output") term?.write(msg.data); } catch { term?.write(raw); }
        };
        ws.onclose = (ev) => term?.write(`\r\n\x1b[31m${tr("Disconnected")}${ev.reason ? ": " + ev.reason : ""}\x1b[0m\r\n`);
        ws.onerror = () => term?.write(`\r\n\x1b[31m${tr("Connection error")}\x1b[0m\r\n`);
        term.onData((data) => { if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "input", data })); });
        term.onResize(() => sendResize());
        // Debounced: fullscreen toggles and window drags fire this in bursts and
        // every fit() reflows the whole buffer.
        ro = new ResizeObserver(() => {
          if (resizeTimer) clearTimeout(resizeTimer);
          resizeTimer = setTimeout(safeFit, 80);
        });
        ro.observe(termHost);
      } catch (e) { if (!disposed) onErrorRef.current(e instanceof Error ? e.message : tr("The console could not be opened")); }
    })();
    return () => {
      disposed = true;
      if (resizeTimer) clearTimeout(resizeTimer);
      ro?.disconnect();
      try { ws?.close(); } catch { /* noop */ }
      try { term?.dispose(); } catch { /* noop */ }
    };
  }, [ticketPath]);

  return <div ref={hostRef} className="h-full w-full bg-black p-2" />;
}
