import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronRight,
  Clock3,
  Command,
  Copy,
  FileCode2,
  FolderOpen,
  Keyboard,
  Loader2,
  ShieldAlert,
  ShieldCheck,
  Timer,
  X,
  XCircle
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Approval, ApprovalStatus, DashboardSnapshot, DeckSettings } from "../types";
import { providerOf } from "../lib/providers";
import { cn, elapsedSince, relativeTime, resetCountdown, riskLabel } from "../lib/format";
import { copyToClipboard } from "../lib/deckClient";
import { ProviderMark } from "../components/ProviderMark";
import { useArmedAction, useBusyAction } from "../components/confirm";

type Decision = "approved" | "denied";
type ApprovalMode = DeckSettings["approvalMode"];

interface ApprovalsProps {
  snapshot: DashboardSnapshot;
  /** Resolves to false when the gateway did not accept the decision. */
  onResolve: (approval: Approval, decision: Decision) => Promise<boolean> | boolean;
  onOpenAgent: (agentId: string) => void;
  focusId?: string | null;
  /** Called once `focusId` has been applied, so the caller can clear it. */
  onFocusConsumed?: () => void;
  /** True while a drawer or palette is open, so A/D cannot act behind it. */
  shortcutsBlocked?: boolean;
}

/**
 * The subtitle and the header chip describe what the current approval mode
 * actually does: only "逐项审批" pauses sensitive calls for a human decision
 * (copy P1-2).
 */
const MODE_COPY: Record<ApprovalMode, { label: string; summary: string; emptyHint: string }> = {
  ask: {
    label: "逐项审批",
    summary: "Agent 请求的敏感操作会在这里暂停，等待你的决定；审批结果会直接回传给会话。",
    emptyHint: "新的审批请求会实时出现在这里。"
  },
  auto: {
    label: "自动放行（只记录）",
    summary:
      "自动放行模式下，敏感操作不再等待人工确认，Agent 会按自身权限设置继续；已有请求仍可在这里处理。",
    emptyHint: "自动放行模式不会产生新的待审批请求。"
  },
  off: {
    label: "审批拦截已关闭",
    summary: "审批拦截已关闭，不会再产生新的审批请求；已经存在的待审批请求仍可在这里处理。",
    emptyHint: "审批拦截关闭期间不会产生新的待审批请求。"
  }
};

const STATUS_LABEL: Record<ApprovalStatus, string> = {
  pending: "待审批",
  approved: "已批准",
  denied: "已拒绝",
  expired: "已过期"
};

/** Three-state result copy. An expired request was never decided by anyone (copy P1-1). */
const RESOLVED_COPY: Record<
  Exclude<ApprovalStatus, "pending">,
  { title: string; body: string }
> = {
  approved: { title: "已批准执行", body: "Agent 已收到批准结果。" },
  denied: { title: "已拒绝执行", body: "Agent 已收到拒绝结果。" },
  expired: {
    title: "已自动过期",
    body: "请求在有效期内未处理，未作出决定；Agent 已按默认策略继续。"
  }
};

const RISK_ADVICE: Record<Approval["risk"], string> = {
  low: "该操作在项目目录内执行，影响范围有限；确认命令与路径无误后批准。",
  medium: "该操作会写入或修改项目文件；请确认目标文件与变更内容符合当前任务。",
  high: "该操作可能影响构建产物或本地数据；请逐项确认命令范围，确认无误后再批准。"
};

/**
 * Why this request got its risk level, inferred from the command when the
 * engine does not provide a verdict (copy P1-12).
 */
export function approvalRiskReasons(approval: Approval): string[] {
  if (approval.risk === "low") return [];
  const command = approval.command;
  const reasons: string[] = [];
  if (/(?:^|[\s;&|])(?:sudo\s+)?(?:rm|rmdir|unlink|del)(?=\s|$)|Remove-Item/i.test(command)) {
    reasons.push("包含删除命令");
  }
  if (/(?:^|\s)-[a-z]*r[a-z]*(?=\s|$)|--recursive|\/s(?=\s|$)/i.test(command)) {
    reasons.push("递归处理目录");
  }
  if (/\bcache\b|\.next\b|\bclean\b|\bdist\b|清理|缓存/i.test(command)) {
    reasons.push("会清理构建缓存或产物");
  }
  if (/&&|\|\||;|`/.test(command)) reasons.push("复合命令串联执行");
  if (approval.risk === "medium" && reasons.length === 0) reasons.push("会写入或修改项目文件");
  return reasons.length > 0 ? reasons : ["由命令模式与作用范围推断"];
}

/** Absolute, sortable timestamp per copy §8.5: `2026-12-10 12:25`. */
function absoluteTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}`;
}

function expiryLabel(iso: string | null): string {
  if (!iso) return "无自动过期";
  const countdown = resetCountdown(iso);
  if (!countdown) return "无自动过期";
  if (countdown === "即将重置") return "即将自动过期";
  return countdown.replace("重置", "自动过期");
}

export function Approvals({
  snapshot,
  onResolve,
  onOpenAgent,
  focusId,
  onFocusConsumed,
  shortcutsBlocked = false
}: ApprovalsProps) {
  const readOnly = snapshot.settings.readOnly;
  const mode: ApprovalMode = snapshot.settings.approvalMode ?? "ask";
  const modeCopy = MODE_COPY[mode];
  const pending = snapshot.approvals.filter((approval) => approval.status === "pending");
  // History keeps every request that already ended, decided or expired.
  const history = snapshot.approvals.filter((approval) => approval.status !== "pending");
  const historyCounts = {
    approved: history.filter((approval) => approval.status === "approved").length,
    denied: history.filter((approval) => approval.status === "denied").length,
    expired: history.filter((approval) => approval.status === "expired").length
  };
  const [selectedId, setSelectedId] = useState<string | null>(pending[0]?.id ?? null);
  const [tab, setTab] = useState<"pending" | "history">("pending");
  const [copiedSession, setCopiedSession] = useState(false);
  const [announcement, setAnnouncement] = useState("");
  const listRef = useRef<HTMLDivElement>(null);
  // High-risk commands arm on the first click and only run on the second.
  const armed = useArmedAction();
  // One decision at a time, held briefly afterwards so a stray extra click
  // cannot land on the request that just moved under the pointer.
  const lock = useBusyAction();

  const list = tab === "pending" ? pending : history;
  const selected = useMemo(
    () => list.find((approval) => approval.id === selectedId) ?? list[0] ?? null,
    [list, selectedId]
  );

  // A request opened from elsewhere (bell, overview) is focused once. Afterwards
  // the selection is the user's: snapshots keep arriving, and none of them may
  // pull the view back to that request.
  useEffect(() => {
    if (!focusId) return;
    const match = snapshot.approvals.find((approval) => approval.id === focusId);
    if (match) {
      setTab(match.status === "pending" ? "pending" : "history");
      setSelectedId(match.id);
    }
    onFocusConsumed?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusId]);

  useEffect(() => {
    if (list.length === 0) {
      setSelectedId(null);
      return;
    }
    if (!list.some((approval) => approval.id === selectedId)) {
      setSelectedId(list[0].id);
    }
  }, [list, selectedId]);

  // An armed high-risk confirm never carries over to another request. Only the
  // selection and the stable reset function belong in the dependencies: the
  // hook's value also changes when it arms, which would disarm it at once.
  const resetArmed = armed.reset;
  useEffect(() => {
    resetArmed();
    setCopiedSession(false);
  }, [selectedId, resetArmed]);

  // Keep a request selected from the keyboard inside the visible part of the list.
  useEffect(() => {
    const container = listRef.current;
    if (!container) return;
    const item = Array.from(container.querySelectorAll<HTMLElement>("[data-approval-id]")).find(
      (node) => node.dataset.approvalId === selectedId
    );
    if (!item) return;
    const box = container.getBoundingClientRect();
    const rect = item.getBoundingClientRect();
    if (rect.top < box.top) container.scrollTop += rect.top - box.top;
    else if (rect.bottom > box.bottom) container.scrollTop += rect.bottom - box.bottom;
  }, [selectedId]);

  const agentName = useCallback(
    (approval: Approval) =>
      snapshot.agents.find((item) => item.id === approval.agentId)?.name ?? approval.sessionId,
    [snapshot.agents]
  );

  /** Move keyboard focus to the next pending request, falling back to the list. */
  const focusNextRequest = useCallback((nextId: string | null) => {
    window.setTimeout(() => {
      const container = listRef.current;
      if (!container) return;
      const node = nextId
        ? container.querySelector<HTMLElement>(`[data-approval-id="${nextId}"]`)
        : null;
      if (node) node.focus();
      else container.focus();
    }, 0);
  }, []);

  const copySessionId = useCallback(async (sessionId: string) => {
    await copyToClipboard(sessionId);
    setCopiedSession(true);
    window.setTimeout(() => setCopiedSession(false), 2_000);
  }, []);

  const decide = useCallback(
    (approval: Approval, decision: Decision) => {
      if (readOnly || lock.isBusy()) return;
      armed.run(approval.id, decision === "approved" && approval.risk === "high", () => {
        const next = pending.find((item) => item.id !== approval.id);
        const name = agentName(approval);
        if (next) setSelectedId(next.id);
        void lock.run(decision, async () => {
          const accepted = (await onResolve(approval, decision)) !== false;
          // A request the gateway did not resolve is still queued: go back to it.
          if (!accepted) {
            setSelectedId(approval.id);
            setAnnouncement(`未能处理 ${name} 的请求，已回到该条。`);
            return;
          }
          const outcome = decision === "approved" ? "已批准" : "已拒绝";
          setAnnouncement(
            next ? `${outcome} ${name} 的请求，已选中下一条待审批。` : `${outcome} ${name} 的请求。`
          );
          focusNextRequest(next?.id ?? null);
        });
      });
    },
    [readOnly, lock, armed, pending, onResolve, agentName, focusNextRequest]
  );

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      if (shortcutsBlocked) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))
      ) {
        return;
      }

      // Browsing is harmless, so it stays available while a decision settles.
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        if (list.length === 0) return;
        event.preventDefault();
        const index = list.findIndex((item) => item.id === selected?.id);
        const step = event.key === "ArrowDown" ? 1 : -1;
        setSelectedId(list[(index + step + list.length) % list.length].id);
        return;
      }

      if (event.repeat || readOnly || lock.isBusy()) return;
      if (!selected || selected.status !== "pending" || tab !== "pending") return;
      const key = event.key.toLowerCase();
      if (key !== "a" && key !== "d") return;
      event.preventDefault();
      decide(selected, key === "a" ? "approved" : "denied");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selected, tab, list, shortcutsBlocked, readOnly, lock, decide]);

  const highRisk = pending.filter((approval) => approval.risk === "high").length;
  const oldest = pending.length
    ? pending.reduce((oldest, approval) =>
        new Date(approval.createdAt).getTime() < new Date(oldest.createdAt).getTime() ? approval : oldest
      )
    : null;
  const agent = selected ? snapshot.agents.find((item) => item.id === selected.agentId) : null;
  const selectedMeta = selected ? providerOf(selected.provider) : null;
  const riskReasons = selected ? approvalRiskReasons(selected) : [];
  const job = lock.job;
  const approveArmed = armed.armedKey === selected?.id;
  // After a decision the buttons spell out what happened until the lock releases.
  const decided = (decision: Decision) =>
    job?.key === decision && (!job.settling || job.value !== false);
  const resolvedCopy =
    selected && selected.status !== "pending" ? RESOLVED_COPY[selected.status] : null;
  const tabId = `approval-tab-${tab}`;

  return (
    <div className="page approvals-page">
      <div className="page-heading">
        <div>
          <h1 className="page-title">
            审批<span className="title-slash" aria-hidden="true">/</span>
          </h1>
          <p className="page-subtitle">{modeCopy.summary}</p>
        </div>
        <div className="page-heading-actions">
          <span
            className={cn("count-pill", mode !== "ask" && "is-warn")}
            title={
              mode === "ask"
                ? "敏感操作会暂停并等待人工处理"
                : "审批模式不是逐项审批，敏感操作不会在这里暂停"
            }
          >
            {mode === "ask" ? (
              <ShieldCheck size={13} aria-hidden="true" />
            ) : (
              <ShieldAlert size={13} aria-hidden="true" />
            )}
            当前：{modeCopy.label}
          </span>
          <span
            className="count-pill"
            title="本次运行期间结束的审批（含批准、拒绝与自动过期）"
          >
            <CheckCircle2 size={13} aria-hidden="true" /> 本次运行已处理 {history.length} 项
            {history.length > 0 &&
              `（批准 ${historyCounts.approved} · 拒绝 ${historyCounts.denied} · 过期 ${historyCounts.expired}）`}
          </span>
        </div>
      </div>

      <div className="approval-stats">
        <div className="approval-stat">
          <span className="approval-stat-icon warn">
            <ShieldAlert size={15} aria-hidden="true" />
          </span>
          <div>
            <span>待审批</span>
            <strong>{pending.length}</strong>
          </div>
        </div>
        <div className="approval-stat">
          <span className="approval-stat-icon danger">
            <AlertTriangle size={15} aria-hidden="true" />
          </span>
          <div>
            <span>高风险</span>
            <strong>{highRisk}</strong>
          </div>
        </div>
        <div className="approval-stat">
          <span className="approval-stat-icon">
            <Timer size={15} aria-hidden="true" />
          </span>
          <div>
            <span>最久等待</span>
            <strong>{oldest ? elapsedSince(oldest.createdAt) : "—"}</strong>
          </div>
        </div>
        <div className="approval-stat">
          <span className="approval-stat-icon">
            <Keyboard size={15} aria-hidden="true" />
          </span>
          <div>
            <span>快捷操作</span>
            {readOnly ? (
              <strong className="shortcut-value">只读模式下不可用</strong>
            ) : (
              <strong
                className="shortcut-value"
                title="用方向键切换请求；高风险请求需在 4 秒内按两次 A 才会批准"
              >
                <kbd aria-hidden="true">A</kbd> 批准 <kbd aria-hidden="true">D</kbd> 拒绝{" "}
                <kbd aria-hidden="true">↑</kbd>
                <kbd aria-hidden="true">↓</kbd> 切换
              </strong>
            )}
          </div>
        </div>
      </div>

      <div className="approvals-layout">
        <div className="approval-list-panel">
          <div className="approval-list-tabs" role="tablist" aria-label="审批状态">
            <button
              type="button"
              role="tab"
              id="approval-tab-pending"
              aria-selected={tab === "pending"}
              aria-controls="approval-list-panel"
              className={cn("approval-tab", tab === "pending" && "is-active")}
              onClick={() => setTab("pending")}
            >
              待审批 <span>{pending.length}</span>
            </button>
            <button
              type="button"
              role="tab"
              id="approval-tab-history"
              aria-selected={tab === "history"}
              aria-controls="approval-list-panel"
              className={cn("approval-tab", tab === "history" && "is-active")}
              onClick={() => setTab("history")}
            >
              已处理 <span>{history.length}</span>
            </button>
          </div>
          <div
            className="approval-list"
            id="approval-list-panel"
            ref={listRef}
            role={list.length > 0 ? "listbox" : undefined}
            aria-labelledby={tabId}
            aria-keyshortcuts="ArrowUp ArrowDown A D"
            tabIndex={-1}
          >
            {list.map((approval) => {
              const itemAgent = snapshot.agents.find((candidate) => candidate.id === approval.agentId);
              const meta = providerOf(approval.provider);
              const isActive = selected?.id === approval.id;
              return (
                <button
                  key={approval.id}
                  type="button"
                  role={list.length > 0 ? "option" : undefined}
                  aria-selected={list.length > 0 ? isActive : undefined}
                  aria-current={isActive ? "true" : undefined}
                  aria-label={`${approval.command}；${riskLabel(approval.risk)}；${
                    itemAgent?.project ?? approval.cwd.split("/").pop() ?? "未知项目"
                  }；${STATUS_LABEL[approval.status]}`}
                  data-approval-id={approval.id}
                  className={cn("approval-list-item", isActive && "is-active", `risk-${approval.risk}`)}
                  onClick={() => setSelectedId(approval.id)}
                >
                  <div className="approval-list-top">
                    <span className="approval-list-agent">
                      <span
                        className="approval-list-dot"
                        style={{ background: meta.color }}
                        aria-hidden="true"
                      />
                      {meta.short}
                    </span>
                    <span className={cn("risk-chip", `risk-${approval.risk}`)}>
                      {riskLabel(approval.risk)}
                    </span>
                  </div>
                  <span className="approval-list-command" title={approval.command}>
                    {approval.command}
                  </span>
                  <div className="approval-list-meta">
                    <span>{itemAgent?.project ?? approval.cwd.split("/").pop()}</span>
                    <span>{relativeTime(approval.createdAt)}</span>
                  </div>
                  {approval.status !== "pending" && (
                    <span className={cn("approval-resolution", `is-${approval.status}`)}>
                      {STATUS_LABEL[approval.status]}
                    </span>
                  )}
                </button>
              );
            })}
            {list.length === 0 && (
              <div className="empty-panel">
                <span className="empty-check">✓</span>
                <p>{tab === "pending" ? "没有待审批的请求" : "还没有处理记录"}</p>
                <span>
                  {tab === "pending"
                    ? modeCopy.emptyHint
                    : "批准、拒绝或过期的请求会保留在这里。"}
                </span>
              </div>
            )}
          </div>
        </div>

        <div className="approval-detail-panel">
          {selected && selectedMeta ? (
            <>
              <div className="approval-detail-head">
                <div className="approval-detail-title">
                  <ProviderMark provider={selected.provider} size={40} />
                  <div>
                    <span className="approval-detail-provider">{selectedMeta.name}</span>
                    <h2>{agent?.name ?? selected.sessionId}</h2>
                    <span className="approval-detail-project" title={agent?.projectPath ?? selected.cwd}>
                      {agent?.project ?? selected.cwd.split("/").pop()}
                    </span>
                    <button
                      type="button"
                      className="link-button"
                      aria-label={`查看 ${agent?.name ?? "该 Agent"} 的所属会话`}
                      onClick={() => onOpenAgent(selected.agentId)}
                    >
                      查看所属会话 <ChevronRight size={12} aria-hidden="true" />
                    </button>
                  </div>
                </div>
                <div className="approval-detail-status">
                  <span className={cn("risk-chip large", `risk-${selected.risk}`)}>
                    {riskLabel(selected.risk)}
                  </span>
                  {selected.status === "pending" ? (
                    <>
                      <span className="approval-wait">
                        <Clock3 size={12} aria-hidden="true" />
                        已等待 {elapsedSince(selected.createdAt)}
                      </span>
                      <span className="approval-wait">
                        <Timer size={12} aria-hidden="true" />
                        {expiryLabel(selected.expiresAt)}
                      </span>
                    </>
                  ) : (
                    <span className="approval-wait is-resolved">{STATUS_LABEL[selected.status]}</span>
                  )}
                </div>
              </div>

              <div className="approval-command-section">
                <div className="approval-field-label">
                  <Command size={13} aria-hidden="true" />
                  请求执行
                  <span className="approval-tool-name">{selected.tool}</span>
                </div>
                <div className="approval-command-box">
                  <div className="command-box-head">
                    <span>
                      <FileCode2 size={12} aria-hidden="true" /> 即将执行
                    </span>
                    <span className="command-cwd" title={selected.cwd}>
                      <FolderOpen size={11} aria-hidden="true" /> {selected.cwd}
                    </span>
                  </div>
                  <pre>{selected.command}</pre>
                </div>
              </div>

              {selected.reason && (
                <div className="approval-reason-card">
                  <span className="approval-field-label">
                    <ShieldAlert size={13} aria-hidden="true" /> Agent 申请说明
                  </span>
                  <p>{selected.reason}</p>
                </div>
              )}

              <div className={cn("risk-guidance", `risk-${selected.risk}`)}>
                <div className="risk-guidance-icon" aria-hidden="true">
                  {selected.risk === "high" ? (
                    <AlertTriangle size={16} />
                  ) : (
                    <ShieldCheck size={16} />
                  )}
                </div>
                <div>
                  <strong>{riskLabel(selected.risk)}</strong>
                  <p>
                    {riskReasons.length > 0 && `判定依据：${riskReasons.join("、")}。`}
                    {RISK_ADVICE[selected.risk]}
                  </p>
                </div>
              </div>

              <div className="approval-detail-grid">
                <div>
                  <span>会话</span>
                  <code title={agent?.name}>{agent?.name ?? "—"}</code>
                </div>
                <div>
                  <span>项目</span>
                  <code title={agent?.projectPath ?? selected.cwd}>
                    {agent?.project ?? selected.cwd.split("/").pop() ?? "—"}
                  </code>
                </div>
                <div>
                  <span>Session ID</span>
                  <div className="approval-session-row">
                    <code title={selected.sessionId}>{selected.sessionId}</code>
                    <button
                      type="button"
                      className="icon-button tiny"
                      aria-label="复制 Session ID"
                      title={copiedSession ? "已复制" : "复制 Session ID"}
                      onClick={() => void copySessionId(selected.sessionId)}
                    >
                      {copiedSession ? (
                        <Check size={12} aria-hidden="true" />
                      ) : (
                        <Copy size={12} aria-hidden="true" />
                      )}
                    </button>
                  </div>
                </div>
                <div>
                  <span>已等待</span>
                  <code>{elapsedSince(selected.createdAt)}</code>
                </div>
                <div>
                  <span>创建时间</span>
                  <code>{absoluteTime(selected.createdAt)}</code>
                </div>
                <div>
                  <span>风险等级</span>
                  <code>{riskLabel(selected.risk)}</code>
                </div>
              </div>

              {selected.status === "pending" ? (
                <div className="approval-actions">
                  <div className="approval-action-hint">
                    <ShieldAlert size={13} aria-hidden="true" />
                    <span>
                      {readOnly
                        ? "只读模式已开启：这里只能查看，不能批准或拒绝。可在「设置 › 通用」关闭只读模式。"
                        : selected.risk === "high"
                          ? "批准高风险操作需再次点击确认（4 秒内）；拒绝一次生效。决定会直接回传给 Agent。"
                          : "决定会直接回传给 Agent；拒绝后 Agent 可能暂停或改用其它方案。"}
                    </span>
                  </div>
                  <div className="approval-action-buttons">
                    <button
                      type="button"
                      className="button button-ghost danger-text"
                      disabled={job !== null || readOnly}
                      title={readOnly ? "只读模式下不能处理审批" : undefined}
                      aria-keyshortcuts={readOnly ? undefined : "D"}
                      onClick={() => decide(selected, "denied")}
                    >
                      {decided("denied") ? (
                        job?.settling ? (
                          <>
                            <X size={15} aria-hidden="true" /> 已拒绝
                          </>
                        ) : (
                          <>
                            <Loader2 size={15} className="spin" aria-hidden="true" /> 提交中…
                          </>
                        )
                      ) : (
                        <>
                          <X size={15} aria-hidden="true" /> 拒绝{!readOnly && <kbd aria-hidden="true">D</kbd>}
                        </>
                      )}
                    </button>
                    <button
                      type="button"
                      className={cn(
                        "button button-approve",
                        approveArmed && "is-confirming",
                        decided("approved") && "is-done"
                      )}
                      disabled={job !== null || readOnly}
                      title={
                        readOnly
                          ? "只读模式下不能处理审批"
                          : approveArmed
                            ? "高风险操作：再次点击确认批准"
                            : undefined
                      }
                      aria-keyshortcuts={readOnly ? undefined : "A"}
                      onClick={() => decide(selected, "approved")}
                    >
                      {decided("approved") ? (
                        job?.settling ? (
                          <>
                            <CheckCircle2 size={15} aria-hidden="true" /> 已批准
                          </>
                        ) : (
                          <>
                            <Loader2 size={15} className="spin" aria-hidden="true" /> 提交中…
                          </>
                        )
                      ) : approveArmed ? (
                        <>
                          <AlertTriangle size={15} aria-hidden="true" /> 再次点击确认批准
                        </>
                      ) : (
                        <>
                          <Check size={15} aria-hidden="true" /> 批准{!readOnly && <kbd aria-hidden="true">A</kbd>}
                        </>
                      )}
                    </button>
                  </div>
                </div>
              ) : resolvedCopy ? (
                <div
                  className={cn(
                    "approval-resolved-banner",
                    selected.status === "expired"
                      ? "is-expired"
                      : selected.status === "denied"
                        ? "is-denied"
                        : "is-approved"
                  )}
                >
                  {selected.status === "approved" ? (
                    <CheckCircle2 size={16} aria-hidden="true" />
                  ) : selected.status === "denied" ? (
                    <XCircle size={16} aria-hidden="true" />
                  ) : (
                    <Timer size={16} aria-hidden="true" />
                  )}
                  <div>
                    <strong>{resolvedCopy.title}</strong>
                    <span>{resolvedCopy.body}</span>
                  </div>
                  <button type="button" className="button button-ghost" onClick={() => setTab("pending")}>
                    返回待审批
                  </button>
                </div>
              ) : null}
            </>
          ) : (
            <div className="empty-panel large">
              <span className="empty-check">◎</span>
              <p>从左侧选择一条请求</p>
              <span>
                {list.length > 0
                  ? "选中后可查看命令、风险判定与决定入口。"
                  : "审批请求到达后，这里会显示命令、风险与决定入口。"}
              </span>
            </div>
          )}
        </div>
      </div>

      <span className="sr-only" role="status" aria-live="polite">
        {announcement}
      </span>
      <span className="sr-only" role="status" aria-live="polite">
        {pending.length > 0 ? `待审批 ${pending.length} 项` : ""}
      </span>
      <span className="sr-only" role="status" aria-live="polite">
        {copiedSession ? "已复制 Session ID" : ""}
      </span>
    </div>
  );
}
