import { useState } from "react";
import { ChevronRight, Cloud, KeyRound, Network, Pencil, Server, Trash2 } from "lucide-react";
import { hostOf, type ConnectionGroup, type ConnectionKind, type SavedConnection, connections, groupOf, useConnections } from "@/api/connections";
import { useLanguage } from "@/i18n";

export const connectionIcons: Record<ConnectionKind, typeof Cloud> = { virtua: Cloud, vdm: Network, proxmox: Server };
export const connectionKinds: Record<ConnectionKind, string> = { virtua: "Virtua", vdm: "VDM", proxmox: "Proxmox VE" };

function formatLastUsed(value: number, language: string) {
  if (!value) return "";
  return new Intl.DateTimeFormat(language === "fr" ? "fr-CA" : "en-CA", { dateStyle: "medium", timeStyle: "short" }).format(value);
}

/**
 * The saved servers as cards: one click opens a server whose session is
 * remembered; one that was signed out asks for the password first.
 */
export function SavedConnections({ group, currentId, onOpen, onForget }: {
  group?: ConnectionGroup;
  /** The server on screen, highlighted. */
  currentId?: string | null;
  onOpen: (connection: SavedConnection) => void;
  onForget: (connection: SavedConnection) => void;
}) {
  const { t, language } = useLanguage();
  const { list } = useConnections();
  const [renaming, setRenaming] = useState<{ id: string; label: string } | null>(null);
  const [forgetting, setForgetting] = useState<string | null>(null);
  const shown = list.filter((c) => !group || groupOf(c.kind) === group);
  if (shown.length === 0) return null;

  return (
    <section aria-label={t("conn.saved")} className="grid gap-2">
      <h2 className="text-xs font-semibold uppercase tracking-wider text-virtua-muted">{t("conn.saved")}</h2>
      <ul className="grid max-h-[19rem] gap-2 overflow-y-auto">
        {shown.map((connection) => {
          const Icon = connectionIcons[connection.kind];
          if (renaming?.id === connection.id) {
            const save = () => {
              connections.rename(connection.id, renaming.label);
              setRenaming(null);
            };
            return (
              <li key={connection.id} className="flex items-center gap-2 rounded border border-virtua-accent bg-virtua-panel p-2">
                <input
                  autoFocus
                  aria-label={t("conn.rename")}
                  className="virtua-input min-w-0 flex-1"
                  value={renaming.label}
                  maxLength={60}
                  onChange={(event) => setRenaming({ id: connection.id, label: event.target.value })}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      save();
                    }
                    if (event.key === "Escape") setRenaming(null);
                  }}
                />
                <button type="button" className="virtua-button" onClick={save}>{t("conn.save")}</button>
              </li>
            );
          }
          if (forgetting === connection.id) {
            return (
              <li key={connection.id} className="rounded border border-virtua-red/50 bg-virtua-red/10 p-3">
                <p className="text-sm"><span className="font-medium">{connection.label}</span> — {t("conn.forget_ask")}</p>
                <div className="mt-2 flex justify-end gap-2">
                  <button type="button" className="virtua-button" onClick={() => setForgetting(null)}>{t("general.cancel")}</button>
                  <button
                    type="button"
                    className="virtua-button !border-virtua-red/60 !text-virtua-red"
                    onClick={() => {
                      setForgetting(null);
                      onForget(connection);
                    }}
                  >
                    {t("conn.forget")}
                  </button>
                </div>
              </li>
            );
          }
          return (
            <li
              key={connection.id}
              className={`flex items-stretch rounded border bg-virtua-panel transition-colors hover:border-virtua-accent ${connection.id === currentId ? "border-virtua-accent" : "border-virtua-border"}`}
            >
              <button
                type="button"
                onClick={() => onOpen(connection)}
                aria-label={`${t("conn.open")} ${connection.label}`}
                className="flex min-w-0 flex-1 items-center gap-3 rounded-l p-3 text-left hover:bg-virtua-panelHover"
              >
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded bg-virtua-accentSoft text-virtua-accent"><Icon className="h-4 w-4" /></span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-2">
                    <span className="truncate text-sm font-medium">{connection.label}</span>
                    <span className="shrink-0 rounded bg-virtua-shade/25 px-1.5 py-0.5 text-[10px] text-virtua-muted">{connectionKinds[connection.kind]}</span>
                  </span>
                  <span className="block truncate text-xs text-virtua-muted">
                    {[connection.username, connection.label === hostOf(connection.endpoint) ? "" : hostOf(connection.endpoint)].filter(Boolean).join(" · ")}
                  </span>
                  <span className={`mt-0.5 flex items-center gap-1 text-[11px] ${connection.signedIn ? "text-virtua-muted" : "text-virtua-yellow"}`}>
                    {connection.signedIn ? null : <KeyRound className="h-3 w-3" />}
                    {connection.signedIn ? `${t("conn.last_used")} ${formatLastUsed(connection.lastUsedAt, language)}` : t("conn.password_needed")}
                  </span>
                </span>
                <ChevronRight className="h-4 w-4 shrink-0 text-virtua-muted" />
              </button>
              <div className="flex flex-col border-l border-virtua-border">
                <button
                  type="button"
                  className="flex w-9 flex-1 items-center justify-center rounded-tr text-virtua-muted hover:bg-virtua-panelHover hover:text-virtua-text"
                  title={t("conn.rename")}
                  aria-label={`${t("conn.rename")} ${connection.label}`}
                  onClick={() => setRenaming({ id: connection.id, label: connection.label })}
                >
                  <Pencil className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  className="flex w-9 flex-1 items-center justify-center rounded-br text-virtua-muted hover:bg-virtua-panelHover hover:text-virtua-red"
                  title={t("conn.forget")}
                  aria-label={`${t("conn.forget")} ${connection.label}`}
                  onClick={() => setForgetting(connection.id)}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
