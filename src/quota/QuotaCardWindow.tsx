import { useEffect, useMemo, useState } from "react";
import { Timer } from "lucide-react";
import type { DashboardSnapshot } from "../types";
import { deck, isTauriRuntime } from "../lib/deckClient";
import { collectQuotaSubscriptions, type QuotaSubscription } from "../lib/quotaSubscriptions";
import { QuotaCardView } from "./QuotaCardView";
import "./quota.css";

function readId(): string {
  const injected = (window as Window & { __AGENTDECK_QUOTA_ID__?: string }).__AGENTDECK_QUOTA_ID__;
  return injected ?? new URLSearchParams(window.location.search).get("id") ?? "";
}

export function QuotaCardWindow() {
  const id = useMemo(readId, []);
  const [snapshot, setSnapshot] = useState<DashboardSnapshot | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    document.body.classList.add("quota-card-body");
    return () => document.body.classList.remove("quota-card-body");
  }, []);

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

  const subscription: QuotaSubscription | undefined = useMemo(() => {
    if (!snapshot) return undefined;
    return collectQuotaSubscriptions(snapshot).find((item) => item.id === id);
  }, [snapshot, id]);

  if (!subscription) {
    return (
      <div className="qcard qcard-missing">
        <span className="qcard-tab" />
        <div className="qcard-missing-body">
          <Timer size={14} />
          <span>额度数据更新中</span>
        </div>
      </div>
    );
  }

  return (
    <QuotaCardView
      subscription={subscription}
      now={now}
      onClose={() => {
        if (isTauriRuntime()) void deck.dismissQuotaCard(id);
      }}
    />
  );
}
