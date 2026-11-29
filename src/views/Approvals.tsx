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
  ShieldAlert,
  ShieldCheck,
  Timer,
  X
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { Approval, DashboardSnapshot } from "../types";
import { providerOf } from "../lib/providers";
import { cn, relativeTime, resetCountdown, riskLabel } from "../lib/format";
import { ProviderMark } from "../components/ProviderMark";

interface ApprovalsProps {
  snapshot: DashboardSnapshot;
  onResolve: (approval: Approval, decision: "approved" | "denied") => void;
  onOpenAgent: (agentId: string) => void;
  focusId?: string | null;
}

const RISK_COPY = {
  low: {
    title: "低风险操作",
    body: "该操作在项目目录内执行，影响范围有限。确认路径正确即可放行。"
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

export function Approvals({ snapshot, onResolve, onOpenAgent, focusId }: ApprovalsProps) {
  const pending = snapshot.approvals.filter((approval) => approval.status === "pending");
  const history = snapshot.approvals.filter((approval) => approval.status !== "pending");
  const [selectedId, setSelectedId] = useState<string | null>(pending[0]?.id ?? null);
  const [tab, setTab] = useState<"pending" | "history">("pending");

  const list = tab === "pending" ? pending : history;
  const selected = useMemo(
    () => list.find((approval) => approval.id === selectedId) ?? list[0] ?? null,
    [list, selectedId]
  );

  useEffect(() => {
    if (focusId) {
      const match = snapshot.approvals.find((approval) => approval.id === focusId);
      if (match) {
        setTab(match.status === "pending" ? "pending" : "history");
        setSelectedId(match.id);
      }
    }
  }, [focusId, snapshot.approvals]);

  useEffect(() => {
    if (list.length === 0) {
      setSelectedId(null);
      return;
    }
    if (!list.some((approval) => approval.id === selectedId)) {
      setSelectedId(list[0].id);
    }
  }, [list, selectedId]);

  const approve = (approval: Approval) => {
    const next = pending.find((item) => item.id !== approval.id);
    onResolve(approval, "approved");
    if (next) setSelectedId(next.id);
  };
  const deny = (approval: Approval) => {
    const next = pending.find((item) => item.id !== approval.id);
    onResolve(approval, "denied");
    if (next) setSelectedId(next.id);
  };

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!selected || selected.status !== "pending" || tab !== "pending") return;
      const target = event.target as HTMLElement;
      if (target.tagName === "INPUT" || target.tagName === "TEXTAREA") return;
      if (event.key.toLowerCase() === "a") {
        event.preventDefault();
        approve(selected);
      }
      if (event.key.toLowerCase() === "d") {
        event.preventDefault();
        deny(selected);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const highRisk = pending.filter((approval) => approval.risk === "high").length;
  const oldest = pending.length
    ? pending.reduce((oldest, approval) =>
        new Date(approval.createdAt).getTime() < new Date(oldest.createdAt).getTime() ? approval : oldest
      )
    : null;
  const agent = selected ? snapshot.agents.find((item) => item.id === selected.agentId) : null;
  const selectedMeta = selected ? providerOf(selected.provider) : null;
  const riskCopy = selected ? RISK_COPY[selected.risk] : null;

  return (
    <div className="page approvals-page">
      <div className="page-heading">
        <div>
          <div className="eyebrow">
            <span className="eyebrow-pulse" />
            Approvals · 人工闸门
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
            <strong className="shortcut-value">
              <kbd>A</kbd> 批准 <kbd>D</kbd> 拒绝
            </strong>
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
          <div className="approval-list">
            {list.map((approval) => {
              const itemAgent = snapshot.agents.find((candidate) => candidate.id === approval.agentId);
              const meta = providerOf(approval.provider);
              return (
                <button
                  key={approval.id}
                  type="button"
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
                    <span>决定将直接回传给 Agent；拒绝会让会话暂停或改用其它方案。</span>
                  </div>
                  <div className="approval-action-buttons">
                    <button type="button" className="button button-ghost danger-text" onClick={() => deny(selected)}>
                      <X size={15} /> 拒绝 <kbd>D</kbd>
                    </button>
                    <button type="button" className="button button-approve" onClick={() => approve(selected)}>
                      <Check size={15} /> 批准并继续 <kbd>A</kbd>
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
