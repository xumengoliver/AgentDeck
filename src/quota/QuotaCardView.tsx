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

function LaneRow({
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
      <div className="qcard-row is-empty">
        <span className="qcard-lane-label">{label}</span>
        <strong>—</strong>
        <span className="qcard-balance">无数据</span>
      </div>
    );
  }
  const remaining = quotaRemainingPct(lane) ?? 0;
  const resetMs = resetRemainingMs(lane.resetsAt, now);
  const hasReset = resetMs != null;
  const reset = hasReset
    ? formatQuotaResetClock(lane.resetsAt, new Date(now)).replace(" 重置", "")
    : "无重置时间";
  return (
    <div className={cn("qcard-row", `is-${quotaTone(lane)}`)}>
      <span className="qcard-lane-label">{label}</span>
      <strong>{hasReset ? formatQuotaCountdown(resetMs) : `剩余 ${remaining}%`}</strong>
      <span className="qcard-balance">{hasReset ? `剩余 ${remaining}%` : "无重置时间"}</span>
      <span
        className="qcard-reset"
        title={hasReset ? formatQuotaResetClock(lane.resetsAt, new Date(now)) : "额度接口未提供该窗口的重置时间"}
      >
        {reset}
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
  const weeklyOnly = !subscription.five && Boolean(subscription.weekly);
  return (
    <article
      className={cn(
        "qcard",
        `is-${subscription.status}`,
        subscription.current && "is-current",
        weeklyOnly && "is-weekly-only",
        preview && "is-preview"
      )}
      aria-label={`${subscription.name} 额度与重置时间`}
    >
      <header className="qcard-head">
        <ProviderMark provider={subscription.provider} size={16} />
        <strong className="qcard-name">{subscription.name}</strong>
        <span className="qcard-meta">
          {subscription.meta}
          {subscription.plan ? ` · ${subscription.plan}` : ""}
          {weeklyOnly ? " · 仅本周额度" : ""}
        </span>
        {subscription.current && <span className="qcard-current">当前</span>}
        <span
          className={cn("qcard-dot", `is-${subscription.status}`)}
          title={quotaStatusLabel(subscription.status)}
        />
        {onClose && (
          <button
            type="button"
            className="qcard-close"
            onClick={onClose}
            title="收起这条限额"
            aria-label="收起这条限额"
          >
            <X size={11} />
          </button>
        )}
      </header>
      <div className="qcard-rows">
        <LaneRow label="5h" lane={subscription.five} now={now} />
        <LaneRow label="周" lane={subscription.weekly} now={now} />
      </div>
    </article>
  );
}
