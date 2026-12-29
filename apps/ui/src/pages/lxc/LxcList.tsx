import React from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Plus } from "lucide-react";
import { MachineList } from "../../components/machines/MachineList";
import { formatBytes } from "../../utils/formatBytes";
import { resourceLabel } from "../../utils/resourceLabel";
import { useAuth } from "../../utils/useAuth";
import { machineQueries, useInventory } from "../../utils/useInventory";

export default function LxcList() {
  const { t } = useTranslation();
  const { capabilities } = useAuth();
  const { isLoading, error } = useQuery(machineQueries.lxc);
  const { lxc } = useInventory();
  const create = capabilities?.sections.lxcCreate && <Link to="/lxc/create" className="btn-primary"><Plus className="h-4 w-4" />{t("lxc.createContainer")}</Link>;

  return (
    <MachineList
      type="lxc"
      title={t("lxc.containers")}
      isLoading={isLoading}
      error={error}
      rows={lxc.map((ct) => ({
        key: ct.name,
        name: ct.name,
        label: resourceLabel(ct),
        state: ct.state,
        sub: ct.displayName ? ct.name : undefined,
        userId: ct.userId,
        keywords: ct.ipAddress,
        cpu: `${ct.cpus} ${t("vm.vcpus")}`,
        memory: formatBytes((ct.memoryMiB ?? 0) * 1024 * 1024),
        extra: [ct.ipAddress],
      }))}
      extraColumns={["IP"]}
      emptyText={t("lxc.noContainers")}
      emptyAction={create}
      actions={create}
      stopBeforeDelete={t("lxc.stopBeforeDelete")}
    />
  );
}
