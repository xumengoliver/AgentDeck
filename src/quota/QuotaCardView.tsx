import { X } from "lucide-react";
import type { QuotaLane, QuotaSubscription } from "../lib/quotaSubscriptions";
import {
  formatQuotaCountdown,
  formatQuotaResetClock,
  quotaRemainingPct,
  quotaStatusLabel,
  quotaTone,
  resetRemainingMs
} from "../lib/quotaSubscriptions";
import { ProviderMark } from "../components/ProviderMark";
import { cn } from "../lib/format";

function Lane({
  label,
  lane,
  now
}: {
  label: "5h" | "周";
  lane?: QuotaLane;
  now: number;
}) {
  if (!lane) {
    return (
      <div className="qcard-lane is-empty">
        <span className="qcard-lane-label">{label}</span>
        <strong>—</strong>
        <span className="qcard-lane-meta">未提供</span>
      </div>
    );
  }
  const remaining = quotaRemainingPct(lane) ?? 0;
  const resetMs = resetRemainingMs(lane.resetsAt, now);
  return (
    <div className={cn("qcard-lane", `is-${quotaTone(lane)}`)}>
      <span className="qcard-lane-label">{label}</span>
      <strong>{resetMs == null ? "未知" : formatQuotaCountdown(resetMs)}</strong>
      <span className="qcard-lane-meta">
        余 {remaining}% · {formatQuotaResetClock(lane.resetsAt, new Date(now))}
      </span>
    </div>
  );
}

export function QuotaCardView({
  subscription,
  now,
  onClose,
  preview = false
}: {
  subscription: QuotaSubscription;
  now: number;
  onClose?: () => void;
  preview?: boolean;
}) {
  return (
    <article
      className={cn(
        "qcard",
        `is-${subscription.status}`,
        subscription.current && "is-current",
        preview && "is-preview"
      )}
      aria-label={`${subscription.name} 限额重置`}
    >
      <span className="qcard-tab" aria-hidden="true" />
      <div className="qcard-main">
        <header className="qcard-head">
          <ProviderMark provider={subscription.provider} size={19} />
          <div className="qcard-identity">
            <strong>{subscription.name}</strong>
            <span>
              {subscription.meta}
              {subscription.plan ? ` · ${subscription.plan}` : ""}
            </span>
          </div>
          {subscription.current && <span className="qcard-current">当前</span>}
          <span className={cn("qcard-status", `is-${subscription.status}`)}>
            {quotaStatusLabel(subscription.status)}
          </span>
          {onClose && (
            <button
              type="button"
              className="qcard-close"
              onClick={onClose}
              title="收起这条限额"
              aria-label="收起这条限额"
            >
              <X size={12} />
            </button>
          )}
        </header>
        <div className="qcard-lanes">
          <Lane label="5h" lane={subscription.five} now={now} />
          <Lane label="周" lane={subscription.weekly} now={now} />
        </div>
      </div>
    </article>
  );
}
