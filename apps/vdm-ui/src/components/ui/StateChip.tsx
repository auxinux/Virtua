const COLORS: Record<string, string> = {
  running: "pill-green", stopped: "pill-gray", exited: "pill-gray", paused: "pill-yellow",
  suspended: "pill-yellow", crashed: "pill-red", unknown: "pill-gray",
};

/** Power state of a guest; `stale` when its node no longer answers and only the last known list is shown. */
export function StateChip({ state, stale, staleSince }: { state: string; stale?: boolean; staleSince?: string }) {
  if (stale) {
    return (
      <span className="pill-yellow whitespace-nowrap" title={`The node does not answer.${staleSince ? ` Last seen ${new Date(staleSince).toLocaleString()}.` : ""}`}>
        no answer
      </span>
    );
  }
  return <span className={COLORS[state.toLowerCase()] ?? "pill-gray"}>{state}</span>;
}
