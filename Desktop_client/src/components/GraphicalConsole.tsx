import type RFB from "@novnc/novnc";
import type { SpiceMainConn } from "spice-client";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { EyeOff, Maximize2, MousePointer2, Pin, RotateCcw, Send, Volume2 } from "lucide-react";
import type { MouseEvent as ReactMouseEvent, ReactNode } from "react";
import { useEffect, useId, useRef, useState } from "react";
import { localVirtua } from "@/api/localVirtua";
import { setConsolePrefs, useConsolePrefs } from "@/consolePrefs";
import { virtuaClient } from "@/api/virtuaClient";
import { errorText } from "@/api/errors";
import { useLanguage } from "@/i18n";
import { Reconnection, fetchConsoleTicket, isStoppedState } from "./consoleSession";
import type { DesktopConsoleTicketResponse, PowerAction, VirtuaResource } from "@/types";

// Each protocol is fetched when a machine first needs it.
const loadVnc = () => import("@novnc/novnc").then((m) => m.default);
const loadSpice = () => Promise.all([import("spice-client"), import("./spiceAudioFallback")]).then(([spice, audio]) => {
  audio.installSpiceAudioFallback();
  return { ...spice, resumeSpiceAudio: audio.resumeSpiceAudio };
});

type RfbInstance = RFB & {
  viewOnly: boolean;
  clipViewport: boolean;
  scaleViewport: boolean;
  resizeSession: boolean;
  focus: (options?: FocusOptions) => void;
};

/**
 * spice-html5 removes its canvases from `document.getElementById(screen_id)`
 * when it stops. Once React has taken the console out of the page (leaving
 * the console, switching VM or protocol) that element is gone, `stop()`
 * throws "null is not an object (…removeChild)" and the whole page fell
 * into the error screen. The connection is closed either way.
 */
function stopSpice(conn: SpiceMainConn | null) {
  if (!conn) return;
  try {
    conn.stop();
  } catch {
    // Its DOM is already gone: nothing left to tear down.
  }
}

function ConsoleButton({
  label,
  icon: Icon,
  disabled,
  onClick,
}: {
  label: string;
  icon: typeof MousePointer2;
  disabled?: boolean;
  onClick?: () => void;
}) {
  return (
    <button
      disabled={disabled}
      onClick={onClick}
      className="inline-flex h-8 items-center gap-2 rounded border border-virtua-border px-3 text-xs text-virtua-muted transition-colors hover:bg-virtua-panelHover hover:text-virtua-text disabled:cursor-not-allowed disabled:opacity-35"
    >
      <Icon className="h-3.5 w-3.5" />
      {label}
    </button>
  );
}

function CloudGraphicalConsole({
  resource,
  runResourceAction = (resourceId, action) => virtuaClient.runAction(resourceId, action),
  onChanged,
  toolbarExtras,
}: {
  resource: VirtuaResource;
  runResourceAction?: (resourceId: string, action: PowerAction) => Promise<unknown>;
  onChanged?: () => void | Promise<void>;
  toolbarExtras?: ReactNode;
}) {
  const { autoHideActions } = useConsolePrefs();
  const { t } = useLanguage();
  const stopped = isStoppedState(resource.state);
  const rawId = useId().replace(/[:]/g, "");
  const screenId = `virtua-console-screen-${rawId}`;
  const shellRef = useRef<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const rfbRef = useRef<RfbInstance | null>(null);
  const spiceRef = useRef<SpiceMainConn | null>(null);
  const statusTimerRef = useRef<number | null>(null);
  const toolbarTimerRef = useRef<number | null>(null);
  const resizeTimerRef = useRef<number | null>(null);
  const [status, setStatus] = useState(t("screen.connecting"));
  const [statusVisible, setStatusVisible] = useState(true);
  const [isConnected, setConnected] = useState(false);
  /** Lost for good, or refused: the button that tries again. */
  const [canReopen, setCanReopen] = useState(false);
  const [protocol, setProtocol] = useState<"spice" | "vnc" | null>(null);
  const [audioAvailable, setAudioAvailable] = useState(false);
  const [audioPlaying, setAudioPlaying] = useState(false);

  // Agent Virtua (local VMs): the clipboard is shared with the VM whose
  // console is shown, and Windows follows the console's size.
  useEffect(() => {
    if (resource.source !== "local") return;
    const focus = () => void localVirtua.agentFocus(resource.id).catch(() => undefined);
    focus();
    window.addEventListener("focus", focus);
    return () => {
      window.removeEventListener("focus", focus);
      void localVirtua.agentFocus(null).catch(() => undefined);
    };
  }, [resource.id, resource.source]);

  useEffect(() => {
    const element = containerRef.current;
    if (resource.source !== "local" || !element) return;
    let timer = 0;
    let last = "";
    let retries = 0;
    const apply = () => {
      const width = Math.round(element.clientWidth);
      const height = Math.round(element.clientHeight);
      const key = `${width}x${height}`;
      if (width < 320 || height < 240 || key === last) return;
      last = key;
      void localVirtua.agentDisplay(resource.id, width, height).then(
        () => { retries = 0; },
        () => {
          // Windows still starting (no agent, no session yet): try again.
          last = "";
          if (retries++ < 24) timer = window.setTimeout(apply, 5000);
        },
      );
    };
    const observer = new ResizeObserver(() => {
      window.clearTimeout(timer);
      retries = 0;
      // After the resize settles, not on every pixel.
      timer = window.setTimeout(apply, 800);
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
      window.clearTimeout(timer);
    };
  }, [resource.id, resource.source]);
  const [isRestarting, setRestarting] = useState(false);
  const [isAppFullscreen, setAppFullscreen] = useState(false);
  const [isWindowFullscreen, setWindowFullscreen] = useState(false);
  const [isToolbarVisible, setToolbarVisible] = useState(true);
  const [connectionNonce, setConnectionNonce] = useState(0);
  const isFullscreen = isAppFullscreen || isWindowFullscreen || Boolean(document.fullscreenElement);

  const showStatus = (message: string, durationMs?: number) => {
    setStatus(message);
    setStatusVisible(true);
    if (statusTimerRef.current) window.clearTimeout(statusTimerRef.current);
    statusTimerRef.current = null;
    if (durationMs) {
      statusTimerRef.current = window.setTimeout(() => {
        setStatusVisible(false);
        statusTimerRef.current = null;
      }, durationMs);
    }
  };

  const disconnectConsole = () => {
    rfbRef.current?.disconnect();
    rfbRef.current = null;
    stopSpice(spiceRef.current);
    spiceRef.current = null;
    setConnected(false);
    setProtocol(null);
    setAudioAvailable(false);
    setAudioPlaying(false);
  };

  useEffect(() => {
    let disposed = false;
    let resizeObserver: ResizeObserver | null = null;
    let fitObserver: MutationObserver | null = null;
    // Each connection attempt has its number: what an earlier one still has
    // to say (a socket that closes late) no longer counts.
    let current = 0;
    let waitsForFocus = false;
    const normalizedCanvases = new Set<HTMLCanvasElement>();

    const normalizePointer = (event: Event) => {
      if (!(event instanceof MouseEvent) || !(event.currentTarget instanceof HTMLCanvasElement)) return;
      const canvas = event.currentTarget;
      const rect = canvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const x = Math.max(0, Math.min(canvas.width - 1, (event.clientX - rect.left) * canvas.width / rect.width));
      const y = Math.max(0, Math.min(canvas.height - 1, (event.clientY - rect.top) * canvas.height / rect.height));
      Object.defineProperty(event, "offsetX", { configurable: true, value: x });
      Object.defineProperty(event, "offsetY", { configurable: true, value: y });
    };

    // SPICE's canvas doesn't auto-fit its container like noVNC's RFB does
    // (rfb.scaleViewport handles that natively) — scale it manually and keep
    // pointer coordinates mapped onto the true canvas resolution.
    const fitSpiceDisplay = () => {
      const screen = document.getElementById(screenId);
      if (!screen) return;
      for (const child of Array.from(screen.children)) {
        if (!(child instanceof HTMLElement)) continue;
        child.style.maxWidth = "100%";
        child.style.maxHeight = "100%";
        if (child instanceof HTMLCanvasElement) {
          child.style.width = "auto";
          child.style.height = "auto";
          child.style.objectFit = "contain";
          if (!normalizedCanvases.has(child)) {
            for (const type of ["mousemove", "mousedown", "mouseup", "wheel"]) {
              child.addEventListener(type, normalizePointer, { capture: true });
            }
            normalizedCanvases.add(child);
          }
        }
      }
      const audio = screen.querySelector("audio");
      setAudioAvailable(!!audio);
      setAudioPlaying(!!audio && !audio.paused);
    };

    const resizeSpiceGuest = () => {
      const conn = spiceRef.current;
      const container = containerRef.current;
      if (!conn || !container) return;
      const width = Math.max(640, Math.floor(container.clientWidth / 8) * 8);
      const height = Math.max(480, Math.floor(container.clientHeight / 8) * 8);
      conn.resize_window(0, width, height, 32, 0, 0);
    };

    const scheduleSpiceResize = () => {
      if (resizeTimerRef.current) window.clearTimeout(resizeTimerRef.current);
      resizeTimerRef.current = window.setTimeout(resizeSpiceGuest, 200);
    };

    const reconnection = new Reconnection(() => void connect());

    /** The screen went away on its own (network, server, VM restart). */
    const lost = (attempt: number, reason: string, error?: unknown, exclusive = false) => {
      if (disposed || attempt !== current) return;
      current += 1;
      setConnected(false);
      // QEMU serves one SPICE client and drops the previous one. Taking the
      // screen back from another computer waits until this one is used.
      if (exclusive && !document.hasFocus()) {
        waitsForFocus = true;
        showStatus(t("screen.elsewhere"));
        setCanReopen(true);
        return;
      }
      const delay = reconnection.lost(error);
      showStatus(delay === null ? reason : `${reason} ${t("screen.reconnecting")}`);
      setCanReopen(delay === null);
    };

    const onFocus = () => {
      if (!waitsForFocus) return;
      waitsForFocus = false;
      void connect();
    };

    const mountVnc = (Rfb: typeof RFB, ticket: DesktopConsoleTicketResponse, attempt: number) => {
      if (!containerRef.current) return;
      // Proxmox's VNC asks for the vncticket as password.
      const rfb = new Rfb(containerRef.current, ticket.url, {
        wsProtocols: ["binary"],
        ...(ticket.password ? { credentials: { password: ticket.password } } : {}),
      }) as RfbInstance;
      rfb.viewOnly = false;
      rfb.clipViewport = true;
      rfb.scaleViewport = true;
      rfb.resizeSession = false;
      rfb.background = "#000";
      rfb.qualityLevel = 7;
      rfb.compressionLevel = 2;
      rfb.addEventListener("connect", () => {
        if (disposed || attempt !== current) return;
        reconnection.opened();
        setProtocol("vnc");
        setConnected(true);
        setCanReopen(false);
        showStatus(t("screen.connected"), 1200);
        rfb.focus({ preventScroll: true });
      });
      rfb.addEventListener("disconnect", () => lost(attempt, t("screen.lost")));
      rfb.addEventListener("securityfailure", () => {
        if (disposed || attempt !== current) return;
        // The same password would be refused again.
        current += 1;
        setConnected(false);
        showStatus(t("screen.security"));
        setCanReopen(true);
      });
      rfbRef.current = rfb;
    };

    const mountSpice = (spice: Awaited<ReturnType<typeof loadSpice>>, ticket: DesktopConsoleTicketResponse, attempt: number) => {
      // A SPICE ticket only proves the server issued one. If the session itself
      // never comes up (SPICE disabled on the VM, proxy refusing the protocol),
      // fall back to VNC instead of leaving a dead screen.
      let spiceEverConnected = false;
      let failed = false;
      const conn = new spice.SpiceMainConn({
        uri: ticket.url,
        password: ticket.password ?? "",
        screen_id: screenId,
        scale_view: true,
        onsuccess: () => {
          if (disposed || attempt !== current) return;
          spiceEverConnected = true;
          reconnection.opened();
          setProtocol("spice");
          setConnected(true);
          setCanReopen(false);
          showStatus(t("screen.connected"), 1200);
          scheduleSpiceResize();
        },
        onerror: (error: Error) => {
          if (disposed || failed || attempt !== current) return;
          failed = true;
          if (!spiceEverConnected) {
            setConnected(false);
            showStatus(t("screen.vnc_instead"));
            void fallbackToVnc(attempt);
            return;
          }
          lost(attempt, t("screen.lost"), error, true);
        },
      });
      spiceRef.current = conn;
      resizeObserver = new ResizeObserver(scheduleSpiceResize);
      if (containerRef.current) resizeObserver.observe(containerRef.current);
      const screen = document.getElementById(screenId);
      if (screen) {
        fitObserver = new MutationObserver(fitSpiceDisplay);
        fitObserver.observe(screen, { childList: true });
        fitSpiceDisplay();
      }
    };

    /** Take the previous screen down, connection and DOM. */
    const clearScreen = () => {
      resizeObserver?.disconnect();
      resizeObserver = null;
      fitObserver?.disconnect();
      fitObserver = null;
      disconnectConsole();
      // Neither library guarantees it tears down its own DOM nodes on
      // disconnect — clear the container so a protocol switch (e.g. SPICE
      // becoming available after a VM restart) never leaves stale canvases.
      if (containerRef.current) containerRef.current.innerHTML = "";
    };

    const openVnc = async (attempt: number) => {
      try {
        const [Rfb, ticket] = await Promise.all([loadVnc(), fetchConsoleTicket(resource, "graphical")]);
        if (disposed || attempt !== current || !containerRef.current) return;
        mountVnc(Rfb, ticket, attempt);
      } catch (error) {
        lost(attempt, errorText(error, t("screen.failed")), error);
      }
    };

    const fallbackToVnc = async (attempt: number) => {
      clearScreen();
      await openVnc(attempt);
    };

    const connect = async () => {
      if (disposed || !containerRef.current) return;
      const attempt = ++current;
      reconnection.cancel();
      clearScreen();
      setCanReopen(false);
      showStatus(t("screen.connecting"));

      // SPICE first (needed for qxl / audio); silent fallback to VNC if the
      // server hasn't enabled SPICE for this VM yet. Proxmox serves SPICE
      // through its own proxy, not a websocket: VNC straight away.
      if (resource.source !== "proxmox") try {
        const [spice, ticket] = await Promise.all([loadSpice(), fetchConsoleTicket(resource, "spice")]);
        if (disposed || attempt !== current || !containerRef.current) return;
        mountSpice(spice, ticket, attempt);
        return;
      } catch {
        // fall through to VNC
        if (disposed || attempt !== current) return;
      }
      await openVnc(attempt);
    };

    if (stopped) {
      clearScreen();
      setCanReopen(false);
      showStatus(t("screen.stopped"));
      return;
    }

    window.addEventListener("focus", onFocus);
    void connect();

    return () => {
      disposed = true;
      reconnection.cancel();
      window.removeEventListener("focus", onFocus);
      if (statusTimerRef.current) window.clearTimeout(statusTimerRef.current);
      if (resizeTimerRef.current) window.clearTimeout(resizeTimerRef.current);
      fitObserver?.disconnect();
      resizeObserver?.disconnect();
      for (const canvas of normalizedCanvases) {
        for (const type of ["mousemove", "mousedown", "mouseup", "wheel"]) {
          canvas.removeEventListener(type, normalizePointer, { capture: true });
        }
      }
      normalizedCanvases.clear();
      disconnectConsole();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resource.id, stopped, connectionNonce]);

  useEffect(() => {
    const syncFullscreenState = () => {
      if (document.fullscreenElement) setAppFullscreen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        void exitFullscreenMode();
      }
    };
    document.addEventListener("fullscreenchange", syncFullscreenState);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("fullscreenchange", syncFullscreenState);
      window.removeEventListener("keydown", onKey);
    };
  }, []);

  useEffect(() => {
    if (autoHideActions) {
      // Hover-only: the bar starts hidden and the pointer brings it back.
      setToolbarVisible(false);
      if (toolbarTimerRef.current) window.clearTimeout(toolbarTimerRef.current);
      toolbarTimerRef.current = null;
      return;
    }
    if (!isFullscreen) {
      setToolbarVisible(true);
      if (toolbarTimerRef.current) window.clearTimeout(toolbarTimerRef.current);
      toolbarTimerRef.current = null;
      return;
    }

    setToolbarVisible(true);
    if (toolbarTimerRef.current) window.clearTimeout(toolbarTimerRef.current);
    toolbarTimerRef.current = window.setTimeout(() => {
      setToolbarVisible(false);
      toolbarTimerRef.current = null;
    }, 1800);

    return () => {
      if (toolbarTimerRef.current) window.clearTimeout(toolbarTimerRef.current);
    };
  }, [isFullscreen, autoHideActions]);

  const sendCtrlAltDel = () => {
    try {
      const conn = spiceRef.current;
      if (protocol === "spice" && conn) {
        void loadSpice().then((spice) => spice.sendCtrlAltDel(conn));
      } else {
        rfbRef.current?.sendCtrlAltDel();
        rfbRef.current?.focus({ preventScroll: true });
      }
    } catch {
      showStatus(t("screen.cad_failed"), 1800);
    }
  };

  const enableAudio = async () => {
    const audio = document.getElementById(screenId)?.querySelector("audio");
    if (audio) {
      audio.muted = false;
      audio.volume = 1;
      try {
        await audio.play();
        setAudioPlaying(true);
      } catch {
        setAudioPlaying(false);
      }
      return;
    }
    setAudioPlaying(await loadSpice().then((spice) => spice.resumeSpiceAudio(screenId)).catch(() => false));
  };

  const restartResource = async () => {
    setRestarting(true);
    disconnectConsole();
    showStatus(t("screen.restarting"));
    try {
      await runResourceAction(resource.id, "restart");
      await onChanged?.();
      showStatus(t("screen.connecting"));
      setConnectionNonce((current) => current + 1);
    } catch (error) {
      showStatus(errorText(error, t("screen.restart_failed")));
      setCanReopen(true);
    } finally {
      setRestarting(false);
    }
  };

  // Pointer within this many pixels of the top edge reveals a hidden bar.
  const revealZonePx = 24;

  // Capture phase: noVNC and SPICE stop mouse events on their canvas, so a
  // bubbling handler never sees the pointer while it is over the VM screen.
  const trackPointer = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (!autoHideActions) {
      showToolbarBriefly();
      return;
    }
    const top = shellRef.current?.getBoundingClientRect().top ?? 0;
    if (event.clientY - top <= revealZonePx) revealToolbar();
  };

  const revealToolbar = () => {
    if (toolbarTimerRef.current) window.clearTimeout(toolbarTimerRef.current);
    toolbarTimerRef.current = null;
    setToolbarVisible(true);
  };

  const concealToolbarSoon = () => {
    if (!autoHideActions) return;
    if (toolbarTimerRef.current) window.clearTimeout(toolbarTimerRef.current);
    toolbarTimerRef.current = window.setTimeout(() => {
      setToolbarVisible(false);
      toolbarTimerRef.current = null;
    }, 450);
  };

  const showToolbarBriefly = () => {
    if (!isFullscreen) return;
    setToolbarVisible(true);
    if (toolbarTimerRef.current) window.clearTimeout(toolbarTimerRef.current);
    toolbarTimerRef.current = window.setTimeout(() => {
      setToolbarVisible(false);
      toolbarTimerRef.current = null;
    }, 1800);
  };

  async function exitFullscreenMode() {
    const isTauri = "__TAURI_INTERNALS__" in window || "__TAURI__" in window;

    if (isTauri) {
      try {
        const appWindow = getCurrentWindow();
        await appWindow.setFullscreen(false).catch(() => undefined);
        await appWindow.setSimpleFullscreen(false).catch(() => undefined);
      } catch (error) {
        showStatus(error instanceof Error ? error.message : "Sortie plein ecran impossible", 2200);
      }
    }

    if (document.fullscreenElement) {
      await document.exitFullscreen().catch(() => undefined);
    }

    setWindowFullscreen(false);
    setAppFullscreen(false);
    setToolbarVisible(!autoHideActions);
    window.setTimeout(() => rfbRef.current?.focus({ preventScroll: true }), 150);
  }

  const enterFullscreenMode = async () => {
    const isTauri = "__TAURI_INTERNALS__" in window || "__TAURI__" in window;

    if (isTauri) {
      try {
        const appWindow = getCurrentWindow();
        try {
          await appWindow.setFullscreen(true);
        } catch {
          await appWindow.setSimpleFullscreen(true);
        }
        setWindowFullscreen(true);
        setAppFullscreen(true);
        window.setTimeout(() => rfbRef.current?.focus({ preventScroll: true }), 250);
        return;
      } catch (error) {
        showStatus(error instanceof Error ? error.message : "Plein ecran Tauri impossible", 2200);
      }
    }

    if (document.fullscreenElement) {
      try {
        await document.exitFullscreen();
      } finally {
        setAppFullscreen(false);
        setWindowFullscreen(false);
        rfbRef.current?.focus({ preventScroll: true });
      }
      return;
    }

    try {
      await shellRef.current?.requestFullscreen();
    } catch {
      setAppFullscreen(true);
      showStatus("Plein ecran", 900);
    } finally {
      window.setTimeout(() => rfbRef.current?.focus({ preventScroll: true }), 0);
    }
  };

  const toggleFullscreen = async () => {
    if (isFullscreen) {
      await exitFullscreenMode();
      return;
    }
    await enterFullscreenMode();
  };

  return (
    <div
      ref={shellRef}
      onMouseMoveCapture={trackPointer}
      className={`relative flex flex-col bg-[#05070a] ${
        isFullscreen
          ? "fixed inset-0 z-[100] h-screen w-screen rounded-none"
          // No minimum height: the screen scales down with the window. A fixed
          // minimum pushed the console panel past short screens (768 px laptops)
          // and its upper bars were cut off.
          : "h-full min-h-0 rounded-b"
      }`}
    >
      <div
        onMouseEnter={autoHideActions ? revealToolbar : undefined}
        onMouseLeave={concealToolbarSoon}
        className={`flex flex-wrap items-center justify-between gap-2 border-b border-virtua-border bg-black/75 px-3 py-2 transition-[transform,opacity] duration-150 ${
          isFullscreen || autoHideActions ? "absolute left-0 right-0 top-0 z-20" : ""
        } ${(isFullscreen || autoHideActions) && !isToolbarVisible ? "pointer-events-none -translate-y-full opacity-0" : "translate-y-0 opacity-100"}`}
      >
        <div className="flex items-center gap-2 text-xs text-virtua-muted">
          <span className={`h-2 w-2 rounded-full ${isConnected ? "bg-virtua-green" : "bg-virtua-muted"}`} />
          <span>{resource.name} / {t("screen.title")}{protocol ? ` (${protocol === "spice" ? "SPICE" : "VNC"})` : ""}</span>
        </div>
        <div className="flex flex-wrap gap-2">
          {protocol === "spice" && audioAvailable && !audioPlaying && (
            <ConsoleButton label={t("screen.sound")} icon={Volume2} onClick={() => void enableAudio()} />
          )}
          <ConsoleButton label="Ctrl+Alt+Del" icon={Send} disabled={!isConnected} onClick={sendCtrlAltDel} />
          <ConsoleButton label={t("console.restart")} icon={RotateCcw} disabled={!resource.permissions.canPower || isRestarting} onClick={() => void restartResource()} />
          <ConsoleButton label={isFullscreen ? t("screen.exit_fullscreen") : t("screen.fullscreen")} icon={Maximize2} onClick={() => void toggleFullscreen()} />
          <ConsoleButton
            label={autoHideActions ? t("screen.pin_bar") : t("screen.hide_bar")}
            icon={autoHideActions ? Pin : EyeOff}
            onClick={() => setConsolePrefs({ autoHideActions: !autoHideActions })}
          />
          {toolbarExtras}
        </div>
      </div>
      {(isFullscreen || autoHideActions) && !isToolbarVisible ? (
        // A sliver hinting where the hidden bar lives.
        <div className="pointer-events-none absolute left-1/2 top-0 z-20 h-1 w-16 -translate-x-1/2 rounded-b bg-white/25" />
      ) : null}

      <div className={`relative min-h-0 flex-1 bg-black ${isFullscreen ? "h-screen" : ""}`}>
        <div ref={containerRef} id={screenId} className="h-full w-full" />
        {statusVisible && (
          <div role="status" className="absolute left-3 top-3 flex items-center gap-2 rounded bg-black/70 px-2 py-1 text-xs text-white">
            {status}
            {canReopen ? (
              <button type="button" className="rounded border border-white/40 px-2 py-0.5 hover:bg-white/15" onClick={() => setConnectionNonce((nonce) => nonce + 1)}>
                {t("screen.reopen")}
              </button>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}

export function GraphicalConsole({
  resource,
  runResourceAction = (resourceId, action) => virtuaClient.runAction(resourceId, action),
  onChanged,
  toolbarExtras,
}: {
  resource: VirtuaResource;
  runResourceAction?: (resourceId: string, action: PowerAction) => Promise<unknown>;
  onChanged?: () => void | Promise<void>;
  /** Extra buttons appended to the console action bar (view controls). */
  toolbarExtras?: ReactNode;
}) {
  return <CloudGraphicalConsole resource={resource} runResourceAction={runResourceAction} onChanged={onChanged} toolbarExtras={toolbarExtras} />;
}
