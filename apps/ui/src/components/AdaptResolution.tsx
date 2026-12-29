import React, { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Scaling } from "lucide-react";

const key = (vm: string) => `auxinux-console-adapt:${vm}`;
const read = (vm: string) => { try { return localStorage.getItem(key(vm)) === "1"; } catch { return false; } };

/**
 * May the graphical console change the resolution of this VM to the size of the
 * window? Off unless asked for: a Linux text console keeps the number of lines
 * it started with, so on a smaller screen its last lines — the prompt — are cut.
 */
export function useAdaptResolution(vm: string): [boolean, () => void] {
  const [on, setOn] = useState(() => read(vm));
  useEffect(() => setOn(read(vm)), [vm]);
  const toggle = useCallback(() => setOn((was) => {
    try {
      if (was) localStorage.removeItem(key(vm));
      else localStorage.setItem(key(vm), "1");
    } catch { /* private window: for this page only */ }
    return !was;
  }), [vm]);
  return [on, toggle];
}

export function AdaptResolutionButton({ on, onToggle }: { on: boolean; onToggle: () => void }) {
  const { t } = useTranslation();
  return (
    <button type="button" aria-pressed={on} onClick={onToggle} title={t("console.adaptHelp")} className={`btn-sm inline-flex items-center gap-1.5 ${on ? "btn-primary" : "btn-secondary"}`}>
      <Scaling className="h-3.5 w-3.5" />{t("console.adapt")}
    </button>
  );
}
