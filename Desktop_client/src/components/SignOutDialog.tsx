import { useState } from "react";
import { Loader2, LogOut } from "lucide-react";
import { useLanguage } from "@/i18n";

/** Signing out revokes this device on the server: always asked, unlike a mode change. */
export function SignOutDialog({ name, onCancel, onConfirm, onChangeMode }: {
  name: string;
  onCancel: () => void;
  onConfirm: () => Promise<void>;
  onChangeMode: () => void;
}) {
  const { t } = useLanguage();
  const [busy, setBusy] = useState(false);
  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-black/60 p-4" role="dialog" aria-modal="true" aria-labelledby="sign-out-title" onKeyDown={(event) => { if (event.key === "Escape" && !busy) onCancel(); }}>
      <div className="w-full max-w-md rounded border border-virtua-border bg-virtua-panel p-5 shadow-panel">
        <h2 id="sign-out-title" className="flex items-center gap-2 text-lg font-semibold"><LogOut className="h-5 w-5 text-virtua-red" />{t("conn.sign_out_title")} {name} ?</h2>
        <p className="mt-3 text-sm leading-6 text-virtua-muted">{t("conn.sign_out_desc")}</p>
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <button type="button" autoFocus className="virtua-button" disabled={busy} onClick={onCancel}>{t("general.cancel")}</button>
          <button type="button" className="virtua-button" disabled={busy} onClick={onChangeMode}>{t("conn.change_mode")}</button>
          <button
            type="button"
            className="virtua-button !border-virtua-red/60 !text-virtua-red"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              void onConfirm();
            }}
          >
            {busy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
            {t("conn.sign_out_confirm")}
          </button>
        </div>
      </div>
    </div>
  );
}
