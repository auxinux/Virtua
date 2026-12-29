import React from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Plus } from "lucide-react";
import { MachineList } from "../../components/machines/MachineList";
import { resourceLabel } from "../../utils/resourceLabel";
import { useAuth } from "../../utils/useAuth";
import { machineQueries, useInventory } from "../../utils/useInventory";

export default function DockerList() {
  const { t } = useTranslation();
  const { capabilities } = useAuth();
  const { isLoading, error } = useQuery(machineQueries.docker);
  const { docker } = useInventory();
  const create = capabilities?.sections.dockerCreate && <Link to="/docker/create" className="btn-primary"><Plus className="h-4 w-4" />{t("action.newContainer")}</Link>;

  return (
    <MachineList
      type="docker"
      title={t("docker.containers")}
      isLoading={isLoading}
      error={error}
      rows={docker.map((ct) => ({
        key: ct.id,
        name: ct.name || ct.id.slice(0, 12),
        label: resourceLabel(ct, ct.id.slice(0, 12)),
        state: ct.state,
        sub: ct.image,
        userId: ct.userId,
        keywords: `${ct.name} ${ct.id}`,
        extra: [ct.ports?.map((port) => `${port.hostPort}:${port.containerPort}`).join(", ")],
      }))}
      extraColumns={[t("tab.ports")]}
      emptyText={t("docker.noContainers")}
      emptyAction={create}
      actions={(
        <>
          <Link to="/docker/compose" className="btn-secondary">{t("docker.compose")}</Link>
          <Link to="/docker/volumes" className="btn-secondary">{t("docker.volumes")}</Link>
          {create}
        </>
      )}
    />
  );
}
