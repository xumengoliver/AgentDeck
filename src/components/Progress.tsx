import type { CSSProperties, ReactNode } from "react";
import type { QuotaKind } from "../types";
import { pct } from "../lib/format";

export function ProgressBar({
  value,
  tone = "accent",
  height = 6,
  shimmer = false,
  label = "进度"
}: {
  value: number;
  tone?: "accent" | "warn" | "danger" | "muted";
  height?: number;
  shimmer?: boolean;
  /** Accessible name; the percentage is announced from aria-valuenow. */
  label?: string;
}) {
  const width = pct(value);
  return (
    <div
      className={`progress-bar tone-${tone}`}
      style={{ "--progress": `${width}%`, height } as CSSProperties}
      role="progressbar"
      aria-label={label}
      aria-valuenow={width}
      aria-valuemin={0}
      aria-valuemax={100}
    >
      <span className={`progress-fill${shimmer ? " is-shimmer" : ""}`} />
    </div>
  );
}

export function QuotaBar({
  label,
  usedPct,
  detail,
  resetsAt,
  kind
}: {
  label: string;
  usedPct: number;
  detail?: string | null;
  resetsAt?: string | null;
  kind?: QuotaKind;
}) {
  if (kind === "balance") {
    return (
      <div className="quota-row is-balance">
        <div className="quota-row-head">
          <span className="quota-label">{label}</span>
          <span className="quota-balance-value">{detail ?? "—"}</span>
        </div>
      </div>
    );
  }
  const value = pct(usedPct);
  const tone = value >= 90 ? "danger" : value >= 70 ? "warn" : "accent";
  return (
    <div className="quota-row">
      <div className="quota-row-head">
        <span className="quota-label">{label}</span>
        <span className={`quota-value tone-${tone}`}>{value}%</span>
      </div>
      <ProgressBar value={value} tone={tone} height={5} label={`${label} 已用`} />
      {(detail || resetsAt) && <span className="quota-detail">{detail ?? resetsAt}</span>}
    </div>
  );
}

export function ContextMeter({ usedPct, usedTokens, window }: { usedPct: number; usedTokens: number; window: number }) {
  const value = pct(usedPct);
  const tone = value >= 85 ? "danger" : value >= 65 ? "warn" : "accent";
  return (
    <div className="context-meter">
      <div className="context-meter-head">
        <span>上下文</span>
        <span className={`context-value tone-${tone}`}>{value}%</span>
      </div>
      <ProgressBar value={value} tone={tone} height={5} label="上下文占用" />
      <span className="context-detail">
        {(usedTokens / 1000).toFixed(0)}K / {(window / 1000).toFixed(0)}K tokens
      </span>
    </div>
  );
}

export function ProgressRing({
  value,
  size = 30,
  stroke = 2.5,
  tone = "accent",
  label,
  icon,
  title,
  ringColor
}: {
  value: number;
  size?: number;
  stroke?: number;
  tone?: "accent" | "warn" | "danger" | "muted";
  label?: string;
  icon?: ReactNode;
  title?: string;
  ringColor?: string;
}) {
  const clamped = Math.max(0, Math.min(100, Math.round(value)));
  const radius = (size - stroke) / 2;
  const circumference = 2 * Math.PI * radius;
  const offset = circumference * (1 - clamped / 100);
  const style = {
    width: size,
    height: size,
    ...(ringColor ? { "--ring-color": ringColor } : {})
  } as CSSProperties;
  return (
    <span
      className={`progress-ring tone-${tone}`}
      style={style}
      title={title ?? `${clamped}%`}
      role="progressbar"
      aria-label={title ?? label ?? "进度"}
      aria-valuenow={clamped}
      aria-valuemin={0}
      aria-valuemax={100}
    >
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
        <circle
          className="progress-ring-track"
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          strokeWidth={stroke}
        />
        <circle
          className="progress-ring-value"
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          strokeWidth={stroke}
          strokeDasharray={circumference}
          strokeDashoffset={offset}
          strokeLinecap="round"
          transform={`rotate(-90 ${size / 2} ${size / 2})`}
        />
      </svg>
      <span className={icon ? "progress-ring-label has-icon" : "progress-ring-label"}>
        {icon ?? label ?? `${clamped}%`}
      </span>
    </span>
  );
}
