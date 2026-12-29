import React from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { apiGet } from "../api/client";
import { Terminal } from "../components/Terminal";
import type { SystemInfo } from "@auxinux/shared";

interface HostShellProps {
  infoPath?: string;
  ticketPath?: string;
  title?: string;
  subtitle?: string;
}

export default function HostShell({
  infoPath = "/api/system/info",
  ticketPath = "/api/system/host/console-ticket",
  title,
  subtitle,
}: HostShellProps) {
  const { t } = useTranslation();
  const { data: info } = useQuery<SystemInfo>({
    queryKey: ["system", "info", infoPath],
    queryFn: () => apiGet<SystemInfo>(infoPath),
    staleTime: 60_000,
  });

  return (
    <div className="flex h-full flex-col gap-3 p-3 sm:p-4">
      <div className="flex items-end justify-between gap-3 flex-wrap sm:flex-nowrap">
        <div>
          <h1 className="text-xl font-bold text-text-100">{title ?? t("hostShell.title")}</h1>
          <p className="text-sm text-text-500">
            {subtitle ?? t("hostShell.subtitle")}
          </p>
        </div>
        {info && (
          <div className="hidden text-right text-xs text-text-500 sm:block">
            <div>{info.hostname}</div>
            <div>{info.os}</div>
          </div>
        )}
      </div>

      <div className="card min-h-0 flex-1 overflow-hidden p-1 sm:p-2">
        <Terminal ticketPath={ticketPath} className="h-full" />
      </div>
    </div>
  );
}
