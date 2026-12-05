import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Circle,
  CircleDot,
  Clipboard,
  Clock3,
  Coins,
  CornerUpLeft,
  ExternalLink,
  FolderOpen,
  Loader2,
  Pause,
  Play,
  ShieldAlert,
  Square,
  Terminal,
  Timer,
  Users,
  X
} from "lucide-react";
import { useCallback, useEffect } from "react";
import type { Agent, Approval, DeckEvent } from "../types";
import { providerOf, STATUS } from "../lib/providers";
import { cacheHitRate } from "../lib/format";
import { formatTokens, profileSourceLabel, resolveModel } from "../lib/modelCatalog";
import {
  clockTime,
  cn,
  compactNumber,
  dateTime,
  elapsedSince,
  fullNumber,
  money,
  relativeTime,
  resetCountdown,
  riskLabel
} from "../lib/format";
import { copyToClipboard } from "../lib/deckClient";
import { ProviderMark } from "./ProviderMark";
import { StatusBadge } from "./StatusBadge";
import { ContextMeter, ProgressBar, QuotaBar } from "./Progress";
import { ConfirmButton, useArmedAction, useBusyAction } from "./confirm";
import { useDialogFocus } from "./dialogFocus";

interface AgentDetailProps {
  agent: Agent;
  agents: Agent[];
  approvals: Approval[];
  events: DeckEvent[];
  onClose: () => void;
  onOpenAgent: (agent: Agent) => void;
  onControl: (agent: Agent, action: "stop" | "pause" | "resume" | "open_folder" | "focus") => void;
  /** Resolves to false when the gateway did not accept the decision. */
  onResolve: (approval: Approval, decision: "approved" | "denied") => Promise<boolean> | boolean;
  onCopy: (message: string) => void;
  /** Disables the controls that change an agent's state. */
  readOnly?: boolean;
}

export function AgentDetail({
  agent,
  agents,
  approvals,
  events,
  onClose,
  onOpenAgent,
  onControl,
  onResolve,
  onCopy,
  readOnly = false
}: AgentDetailProps) {
  const meta = providerOf(agent.provider);
  const completed = agent.todos.filter((todo) => todo.status === "completed").length;
  const pendingApprovals = approvals.filter(
    (approval) => approval.agentId === agent.id && approval.status === "pending"
  );
  const children = agents.filter(
    (candidate) => candidate.isSubagent && candidate.parentId === agent.id
  );
  const parent = agent.parentId
    ? agents.find((candidate) => candidate.id === agent.parentId) ?? null
    : null;
  const childPending = approvals.filter(
    (approval) =>
      approval.status === "pending" &&
      children.some((child) => child.id === approval.agentId)
  ).length;
  const agentEvents = events
    .filter((event) => event.agentId === agent.id)
    .sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime())
    .slice(0, 8);
  const drawerRef = useDialogFocus<HTMLElement>(onClose, { focusContainer: true });
  // High-risk commands arm on the first click and only run on the second.
  const armed = useArmedAction();
  // One decision at a time, held briefly afterwards so a stray click cannot
  // land on the next request that moves under the pointer.
  const lock = useBusyAction();

  const decide = useCallback(
    (approval: Approval, decision: "approved" | "denied") => {
      if (readOnly || lock.isBusy()) return;
      armed.run(approval.id, decision === "approved" && approval.risk === "high", () => {
        void lock.run(`${approval.id}:${decision}`, () => onResolve(approval, decision));
      });
    },
    [readOnly, lock, armed, onResolve]
  );

  // Escape inside the drawer is handled by the focus trap; this only covers
  // focus that escaped the drawer without landing in another dialog.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const target = event.target as HTMLElement | null;
      if (drawerRef.current?.contains(target)) return;
      if (target?.closest?.('[role="dialog"], [role="alertdialog"]')) return;
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const copy = async (value: string, label: string) => {
    await copyToClipboard(value);
    onCopy(`已复制${label}`);
  };

  return (
    <div className="drawer-layer" role="dialog" aria-modal="true" aria-label={`${agent.name} 详情`}>
      <button type="button" className="drawer-scrim" aria-label="关闭" onClick={onClose} />
      <aside
        ref={drawerRef}
        tabIndex={-1}
        className="agent-drawer"
        style={{ "--provider-color": meta.color } as React.CSSProperties}
      >
        <header className="drawer-head">
          <div className="drawer-head-main">
            <ProviderMark provider={agent.provider} size={42} />
            <div>
              <div className="drawer-provider">
                {meta.name}
                {agent.isSubagent && <span className="subagent-badge">子智能体</span>}
              </div>
              <h2 className="drawer-title">{agent.name}</h2>
              {parent && (
                <button type="button" className="link-button" onClick={() => onOpenAgent(parent)}>
                  <CornerUpLeft size={11} /> 返回父会话 · {parent.name}
                </button>
              )}
            </div>
          </div>
          <div className="drawer-head-actions">
            <StatusBadge status={agent.status} />
            <button type="button" className="icon-button" onClick={onClose} title="关闭">
              <X size={17} />
            </button>
          </div>
        </header>

        <div className="drawer-scroll">
          <div className="drawer-activity-banner">
            <span className={cn("drawer-activity-dot", agent.status === "working" && "is-live")} />
            <div>
              <span className="drawer-activity-label">{STATUS[agent.status].description}</span>
              <p>{agent.activity}</p>
            </div>
            <span className="drawer-updated">{relativeTime(agent.updatedAt)}</span>
          </div>

          <div className="drawer-meta-grid">
            <div className="drawer-meta">
              <span className="meta-label">项目目录</span>
              <button type="button" className="meta-link" onClick={() => onControl(agent, "open_folder")}>
                <FolderOpen size={12} />
                {agent.project}
                <ExternalLink size={11} />
              </button>
            </div>
            <div className="drawer-meta">
              <span className="meta-label">模型</span>
              <span className="meta-value">{agent.model}</span>
              {(() => {
                const profile = resolveModel(agent.provider, agent.model);
                return (
                  <span className="model-profile-hint" title={`${profileSourceLabel(profile)} · 参考值，不自动改写客户端`}>
                    上下文 {formatTokens(profile.contextWindow)} · 建议输入 {formatTokens(profile.recommendedInput)} · 输出 {formatTokens(profile.maxOutput)} · 推理 {profile.reasoningEffort}
                    {profile.matched === "default" ? " · 默认配置" : ""}
                  </span>
                );
              })()}
            </div>
            <div className="drawer-meta">
              <span className="meta-label">已运行</span>
              <span className="meta-value">{elapsedSince(agent.startedAt)}</span>
            </div>
            <div className="drawer-meta">
              <span className="meta-label">进程</span>
              <span className="meta-value mono">{agent.pid ? `PID ${agent.pid}` : "仅会话记录"}</span>
            </div>
            <div className="drawer-meta">
              <span className="meta-label">工具调用</span>
              <span className="meta-value">{agent.toolCalls} 次</span>
            </div>
            <div className="drawer-meta">
              <span className="meta-label">Token</span>
              <span className="meta-value">{compactNumber(agent.tokens.total)}</span>
            </div>
          </div>

          {pendingApprovals.length > 0 && (
            <section className="drawer-section pending-approvals">
              <div className="section-heading">
                <span className="section-title">
                  <ShieldAlert size={15} /> 待审批请求
                </span>
                <span className="section-count">{pendingApprovals.length}</span>
              </div>
              {pendingApprovals.map((approval) => {
                const approveArmed = armed.armedKey === approval.id;
                const job = lock.job;
                // Which of this request's decisions is in flight, if any.
                const resolving = job?.key.startsWith(`${approval.id}:`)
                  ? job.key.slice(approval.id.length + 1)
                  : null;
                return (
                <div key={approval.id} className={cn("inline-approval", `risk-${approval.risk}`)}>
                  <div className="inline-approval-head">
                    <span className="risk-badge">{riskLabel(approval.risk)}</span>
                    <span className="inline-approval-tool">{approval.tool}</span>
                    <span className="inline-approval-ago">{relativeTime(approval.createdAt)}</span>
                  </div>
                  <pre className="command-block">{approval.command}</pre>
                  {approval.reason && <p className="inline-approval-reason">{approval.reason}</p>}
                  <div className="inline-approval-actions">
                    <button
                      type="button"
                      className="button button-ghost button-small"
                      disabled={lock.busy || readOnly}
                      title={readOnly ? "只读模式下不能处理审批" : undefined}
                      onClick={() => decide(approval, "denied")}
                    >
                      {resolving === "denied" ? <Loader2 size={13} className="spin" /> : <X size={13} />} 拒绝
                    </button>
                    <button
                      type="button"
                      className={cn("button button-approve button-small", approveArmed && "is-confirming")}
                      disabled={lock.busy || readOnly}
                      title={
                        readOnly
                          ? "只读模式下不能处理审批"
                          : approveArmed
                            ? "高风险操作：再次点击确认批准"
                            : undefined
                      }
                      onClick={() => decide(approval, "approved")}
                    >
                      {resolving === "approved" ? (
                        <Loader2 size={13} className="spin" />
                      ) : approveArmed ? (
                        <AlertTriangle size={13} />
                      ) : (
                        <Check size={13} />
                      )}
                      {approveArmed ? "再次点击确认" : "批准执行"}
                    </button>
                  </div>
                </div>
                );
              })}
            </section>
          )}

          {children.length > 0 && (
            <section className="drawer-section">
              <div className="section-heading">
                <span className="section-title">
                  <Users size={15} /> 子智能体
                </span>
                <span className="section-count">
                  {children.length}
                  {childPending > 0 ? ` · ${childPending} 待审批` : ""}
                </span>
              </div>
              <div className="subagent-detail-list">
                {children.map((child) => (
                  <button
                    key={child.id}
                    type="button"
                    className={cn("subagent-detail-row", `is-${child.status}`)}
                    onClick={() => onOpenAgent(child)}
                  >
                    <span className={cn("subagent-detail-dot", `tone-${STATUS[child.status].tone}`)} />
                    <span className="subagent-detail-main">
                      <span className="subagent-detail-name">{child.name}</span>
                      <span className="subagent-detail-activity">{child.activity}</span>
                    </span>
                    <span className="subagent-detail-progress">
                      {child.todos.length > 0 ? `${child.progressPct}%` : "—"}
                    </span>
                    <StatusBadge status={child.status} compact />
                  </button>
                ))}
              </div>
            </section>
          )}

          <section className="drawer-section">
            <div className="section-heading">
              <span className="section-title">
                <CircleDot size={15} /> 任务清单
              </span>
              <span className="section-count">
                {completed}/{agent.todos.length}
              </span>
            </div>
            {agent.todos.length > 0 ? (
              <>
                <div className="todo-progress-row">
                  <ProgressBar value={agent.progressPct} />
                  <span>{agent.progressPct}%</span>
                </div>
                <ul className="todo-list">
              {agent.todos.map((todo) => (
                <li key={todo.id} className={cn("todo-item", `is-${todo.status}`)}>
                  {todo.status === "completed" ? (
                    <CheckCircle2 size={16} className="todo-icon completed" />
                  ) : todo.status === "in_progress" ? (
                    <Loader2 size={16} className="todo-icon in-progress" />
                  ) : (
                    <Circle size={16} className="todo-icon pending" />
                  )}
                  <span>{todo.text}</span>
                  {todo.status === "in_progress" && <span className="todo-tag">进行中</span>}
                </li>
                  ))}
                </ul>
              </>
            ) : (
              <span className="muted-note">该 Agent 未提供任务清单，可在活动流中查看其工具调用与结果。</span>
            )}
          </section>

          <section className="drawer-section">
            <div className="section-heading">
              <span className="section-title">
                <Timer size={15} /> 上下文与额度
              </span>
            </div>
            <div className="usage-panel">
              {agent.context.window > 0 ? (
                <ContextMeter
                  usedPct={agent.context.usedPct}
                  usedTokens={agent.context.usedTokens}
                  window={agent.context.window}
                />
              ) : (
                <span className="muted-note">该 Agent 未提供上下文占用数据</span>
              )}
              {agent.quota.map((quota) => (
                <QuotaBar
                  key={quota.id}
                  label={quota.label}
                  usedPct={quota.usedPct}
                  detail={quota.detail ?? resetCountdown(quota.resetsAt)}
                  resetsAt={quota.resetsAt}
                  kind={quota.kind}
                />
              ))}
              {agent.quota.length === 0 && <span className="muted-note">该 Agent 未提供额度数据</span>}
              <div className="token-breakdown">
                <div>
                  <span>输入</span>
                  <strong>{fullNumber(agent.tokens.input)}</strong>
                </div>
                <div>
                  <span>输出</span>
                  <strong>{fullNumber(agent.tokens.output)}</strong>
                </div>
                <div>
                  <span>缓存</span>
                  <strong>
                    {fullNumber(agent.tokens.cached)}
                    {cacheHitRate(agent.tokens) == null ? "" : ` · 命中 ${cacheHitRate(agent.tokens)}%`}
                  </strong>
                </div>
                <div>
                  <span>成本</span>
                  <strong>{money(agent.costUsd)}</strong>
                </div>
              </div>
            </div>
          </section>

          {agent.lastResult && (
            <section className="drawer-section">
              <div className="section-heading">
                <span className="section-title">
                  <CheckCircle2 size={15} /> 最近结果
                </span>
              </div>
              <div className="result-panel">
                <p>{agent.lastResult}</p>
                <span className="result-time">
                  <Clock3 size={11} /> {dateTime(agent.updatedAt)}
                </span>
              </div>
            </section>
          )}

          {agent.error && (
            <section className="drawer-section">
              <div className="section-heading">
                <span className="section-title">
                  <AlertTriangle size={15} /> 异常信息
                </span>
              </div>
              <div className="error-panel">{agent.error}</div>
            </section>
          )}

          <section className="drawer-section">
            <div className="section-heading">
              <span className="section-title">
                <Terminal size={15} /> 最近事件
              </span>
              <span className="section-count">{agentEvents.length}</span>
            </div>
            <ol className="mini-timeline">
              {agentEvents.map((event) => (
                <li key={event.id} className={cn("mini-timeline-item", `level-${event.level}`)}>
                  <span className="mini-timeline-dot" />
                  <div className="mini-timeline-body">
                    <span className="mini-timeline-title">{event.title}</span>
                    {event.detail && <p>{event.detail}</p>}
                  </div>
                  <span className="mini-timeline-time">{clockTime(event.at)}</span>
                </li>
              ))}
              {agentEvents.length === 0 && <li className="empty-line">暂无事件记录</li>}
            </ol>
          </section>

          <section className="drawer-section">
            <div className="section-heading">
              <span className="section-title">
                <Coins size={15} /> 会话信息
              </span>
            </div>
            <div className="session-info">
              <div className="session-info-row">
                <span>Session ID</span>
                <code>{agent.sessionId}</code>
                <button
                  type="button"
                  className="icon-button tiny"
                  title="复制 Session ID"
                  onClick={() => copy(agent.sessionId, " Session ID")}
                >
                  <Clipboard size={12} />
                </button>
              </div>
              {agent.resumeCommand && (
                <div className="session-info-row">
                  <span>恢复命令</span>
                  <code>{agent.resumeCommand}</code>
                  <button
                    type="button"
                    className="icon-button tiny"
                    title="复制恢复命令"
                    onClick={() => copy(agent.resumeCommand ?? "", "恢复命令")}
                  >
                    <Clipboard size={12} />
                  </button>
                </div>
              )}
              {agent.transcriptPath && (
                <div className="session-info-row">
                  <span>记录文件</span>
                  <code className="path-code">{agent.transcriptPath}</code>
                </div>
              )}
            </div>
          </section>
        </div>

        <footer className="drawer-foot">
          <div className="drawer-foot-actions">
            <button
              type="button"
              className="button button-ghost"
              onClick={() => onControl(agent, "open_folder")}
              disabled={!agent.capabilities.openFolder}
            >
              <FolderOpen size={14} /> 打开目录
            </button>
            {agent.status === "working" ? (
              agent.capabilities.message ? (
                <button
                  type="button"
                  className="button button-ghost"
                  disabled={readOnly}
                  title={readOnly ? "只读模式下不能暂停" : undefined}
                  onClick={() => onControl(agent, "pause")}
                >
                  <Pause size={14} /> 暂停
                </button>
              ) : (
                <span className="capability-note">当前适配器不支持暂停</span>
              )
            ) : (
              <button
                type="button"
                className="button button-ghost"
                disabled={!agent.capabilities.message || readOnly}
                title={
                  !agent.capabilities.message
                    ? "当前适配器不支持从面板恢复"
                    : readOnly
                      ? "只读模式下不能恢复"
                      : undefined
                }
                onClick={() => onControl(agent, "resume")}
              >
                <Play size={14} /> 恢复
              </button>
            )}
            <ConfirmButton
              className="button button-danger-ghost"
              disabled={!agent.capabilities.stop || readOnly}
              title={!agent.capabilities.stop ? "当前适配器不支持停止" : readOnly ? "只读模式下不能停止" : undefined}
              confirmTitle="再次点击确认停止"
              confirmLabel={<><Square size={13} /> 再次点击确认</>}
              onConfirm={() => onControl(agent, "stop")}
            >
              <Square size={13} /> 停止
            </ConfirmButton>
          </div>
          <span className="drawer-foot-hint">
            <ShieldAlert size={12} /> 所有操作仅在本机执行
          </span>
        </footer>
      </aside>
    </div>
  );
}
