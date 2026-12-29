import React, { useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Play, RotateCw, Square } from "lucide-react";
import { apiDelete } from "../../api/client";
import type { ResourceType } from "../../utils/useAuth";
import { machineApiPath, usePowerAction } from "../../utils/machineActions";
import { machineStateKind } from "../../utils/machineState";
import { ConfirmModal } from "../ui/Modal";

/** Start / stop / restart, whichever apply to the current state. Icons in a
 *  list, buttons with their text at the top of a page. */
export function MachinePowerButtons({ type, machineKey, state, name, withLabels = false }: {
  type: ResourceType;
  machineKey: string;
  state: string;
  name: string;
  withLabels?: boolean;
}) {
  const { t } = useTranslation();
  const power = usePowerAction();
  const kind = machineStateKind(state);
  const button = (verb: "start" | "stop" | "restart" | "resume", label: string, tone: string, icon: React.ReactNode) => (
    <button
      type="button"
      className={withLabels ? (verb === "start" ? "btn-primary" : "btn-secondary") : `icon-btn ${tone}`}
      disabled={power.isPending}
      onClick={() => power.mutate({ type, key: machineKey, verb })}
      title={label}
      aria-label={`${label} ${name}`}
    >
      {icon}{withLabels && label}
    </button>
  );
  if (kind === "down") return button("start", t("action.start"), "!text-green-400", <Play className="h-4 w-4" />);
  return (
    <>
      {kind === "paused" && type === "vm" && button("resume", t("action.resume"), "!text-green-400", <Play className="h-4 w-4" />)}
      {button("stop", t("action.stop"), "!text-amber-400", <Square className="h-4 w-4" />)}
      {kind === "up" && button("restart", t("action.restart"), "", <RotateCw className="h-4 w-4" />)}
    </>
  );
}

export interface DeleteTarget {
  type: ResourceType;
  /** What the API identifies it by: name, or id for Docker. */
  key: string;
  name: string;
  running: boolean;
}

const TITLE: Record<ResourceType, string> = { vm: "modal.deleteVm", lxc: "modal.deleteContainer", docker: "modal.deleteContainer" };
const LIST_KEY: Record<ResourceType, string> = { vm: "vms", lxc: "lxc", docker: "docker" };

/** Deletion for the three machine kinds: names the machine, says what goes with
 *  it, and only opens the button once the name has been typed. */
export function DeleteMachineModal({ target, onClose, onDeleted }: { target: DeleteTarget | null; onClose: () => void; onDeleted?: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [deleteDisks, setDeleteDisks] = useState(true);
  const remove = useMutation({
    mutationFn: ({ type, key }: DeleteTarget) => apiDelete(`${machineApiPath(type, key)}${type === "vm" ? `?deleteDisks=${deleteDisks}` : ""}`),
    onSuccess: (_result, { type }) => {
      void qc.invalidateQueries({ queryKey: [LIST_KEY[type]] });
      void qc.invalidateQueries({ queryKey: ["system"] });
      onClose();
      onDeleted?.();
    },
  });

  // Every opening starts afresh: no error or choice left from another machine.
  const { reset } = remove;
  useEffect(() => { reset(); setDeleteDisks(true); }, [target?.type, target?.key, reset]);

  return (
    <ConfirmModal
      open={!!target}
      onClose={onClose}
      onConfirm={() => target && remove.mutate(target)}
      title={target ? t(TITLE[target.type]) : ""}
      message={t("msg.confirmDelete", { name: target?.name ?? "", interpolation: { escapeValue: false } })}
      confirmLabel={t("action.delete")}
      requireText={target?.name}
      dangerous
      loading={remove.isPending}
      errorMessage={remove.isError ? (remove.error as Error).message : undefined}
    >
      {target?.running && <p className="rounded border border-amber-700/50 bg-amber-900/20 px-3 py-2 text-sm text-amber-300">{t("machine.deleteRunning")}</p>}
      {target?.type === "vm" && (
        <label className="flex cursor-pointer items-start gap-2.5">
          <input type="checkbox" className="mt-0.5 h-4 w-4 accent-accent-blue" checked={deleteDisks} onChange={(event) => setDeleteDisks(event.target.checked)} />
          <span className="text-sm text-text-200">
            {t("machine.deleteDisks")}
            <span className="block text-xs text-text-500">{t("machine.deleteDisksHelp")}</span>
          </span>
        </label>
      )}
    </ConfirmModal>
  );
}
