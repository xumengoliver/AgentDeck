import { useEffect, useMemo, useState } from "react";
import {
  ChevronRight,
  Clock3,
  RefreshCw,
  Timer,
  X
} from "lucide-react";
import type { DashboardSnapshot } from "../types";
import { deck, isTauriRuntime } from "../lib/deckClient";
import {
  collectQuotaSubscriptions,
  formatQuotaCountdown,
  formatQuotaResetClock,
  nextQuotaReset,
  quotaRemainingPct,
  quotaStatusLabel,
  quotaTone,
  resetRemainingMs,
  type QuotaLane,
  type QuotaSubscription
} from "../lib/quotaSubscriptions";
import { cn } from "../lib/format";
import { ProviderMark } from "../components/ProviderMark";
import "./quota.css";

function QuotaLaneView({
  label,
  lane,
  now
}: {
  label: "5 小时" | "本周";
  lane?: QuotaLane;
  now: number;
}) {
  if (!lane) {
    return (
      <div className="qh-lane is-empty">
        <span className="qh-lane-label">{label}</span>
        <strong>—</strong>
        <span className="qh-lane-reset">未提供</span>
      </div>
    );
  }
  const remaining = quotaRemainingPct(lane) ?? 0;
  const resetMs = resetRemainingMs(lane.resetsAt, now);
  const tone = quotaTone(lane);
  return (
    <div className={cn("qh-lane", `is-${tone}`)}>
      <div className="qh-lane-top">
        <span>{label}</span>
        <strong>余 {remaining}%</strong>
      </div>
      <strong className="qh-lane-countdown">
        {resetMs == null ? "重置未知" : formatQuotaCountdown(resetMs)}
      </strong>
      <div className="qh-lane-bar">
        <span style={{ width: `${remaining}%` }} />
      </div>
      <span className="qh-lane-reset">
        {formatQuotaResetClock(lane.resetsAt, new Date(now))}
      </span>
    </div>
  );
}

function QuotaCard({
  subscription,
  now
}: {
  subscription: QuotaSubscription;
  now: number;
}) {
  return (
    <article className={cn("qh-card", `is-${subscription.status}`, subscription.current && "is-current")}>
      <header className="qh-card-head">
        <ProviderMark provider={subscription.provider} size={22} />
        <div className="qh-card-identity">
          <strong>{subscription.name}</strong>
          <span>
            {subscription.meta}
            {subscription.plan ? ` · ${subscription.plan}` : ""}
          </span>
        </div>
        {subscription.current && <span className="qh-current">当前</span>}
        <span className={cn("qh-status", `is-${subscription.status}`)}>
          {quotaStatusLabel(subscription.status)}
        </span>
      </header>
      <div className="qh-lanes">
        <QuotaLaneView label="5 小时" lane={subscription.five} now={now} />
        <QuotaLaneView label="本周" lane={subscription.weekly} now={now} />
      </div>
    </article>
  );
}

export function QuotaWidgetApp() {
  const [snapshot, setSnapshot] = useState<DashboardSnapshot | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    const preview = !isTauriRuntime();
    document.body.classList.add(preview ? "quota-preview" : "quota-body");
    return () => {
      document.body.classList.remove("quota-body", "quota-preview");
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    void deck
      .getSnapshot()
      .then((next) => {
        if (!cancelled) setSnapshot(next);
      })
      .catch((error) => {
        if (!cancelled) setMessage(error instanceof Error ? error.message : String(error));
      });
    void deck
      .subscribe((next) => {
        if (!cancelled) setSnapshot(next);
      })
      .then((cleanup) => {
        if (cancelled) cleanup();
        else unlisten = cleanup;
      });
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => {
      cancelled = true;
      unlisten?.();
      window.clearInterval(timer);
    };
  }, []);

  const subscriptions = useMemo(
    () => (snapshot ? collectQuotaSubscriptions(snapshot) : []),
    [snapshot]
  );
  const nextReset = useMemo(
    () => nextQuotaReset(subscriptions, now),
    [subscriptions, now]
  );
  const clock = new Date(now).toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  });

  const refresh = async () => {
    if (busy) return;
    setBusy(true);
    setMessage(null);
    try {
      await Promise.allSettled([deck.refresh(), deck.refreshZcodePool()]);
      setSnapshot(await deck.getSnapshot());
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const close = async () => {
    if (isTauriRuntime()) {
      await deck.closeQuotaWidget();
    } else {
      window.close();
    }
  };

  const openDashboard = async () => {
    if (isTauriRuntime()) await deck.closeQuotaWidget();
    await deck.openDashboard();
  };

  return (
    <div className="quota-hud">
      <header className="qh-head">
        <div className="qh-drag" data-tauri-drag-region>
          <span className="qh-mark">
            <Timer size={16} />
          </span>
          <div className="qh-title">
            <strong>限额重置</strong>
            <span>5h / 周额度 · 桌面常驻</span>
          </div>
        </div>
        <div className="qh-actions">
          <span className="qh-clock">{clock}</span>
          <button
            type="button"
            className="qh-icon-button"
            onClick={() => void refresh()}
            title="刷新额度"
            aria-label="刷新额度"
          >
            <RefreshCw size={13} className={busy ? "qh-spin" : undefined} />
          </button>
          <button
            type="button"
            className="qh-icon-button"
            onClick={() => void close()}
            title="收起限额小组件"
            aria-label="收起限额小组件"
          >
            <X size={14} />
          </button>
        </div>
      </header>

      {message && (
        <button type="button" className="qh-message" onClick={() => setMessage(null)}>
          <span>{message}</span>
          <X size={11} />
        </button>
      )}

      <div className="qh-next">
        <span className="qh-next-label">
          <Clock3 size={11} /> 最近重置
        </span>
        {nextReset ? (
          <>
            <strong>{formatQuotaCountdown(nextReset.remainingMs)}</strong>
            <span>
              {nextReset.subscription.name} · {nextReset.laneLabel}
            </span>
          </>
        ) : (
          <span>等待重置数据</span>
        )}
      </div>

      <div className="qh-list">
        {!snapshot && <div className="qh-loading">正在读取订阅额度…</div>}
        {snapshot && subscriptions.length === 0 && (
          <div className="qh-empty">
            <Timer size={22} />
            <strong>还没有 5h / 周额度</strong>
            <p>
              运行 Claude Code 或 Codex 会话，或在设置中启用 ZCode 账号池。
            </p>
            <button type="button" onClick={() => void refresh()}>
              <RefreshCw size={12} /> 重新检测
            </button>
          </div>
        )}
        {subscriptions.map((subscription) => (
          <QuotaCard key={subscription.id} subscription={subscription} now={now} />
        ))}
      </div>

      <footer className="qh-foot">
        <span className="qh-foot-status">
          <i /> 倒计时实时 · 额度 60s 同步
        </span>
        <button type="button" className="qh-open" onClick={() => void openDashboard()}>
          控制台 <ChevronRight size={11} />
        </button>
      </footer>
    </div>
  );
}
