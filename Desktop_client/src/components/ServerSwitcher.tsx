import { useEffect, useRef, useState } from "react";
import { Check, ChevronDown, HardDrive, KeyRound, LayoutGrid, Plus } from "lucide-react";
import { hostOf, type SavedConnection, useConnections } from "@/api/connections";
import { connectionIcons } from "@/components/SavedConnections";
import { useLanguage } from "@/i18n";
import type { UsageMode } from "@/types";

/** Header menu: this computer, every saved server, and the way to the modes. */
export function ServerSwitcher({ usageMode, currentId, title, allowLocal, onLocal, onOpen, onAdd, onModes }: {
  usageMode: UsageMode;
  currentId: string | null;
  title: string;
  allowLocal: boolean;
  onLocal: () => void;
  onOpen: (connection: SavedConnection) => void;
  onAdd: () => void;
  onModes: () => void;
}) {
  const { t } = useLanguage();
  const { list } = useConnections();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const choose = (action: () => void) => () => {
    setOpen(false);
    action();
  };
  const row = "flex w-full items-center gap-2.5 rounded px-2.5 py-2 text-left text-sm hover:bg-virtua-panelHover";

  return (
    <div ref={root} className="relative min-w-0">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-haspopup="menu"
        aria-expanded={open}
        title={t("conn.switch")}
        className="flex h-8 min-w-0 max-w-full items-center gap-1.5 rounded px-2 text-sm font-medium hover:bg-virtua-panelHover"
      >
        <span className="truncate">{title}</span>
        <ChevronDown className="h-3.5 w-3.5 shrink-0 text-virtua-muted" />
      </button>
      {open ? (
        <div role="menu" className="absolute left-0 top-9 z-50 w-80 max-w-[80vw] rounded border border-virtua-border bg-virtua-panel p-1 shadow-panel">
          {allowLocal ? (
            <button type="button" role="menuitem" className={row} onClick={choose(onLocal)}>
              <HardDrive className="h-4 w-4 shrink-0 text-virtua-muted" />
              <span className="min-w-0 flex-1 truncate">{t("conn.this_computer")}</span>
              {usageMode === "local" ? <Check className="h-4 w-4 text-virtua-accent" /> : null}
            </button>
          ) : null}
          <div className="max-h-[50vh] overflow-y-auto">
            {list.map((connection) => {
              const Icon = connectionIcons[connection.kind];
              return (
                <button key={connection.id} type="button" role="menuitem" className={row} onClick={choose(() => onOpen(connection))}>
                  <Icon className="h-4 w-4 shrink-0 text-virtua-muted" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{connection.label}</span>
                    <span className="block truncate text-xs text-virtua-muted">{[connection.username, connection.label === hostOf(connection.endpoint) ? "" : hostOf(connection.endpoint)].filter(Boolean).join(" · ")}</span>
                  </span>
                  {connection.id === currentId ? <Check className="h-4 w-4 text-virtua-accent" /> : connection.signedIn ? null : <KeyRound className="h-3.5 w-3.5 text-virtua-yellow" aria-label={t("conn.password_needed")} />}
                </button>
              );
            })}
          </div>
          <div className="mt-1 border-t border-virtua-border pt-1">
            <button type="button" role="menuitem" className={row} onClick={choose(onAdd)}>
              <Plus className="h-4 w-4 shrink-0 text-virtua-muted" />
              {t("conn.add")}
            </button>
            <button type="button" role="menuitem" className={row} onClick={choose(onModes)}>
              <LayoutGrid className="h-4 w-4 shrink-0 text-virtua-muted" />
              <span>
                <span className="block">{t("conn.change_mode")}</span>
                <span className="block text-xs text-virtua-muted">{t("conn.change_mode_hint")}</span>
              </span>
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
