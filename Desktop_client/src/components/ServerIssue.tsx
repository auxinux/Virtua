import { useEffect, useState } from "react";
import { ArrowLeft, Loader2, RotateCcw, ServerOff } from "lucide-react";
import { useLanguage } from "@/i18n";
import type { InventoryIssue } from "@/inventory";

function useCountdown(until: number) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [until]);
  return Math.max(0, Math.ceil((until - now) / 1000));
}

function RetryLine({ issue }: { issue: InventoryIssue }) {
  const { t } = useLanguage();
  const left = useCountdown(issue.retryAt);
  return <span className="tabular-nums">{left > 0 ? `${t("conn.retry_in")} ${left} s` : t("conn.retrying")}</span>;
}

/** Above the last known inventory, while the server does not answer. */
export function ServerIssueBanner({ issue, onRetry }: { issue: InventoryIssue; onRetry: () => void }) {
  const { t } = useLanguage();
  return (
    <div role="status" className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-virtua-yellow/40 bg-virtua-yellow/10 px-4 py-1.5 text-xs text-virtua-text">
      <ServerOff className="h-4 w-4 shrink-0 text-virtua-yellow" />
      <span className="min-w-0 flex-1">{issue.message} <span className="text-virtua-muted">{t("conn.stale")} <RetryLine issue={issue} /></span></span>
      <button type="button" className="virtua-button !h-7 !px-2.5 text-xs" onClick={onRetry}>{t("conn.retry")}</button>
    </div>
  );
}

/** Nothing to show yet: connecting to a server, or waiting for it. */
export function ServerWaiting({ name, issue, onRetry, onBack, children }: {
  /** Server being opened; none for this computer. */
  name?: string;
  issue: InventoryIssue | null;
  onRetry: () => void;
  onBack: () => void;
  children?: React.ReactNode;
}) {
  const { t } = useLanguage();
  // A start that takes a second shows no text that would only flash by.
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setSlow(true), 800);
    return () => window.clearTimeout(timer);
  }, []);

  if (!issue) {
    return (
      <div className="grid h-screen place-items-center bg-virtua-bg text-virtua-text">
        <div className="grid justify-items-center gap-4">
          <div className="h-8 w-8 animate-spin rounded-full border-2 border-virtua-accent border-t-transparent" />
          <p className={`text-sm text-virtua-muted ${slow ? "" : "invisible"}`}>{name ? `${t("conn.connecting")} ${name}…` : t("conn.starting")}</p>
          <button type="button" className={`virtua-button ${slow ? "" : "invisible"}`} onClick={onBack}>
            <ArrowLeft className="mr-2 h-4 w-4" />{t("conn.back")}
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="grid min-h-screen place-items-center bg-virtua-bg p-6 text-virtua-text">
      <div className="grid w-full max-w-lg gap-5">
        <section role="alert" className="rounded border border-virtua-border bg-virtua-panel p-5 shadow-panel">
          <div className="flex items-start gap-3">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded bg-virtua-yellow/15 text-virtua-yellow"><ServerOff className="h-5 w-5" /></span>
            <div className="min-w-0">
              <h1 className="text-lg font-semibold">{name ? t("conn.unreachable") : t("conn.local_problem")}</h1>
              {name ? <p className="truncate text-sm text-virtua-muted">{name}</p> : null}
            </div>
          </div>
          <p className="mt-4 break-words text-sm">{issue.message}</p>
          {name ? <p className="mt-2 text-sm text-virtua-muted">{t("conn.unreachable_desc")}</p> : null}
          <p className="mt-4 flex items-center gap-2 text-xs text-virtua-muted"><Loader2 className="h-3.5 w-3.5 animate-spin" /><RetryLine issue={issue} /></p>
          <div className="mt-4 flex flex-wrap gap-2">
            <button type="button" className="virtua-button-primary" onClick={onRetry}><RotateCcw className="mr-2 h-4 w-4" />{t("conn.retry")}</button>
            <button type="button" className="virtua-button" onClick={onBack}><ArrowLeft className="mr-2 h-4 w-4" />{t("conn.back")}</button>
          </div>
        </section>
        {children}
      </div>
    </div>
  );
}
