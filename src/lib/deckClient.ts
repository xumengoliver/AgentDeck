import type {
  ApprovalDecision,
  ControlRequest,
  ControlResult,
  DashboardSnapshot,
  DeckSettings,
  Integration,
  DeepseekAccountInput,
  DeepseekStrategy,
  ProviderAccountInput,
  ProviderPoolStrategy,
  SyncSnapshot,
  UpdateInfo,
  UpdateProgress,
  ZcodeAccountInput,
  ZcodePoolStrategy
} from "../types";
import { demoSnapshot } from "../demo/demoSnapshot";

const DEMO_KEY = "agentdeck:demo";
const HTTP_API = "/agentdeck-api";

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function prefersHttpLive(): boolean {
  if (isTauriRuntime()) return false;
  return new URLSearchParams(window.location.search).get("source") === "live";
}

function prefersDemo(): boolean {
  if (prefersHttpLive()) return false;
  if (!isTauriRuntime()) return true;
  if (new URLSearchParams(window.location.search).has("demo")) return true;
  try {
    return window.localStorage.getItem(DEMO_KEY) === "1";
  } catch {
    return false;
  }
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

type Listener = (snapshot: DashboardSnapshot) => void;

export type ConnectionStatus = "connecting" | "live" | "degraded";

export interface SubscribeOptions {
  /** Transport-level changes; the shell shows a non-blocking banner when degraded. */
  onStatus?: (status: ConnectionStatus) => void;
}

class DeckClient {
  private listeners = new Set<Listener>();
  private listenerOptions = new Map<Listener, SubscribeOptions>();
  private demo = prefersDemo();
  private httpLive = prefersHttpLive();
  private state: DashboardSnapshot = clone(demoSnapshot);
  private timer: number | null = null;
  private tick = 0;
  private initialized = false;
  private previewEmpty =
    typeof window !== "undefined" && new URLSearchParams(window.location.search).has("empty");
  private unlistenLive: (() => void) | null = null;
  private liveStart: Promise<void> | null = null;
  private httpTimer: number | null = null;
  private status: ConnectionStatus = "connecting";
  /**
   * Newest snapshot accepted so far. Push, pull and local mutations all pass
   * through `acceptSnapshot`, so an out-of-order snapshot can never roll the
   * UI back to older state (LOGIC-01).
   */
  private latest: DashboardSnapshot | null = null;
  private latestAt = Number.NEGATIVE_INFINITY;
  private latestSeq = 0;
  /** Concurrent refresh clicks share one request instead of racing the gateway. */
  private refreshInFlight: Promise<DashboardSnapshot> | null = null;

  get isDemo(): boolean {
    return this.demo;
  }

  /** Only the desktop app can leave demo mode; a browser has no real data source. */
  get canToggleDemo(): boolean {
    return isTauriRuntime();
  }

  get connectionStatus(): ConnectionStatus {
    return this.status;
  }

  /**
   * Monotonic gate for every snapshot the UI can see: transports may deliver
   * out of order, so a snapshot older than the newest accepted one is dropped.
   * Snapshots without a parseable `updatedAt` fall back to arrival order.
   */
  acceptSnapshot(next: DashboardSnapshot): DashboardSnapshot {
    const stamp = Date.parse(next.updatedAt);
    if (Number.isFinite(stamp)) {
      if (stamp < this.latestAt) return this.latest ?? next;
      this.latestAt = stamp;
    } else {
      this.latestSeq += 1;
    }
    const normalized: DashboardSnapshot = { ...next, settings: { ...next.settings } };
    this.latest = normalized;
    return normalized;
  }

  /** `?empty` previews must stay empty while demo ticks keep emitting (LOGIC-12). */
  private cloneForDelivery(snapshot: DashboardSnapshot): DashboardSnapshot {
    const copy = clone(snapshot);
    if (this.demo && this.previewEmpty) {
      copy.agents = [];
      copy.approvals = [];
      copy.events = [];
    }
    return copy;
  }

  private resetOrdering(): void {
    this.latest = null;
    this.latestAt = Number.NEGATIVE_INFINITY;
    this.latestSeq = 0;
    this.refreshInFlight = null;
  }

  async getSnapshot(): Promise<DashboardSnapshot> {
    if (this.demo) {
      if (!this.initialized) {
        this.initialized = true;
        this.startDemoLoop();
      }
      return this.acceptSnapshot(this.cloneForDelivery(this.state));
    }
    return this.acceptSnapshot(await this.loadLiveSnapshot());
  }

  /** One gateway read; ordering/normalization happens in `acceptSnapshot`. */
  private async loadLiveSnapshot(): Promise<DashboardSnapshot> {
    if (this.httpLive) {
      const response = await fetch(`${HTTP_API}/api/v1/state`, { cache: "no-store" });
      if (!response.ok) throw new Error(`本地网关返回 ${response.status}`);
      const snapshot = (await response.json()) as DashboardSnapshot;
      return { ...snapshot, demo: false, settings: { ...snapshot.settings, demoMode: false } };
    }
    const { invoke } = await import("@tauri-apps/api/core");
    const snapshot = await invoke<DashboardSnapshot>("get_snapshot");
    return { ...snapshot, demo: false, settings: { ...snapshot.settings, demoMode: false } };
  }

  async subscribe(listener: Listener, options: SubscribeOptions = {}): Promise<() => void> {
    this.listeners.add(listener);
    this.listenerOptions.set(listener, options);
    const cleanup = () => {
      this.listeners.delete(listener);
      this.listenerOptions.delete(listener);
      if (this.listeners.size > 0) return;
      this.stopHttpPolling();
      this.stopLiveEvents();
    };
    try {
      if (this.demo) {
        options.onStatus?.("live");
        return cleanup;
      }
      if (this.httpLive) {
        this.startHttpPolling();
        return cleanup;
      }
      await this.startLiveEvents();
      options.onStatus?.(this.status);
      return cleanup;
    } catch (cause) {
      // A failed subscription must not leave a dangling listener behind (LOGIC-14).
      cleanup();
      throw cause;
    }
  }

  /** Desktop pushes full snapshots; one shared subscription fans out to every listener. */
  private async startLiveEvents(): Promise<void> {
    if (this.unlistenLive || this.demo || this.httpLive) return;
    if (this.liveStart) return this.liveStart;
    this.liveStart = (async () => {
      const { listen } = await import("@tauri-apps/api/event");
      this.unlistenLive = await listen<DashboardSnapshot>("deck://snapshot", (event) => {
        const snapshot = this.acceptSnapshot({
          ...event.payload,
          demo: false,
          settings: { ...event.payload.settings, demoMode: false }
        });
        this.deliver(snapshot);
        this.notifyStatus("live");
      });
      this.notifyStatus("live");
    })();
    try {
      await this.liveStart;
    } finally {
      this.liveStart = null;
    }
  }

  private startHttpPolling(): void {
    if (this.httpTimer != null) return;
    const poll = async () => {
      try {
        const snapshot = this.acceptSnapshot(await this.loadLiveSnapshot());
        this.deliver(snapshot);
        this.notifyStatus("live");
      } catch {
        this.notifyStatus("degraded");
      }
    };
    this.httpTimer = window.setInterval(() => void poll(), 3_000);
  }

  private stopHttpPolling(): void {
    if (this.httpTimer != null) window.clearInterval(this.httpTimer);
    this.httpTimer = null;
  }

  private stopLiveEvents(): void {
    this.unlistenLive?.();
    this.unlistenLive = null;
  }

  private stopDemoLoop(): void {
    if (this.timer != null) window.clearInterval(this.timer);
    this.timer = null;
  }

  private notifyStatus(status: ConnectionStatus): void {
    this.status = status;
    this.listeners.forEach((listener) => this.listenerOptions.get(listener)?.onStatus?.(status));
  }

  private deliver(snapshot: DashboardSnapshot): void {
    const copy = this.cloneForDelivery(snapshot);
    this.listeners.forEach((listener) => listener(copy));
  }

  /** Local mutations go out through the same monotonic gate as remote pushes. */
  private emit(): void {
    this.state.updatedAt = new Date().toISOString();
    const snapshot = this.acceptSnapshot(this.state);
    this.deliver(snapshot);
  }

  private startDemoLoop(): void {
    if (this.timer != null) window.clearInterval(this.timer);
    this.timer = window.setInterval(() => {
      this.tick += 1;
      const working = this.state.agents.filter((agent) => agent.status === "working");
      if (working.length) {
        const agent = working[this.tick % working.length];
        agent.updatedAt = new Date().toISOString();
        agent.tokens.output += 180 + ((this.tick * 137) % 420);
        agent.tokens.total += 180 + ((this.tick * 137) % 420);
        agent.toolCalls += this.tick % 3 === 0 ? 1 : 0;
        if (this.tick % 4 === 0) {
          const labels = [
            "读取测试失败日志",
            "更新实现并运行局部测试",
            "检查类型定义",
            "分析变更影响面"
          ];
          agent.activity = labels[this.tick % labels.length];
          this.state.events.unshift({
            id: `ev_demo_${Date.now()}`,
            agentId: agent.id,
            provider: agent.provider,
            kind: "tool",
            title: `${agent.lastTool ?? "tool"} · ${agent.project}`,
            detail: agent.activity,
            at: new Date().toISOString(),
            level: "info"
          });
          this.state.events = this.state.events.slice(0, 120);
        }
      }
      // Emit even when nothing is running so relative times do not freeze (LOGIC-16).
      this.emit();
    }, 9_000);
  }

  /** Switches the data source and pushes the first snapshot of the new mode. */
  async setDemoMode(enabled: boolean): Promise<ControlResult> {
    const next = enabled || !isTauriRuntime();
    this.demo = next;
    this.httpLive = false;
    try {
      window.localStorage.setItem(DEMO_KEY, next ? "1" : "0");
    } catch {
      /* storage may be unavailable */
    }
    // The data source changed, so ordering from the old source must not block the new one.
    this.resetOrdering();
    if (next) {
      this.stopHttpPolling();
      this.stopLiveEvents();
      this.state = clone(demoSnapshot);
      this.state.updatedAt = new Date().toISOString();
      this.startDemoLoop();
    } else {
      this.stopDemoLoop();
      await this.startLiveEvents();
    }
    const snapshot = await this.getSnapshot();
    this.deliver(snapshot);
    this.notifyStatus("live");
    return { ok: true, message: next ? "已切换到演示模式" : "已切换到实时数据" };
  }

  /**
   * Manual refresh. Callers and listeners both go through `acceptSnapshot`;
   * concurrent calls share one in-flight request (LOGIC-01).
   */
  refresh(): Promise<DashboardSnapshot> {
    if (this.refreshInFlight) return this.refreshInFlight;
    const task = this.performRefresh().finally(() => {
      if (this.refreshInFlight === task) this.refreshInFlight = null;
    });
    this.refreshInFlight = task;
    return task;
  }

  private async performRefresh(): Promise<DashboardSnapshot> {
    if (this.demo) return this.getSnapshot();
    try {
      const raw = this.httpLive ? await this.loadLiveSnapshot() : await this.invokeRefresh();
      const snapshot = this.acceptSnapshot(raw);
      this.deliver(snapshot);
      this.notifyStatus("live");
      return snapshot;
    } catch (cause) {
      this.notifyStatus("degraded");
      throw cause;
    }
  }

  private async invokeRefresh(): Promise<DashboardSnapshot> {
    const { invoke } = await import("@tauri-apps/api/core");
    const snapshot = await invoke<DashboardSnapshot>("refresh");
    return { ...snapshot, demo: false, settings: { ...snapshot.settings, demoMode: false } };
  }

  async control(request: ControlRequest): Promise<ControlResult> {
    if (this.demo) return this.controlDemo(request);
    if (this.httpLive) {
      return { ok: false, message: "浏览器实时预览为只读模式，控制操作请在桌面 App 中执行" };
    }
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<ControlResult>("control_agent", { request });
  }

  private controlDemo(request: ControlRequest): ControlResult {
    const agent = this.state.agents.find((item) => item.id === request.agentId);
    if (!agent) return { ok: false, message: "未找到该 Agent 会话" };
    const now = new Date().toISOString();
    const actionLabel: Record<string, string> = {
      stop: "已请求停止",
      pause: "已暂停",
      resume: "已恢复",
      open_folder: "已打开项目目录",
      focus: "已聚焦终端窗口"
    };
    switch (request.action) {
      case "stop":
        agent.status = "offline";
        agent.activity = "进程已被终止";
        agent.updatedAt = now;
        break;
      case "pause":
        agent.status = "paused";
        agent.activity = "监控与控制已暂停";
        agent.updatedAt = now;
        break;
      case "resume":
        agent.status = "working";
        agent.activity = "已恢复运行";
        agent.updatedAt = now;
        break;
      case "open_folder":
      case "focus":
        break;
    }
    this.state.events.unshift({
      id: `ev_ctl_${Date.now()}`,
      agentId: agent.id,
      provider: agent.provider,
      kind: "system",
      title: `${actionLabel[request.action]} · ${agent.project}`,
      detail: request.action === "stop" ? "进程收到终止信号；会话记录已保留" : null,
      at: now,
      level: request.action === "stop" ? "warn" : "info"
    });
    this.emit();
    return { ok: true, message: `${actionLabel[request.action]}：${agent.project}` };
  }

  async resolveApproval(decision: ApprovalDecision): Promise<ControlResult> {
    if (this.httpLive) {
      const response = await fetch(`${HTTP_API}/api/v1/approvals/${decision.approvalId}/resolve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision: decision.decision })
      });
      if (!response.ok) return { ok: false, message: `审批失败：HTTP ${response.status}` };
      const next = await this.getSnapshot();
      this.deliver(next);
      return {
        ok: true,
        message: decision.decision === "approved" ? "已批准，Agent 将继续执行" : "已拒绝该操作"
      };
    }
    if (this.demo) {
      const approval = this.state.approvals.find((item) => item.id === decision.approvalId);
      if (!approval) return { ok: false, message: "审批请求不存在或已过期" };
      approval.status = decision.decision;
      const agent = this.state.agents.find((item) => item.id === approval.agentId);
      if (agent) {
        agent.status = decision.decision === "approved" ? "working" : "paused";
        agent.activity =
          decision.decision === "approved" ? "审批通过，继续执行任务" : "审批被拒绝，任务已暂停";
        agent.updatedAt = new Date().toISOString();
      }
      this.state.events.unshift({
        id: `ev_ap_${Date.now()}`,
        agentId: approval.agentId,
        provider: approval.provider,
        kind: "approval",
        title: decision.decision === "approved" ? "审批通过" : "审批已拒绝",
        detail: `${approval.tool} · ${approval.command}`,
        at: new Date().toISOString(),
        level: decision.decision === "approved" ? "success" : "warn"
      });
      this.emit();
      return {
        ok: true,
        message: decision.decision === "approved" ? "已批准，Agent 将继续执行" : "已拒绝该操作"
      };
    }
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<ControlResult>("resolve_approval", { decision });
  }

  async saveZcodeAccount(account: ZcodeAccountInput): Promise<ControlResult> {
    if (this.httpLive) return { ok: false, message: "浏览器实时预览为只读模式" };
    if (this.demo) return { ok: false, message: "演示模式不能保存账号池" };
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<ControlResult>("save_zcode_account", { account });
  }

  async deleteZcodeAccount(id: string): Promise<ControlResult> {
    if (this.httpLive) return { ok: false, message: "浏览器实时预览为只读模式" };
    if (this.demo) return { ok: false, message: "演示模式不能删除账号池" };
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<ControlResult>("delete_zcode_account", { id });
  }

  async setZcodePoolEnabled(enabled: boolean): Promise<ControlResult> {
    if (this.httpLive) return { ok: false, message: "浏览器实时预览为只读模式" };
    if (this.demo) return { ok: false, message: "演示模式不能切换账号池" };
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<ControlResult>("set_zcode_pool_enabled", { enabled });
  }

  async setZcodePoolStrategy(strategy: ZcodePoolStrategy): Promise<ControlResult> {
    if (this.httpLive) return { ok: false, message: "浏览器实时预览为只读模式" };
    if (this.demo) return { ok: false, message: "演示模式不能切换账号池策略" };
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<ControlResult>("set_zcode_pool_strategy", { strategy });
  }

  async refreshZcodePool(): Promise<ControlResult> {
    if (this.httpLive) return { ok: false, message: "浏览器实时预览为只读模式" };
    if (this.demo) return { ok: false, message: "演示模式没有账号池" };
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<ControlResult>("refresh_zcode_pool");
  }
  async useZcodeResetCard(accountId: string, resetType: "week" | "five_hour"): Promise<ControlResult> {
    if (this.httpLive) return { ok: false, message: "浏览器实时预览为只读模式" };
    if (this.demo) return { ok: false, message: "演示模式不能使用重置卡" };
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<ControlResult>("use_zcode_reset_card", { accountId, resetType });
  }

  async saveDeepseekAccount(account: DeepseekAccountInput): Promise<ControlResult> {
    if (this.httpLive) return { ok: false, message: "浏览器实时预览为只读模式" };
    if (this.demo) return { ok: false, message: "演示模式不能保存 DeepSeek 账号池" };
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<ControlResult>("save_deepseek_account", { account });
  }

  async deleteDeepseekAccount(id: string): Promise<ControlResult> {
    if (this.httpLive) return { ok: false, message: "浏览器实时预览为只读模式" };
    if (this.demo) return { ok: false, message: "演示模式不能删除 DeepSeek 账号池" };
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<ControlResult>("delete_deepseek_account", { id });
  }

  async setDeepseekPoolEnabled(enabled: boolean): Promise<ControlResult> {
    if (this.httpLive) return { ok: false, message: "浏览器实时预览为只读模式" };
    if (this.demo) return { ok: false, message: "演示模式不能切换 DeepSeek 账号池" };
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<ControlResult>("set_deepseek_pool_enabled", { enabled });
  }

  async setDeepseekStrategy(strategy: DeepseekStrategy): Promise<ControlResult> {
    if (this.httpLive) return { ok: false, message: "浏览器实时预览为只读模式" };
    if (this.demo) return { ok: false, message: "演示模式不能切换 DeepSeek 账号池策略" };
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<ControlResult>("set_deepseek_pool_strategy", { strategy });
  }

  async refreshDeepseekPool(): Promise<ControlResult> {
    if (this.httpLive) return { ok: false, message: "浏览器实时预览为只读模式" };
    if (this.demo) return { ok: false, message: "演示模式没有 DeepSeek 账号池" };
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<ControlResult>("refresh_deepseek_pool");
  }

  async saveProviderPoolAccount(provider: string, account: ProviderAccountInput): Promise<ControlResult> {
    if (this.httpLive) return { ok: false, message: "浏览器实时预览为只读模式" };
    if (this.demo) return { ok: false, message: "演示模式不能保存账号池" };
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<ControlResult>("save_provider_pool_account", { provider, account });
  }

  async deleteProviderPoolAccount(provider: string, id: string): Promise<ControlResult> {
    if (this.httpLive) return { ok: false, message: "浏览器实时预览为只读模式" };
    if (this.demo) return { ok: false, message: "演示模式不能删除账号池" };
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<ControlResult>("delete_provider_pool_account", { provider, id });
  }

  async setProviderPoolEnabled(provider: string, enabled: boolean): Promise<ControlResult> {
    if (this.httpLive) return { ok: false, message: "浏览器实时预览为只读模式" };
    if (this.demo) return { ok: false, message: "演示模式不能切换账号池" };
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<ControlResult>("set_provider_pool_enabled", { provider, enabled });
  }

  async setProviderPoolStrategy(provider: string, strategy: ProviderPoolStrategy): Promise<ControlResult> {
    if (this.httpLive) return { ok: false, message: "浏览器实时预览为只读模式" };
    if (this.demo) return { ok: false, message: "演示模式不能切换账号池策略" };
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<ControlResult>("set_provider_pool_strategy", { provider, strategy });
  }

  async refreshProviderPools(): Promise<ControlResult> {
    if (this.httpLive) return { ok: false, message: "浏览器实时预览为只读模式" };
    if (this.demo) return { ok: false, message: "演示模式没有账号池" };
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<ControlResult>("refresh_provider_pools");
  }

  async githubLoginStart(): Promise<SyncSnapshot> {
    if (this.httpLive) throw new Error("浏览器实时预览不能登录 GitHub");
    if (this.demo) throw new Error("演示模式不能登录 GitHub");
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<SyncSnapshot>("github_login_start");
  }

  async openGitHubLogin(url: string): Promise<void> {
    if (this.httpLive || this.demo) {
      window.open(url, "_blank", "noopener,noreferrer");
      return;
    }
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("open_github_login_window", { url });
  }

  async openExternal(url: string): Promise<void> {
    if (this.httpLive || this.demo) {
      window.open(url, "_blank", "noopener,noreferrer");
      return;
    }
    try {
      const { openUrl } = await import("@tauri-apps/plugin-opener");
      await openUrl(url);
    } catch {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("open_external", { url });
    }
  }

  async githubLoginPoll(): Promise<SyncSnapshot> {
    if (this.httpLive) throw new Error("浏览器实时预览不能登录 GitHub");
    if (this.demo) throw new Error("演示模式不能登录 GitHub");
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<SyncSnapshot>("github_login_poll");
  }

  async githubSetupPin(pin: string): Promise<SyncSnapshot> {
    if (this.httpLive) throw new Error("浏览器实时预览不能启用同步");
    if (this.demo) throw new Error("演示模式不能启用同步");
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<SyncSnapshot>("github_sync_setup_pin", { pin });
  }

  async githubSyncNow(): Promise<SyncSnapshot> {
    if (this.httpLive) throw new Error("浏览器实时预览不能同步配置");
    if (this.demo) throw new Error("演示模式不能同步配置");
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<SyncSnapshot>("github_sync_now");
  }

  async githubLogout(): Promise<SyncSnapshot> {
    if (this.httpLive) throw new Error("浏览器实时预览不能退出 GitHub");
    if (this.demo) throw new Error("演示模式不能退出 GitHub");
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<SyncSnapshot>("github_logout");
  }

  async setWidgetEnabled(enabled: boolean): Promise<ControlResult> {
    if (this.httpLive) return { ok: false, message: "浏览器实时预览为只读模式" };
    if (this.demo) {
      this.state.settings = { ...this.state.settings, widgetEnabled: enabled };
      this.emit();
      return { ok: true, message: enabled ? "悬浮小组件已显示（演示）" : "悬浮小组件已隐藏（演示）" };
    }
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<ControlResult>("set_widget_enabled", { enabled });
  }

  async saveSettings(settings: DeckSettings): Promise<ControlResult> {
    if (this.httpLive) return { ok: false, message: "浏览器实时预览为只读模式" };
    if (this.demo) {
      this.state.settings = { ...settings, demoMode: this.demo };
      this.emit();
      return { ok: true, message: "设置已保存（演示模式）" };
    }
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<ControlResult>("save_settings", { settings });
  }

  async installIntegration(integration: Integration): Promise<ControlResult> {
    if (this.httpLive) return { ok: false, message: "浏览器实时预览为只读模式" };
    if (this.demo) {
      const target = this.state.integrations.find((item) => item.id === integration.id);
      if (target) {
        target.status = "connected";
        target.note = `${integration.name} 已接入 · 监听中`;
      }
      this.emit();
      return { ok: true, message: `${integration.name} 接入完成（演示）` };
    }
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<ControlResult>("install_integration", { provider: integration.id });
  }

  async uninstallIntegration(integration: Integration): Promise<ControlResult> {
    if (this.httpLive) return { ok: false, message: "浏览器实时预览为只读模式" };
    if (this.demo) {
      const target = this.state.integrations.find((item) => item.id === integration.id);
      if (target) {
        target.status = "not_installed";
        target.note = "接入已移除";
      }
      this.emit();
      return { ok: true, message: `已移除 ${integration.name} 接入（演示）` };
    }
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<ControlResult>("uninstall_integration", { provider: integration.id });
  }

  async openPath(path: string): Promise<ControlResult> {
    if (this.httpLive) return { ok: false, message: "浏览器实时预览为只读模式" };
    if (this.demo) return { ok: true, message: `已打开 ${path}（演示）` };
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<ControlResult>("open_path", { path });
  }

  async notifyQuotaWarning(title: string, body: string): Promise<void> {
    if (!isTauriRuntime()) return;
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("notify_quota_warning", { title, body });
    } catch {
      /* notification is best-effort */
    }
  }

  async openDashboard(): Promise<ControlResult> {
    if (!isTauriRuntime()) return { ok: true, message: "桌面版中会打开完整控制台" };
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<ControlResult>("open_dashboard");
  }

  /** Open a window during which a never-seen screen may pair with this app. */
  async openDisplayPairing(seconds = 120): Promise<ControlResult> {
    if (this.httpLive || this.demo || !isTauriRuntime()) {
      return { ok: true, message: "浏览器预览里没有硬件端点，配对只在桌面 App 中生效" };
    }
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<ControlResult>("display_open_pairing", { seconds });
  }

  /** Forget one paired screen; its token stops working at once. */
  async forgetDisplayDevice(deviceId: string): Promise<ControlResult> {
    if (this.httpLive || this.demo || !isTauriRuntime()) {
      return { ok: false, message: "浏览器预览里没有硬件端点，配对只在桌面 App 中生效" };
    }
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<ControlResult>("display_forget_device", { deviceId });
  }

  async forgetAllDisplayDevices(): Promise<ControlResult> {
    if (this.httpLive || this.demo || !isTauriRuntime()) {
      return { ok: true, message: "浏览器预览里没有硬件端点，配对只在桌面 App 中生效" };
    }
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<ControlResult>("display_forget_all_devices");
  }

  async openQuotaWidget(): Promise<ControlResult> {
    if (this.httpLive || this.demo || !isTauriRuntime()) {
      const params = new URLSearchParams(window.location.search);
      params.set("window", "quota");
      window.open(`/?${params.toString()}`, "_blank", "width=360,height=480");
      return { ok: true, message: "已在浏览器预览中打开限额小组件" };
    }
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<ControlResult>("open_quota_widget");
  }

  async closeQuotaWidget(): Promise<ControlResult> {
    if (!isTauriRuntime()) return { ok: true, message: "预览窗口可直接关闭" };
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<ControlResult>("close_quota_widget");
  }
  async openWidget(): Promise<ControlResult> {
    if (!isTauriRuntime()) return { ok: false, message: "浮窗模式需要桌面版" };
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<ControlResult>("open_widget");
  }

  async checkUpdate(): Promise<UpdateInfo | null> {
    if (this.httpLive || !isTauriRuntime()) return null;
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<UpdateInfo>("check_update");
  }

  async downloadUpdate(downloadUrl: string, latestVersion: string): Promise<ControlResult> {
    if (this.httpLive || !isTauriRuntime()) return { ok: false, message: "仅桌面版支持自动下载" };
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<ControlResult>("download_update", { downloadUrl, latestVersion });
  }

  /** Desktop streams download progress as `deck://update-progress`; the browser
   *  preview and demo mode have no download at all, so they get a no-op. */
  async onUpdateProgress(handler: (progress: UpdateProgress) => void): Promise<() => void> {
    if (this.httpLive || !isTauriRuntime()) return () => undefined;
    const { listen } = await import("@tauri-apps/api/event");
    return listen<UpdateProgress>("deck://update-progress", (event) => handler(event.payload));
  }

  async quitApp(): Promise<ControlResult> {
    if (!isTauriRuntime()) return { ok: true, message: "浏览器预览不会退出" };
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("quit_app");
    return { ok: true, message: "已退出" };
  }

  async clearEvents(): Promise<ControlResult> {
    if (this.httpLive) return { ok: false, message: "浏览器实时预览为只读模式" };
    if (this.demo) {
      this.state.events = [];
      this.emit();
      return { ok: true, message: "活动记录已清空" };
    }
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<ControlResult>("clear_events");
  }
}

export const deck = new DeckClient();

export function applySnapshotSettings(
  snapshot: DashboardSnapshot,
  demo: boolean
): DashboardSnapshot {
  return { ...snapshot, demo, settings: { ...snapshot.settings, demoMode: demo } };
}

export function copyToClipboard(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text);
  return Promise.resolve();
}
