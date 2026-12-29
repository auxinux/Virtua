import React from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { Boxes, Container, Monitor, Play } from "lucide-react";
import { useAuth, type ResourceType } from "../../utils/useAuth";
import { useInventory } from "../../utils/useInventory";
import { usePowerAction } from "../../utils/machineActions";
import { machineStateKind, stateDotClass, stateLabelKey } from "../../utils/machineState";
import { resourceLabel } from "../../utils/resourceLabel";

const ICONS: Record<ResourceType, React.ReactNode> = {
  vm: <Monitor className="h-4 w-4" />,
  lxc: <Container className="h-4 w-4" />,
  docker: <Boxes className="h-4 w-4" />,
};

/** Machines to open in the console page (/console?m=type:key). */
export function SidebarConsoleList({ filter = "" }: { filter?: string }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const { getResourcePermissions } = useAuth();
  const inventory = useInventory();
  const power = usePowerAction();
  const needle = filter.trim().toLowerCase();

  const groups: Array<{ type: ResourceType; title: string; rows: Array<{ key: string; label: string; state: string }> }> = [
    { type: "vm" as const, title: t("nav.vms"), rows: inventory.vms.map((vm) => ({ key: vm.name, label: resourceLabel(vm), state: vm.state })) },
    { type: "lxc" as const, title: t("nav.lxc"), rows: inventory.lxc.map((ct) => ({ key: ct.name, label: resourceLabel(ct), state: ct.state })) },
    { type: "docker" as const, title: t("nav.docker"), rows: inventory.docker.map((ct) => ({ key: ct.id, label: resourceLabel(ct, ct.id.slice(0, 12)), state: ct.state })) },
  ].map((group) => ({ ...group, rows: group.rows.filter((row) => !needle || `${row.label} ${row.key}`.toLowerCase().includes(needle)) }))
    .filter((group) => group.rows.length > 0);

  if (groups.length === 0) return <div className="px-2 py-3 text-xs text-text-500">{t(needle ? "select.none" : "nav.noMachines")}</div>;

  return (
    <div className="space-y-3">
      {groups.map((group) => (
        <section key={group.type}>
          <h2 className="px-2 pb-1 text-2xs font-semibold text-text-500">{group.title}</h2>
          {group.rows.map((row) => {
            const target = `${group.type}:${row.key}`;
            const canStart = machineStateKind(row.state) === "down" && getResourcePermissions(group.type, row.key).canPower;
            return (
              <div key={row.key} className="flex items-center">
                <button
                  type="button"
                  onClick={() => navigate(`/console?m=${group.type}:${encodeURIComponent(row.key)}`)}
                  title={`${row.label} · ${t(stateLabelKey(row.state))}`}
                  className={`nav-row min-w-0 flex-1 text-left ${params.get("m") === target ? "nav-row-active" : ""}`}
                >
                  <span className="relative shrink-0 opacity-80">{ICONS[group.type]}<span className={`absolute -bottom-0.5 -right-0.5 h-2 w-2 rounded-full ${stateDotClass(row.state)}`} /></span>
                  <span className="min-w-0 flex-1 truncate">{row.label}</span>
                </button>
                {canStart && (
                  <button type="button" disabled={power.isPending} onClick={() => power.mutate({ type: group.type, key: row.key, verb: "start" })} className="icon-btn !h-9 !w-9 text-green-400 disabled:opacity-40 lg:!h-8 lg:!w-8" title={t("action.start")} aria-label={`${t("action.start")} ${row.label}`}>
                    <Play className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            );
          })}
        </section>
      ))}
    </div>
  );
}
