import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { useEffect, useRef } from "react";
import { errorText } from "@/api/errors";
import { useLanguage } from "@/i18n";
import { fetchConsoleTicket, isStoppedState } from "./consoleSession";
import type { VirtuaResource } from "@/types";
import "@xterm/xterm/css/xterm.css";

export function TextConsole({ resource }: { resource: VirtuaResource }) {
  const terminalHostRef = useRef<HTMLDivElement | null>(null);
  const { t } = useLanguage();
  const stopped = isStoppedState(resource.state);

  useEffect(() => {
    const host = terminalHostRef.current;
    if (!host) return;

    host.innerHTML = "";
    let disposed = false;
    let socket: WebSocket | null = null;

    const terminal = new Terminal({
      cursorBlink: true,
      convertEol: true,
      fontFamily: "SFMono-Regular, Menlo, Monaco, Consolas, monospace",
      fontSize: 13,
      lineHeight: 1.2,
      theme: {
        background: "#05070a",
        foreground: "#dce7f3",
        cursor: "#2384e8",
        selectionBackground: "#1f6feb55",
        black: "#0b0f14",
        blue: "#2384e8",
        cyan: "#29b6c7",
        green: "#37b26c",
        red: "#ed5f5f",
        white: "#edf2f7",
        yellow: "#d49b24",
      },
    });
    const fitAddon = new FitAddon();

    terminal.loadAddon(fitAddon);
    terminal.open(host);
    // fit() throws when the host has not been laid out yet (hidden tab,
    // zero-height flex parent) and the exception used to take the page down.
    const fit = () => {
      try {
        fitAddon.fit();
      } catch {
        // Nothing to fit to yet; the ResizeObserver will retry.
      }
    };
    fit();
    terminal.focus();

    const line = (color: 31 | 32, text: string) => terminal.write(`\r\n\x1b[${color}m${text}\x1b[0m\r\n`);
    // A shell that ended is not reopened by itself (after `exit`, it would
    // never stay closed): Enter opens a new one.
    let closed = false;

    const open = async () => {
      closed = false;
      terminal.writeln(`${t("screen.text_opening")} ${resource.kind.toUpperCase()} ${resource.displayName}...`);
      try {
        const ticket = await fetchConsoleTicket(resource, "text");
        if (disposed) return;
        const opened = new WebSocket(ticket.url);
        socket = opened;
        opened.onopen = () => {
          line(32, t("console.connected"));
          // Its size was never sent: the terminal took it before the socket
          // was open, and full-screen programs drew for 80x24.
          opened.send(JSON.stringify({ type: "resize", cols: terminal.cols, rows: terminal.rows }));
        };
        opened.onmessage = (event) => {
          if (typeof event.data !== "string") return;
          try {
            const message = JSON.parse(event.data) as { type?: string; data?: string } | null;
            if (message?.type === "output" && typeof message.data === "string") {
              terminal.write(message.data);
              return;
            }
          } catch {
            // Some console transports may send raw text.
          }
          terminal.write(event.data);
        };
        opened.onclose = (event) => {
          if (disposed) return;
          closed = true;
          const why = [event.code ? `code ${event.code}` : "", event.reason].filter(Boolean).join(" / ");
          line(31, `${t("screen.text_closed")}${why ? ` (${why})` : ""}. ${t("screen.text_reopen")}`);
        };
      } catch (error) {
        if (disposed) return;
        closed = true;
        line(31, `${errorText(error, t("screen.failed"))} ${t("screen.text_reopen")}`);
      }
    };

    if (stopped) terminal.writeln(t("screen.text_stopped"));
    else void open();

    const dataDisposable = terminal.onData((data) => {
      if (socket?.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: "input", data }));
      } else if (closed && data.includes("\r")) {
        void open();
      }
    });

    const resizeDisposable = terminal.onResize(({ cols, rows }) => {
      if (socket?.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: "resize", cols, rows }));
      }
    });

    const resizeObserver = new ResizeObserver(fit);
    resizeObserver.observe(host);

    return () => {
      disposed = true;
      resizeObserver.disconnect();
      socket?.close();
      dataDisposable.dispose();
      resizeDisposable.dispose();
      terminal.dispose();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resource.id, stopped]);

  return <div ref={terminalHostRef} className="h-full min-h-0 overflow-hidden rounded-b bg-[#05070a] p-2" />;
}
