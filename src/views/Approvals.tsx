import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronRight,
  Clock3,
  Command,
  FileCode2,
  FolderOpen,
  History,
  Keyboard,
  Loader2,
  ShieldAlert,
  ShieldCheck,
  Timer,
  X
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Approval, DashboardSnapshot } from "../types";
import { providerOf } from "../lib/providers";
import { cn, relativeTime, resetCountdown, riskLabel } from "../lib/format";
import { ProviderMark } from "../components/ProviderMark";
import { useArmedAction, useBusyAction } from "../components/confirm";

type Decision = "approved" | "denied";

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

const RISK_COPY = {
  low: {
    title: "低风险操作",
    body: "该操作在项目目录内执行，影响范围有限。确认路径正确即可批准。"
  },
  medium: {
    title: "中风险操作",
    body: "该操作会写入或修改项目文件。请确认目标文件与变更内容符合当前任务预期。"
  },
  high: {
    title: "高风险操作",
    body: "该操作包含删除、清理或复合命令，可能影响构建产物或本地数据。建议逐项确认命令范围。"
  }
};

export function Approvals({
  snapshot,
  onResolve,
  onOpenAgent,
  focusId,
  onFocusConsumed,
  shortcutsBlocked = false
}: ApprovalsProps) {
  const readOnly = snapshot.settings.readOnly;
  const pending = snapshot.approvals.filter((approval) => approval.status === "pending");
  const history = snapshot.approvals.filter((approval) => approval.status !== "pending");
  const [selectedId, setSelectedId] = useState<string | null>(pending[0]?.id ?? null);
  const [tab, setTab] = useState<"pending" | "history">("pending");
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

  const decide = useCallback(
    (approval: Approval, decision: Decision) => {
      if (readOnly || lock.isBusy()) return;
      armed.run(approval.id, decision === "approved" && approval.risk === "high", () => {
        const next = pending.find((item) => item.id !== approval.id);
        if (next) setSelectedId(next.id);
        void lock.run(decision, async () => {
          const accepted = (await onResolve(approval, decision)) !== false;
          // A request the gateway did not resolve is still queued: go back to it.
          if (!accepted) setSelectedId(approval.id);
        });
      });
    },
    [readOnly, lock, armed, pending, onResolve]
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
  const riskCopy = selected ? RISK_COPY[selected.risk] : null;
  const job = lock.job;
  const approveArmed = armed.armedKey === selected?.id;
  // After a decision the buttons spell out what happened until the lock releases.
  const decided = (decision: Decision) =>
    job?.key === decision && (!job.settling || job.value !== false);

  return (
    <div className="page approvals-page">
      <div className="page-heading">
        <div>
          <div className="eyebrow">
            <span className="eyebrow-pulse" />
            敏感操作确认
          </div>
          <h1 className="page-title">
            审批<span className="title-slash">/</span>
          </h1>
          <p className="page-subtitle">Agent 在敏感操作前会暂停，等待你的决定；审批结果会实时回传给会话。</p>
        </div>
        <div className="page-heading-actions">
          <span className={cn("count-pill", pending.length > 0 && "is-warn")}>
            <ShieldAlert size={13} /> {pending.length} 个待处理
          </span>
          <span className="count-pill">
            <CheckCircle2 size={13} /> 本次运行已处理 {history.length}
          </span>
        </div>
      </div>

      <div className="approval-stats">
        <div className="approval-stat">
          <span className="approval-stat-icon warn">
            <ShieldAlert size={15} />
          </span>
          <div>
            <span>待审批</span>
            <strong>{pending.length}</strong>
          </div>
        </div>
        <div className="approval-stat">
          <span className="approval-stat-icon danger">
            <AlertTriangle size={15} />
          </span>
          <div>
            <span>高风险</span>
            <strong>{highRisk}</strong>
          </div>
        </div>
        <div className="approval-stat">
          <span className="approval-stat-icon">
            <Timer size={15} />
          </span>
          <div>
            <span>最长等待</span>
            <strong>{oldest ? relativeTime(oldest.createdAt).replace("前", "") : "—"}</strong>
          </div>
        </div>
        <div className="approval-stat">
          <span className="approval-stat-icon">
            <Keyboard size={15} />
          </span>
          <div>
            <span>快捷操作</span>
            {readOnly ? (
              <strong className="shortcut-value">只读模式下不可用</strong>
            ) : (
              <strong
                className="shortcut-value"
                title="用方向键切换请求；高风险请求按两次 A 才会批准"
              >
                <kbd>A</kbd> 批准 <kbd>D</kbd> 拒绝 <kbd>↑</kbd>
                <kbd>↓</kbd> 切换
              </strong>
            )}
          </div>
        </div>
      </div>

      <div className="approvals-layout">
        <div className="approval-list-panel">
          <div className="approval-list-tabs">
            <button
              type="button"
              className={cn("approval-tab", tab === "pending" && "is-active")}
              onClick={() => setTab("pending")}
            >
              待处理 <span>{pending.length}</span>
            </button>
            <button
              type="button"
              className={cn("approval-tab", tab === "history" && "is-active")}
              onClick={() => setTab("history")}
            >
              已处理 <span>{history.length}</span>
            </button>
          </div>
          <div className="approval-list" ref={listRef}>
            {list.map((approval) => {
              const itemAgent = snapshot.agents.find((candidate) => candidate.id === approval.agentId);
              const meta = providerOf(approval.provider);
              return (
                <button
                  key={approval.id}
                  type="button"
                  data-approval-id={approval.id}
                  className={cn("approval-list-item", selected?.id === approval.id && "is-active", `risk-${approval.risk}`)}
                  onClick={() => setSelectedId(approval.id)}
                >
                  <div className="approval-list-top">
                    <span className="approval-list-agent">
                      <span className="approval-list-dot" style={{ background: meta.color }} />
                      {meta.short}
                    </span>
                    <span className={cn("risk-chip", `risk-${approval.risk}`)}>{riskLabel(approval.risk)}</span>
                  </div>
                  <span className="approval-list-command">{approval.command}</span>
                  <div className="approval-list-meta">
                    <span>{itemAgent?.project ?? approval.cwd.split("/").pop()}</span>
                    <span>{relativeTime(approval.createdAt)}</span>
                  </div>
                  {approval.status !== "pending" && (
                    <span className={cn("approval-resolution", `is-${approval.status}`)}>
                      {approval.status === "approved" ? "已批准" : approval.status === "denied" ? "已拒绝" : "已过期"}
                    </span>
                  )}
                </button>
              );
            })}
            {list.length === 0 && (
              <div className="empty-panel">
                <span className="empty-check">✓</span>
                <p>{tab === "pending" ? "审批队列已清空" : "还没有处理记录"}</p>
                <span>{tab === "pending" ? "所有 Agent 都在自主执行" : "处理审批后会出现在这里"}</span>
              </div>
            )}
          </div>
        </div>

        <div className="approval-detail-panel">
          {selected && selectedMeta && riskCopy ? (
            <>
              <div className="approval-detail-head">
                <div className="approval-detail-title">
                  <ProviderMark provider={selected.provider} size={40} />
                  <div>
                    <span className="approval-detail-provider">{selectedMeta.name}</span>
                    <h2>{agent?.name ?? selected.sessionId}</h2>
                    <button
                      type="button"
                      className="link-button"
                      onClick={() => onOpenAgent(selected.agentId)}
                    >
                      查看 Agent 会话 <ChevronRight size={12} />
                    </button>
                  </div>
                </div>
                <div className="approval-detail-status">
                  <span className={cn("risk-chip large", `risk-${selected.risk}`)}>{riskLabel(selected.risk)}</span>
                  <span className="approval-wait">
                    <Clock3 size={12} />
                    {selected.expiresAt ? resetCountdown(selected.expiresAt).replace("重置", "过期") : "无自动过期"}
                  </span>
                </div>
              </div>

              <div className="approval-command-section">
                <div className="approval-field-label">
                  <Command size={13} />
                  请求执行的操作
                  <span className="approval-tool-name">{selected.tool}</span>
                </div>
                <div className="approval-command-box">
                  <div className="command-box-head">
                    <span>
                      <FileCode2 size={12} /> 待执行
                    </span>
                    <span className="command-cwd">
                      <FolderOpen size={11} /> {selected.cwd}
                    </span>
                  </div>
                  <pre>{selected.command}</pre>
                </div>
              </div>

              {selected.reason && (
                <div className="approval-reason-card">
                  <span className="approval-field-label">
                    <ShieldAlert size={13} /> Agent 的说明
                  </span>
                  <p>{selected.reason}</p>
                </div>
              )}

              <div className={cn("risk-guidance", `risk-${selected.risk}`)}>
                <div className="risk-guidance-icon">
                  {selected.risk === "high" ? <AlertTriangle size={16} /> : <ShieldCheck size={16} />}
                </div>
                <div>
                  <strong>{riskCopy.title}</strong>
                  <p>{riskCopy.body}</p>
                </div>
              </div>

              <div className="approval-detail-grid">
                <div>
                  <span>所属会话</span>
                  <code>{agent?.project ?? "—"}</code>
                </div>
                <div>
                  <span>Session ID</span>
                  <code>{selected.sessionId.slice(0, 18)}…</code>
                </div>
                <div>
                  <span>创建时间</span>
                  <code>{new Date(selected.createdAt).toLocaleString("zh-CN", { hour12: false })}</code>
                </div>
                <div>
                  <span>风险等级</span>
                  <code>{riskLabel(selected.risk)}</code>
                </div>
              </div>

              {selected.status === "pending" ? (
                <div className="approval-actions">
                  <div className="approval-action-hint">
                    <ShieldAlert size={13} />
                    <span>
                      {readOnly
                        ? "只读模式已开启：这里只能查看，不能批准或拒绝。可在“设置 → 通用”里关闭。"
                        : selected.risk === "high"
                          ? "高风险操作需要点击两次确认。决定将直接回传给 Agent。"
                          : "决定将直接回传给 Agent；拒绝会让会话暂停或改用其它方案。"}
                    </span>
                  </div>
                  <div className="approval-action-buttons">
                    <button
                      type="button"
                      className="button button-ghost danger-text"
                      disabled={job !== null || readOnly}
                      title={readOnly ? "只读模式下不能处理审批" : undefined}
                      onClick={() => decide(selected, "denied")}
                    >
                      {decided("denied") ? (
                        job?.settling ? (
                          <>
                            <X size={15} /> 已拒绝
                          </>
                        ) : (
                          <>
                            <Loader2 size={15} className="spin" /> 提交中…
                          </>
                        )
                      ) : (
                        <>
                          <X size={15} /> 拒绝{!readOnly && <kbd>D</kbd>}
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
                      onClick={() => decide(selected, "approved")}
                    >
                      {decided("approved") ? (
                        job?.settling ? (
                          <>
                            <CheckCircle2 size={15} /> 已批准
                          </>
                        ) : (
                          <>
                            <Loader2 size={15} className="spin" /> 提交中…
                          </>
                        )
                      ) : approveArmed ? (
                        <>
                          <AlertTriangle size={15} /> 再次点击确认批准
                        </>
                      ) : (
                        <>
                          <Check size={15} /> 批准并继续{!readOnly && <kbd>A</kbd>}
                        </>
                      )}
                    </button>
                  </div>
                </div>
              ) : (
                <div className="approval-resolved-banner">
                  <CheckCircle2 size={16} />
                  <div>
                    <strong>{selected.status === "approved" ? "已批准执行" : "已拒绝执行"}</strong>
                    <span>该请求已处理，Agent 已收到决定。</span>
                  </div>
                  <button type="button" className="button button-ghost" onClick={() => setTab("pending")}>
                    返回待处理
                  </button>
                </div>
              )}
            </>
          ) : (
            <div className="empty-panel large">
              <span className="empty-check">◎</span>
              <p>{tab === "pending" ? "所有审批都处理完了" : "暂无处理记录"}</p>
              <span>{tab === "pending" ? "新的审批请求到达时会自动出现在这里。" : "历史记录会随会话更新。"}</span>
              {tab === "history" && (
                <button type="button" className="button button-ghost" onClick={() => setTab("pending")}>
                  <History size={14} /> 查看待处理
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
