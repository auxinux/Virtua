import { tr } from "@/lib/i18n";
import { stateLabel } from "@/lib/labels";
import { formatDateTime } from "@/lib/format";

const COLORS: Record<string, string> = {
  running: "pill-green", stopped: "pill-gray", exited: "pill-gray", paused: "pill-yellow",
  suspended: "pill-yellow", crashed: "pill-red", unknown: "pill-gray",
};

/** Power state of a guest; `stale` when its node no longer answers and only the last known list is shown. */
export function StateChip({ state, stale, staleSince }: { state: string; stale?: boolean; staleSince?: string }) {
  if (stale) {
    return (
      <span className="pill-yellow whitespace-nowrap" title={staleSince ? tr("The node does not answer. Last seen {{date}}.", { date: formatDateTime(staleSince) }) : tr("The node does not answer.")}>
        {tr("no answer")}
      </span>
    );
  }
  return <span className={COLORS[state.toLowerCase()] ?? "pill-gray"}>{stateLabel(state)}</span>;
}
