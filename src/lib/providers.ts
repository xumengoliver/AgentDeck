import type { AgentStatus, ProviderId } from "../types";

export interface ProviderMeta {
  id: ProviderId;
  name: string;
  short: string;
  vendor: string;
  color: string;
  glow: string;
  monogram: string;
}

export const PROVIDERS: Record<ProviderId, ProviderMeta> = {
  claude: {
    id: "claude",
    name: "Claude Code",
    short: "Claude",
    vendor: "Anthropic",
    color: "#d97757",
    glow: "rgba(217, 119, 87, 0.18)",
    monogram: "✦"
  },
  codex: {
    id: "codex",
    name: "Codex CLI",
    short: "Codex",
    vendor: "OpenAI",
    color: "#19b894",
    glow: "rgba(25, 184, 148, 0.16)",
    monogram: "⌘"
  },
  dsh: {
    id: "dsh",
    name: "DeepSeek Harness",
    short: "DSH",
    vendor: "DeepSeek",
    color: "#5b8dff",
    glow: "rgba(91, 141, 255, 0.16)",
    monogram: "◈"
  },
  opencode: {
    id: "opencode",
    name: "OpenCode",
    short: "OpenCode",
    vendor: "OpenCode",
    color: "#a78bfa",
    glow: "rgba(167, 139, 250, 0.16)",
    monogram: "◐"
  },
  gemini: {
    id: "gemini",
    name: "Gemini CLI",
    short: "Gemini",
    vendor: "Google",
    color: "#6e8bff",
    glow: "rgba(110, 139, 255, 0.16)",
    monogram: "✧"
  },
  zcode: {
    id: "zcode",
    name: "ZCode",
    short: "ZCode",
    vendor: "Z.ai",
    color: "#f0b429",
    glow: "rgba(240, 180, 41, 0.15)",
    monogram: "Z"
  },
  cursor: {
    id: "cursor",
    name: "Cursor",
    short: "Cursor",
    vendor: "Anysphere",
    color: "#cbd5e1",
    glow: "rgba(203, 213, 225, 0.12)",
    monogram: "▲"
  },
  generic: {
    id: "generic",
    name: "通用 Agent",
    short: "Generic",
    vendor: "AgentDeck",
    color: "#34d399",
    glow: "rgba(52, 211, 153, 0.14)",
    monogram: "⌁"
  }
};

export interface StatusMeta {
  label: string;
  short: string;
  tone: "live" | "warn" | "idle" | "error" | "muted";
  description: string;
}

export const STATUS: Record<AgentStatus, StatusMeta> = {
  working: { label: "执行中", short: "RUN", tone: "live", description: "正在处理任务" },
  approval: { label: "待审批", short: "ASK", tone: "warn", description: "等待人工确认" },
  waiting: { label: "等待输入", short: "WAIT", tone: "warn", description: "等待补充信息" },
  idle: { label: "空闲", short: "IDLE", tone: "idle", description: "已完成当前任务" },
  error: { label: "异常", short: "ERR", tone: "error", description: "需要人工介入" },
  paused: { label: "已暂停", short: "PAUSE", tone: "muted", description: "监控与控制已暂停" },
  offline: { label: "离线", short: "OFF", tone: "muted", description: "进程已退出" }
};

export const providerOf = (id: ProviderId): ProviderMeta => PROVIDERS[id] ?? PROVIDERS.generic;
