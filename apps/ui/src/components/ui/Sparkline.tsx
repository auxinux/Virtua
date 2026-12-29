import React, { useState } from "react";

export interface SparklineSeries { values: number[]; color: string; label: string }

interface SparklineProps {
  series: SparklineSeries[];
  /** Time of each sample (ms), read out on hover. */
  times: number[];
  /** Fixed top of the scale (100 for a percentage); the highest value otherwise. */
  max?: number;
  format: (value: number) => string;
  className?: string;
}

const W = 240;
const H = 48;

/** Recent history of a figure. The scale starts at zero, so a flat line looks flat. */
export function Sparkline({ series, times, max, format, className = "h-12" }: SparklineProps) {
  const [hover, setHover] = useState<number | null>(null);
  const count = times.length;
  if (count < 2) return <div className={`${className} w-full border-b border-surface-500`} />;

  const top = Math.max(max ?? Math.max(...series.flatMap((s) => s.values)), 1e-9);
  const x = (index: number) => (index / (count - 1)) * W;
  const y = (value: number) => H - 1.5 - (Math.min(value, top) / top) * (H - 3);
  const at = hover === null ? null : Math.min(hover, count - 1);

  return (
    <div
      className={`relative w-full touch-pan-y ${className}`}
      onPointerMove={(event) => {
        const box = event.currentTarget.getBoundingClientRect();
        setHover(Math.round(Math.max(0, Math.min(1, (event.clientX - box.left) / box.width)) * (count - 1)));
      }}
      onPointerLeave={() => setHover(null)}
    >
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="h-full w-full" aria-hidden>
        <line x1={0} x2={W} y1={H - 0.5} y2={H - 0.5} className="stroke-surface-500" vectorEffect="non-scaling-stroke" />
        {series.map((s) => {
          const points = s.values.map((value, index) => `${x(index).toFixed(1)},${y(value).toFixed(1)}`).join(" ");
          return (
            <g key={s.label}>
              {series.length === 1 && <polygon points={`0,${H} ${points} ${W},${H}`} fill={s.color} opacity={0.12} />}
              <polyline points={points} fill="none" stroke={s.color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
            </g>
          );
        })}
        {at !== null && <line x1={x(at)} x2={x(at)} y1={0} y2={H} className="stroke-text-400" vectorEffect="non-scaling-stroke" />}
      </svg>
      {at !== null && (
        <div
          className="floating-panel pointer-events-none absolute bottom-full z-10 mb-1 whitespace-nowrap px-2 py-1 text-xs text-text-200"
          style={at < count / 2 ? { left: `${(at / (count - 1)) * 100}%` } : { right: `${100 - (at / (count - 1)) * 100}%` }}
        >
          <div className="text-2xs text-text-400">{new Date(times[at]).toLocaleTimeString()}</div>
          {series.map((s) => (
            <div key={s.label} className="flex items-center gap-1.5 tabular-nums">
              <span className="h-0.5 w-2.5 rounded" style={{ background: s.color }} />{s.label} {format(s.values[at] ?? 0)}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
