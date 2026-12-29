import React from "react";
import { useTranslation } from "react-i18next";
import { RotateCw } from "lucide-react";

/** State of a console's connection; once lost, the way to get it back. */
export function ConsoleStatus({ text, onReconnect }: { text: string; onReconnect?: () => void }) {
  const { t } = useTranslation();
  if (!onReconnect) {
    return <div role="status" className="pointer-events-none absolute left-3 top-3 rounded bg-black/65 px-2 py-1 text-xs text-white">{text}</div>;
  }
  return (
    <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-black/70 p-4 text-center text-sm text-white">
      <p role="status" className="max-w-md [overflow-wrap:anywhere]">{text}</p>
      <button type="button" onClick={onReconnect} className="btn-primary"><RotateCw className="h-4 w-4" />{t("console.reconnect")}</button>
    </div>
  );
}
