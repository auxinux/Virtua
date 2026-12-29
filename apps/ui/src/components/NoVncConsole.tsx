import React, { useEffect, useRef, useState } from "react";
import RFB from "@novnc/novnc/lib/rfb";
import { useTranslation } from "react-i18next";
import { Keyboard } from "lucide-react";
import { apiPost } from "../api/client";
import { useMediaQuery } from "../utils/useMediaQuery";
import { ConsoleStatus } from "./ConsoleStatus";

interface NoVncConsoleProps {
  ticketPath: string;
  className?: string;
  bare?: boolean;
  /** Let the console change the VM's resolution (see AdaptResolution). The picture is always scaled to fit. */
  adapt?: boolean;
}

type RfbInstance = RFB & {
  viewOnly: boolean;
  clipViewport: boolean;
  scaleViewport: boolean;
  resizeSession: boolean;
  focus: (options?: FocusOptions) => void;
  sendCredentials?: (credentials: { password?: string }) => void;
  sendKey: (keysym: number, code?: string | null, down?: boolean) => void;
  sendCtrlAltDel: () => void;
};

/** What noVNC keeps to itself: it can only ask for the size of the window. */
interface RfbInternals { _sock: unknown; _supportsSetDesktopSize: boolean; _screenID: number; _screenFlags: number }
type Size = { width: number; height: number };
const setDesktopSize = (rfb: RfbInstance, size: Size) => {
  const inner = rfb as unknown as RfbInternals;
  const { messages } = RFB as unknown as { messages?: { setDesktopSize?: (sock: unknown, w: number, h: number, id: number, flags: number) => void } };
  if (inner._supportsSetDesktopSize) messages?.setDesktopSize?.(inner._sock, size.width, size.height, inner._screenID, inner._screenFlags);
};

/** Waits between automatic reconnections; after the last one, only the button. */
const RETRY_MS = [1_000, 2_000, 4_000, 8_000, 15_000];
const KEY = { backspace: 0xff08, tab: 0xff09, enter: 0xff0d, escape: 0xff1b };
/** X11 keysym of a character: Latin-1 as is, the rest in the Unicode range. */
const keysym = (char: string) => { const code = char.codePointAt(0)!; return code < 0x100 ? code : 0x01000000 | code; };

/** Without a physical keyboard: calls up the phone's, plus the keys it lacks. */
function TouchKeys({ rfb }: { rfb: React.RefObject<RfbInstance | null> }) {
  const { t } = useTranslation();
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const send = (key: number) => rfb.current?.sendKey(key, null);
  const button = "min-h-[2.5rem] rounded bg-black/70 px-3 text-xs font-medium text-white active:bg-black";
  return (
    <div className="absolute inset-x-2 bottom-2 flex justify-center gap-1.5">
      <button type="button" className={button} onClick={() => inputRef.current?.focus()} aria-label={t("console.keyboard")}><Keyboard className="h-4 w-4" /></button>
      <button type="button" className={button} onClick={() => send(KEY.escape)}>Esc</button>
      <button type="button" className={button} onClick={() => send(KEY.tab)}>Tab</button>
      <button type="button" className={button} onClick={() => rfb.current?.sendCtrlAltDel()}>{t("console.ctrlAltDel")}</button>
      <textarea
        ref={inputRef}
        className="pointer-events-none absolute bottom-0 left-0 h-px w-px resize-none opacity-0"
        aria-label={t("console.keyboard")}
        autoCapitalize="off" autoComplete="off" autoCorrect="off" spellCheck={false}
        // One character is always there: a phone reports no "delete" from an empty field.
        defaultValue=" "
        onInput={(event) => {
          const native = event.nativeEvent as InputEvent;
          if (native.inputType === "deleteContentBackward") send(KEY.backspace);
          else if (native.inputType === "insertLineBreak") send(KEY.enter);
          else for (const char of native.data ?? "") send(keysym(char));
          event.currentTarget.value = " ";
          event.currentTarget.setSelectionRange(1, 1);
        }}
      />
    </div>
  );
}

export function NoVncConsole({ ticketPath, className = "", bare = false, adapt = false }: NoVncConsoleProps) {
  const { t } = useTranslation();
  const touch = useMediaQuery("(pointer: coarse)");
  const containerRef = useRef<HTMLDivElement>(null);
  const rfbRef = useRef<RfbInstance | null>(null);
  const reconnectRef = useRef<() => void>(() => undefined);
  const adaptRef = useRef(adapt);
  /** Resolution of the VM before this console changed it. */
  const originalRef = useRef<Size | null>(null);
  const [status, setStatus] = useState<{ text: string; lost?: boolean } | null>(() => ({ text: t("msg.connectionConnecting") }));

  useEffect(() => {
    let disposed = false;
    let timer: number | undefined;
    let attempt = 0;

    const later = (ms: number, action: () => void) => {
      window.clearTimeout(timer);
      timer = window.setTimeout(action, ms);
    };

    /** A dropped connection (network change, host restart) comes back on its own;
     *  a refused password or a closed session waits for the user. */
    const lost = (text: string, retry: boolean, reason?: string) => {
      if (disposed) return;
      window.clearTimeout(timer); // "Connected" would otherwise hide this message
      if (retry && attempt < RETRY_MS.length) {
        setStatus({ text: reason ? `${reason} — ${t("console.reconnecting")}` : t("console.reconnecting") });
        later(RETRY_MS[attempt++], () => void connect());
      } else {
        setStatus({ text, lost: true });
      }
    };

    const disconnectCurrent = () => {
      const current = rfbRef.current;
      rfbRef.current = null;
      current?.disconnect();
    };

    const connect = async () => {
      disconnectCurrent();
      let ticket: { url: string; password?: string };
      try {
        ticket = await apiPost<{ url: string; password?: string }>(ticketPath);
      } catch (error) {
        const reason = error instanceof Error ? error.message : t("msg.connectionFailed");
        lost(reason, attempt > 0, reason);
        return;
      }
      if (disposed || !containerRef.current) return;
      const { url, password } = ticket;
      let refused = false;

      const rfb = new RFB(containerRef.current, url, {
        wsProtocols: ["binary"],
        credentials: password ? { password } : undefined,
      }) as RfbInstance;
      rfb.viewOnly = false;
      rfb.scaleViewport = true;
      rfb.resizeSession = adaptRef.current;
      rfb.background = "#000";
      rfb.qualityLevel = 7;
      rfb.compressionLevel = 2;
      // The guest cursor is drawn locally by noVNC (cursor pseudo-encoding),
      // so it follows the mouse with no round-trip. Do NOT force
      // `cursor: none` on the canvas: that hid this local cursor whenever the
      // DOM changed, leaving only the guest-side pointer, which lags by a full
      // network round-trip and made the whole console feel slow.

      rfb.addEventListener("connect", () => {
        if (rfbRef.current !== rfb) return;
        const canvas = containerRef.current?.querySelector("canvas");
        if (canvas) originalRef.current ??= { width: canvas.width, height: canvas.height };
        setStatus({ text: t("msg.connectionConnected") });
        // Back to the first delay only once the session has held for a while.
        later(1_200, () => { setStatus(null); later(10_000, () => { attempt = 0; }); });
        if (!touch) rfb.focus();
      });
      rfb.addEventListener("disconnect", () => {
        if (rfbRef.current !== rfb) return; // replaced, or the page was left
        rfbRef.current = null;
        if (refused) lost(t("msg.connectionSecurityFailure"), false);
        // noVNC calls every close of an open session "clean", a network cut too.
        else lost(t("msg.connectionLost"), true);
      });
      rfb.addEventListener("securityfailure", () => { refused = true; });
      rfb.addEventListener("credentialsrequired", () => {
        if (password && rfb.sendCredentials) {
          rfb.sendCredentials({ password });
          return;
        }
        refused = true;
        rfb.disconnect();
      });
      rfbRef.current = rfb;
    };

    reconnectRef.current = () => {
      attempt = 0;
      setStatus({ text: t("msg.connectionConnecting") });
      void connect();
    };
    setStatus({ text: t("msg.connectionConnecting") });
    void connect();
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      disconnectCurrent();
    };
  }, [t, ticketPath, touch]);

  useEffect(() => {
    if (adaptRef.current === adapt) return;
    adaptRef.current = adapt;
    const rfb = rfbRef.current;
    if (!rfb) return;
    rfb.resizeSession = adapt;
    // A text console left on the smaller screen would stay cut.
    if (!adapt && originalRef.current) setDesktopSize(rfb, originalRef.current);
  }, [adapt]);

  return (
    <div className={`relative h-full min-h-[240px] overflow-hidden bg-black ${bare ? "" : "rounded-lg"} ${className}`}>
      <div ref={containerRef} className="h-full w-full" />
      {touch && !status?.lost && <TouchKeys rfb={rfbRef} />}
      {status && <ConsoleStatus text={status.text} onReconnect={status.lost ? () => reconnectRef.current() : undefined} />}
    </div>
  );
}
