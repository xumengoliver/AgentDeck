import type { CSSProperties } from "react";
import type { QuotaKind } from "../types";
import { pct } from "../lib/format";

export function ProgressBar({
  value,
  tone = "accent",
  height = 6,
  shimmer = false
}: {
  value: number;
  tone?: "accent" | "warn" | "danger" | "muted";
  height?: number;
  shimmer?: boolean;
}) {
  const width = pct(value);
  return (
    <div
      className={`progress-bar tone-${tone}`}
      style={{ "--progress": `${width}%`, height } as CSSProperties}
      role="progressbar"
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
      <ProgressBar value={value} tone={tone} height={5} />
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
      <ProgressBar value={value} tone={tone} height={5} />
      <span className="context-detail">
        {(usedTokens / 1000).toFixed(0)}K / {(window / 1000).toFixed(0)}K tokens
      </span>
    </div>
  );
}
