import { useEffect, useMemo, useState } from "react";
import { Timer } from "lucide-react";
import type { DashboardSnapshot } from "../types";
import { deck, isTauriRuntime } from "../lib/deckClient";
import { collectQuotaSubscriptions } from "../lib/quotaSubscriptions";
import { QuotaCardView } from "./QuotaCardView";
import { DeepseekQuotaCard } from "./DeepseekQuotaCard";
import "./quota.css";

export function QuotaTrayApp() {
  const preview = !isTauriRuntime();
  const [snapshot, setSnapshot] = useState<DashboardSnapshot | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    document.body.classList.add(preview ? "quota-preview" : "quota-popover-body");
    return () => {
      document.body.classList.remove("quota-preview", "quota-popover-body");
    };
  }, [preview]);

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    void deck
      .getSnapshot()
      .then((next) => {
        if (!cancelled) setSnapshot(next);
      })
      .catch(() => undefined);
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
  const deepseekAccounts = useMemo(
    () =>
      (snapshot?.deepseekPool?.accounts ?? []).filter(
        (account) => account.hasKey && (account.enabled || account.balances.length > 0)
      ),
    [snapshot]
  );
  const cardCount = subscriptions.length + deepseekAccounts.length;

  useEffect(() => {
    if (preview) return;
    const sectionGap = deepseekAccounts.length > 0 ? 25 : 0;
    const height = Math.min(
      420,
      Math.max(140, 24 + cardCount * 72 + Math.max(0, cardCount - 1) * 6 + sectionGap)
    );
    void import("@tauri-apps/api/window").then(({ getCurrentWindow, LogicalSize }) =>
      getCurrentWindow().setSize(new LogicalSize(330, height)).catch(() => undefined)
    );
  }, [cardCount, deepseekAccounts.length, preview]);

  return (
    <div className="quota-tray-panel">
      <div className="quota-tray-scroll">
        {deepseekAccounts.length > 0 && (
          <div className="quota-section-label">
            <span>DeepSeek 余额</span>
            <span>{deepseekAccounts.length}</span>
          </div>
        )}
        {deepseekAccounts.map((account) => (
          <DeepseekQuotaCard key={account.id} account={account} />
        ))}
        {subscriptions.map((subscription) => (
          <QuotaCardView key={subscription.id} subscription={subscription} now={now} />
        ))}
        {snapshot && cardCount === 0 && (
          <div className="quota-tray-empty">
            <Timer size={18} />
            <strong>没有额度数据</strong>
            <p>运行 Claude Code / Codex，或启用 ZCode / DeepSeek 账号池。</p>
          </div>
        )}
      </div>
    </div>
  );
}
