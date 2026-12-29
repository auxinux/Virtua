import React from "react";

const tone = (percent: number) => (percent < 60 ? "bg-green-500" : percent < 85 ? "bg-yellow-400" : "bg-red-500");

/** Thin bar with its value; a dash while the figure is unknown. */
export function UsageMeter({ percent, label, className = "" }: { percent?: number | null; label?: string; className?: string }) {
  const known = typeof percent === "number" && Number.isFinite(percent);
  const value = known ? Math.max(0, Math.min(100, percent)) : 0;
  return (
    <div className={`flex items-center gap-2 text-xs ${className}`}>
      {label && <span className="w-9 shrink-0 text-text-500">{label}</span>}
      <div
        className="h-1.5 min-w-[2.5rem] flex-1 overflow-hidden rounded-full bg-surface-500"
        role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(value)} aria-label={label}
      >
        <div className={`h-full rounded-full transition-[width] duration-500 ${tone(value)}`} style={{ width: `${value}%` }} />
      </div>
      <span className="w-9 shrink-0 text-right font-mono tabular-nums text-text-300">{known ? `${Math.round(value)}%` : "—"}</span>
    </div>
  );
}
