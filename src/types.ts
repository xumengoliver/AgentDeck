export type ProviderId =
  | "claude"
  | "codex"
  | "dsh"
  | "opencode"
  | "gemini"
  | "zcode"
  | "cursor"
  | "generic";

export type AgentStatus =
  | "working"
  | "waiting"
  | "approval"
  | "idle"
  | "error"
  | "paused"
  | "offline";

export type EventKind =
  | "status"
  | "tool"
  | "todo"
  | "message"
  | "result"
  | "error"
  | "quota"
  | "approval"
  | "system";

export type EventLevel = "info" | "success" | "warn" | "error";

export interface TokenUsage {
  input: number;
  output: number;
  cached: number;
  total: number;
}

export interface ContextUsage {
  usedPct: number;
  usedTokens: number;
  window: number;
}

export type QuotaKind = "session" | "weekly" | "credits" | "balance" | "unknown";

export interface QuotaWindow {
  id: string;
  label: string;
  usedPct: number;
  resetsAt?: string | null;
  detail?: string | null;
  kind: QuotaKind;
}

export type TodoStatus = "pending" | "in_progress" | "completed";

export interface Todo {
  id: string;
  text: string;
  status: TodoStatus;
}

export interface AgentCapabilities {
  stop: boolean;
  approve: boolean;
  openFolder: boolean;
  resume: boolean;
  message: boolean;
  focus: boolean;
}

export interface Agent {
  id: string;
  provider: ProviderId;
  sessionId: string;
  name: string;
  status: AgentStatus;
  activity: string;
  project: string;
  projectPath: string;
  model: string;
  startedAt: string;
  updatedAt: string;
  tokens: TokenUsage;
  context: ContextUsage;
  costUsd: number | null;
  quota: QuotaWindow[];
  todos: Todo[];
  progressPct: number;
  toolCalls: number;
  lastTool: string | null;
  lastResult: string | null;
  pid: number | null;
  source: "live" | "history" | "demo";
  capabilities: AgentCapabilities;
  muted: boolean;
  error: string | null;
  transcriptPath: string | null;
  resumeCommand: string | null;
  parentId: string | null;
  isSubagent: boolean;
}

export interface DeckEvent {
  id: string;
  agentId: string;
  provider: ProviderId;
  kind: EventKind;
  title: string;
  detail: string | null;
  at: string;
  level: EventLevel;
}

export type ApprovalRisk = "low" | "medium" | "high";
export type ApprovalStatus = "pending" | "approved" | "denied" | "expired";

export interface Approval {
  id: string;
  agentId: string;
  provider: ProviderId;
  sessionId: string;
  tool: string;
  command: string;
  reason: string | null;
  risk: ApprovalRisk;
  cwd: string;
  createdAt: string;
  expiresAt: string | null;
  status: ApprovalStatus;
}

export type IntegrationStatus =
  | "connected"
  | "needs_setup"
  | "not_installed"
  | "unsupported";

export interface Integration {
  id: ProviderId;
  name: string;
  vendor: string;
  tagline: string;
  description: string;
  status: IntegrationStatus;
  sessions: number;
  events: number;
  lastEventAt: string | null;
  installable: boolean;
  docsUrl: string;
  accent: string;
  note: string | null;
}

export type DisplayPage = "overview" | "progress" | "balance" | "tasks" | "approvals" | "clock";

/** One hardware screen paired with this AgentDeck. */
export interface DisplayDevice {
  id: string;
  /** Name the screen sends with its discovery probe. */
  name: string;
  /** Last address the screen polled from. */
  ip: string;
  /** Stored in UTC; formatted locally. */
  pairedAt: string;
  lastPollAt: string | null;
}

export interface DisplaySettings {
  enabled: boolean;
  port: number;
  /** Screens allowed to read the feed, one token each. */
  devices: DisplayDevice[];
  /** Answer a screen that has never paired without opening the pairing window. */
  autoPair: boolean;
  /** Pages in rotation order. */
  pages: DisplayPage[];
  /** Seconds each page stays on screen. */
  intervalSecs: number;
  /** Show only this page instead of rotating. */
  pinned: DisplayPage | null;
  /** City shown on the clock page together with the weather; empty string = no weather. */
  weatherCity: string;
  /** Leave pages with no data (e.g. no pending approvals) out of the rotation. */
  skipEmptyPages: boolean;
}

/** Runtime state of the LAN status feed, reported next to the settings. */
export interface DisplayStatus {
  enabled: boolean;
  running: boolean;
  port: number;
  lanIp?: string | null;
  error?: string | null;
  lastPollAt?: string | null;
  devices?: DisplayDevice[];
  pairingOpensInSecs?: number | null;
}

export interface DeckSettings {
  port: number;
  approvalMode: "ask" | "auto" | "off";
  notifications: boolean;
  completionNotifications: boolean;
  subagentCompletionNotifications: boolean;
  sound: boolean;
  launchAtLogin: boolean;
  demoMode: boolean;
  retentionDays: number;
  widgetEnabled: boolean;
  readOnly: boolean;
  /** Absent only when the client talks to a gateway older than this field. */
  display?: DisplaySettings;
}

export interface ServerInfo {
  running: boolean;
  host: string;
  port: number;
  version: string;
  uptimeSec: number;
}


export type ZcodePoolHost = "bigmodel" | "zai";
export type ZcodePoolStrategy = "smart" | "sticky" | "drain";
export type ZcodeAccountStatus =
  | "ready"
  | "pending"
  | "error"
  | "cooldown"
  | "exhausted"
  | "expired"
  | "disabled"
  | "unconfigured";

export interface ZcodeQuotaView {
  fiveHourUsedPct?: number;
  fiveHourResetsAt?: string;
  fiveHourRemainingPct?: number;
  weeklyUsedPct?: number;
  weeklyResetsAt?: string;
  weeklyRemainingPct?: number;
  toolUsedPct?: number;
  toolRemaining?: number;
  planLevel?: string;
  updatedAt?: string;
  error?: string;
}

export interface ZcodeResetCard {
  recordId: number;
  grantType: string;
  expireTime?: string | null;
  available: boolean;
}

export interface ZcodeResetCards {
  week: ZcodeResetCard[];
  fiveHour: ZcodeResetCard[];
  error?: string | null;
}

export interface ZcodeAccountView {
  id: string;
  label: string;
  host: ZcodePoolHost;
  enabled: boolean;
  hasKey: boolean;
  subscriptionExpiresAt?: string | null;
  status: ZcodeAccountStatus;
  lastUsedAt?: string | null;
  cooldownUntil?: string | null;
  quota: ZcodeQuotaView;
  resetCards: ZcodeResetCards;
}

export type DeepseekStrategy = "smart" | "sticky" | "balance";

export interface DeepseekBalanceInfo {
  currency: string;
  total: number;
  granted: number;
  toppedUp: number;
}

export interface DeepseekAccountView {
  id: string;
  label: string;
  enabled: boolean;
  hasKey: boolean;
  baseUrl: string;
  lowBalanceThreshold: number;
  status: "ready" | "low" | "empty" | "error" | "disabled" | "unconfigured" | "pending" | "cooldown";
  current: boolean;
  available: boolean;
  balances: DeepseekBalanceInfo[];
  error?: string | null;
  updatedAt?: string | null;
  lastUsedAt?: string | null;
}

export interface DeepseekPoolSnapshot {
  enabled: boolean;
  strategy: DeepseekStrategy;
  proxyUrl: string;
  proxyKey: string;
  currentAccountId?: string | null;
  accounts: DeepseekAccountView[];
  updatedAt: string;
}

export interface DeepseekAccountInput {
  id?: string | null;
  label: string;
  apiKey?: string | null;
  baseUrl?: string | null;
  lowBalanceThreshold?: number | null;
  enabled?: boolean;
}

export interface ZcodePoolSnapshot {
  enabled: boolean;
  strategy: ZcodePoolStrategy;
  proxyUrl: string;
  proxyKey: string;
  currentAccountId?: string | null;
  accounts: ZcodeAccountView[];
  updatedAt: string;
}

export interface ZcodeAccountInput {
  id?: string | null;
  label: string;
  host: ZcodePoolHost;
  apiKey?: string | null;
  enabled?: boolean;
}

export interface UpdateInfo {
  currentVersion: string;
  latestVersion: string;
  updateAvailable: boolean;
  releaseName: string;
  releaseUrl: string;
  downloadUrl?: string | null;
  notes: string;
}

/** Streaming progress of the installer download; `total` is null when the
 *  server does not advertise a content length. */
export interface UpdateProgress {
  downloaded: number;
  total: number | null;
}

export type ProviderPoolStrategy = "smart" | "sticky" | "balance";

export interface ProviderAccountInput {
  id?: string | null;
  label: string;
  apiKey?: string | null;
  baseUrl?: string | null;
  enabled?: boolean;
}

export interface ProviderAccountBalance {
  currency: string;
  total: number;
  error?: string | null;
  updatedAt?: string | null;
}

export interface ProviderPoolAccount {
  id: string;
  label: string;
  enabled: boolean;
  hasKey: boolean;
  baseUrl: string;
  current: boolean;
  status: string;
  balance?: ProviderAccountBalance | null;
  error?: string | null;
  lastUsedAt?: string | null;
}

export interface ProviderPoolView {
  provider: string;
  title: string;
  protocol: "openai" | "anthropic";
  supportsBalance: boolean;
  enabled: boolean;
  strategy: ProviderPoolStrategy;
  proxyUrl: string;
  proxyKey: string;
  currentAccountId?: string | null;
  accounts: ProviderPoolAccount[];
}

export interface ProviderPoolsSnapshot {
  providers: ProviderPoolView[];
  updatedAt: string;
}

export interface SyncDevice {
  userCode: string;
  verificationUri: string;
  expiresAt: string;
}

export interface SyncSnapshot {
  authenticated: boolean;
  login?: string | null;
  gistId?: string | null;
  hasKey: boolean;
  status: "signed_out" | "awaiting_authorization" | "needs_pin" | "syncing" | "synced" | "error";
  error?: string | null;
  device?: SyncDevice | null;
  lastSync?: string | null;
  autoSync: boolean;
}

export interface DashboardSnapshot {
  agents: Agent[];
  events: DeckEvent[];
  approvals: Approval[];
  integrations: Integration[];
  settings: DeckSettings;
  server: ServerInfo;
  zcodePool?: ZcodePoolSnapshot;
  deepseekPool?: DeepseekPoolSnapshot;
  providerPools?: ProviderPoolsSnapshot;
  sync: SyncSnapshot;
  displayStatus?: DisplayStatus;
  updatedAt: string;
  demo: boolean;
}

export type ControlAction = "stop" | "pause" | "resume" | "open_folder" | "focus";

export interface ControlRequest {
  agentId: string;
  action: ControlAction;
}

export interface ControlResult {
  ok: boolean;
  message: string;
}

export interface ApprovalDecision {
  approvalId: string;
  decision: "approved" | "denied";
  remember?: boolean;
}
