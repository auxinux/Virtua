import { formatBytes, percentOf } from "@/lib/format";
import type { VdmUsage } from "@/types/vdm";

const tone = (percent: number) => (percent < 75 ? "bg-accent-blue" : percent < 90 ? "bg-state-paused" : "bg-state-stopped");

export function Bar({ percent, label, className = "" }: { percent: number | null; label?: string; className?: string }) {
  const value = percent === null || !Number.isFinite(percent) ? 0 : Math.max(0, Math.min(100, percent));
  return (
    <div role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(value)} className={`h-1.5 overflow-hidden rounded-full bg-surface-500/70 ${className}`}>
      <div className={`h-full rounded-full transition-[width] duration-500 ${tone(value)}`} style={{ width: `${value}%` }} />
    </div>
  );
}

const shown = (percent: number | null) => (percent === null || !Number.isFinite(percent) ? "—" : `${Math.round(percent)}%`);

/** One line: name, bar, value. A dash while the figure is unknown. */
export function MeterRow({ label, percent, title }: { label: string; percent: number | null; title?: string }) {
  return (
    <div className="flex items-center gap-2.5 text-xs" title={title}>
      <span className="w-16 shrink-0 text-text-400">{label}</span>
      <Bar percent={percent} label={label} className="min-w-[2.5rem] flex-1" />
      <span className="w-9 shrink-0 text-right tabular-nums text-text-200">{shown(percent)}</span>
    </div>
  );
}

/** Name and value above the bar, details under it. */
export function MeterBlock({ label, percent, detail }: { label: string; percent: number | null; detail?: string }) {
  return (
    <div className="min-w-0">
      <div className="mb-1.5 flex items-baseline justify-between gap-2">
        <span className="truncate text-xs text-text-400">{label}</span>
        <span className="text-lg font-semibold leading-none tabular-nums text-text-100">{shown(percent)}</span>
      </div>
      <Bar percent={percent} label={label} />
      {detail && <div className="mt-1.5 truncate text-xs text-text-500">{detail}</div>}
    </div>
  );
}

/** How full a storage is, in space rather than in percent alone. */
export function SpaceBar({ usage, label }: { usage: VdmUsage | null; label: string }) {
  if (!usage) return <span className="text-xs text-text-500">—</span>;
  const percent = percentOf(usage.usedBytes, usage.totalBytes);
  return (
    <div className="min-w-0">
      <Bar percent={percent} label={label} />
      <div className="mt-1 flex justify-between gap-2 text-xs text-text-500">
        <span className="truncate">{formatBytes(usage.usedBytes)} / {formatBytes(usage.totalBytes)}</span>
        <span className="tabular-nums text-text-300">{shown(percent)}</span>
      </div>
    </div>
  );
}
