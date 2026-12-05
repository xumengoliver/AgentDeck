import { useEffect, useMemo, useState } from "react";
import { Timer } from "lucide-react";
import type { DashboardSnapshot } from "../types";
import { deck, isTauriRuntime } from "../lib/deckClient";
import { collectQuotaSubscriptions } from "../lib/quotaSubscriptions";
import { QuotaCardView } from "./QuotaCardView";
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

  useEffect(() => {
    if (preview) return;
    const count = subscriptions.length;
    const height = count === 0 ? 140 : Math.min(420, 20 + count * 72 + Math.max(0, count - 1) * 6);
    void import("@tauri-apps/api/window").then(({ getCurrentWindow, LogicalSize }) =>
      getCurrentWindow().setSize(new LogicalSize(330, height)).catch(() => undefined)
    );
  }, [subscriptions.length, preview]);

  return (
    <div className="quota-tray-panel">
      <div className="quota-tray-scroll">
        {subscriptions.map((subscription) => (
          <QuotaCardView key={subscription.id} subscription={subscription} now={now} />
        ))}
        {snapshot && subscriptions.length === 0 && (
          <div className="quota-tray-empty">
            <Timer size={18} />
            <strong>没有 5h / 周额度</strong>
            <p>运行 Claude Code / Codex，或启用 ZCode 账号池。</p>
          </div>
        )}
      </div>
    </div>
  );
}
