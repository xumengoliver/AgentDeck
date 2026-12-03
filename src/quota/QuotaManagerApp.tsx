import { useEffect, useMemo, useRef, useState } from "react";
import type { DashboardSnapshot } from "../types";
import { deck, isTauriRuntime } from "../lib/deckClient";
import { collectQuotaSubscriptions } from "../lib/quotaSubscriptions";
import { QuotaCardView } from "./QuotaCardView";
import "./quota.css";

export function QuotaManagerApp() {
  const [snapshot, setSnapshot] = useState<DashboardSnapshot | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const idsRef = useRef<string[]>([]);
  const preview = !isTauriRuntime();

  useEffect(() => {
    document.body.classList.add(preview ? "quota-preview" : "quota-manager-body");
    return () => {
      document.body.classList.remove("quota-preview", "quota-manager-body");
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
  const ids = useMemo(() => subscriptions.map((item) => item.id), [subscriptions]);
  idsRef.current = ids;

  useEffect(() => {
    if (!preview) void deck.syncQuotaCards(ids);
  }, [ids, preview]);

  useEffect(() => {
    if (preview) return;
    let unlisten: (() => void) | undefined;
    void import("@tauri-apps/api/event").then(({ listen }) =>
      listen("deck://quota-open", () => {
        void deck.showQuotaCards(idsRef.current);
      }).then((cleanup) => {
        unlisten = cleanup;
      })
    );
    return () => unlisten?.();
  }, [preview]);

  if (!preview) return null;

  return (
    <div className="quota-preview-stack">
      {subscriptions.map((subscription) => (
        <QuotaCardView
          key={subscription.id}
          subscription={subscription}
          now={now}
          preview
        />
      ))}
      {subscriptions.length === 0 && (
        <div className="qcard qcard-missing qcard-preview-empty">
          <span className="qcard-tab" />
          <div className="qcard-missing-body">
            <span>等待 5h / 周额度数据</span>
          </div>
        </div>
      )}
    </div>
  );
}
