import React from "react";
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { ArrowLeft, Lock, LockOpen, MoreVertical } from "lucide-react";
import type { ResourceType } from "../../utils/useAuth";
import { LockBadge, useResourceLock } from "../LockControl";
import { StatusBadge } from "../ui/Badge";
import { MenuItem, Popover } from "../ui/Popover";

export interface HeaderAction {
  label: string;
  icon: React.ReactNode;
  onSelect: () => void;
  danger?: boolean;
  /** Why it cannot be used now; the entry stays visible but off. */
  unavailable?: string;
}

/** Top of a machine page: name, state, everyday buttons, and the rest in a menu. */
export function MachineHeader({ type, machineKey, back, label, state, sub, canLock, children, menu }: {
  type: ResourceType;
  machineKey: string;
  back: { to: string; label: string };
  label: string;
  state: string;
  sub?: React.ReactNode;
  canLock?: boolean;
  /** Buttons always visible. */
  children?: React.ReactNode;
  menu: Array<HeaderAction | false | undefined | null>;
}) {
  const { t } = useTranslation();
  const { locked, lockEntry, lock, unlock, busy } = useResourceLock(type, machineKey);
  const actions = menu.filter((action): action is HeaderAction => !!action);
  const item = (action: HeaderAction, close: () => void) => <MenuItem key={action.label} icon={action.icon} danger={action.danger} unavailable={action.unavailable} onClick={() => { close(); action.onSelect(); }}>{action.label}</MenuItem>;
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex min-w-0 items-center gap-2">
        <Link to={back.to} className="icon-btn -ml-2" title={back.label} aria-label={back.label}><ArrowLeft className="h-5 w-5" /></Link>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <h1 className="text-xl font-bold text-text-100 [overflow-wrap:anywhere] sm:text-2xl">{label}</h1>
            <StatusBadge state={state} />
            {locked && <LockBadge reason={lockEntry?.reason} />}
          </div>
          {sub && <div className="mt-0.5 flex flex-wrap items-center gap-x-3 font-mono text-2xs text-text-500 [overflow-wrap:anywhere]">{sub}</div>}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {children}
        {(actions.length > 0 || canLock) && (
          <Popover label={t("common.moreActions")} trigger={<MoreVertical className="h-5 w-5" />} width={280}>
            {(close) => (
              <div className="p-1.5">
                {actions.filter((action) => !action.danger).map((action) => item(action, close))}
                {canLock && (
                  <MenuItem icon={locked ? <LockOpen className="h-4 w-4" /> : <Lock className="h-4 w-4" />} onClick={() => { close(); if (!busy) { if (locked) unlock.mutate(); else lock.mutate(undefined); } }}>
                    {t(locked ? "lock.unlock" : "lock.lock")}
                  </MenuItem>
                )}
                {actions.filter((action) => action.danger).map((action) => item(action, close))}
                {locked && <p className="px-2.5 py-2 text-xs text-text-500">{t("lock.hint")}</p>}
              </div>
            )}
          </Popover>
        )}
      </div>
    </div>
  );
}
