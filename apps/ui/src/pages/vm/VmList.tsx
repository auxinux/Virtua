import React from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Plus, Zap } from "lucide-react";
import { MachineList } from "../../components/machines/MachineList";
import { formatBytes } from "../../utils/formatBytes";
import { resourceLabel } from "../../utils/resourceLabel";
import { useAuth } from "../../utils/useAuth";
import { machineQueries, useInventory } from "../../utils/useInventory";
import { BetaBadge } from "./DisposableActions";

export default function VmList() {
  const { t } = useTranslation();
  const { capabilities } = useAuth();
  const { isLoading, error } = useQuery(machineQueries.vms);
  const { vms } = useInventory();
  const canCreate = capabilities?.sections.vmCreate;

  return (
    <MachineList
      type="vm"
      title={t("nav.vms")}
      isLoading={isLoading}
      error={error}
      rows={vms.map((vm) => ({
        key: vm.name,
        name: vm.name,
        label: resourceLabel(vm),
        state: vm.state,
        sub: vm.displayName ? vm.name : undefined,
        badge: vm.disposable && <span className="ml-2 rounded bg-amber-900/40 px-1 text-2xs text-amber-300" title={vm.disposable.baseLabel}>{t("disposable.badge")}</span>,
        userId: vm.userId,
        keywords: vm.uuid,
        cpu: `${vm.vcpus} ${t("vm.vcpus")}`,
        memory: formatBytes((vm.maxMemoryKiB ?? 0) * 1024),
      }))}
      emptyText={t("nav.noVms")}
      emptyAction={canCreate && <Link to="/vms/create" className="btn-primary">{t("vm.createVm")}</Link>}
      actions={(
        <>
          <Link to="/vms/disposable" className="btn-secondary">{t("disposable.title")}<BetaBadge /></Link>
          {canCreate && <Link to="/vms/quick-create" className="btn-secondary"><Zap className="h-4 w-4" />{t("quickCreate.title")}</Link>}
          {canCreate && <Link to="/vms/create" className="btn-primary"><Plus className="h-4 w-4" />{t("vm.createVm")}</Link>}
        </>
      )}
    />
  );
}
