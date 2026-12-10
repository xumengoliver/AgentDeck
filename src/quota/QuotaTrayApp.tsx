import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, RefreshCw, Timer, X } from "lucide-react";
import type { DashboardSnapshot } from "../types";
import { deck, isTauriRuntime } from "../lib/deckClient";
import { collectQuotaSubscriptions } from "../lib/quotaSubscriptions";
import { QuotaCardView } from "./QuotaCardView";
import { DeepseekQuotaCard } from "./DeepseekQuotaCard";
import "./quota.css";

const LOAD_TIMEOUT_MS = 10_000;

/** Keep raw webview errors out of the panel (copy P1-13): say what to check. */
function friendlyError(cause: unknown): string {
  const raw = cause instanceof Error ? cause.message : String(cause);
  if (/failed to fetch|networkerror|load failed|fetch/i.test(raw)) {
    return "无法连接本地网关。请确认 AgentDeck 桌面版正在运行。";
  }
  return raw;
}

export function QuotaTrayApp() {
  const preview = !isTauriRuntime();
  const [snapshot, setSnapshot] = useState<DashboardSnapshot | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [error, setError] = useState<string | null>(null);
  const [interrupted, setInterrupted] = useState(false);
  const [loadingTimedOut, setLoadingTimedOut] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const closeHandler = useRef<() => void>(() => undefined);

  useEffect(() => {
    document.body.classList.add(preview ? "quota-preview" : "quota-popover-body");
    return () => {
      document.body.classList.remove("quota-preview", "quota-popover-body");
    };
  }, [preview]);

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    let failCount = 0;
    setError(null);
    setLoadingTimedOut(false);
    const noteFailure = () => {
      failCount += 1;
      if (failCount >= 2 && !cancelled) setInterrupted(true);
    };
    const noteSuccess = () => {
      failCount = 0;
      if (!cancelled) setInterrupted(false);
    };
    void deck
      .getSnapshot()
      .then((next) => {
        if (cancelled) return;
        setSnapshot(next);
        noteSuccess();
      })
      .catch((cause) => {
        if (cancelled) return;
        setError(friendlyError(cause));
        setInterrupted(true);
      });
    void deck
      .subscribe((next) => {
        if (!cancelled) {
          setSnapshot(next);
          noteSuccess();
        }
      })
      .then((cleanup) => {
        if (cancelled) cleanup();
        else unlisten = cleanup;
      })
      .catch((cause) => {
        if (cancelled) return;
        noteFailure();
        setError((current) => current ?? friendlyError(cause));
      });
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => {
      cancelled = true;
      unlisten?.();
      window.clearInterval(timer);
    };
  }, [reloadKey]);

  // A window that never receives its first snapshot must not stay blank forever.
  useEffect(() => {
    if (snapshot || error) return;
    const timer = window.setTimeout(() => setLoadingTimedOut(true), LOAD_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [snapshot, error]);

  const retry = useCallback(() => {
    setError(null);
    setLoadingTimedOut(false);
    setInterrupted(false);
    setReloadKey((key) => key + 1);
  }, []);

  const openConsole = useCallback(async () => {
    try {
      const result = await deck.openDashboard();
      setNote(result.message);
    } catch (cause) {
      setNote(friendlyError(cause));
    }
  }, []);

  const requestClose = useCallback(async () => {
    if (!isTauriRuntime()) {
      setNote("浏览器预览中不会关闭窗口；关闭标签页即可。");
      return;
    }
    try {
      await deck.closeQuotaWidget();
    } catch {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      await getCurrentWindow().hide();
    }
  }, []);
  closeHandler.current = () => void requestClose();

  // A11Y-22: the panel opens with focus but had no keyboard way out.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      closeHandler.current();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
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
  const failed = !snapshot && (Boolean(error) || loadingTimedOut);

  useEffect(() => {
    if (preview) return;
    const sectionGap = deepseekAccounts.length > 0 ? 25 : 0;
    const height = failed
      ? 180
      : Math.min(
          420,
          Math.max(140, 24 + cardCount * 72 + Math.max(0, cardCount - 1) * 6 + sectionGap)
        );
    void import("@tauri-apps/api/window").then(({ getCurrentWindow, LogicalSize }) =>
      getCurrentWindow().setSize(new LogicalSize(330, height)).catch(() => undefined)
    );
  }, [cardCount, deepseekAccounts.length, preview, failed]);

  const statusText = error
    ? "限额面板连接失败"
    : interrupted
      ? "连接中断，额度数据可能已过期"
      : snapshot
        ? `限额监控：${cardCount} 个额度卡`
        : "正在连接本地网关";

  return (
    <div className="quota-tray-panel" role="dialog" aria-label="限额监控">
      <h1 className="quota-sr-only">限额监控</h1>
      <header className="quota-tray-head">
        <span className="quota-tray-title" aria-hidden="true">
          限额监控
        </span>
        <span className={cnDot(interrupted || Boolean(error))} aria-hidden="true" />
        <button
          type="button"
          className="quota-tray-close"
          onClick={() => void requestClose()}
          aria-label="关闭限额面板"
          title="关闭限额面板"
        >
          <X size={14} />
        </button>
      </header>
      <div className="quota-sr-only" role="status" aria-live="polite">
        {statusText}
      </div>
      <div className="quota-tray-scroll">
        {!snapshot && !failed && (
          <div className="quota-tray-empty" role="status" aria-live="polite" aria-busy="true">
            <Timer size={18} />
            <strong>正在连接本地网关…</strong>
          </div>
        )}
        {failed && (
          <div className="quota-error" role="alert">
            <AlertTriangle size={18} />
            <strong>无法连接本地网关</strong>
            <p>{error ?? "连接超时，请确认桌面应用正在运行。"}</p>
            <div className="quota-error-actions">
              <button type="button" className="quota-error-button" onClick={retry}>
                <RefreshCw size={13} /> 重试
              </button>
              <button type="button" className="quota-error-button is-ghost" onClick={() => void openConsole()}>
                打开控制台
              </button>
            </div>
          </div>
        )}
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
            <p>运行 Claude Code 或 Codex，或在设置中启用 ZCode / DeepSeek 账号池。</p>
          </div>
        )}
      </div>
      {note && (
        <div className="quota-tray-note" role="status">
          <span>{note}</span>
          <button type="button" onClick={() => setNote(null)} aria-label="关闭提示">
            <X size={11} />
          </button>
        </div>
      )}
    </div>
  );
}

function cnDot(bad: boolean): string {
  return bad ? "quota-tray-dot is-bad" : "quota-tray-dot";
}
