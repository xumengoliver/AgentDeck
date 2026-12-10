import {
  Bell,
  Check,
  Database,
  Download,
  FolderOpen,
  Info,
  Keyboard,
  Monitor,
  PanelRight,
  RefreshCw,
  RotateCcw,
  Save,
  Timer,
  ShieldCheck,
  Sparkles,
  Volume2
} from "lucide-react";
import { cloneElement, isValidElement, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type {
  DashboardSnapshot,
  DeckSettings,
  DisplaySettings,
  UpdateInfo,
  UpdateProgress
} from "../types";
import { cn } from "../lib/format";
import { copyToClipboard, deck } from "../lib/deckClient";
import { compactPath, primaryWorkspaceAgent } from "../lib/agents";
import { normalizeDisplaySettings } from "../lib/display";
import { CLEAR_EVENTS_CONFIRM } from "../lib/confirmCopy";
import { confirm } from "../components/confirm";
import { DisplaySettingsSection } from "../components/DisplaySettings";
import { Toggle } from "../components/Toggle";
import { ZcodePoolSettings } from "../components/ZcodePoolSettings";
import { DeepseekPoolSettings } from "../components/DeepseekPoolSettings";
import { ProviderPoolsSettings } from "../components/ProviderPoolsSettings";
import { GithubSyncSettings } from "../components/GithubSyncSettings";
import { ModelConfigEntry } from "../components/ModelConfigEntry";

/** In-page index of the settings page; each id sits on the matching card. */
const SECTIONS = [
  { id: "settings-general", label: "通用" },
  { id: "settings-approval", label: "监控与审批" },
  { id: "settings-sync", label: "GitHub 同步" },
  { id: "settings-zcode", label: "ZCode 账号池" },
  { id: "settings-deepseek", label: "DeepSeek 账号池" },
  { id: "settings-provider-pools", label: "其他 API 账号池" },
  { id: "settings-notifications", label: "通知" },
  { id: "settings-display", label: "外接监视屏" },
  { id: "settings-models", label: "模型配置" }
];

/**
 * Settings are compared without the paired-screen list: a connected screen
 * updates `lastPollAt` every few seconds, and that must not look like an edit
 * the user has not saved.
 */
function withoutVolatileDisplay(settings: DeckSettings): DeckSettings {
  if (!settings.display) return settings;
  return { ...settings, display: { ...settings.display, devices: [] } };
}

function SettingRow({
  id,
  icon,
  title,
  description,
  children
}: {
  id?: string;
  icon?: React.ReactNode;
  title: string;
  description: string;
  children: React.ReactNode;
}) {
  const titleId = useId();
  return (
    <div className="setting-row" id={id} role="group" aria-labelledby={titleId}>
      <div className="setting-copy">
        {icon && <span className="setting-icon">{icon}</span>}
        <div>
          <span className="setting-title" id={titleId}>
            {title}
          </span>
          <p className="setting-description">{description}</p>
        </div>
      </div>
      {/* A lone control takes the row title as its name; a group of controls is
          announced through the row itself. */}
      <div className="setting-control">
        {isValidElement<{ "aria-labelledby"?: string }>(children)
          ? cloneElement(children, { "aria-labelledby": titleId })
          : children}
      </div>
    </div>
  );
}

/** One-decimal megabyte figure for the update progress line. */
function formatBytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Streaming progress of the installer download: determinate once the asset
 * length is known, an indeterminate sweep (with the bytes so far) otherwise.
 */
function UpdateProgressBar({ progress }: { progress: UpdateProgress | null }) {
  const downloaded = progress?.downloaded ?? 0;
  const total = progress?.total ?? null;
  const percent = total ? Math.min(100, Math.round((downloaded / total) * 100)) : null;
  return (
    <div className="update-progress">
      <div
        className={cn("update-progress-track", percent === null && "is-indeterminate")}
        role="progressbar"
        aria-label="更新下载进度"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent ?? undefined}
        title={total ? `${formatBytes(downloaded)} / ${formatBytes(total)}` : undefined}
      >
        <span
          className="update-progress-fill"
          style={percent === null ? undefined : { width: `${percent}%` }}
        />
      </div>
      <span className="update-progress-text">
        {percent === null ? `已下载 ${formatBytes(downloaded)}` : `下载中 ${percent}%`}
      </span>
    </div>
  );
}

interface SettingsProps {
  snapshot: DashboardSnapshot;
  onSave: (settings: DeckSettings) => Promise<void>;
  onOpenPath: (path: string) => void;
  onClearEvents: () => void;
  onToast: (message: string) => void;
  onRefresh: () => Promise<void>;
  /** Section to scroll to when the page opens, e.g. from a link elsewhere. */
  anchor?: string | null;
  onAnchorConsumed?: () => void;
}

export function Settings({
  snapshot,
  onSave,
  onOpenPath,
  onClearEvents,
  onToast,
  onRefresh,
  anchor,
  onAnchorConsumed
}: SettingsProps) {
  const workspaceAgent = primaryWorkspaceAgent(snapshot.agents);
  const readOnly = snapshot.settings.readOnly;
  const [form, setForm] = useState<DeckSettings>({ ...snapshot.settings, demoMode: snapshot.demo });
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [update, setUpdate] = useState<UpdateInfo | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [downloadingUpdate, setDownloadingUpdate] = useState(false);
  const [updateProgress, setUpdateProgress] = useState<UpdateProgress | null>(null);
  const [widgetBusy, setWidgetBusy] = useState(false);
  const [demoBusy, setDemoBusy] = useState(false);
  const [activeSection, setActiveSection] = useState(SECTIONS[0].id);
  const headingRef = useRef<HTMLDivElement>(null);

  // Anchors and the sticky index clear the heading by its real height, which
  // grows when the title and its actions stack on a narrow window.
  useLayoutEffect(() => {
    const heading = headingRef.current;
    const page = heading?.closest<HTMLElement>(".settings-page");
    if (!heading || !page) return;
    const sync = () =>
      page.style.setProperty("--settings-heading", `${Math.round(heading.getBoundingClientRect().height)}px`);
    sync();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(sync);
    observer.observe(heading);
    return () => observer.disconnect();
  }, []);

  // Highlight the section currently under the sticky page heading.
  useEffect(() => {
    if (typeof IntersectionObserver === "undefined") return;
    const targets = SECTIONS.map((section) => document.getElementById(section.id)).filter(
      (node): node is HTMLElement => node !== null
    );
    const intersecting = new Set<string>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) intersecting.add(entry.target.id);
          else intersecting.delete(entry.target.id);
        }
        const current = SECTIONS.find((section) => intersecting.has(section.id));
        if (current) setActiveSection(current.id);
      },
      { root: document.querySelector(".main-scroll"), rootMargin: "-170px 0px -65% 0px" }
    );
    targets.forEach((target) => observer.observe(target));
    return () => observer.disconnect();
  }, []);

  const jumpTo = (id: string, smooth = true) => {
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const target = document.getElementById(id);
    target?.scrollIntoView({ behavior: smooth && !reduceMotion ? "smooth" : "auto", block: "start" });
    // A short flash marks the landing spot when the jump was triggered from elsewhere.
    if (!target || reduceMotion) return;
    target.classList.remove("is-anchor-flash");
    void target.offsetWidth;
    target.classList.add("is-anchor-flash");
    window.setTimeout(() => target.classList.remove("is-anchor-flash"), 1600);
  };

  // A link from another page lands directly on its section.
  useEffect(() => {
    if (!anchor) return;
    jumpTo(anchor, false);
    onAnchorConsumed?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [anchor]);

  const checkForUpdate = async (announce: boolean) => {
    setCheckingUpdate(true);
    try {
      const info = await deck.checkUpdate();
      setUpdate(info);
      if (announce) {
        if (!info) onToast("浏览器预览不检查更新");
        else if (info.updateAvailable) onToast(`发现新版本 ${info.latestVersion}`);
        else onToast("当前已是最新版本");
      }
    } catch (cause) {
      if (announce) onToast(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setCheckingUpdate(false);
    }
  };

  const downloadUpdate = async () => {
    if (!update?.downloadUrl) return;
    setDownloadingUpdate(true);
    setUpdateProgress(null);
    // Subscribe before invoking so the first progress samples are not lost;
    // the desktop command streams `deck://update-progress` while it writes.
    let unsubscribe: () => void = () => undefined;
    try {
      unsubscribe = await deck.onUpdateProgress(setUpdateProgress);
      const result = await deck.downloadUpdate(update.downloadUrl, update.latestVersion);
      onToast(result.message);
    } catch (cause) {
      onToast(cause instanceof Error ? cause.message : String(cause));
    } finally {
      unsubscribe();
      setUpdateProgress(null);
      setDownloadingUpdate(false);
    }
  };

  useEffect(() => {
    if (snapshot.demo) return;
    void checkForUpdate(false);
    // Settings checks once per open; the console also does a startup/scheduled check.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snapshot.demo]);

  const dirty =
    JSON.stringify(withoutVolatileDisplay(form)) !==
    JSON.stringify(withoutVolatileDisplay({ ...snapshot.settings, demoMode: snapshot.demo }));

  useEffect(() => {
    // Live snapshots arrive every 3s. Do not overwrite changes the user is
    // still editing; only synchronize when the form is clean or after save.
    if (dirty) return;
    setForm({ ...snapshot.settings, demoMode: snapshot.demo });
  }, [snapshot.settings, snapshot.demo, dirty]);

  const patch = <K extends keyof DeckSettings>(key: K, value: DeckSettings[K]) => {
    setForm((current) => ({ ...current, [key]: value }));
    setSaved(false);
  };

  // Screens pair and poll independently of the settings form; keep whatever the
  // snapshot knows so saving a page edit cannot drop a screen paired meanwhile.
  const withLiveDisplayDevices = (settings: DeckSettings): DeckSettings => {
    const live = snapshot.settings.display?.devices;
    if (!settings.display || !live) return settings;
    return { ...settings, display: { ...settings.display, devices: live } };
  };

  const persist = async (settings: DeckSettings) => {
    setSaving(true);
    try {
      const outgoing = withLiveDisplayDevices(settings);
      await onSave(outgoing);
      setForm(outgoing);
      setSaved(true);
      window.setTimeout(() => setSaved(false), 2_500);
    } finally {
      setSaving(false);
    }
  };

  const save = () =>
    persist(form).catch((cause) => {
      onToast(cause instanceof Error ? cause.message : String(cause));
    });

  const toggleWidget = async (enabled: boolean) => {
    if (widgetBusy) return;
    setWidgetBusy(true);
    patch("widgetEnabled", enabled);
    try {
      const result = await deck.setWidgetEnabled(enabled);
      onToast(result.message);
      if (!result.ok) patch("widgetEnabled", !enabled);
    } catch (cause) {
      patch("widgetEnabled", !enabled);
      onToast(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setWidgetBusy(false);
    }
  };

  const copyDir = async () => {
    await copyToClipboard("~/.agentdeck");
    onToast("已复制数据目录路径");
  };

  const toggleDemo = async (enabled: boolean) => {
    setDemoBusy(true);
    try {
      const result = await deck.setDemoMode(enabled);
      onToast(result.message);
    } catch (cause) {
      onToast(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setDemoBusy(false);
    }
  };

  // Desktop-only panels: report the outcome either way and never throw unhandled.
  const openDesktopPanel = async (action: () => Promise<{ ok: boolean; message: string }>) => {
    try {
      const result = await action();
      onToast(result.message);
    } catch (cause) {
      onToast(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const clearEvents = async () => {
    if (await confirm(CLEAR_EVENTS_CONFIRM)) onClearEvents();
  };

  // The hardware display section is absent only when the client talks to an
  // older gateway; normalize so the form always has a complete value to edit.
  const display = normalizeDisplaySettings(form.display);
  const displayFeed = snapshot.displayStatus;

  // The dialog edits a draft and commits it here on save; persisting the whole
  // form keeps the sticky page save button and the dialog in agreement. The
  // form is only updated after the save lands, so a rejected save leaves the
  // page form untouched and the dialog open on its draft.
  const saveDisplay = async (nextDisplay: DisplaySettings) => {
    const next: DeckSettings = { ...form, display: nextDisplay };
    await persist(next);
    setForm(next);
  };

  return (
    <div className="page settings-page">
      <div className="page-heading" ref={headingRef}>
        <div>
          <div className="eyebrow">
            <span className="eyebrow-pulse" />
            本地配置
          </div>
          <h1 className="page-title">
            设置<span className="title-slash">/</span>
          </h1>
          <p className="page-subtitle">监控频率、审批策略、通知与数据保留策略。设置只保存在本机。</p>
        </div>
        <div className="page-heading-actions">
          {dirty && <span className="dirty-indicator">有未保存的更改</span>}
          <button type="button" className="button button-primary" onClick={save} disabled={!dirty || saving}>
            {saving ? <span className="button-spinner" /> : saved ? <Check size={14} /> : <Save size={14} />}
            {saving ? "保存中…" : saved ? "已保存" : "保存设置"}
          </button>
        </div>
      </div>

      <div className="settings-layout">
        <div className="settings-main">
          <section className="settings-card" id="settings-general">
            <div className="settings-card-head">
              <span className="settings-card-icon">
                <Monitor size={16} />
              </span>
              <div>
                <h2>通用</h2>
                <p>界面行为与启动方式</p>
              </div>
            </div>
            <SettingRow
              title="只读模式"
              description="只查看本机 Agent 数据；禁止停止/恢复、审批、修改账号池与 GitHub 同步、安装接入与清空记录。"
            >
              <Toggle
                checked={form.readOnly}
                onChange={(checked) => patch("readOnly", checked)}
              />
            </SettingRow>
            <SettingRow
              title="开机自动启动"
              description="登录后自动启动 AgentDeck，并默认以贴边悬浮小组件出现。"
            >
              <Toggle
                checked={form.launchAtLogin}
                onChange={(checked) => patch("launchAtLogin", checked)}
              />
            </SettingRow>
            <SettingRow
              title="显示悬浮小组件"
              description="在桌面右侧显示 Agent 浮窗；关闭后只保留菜单栏入口。Dock / 任务栏始终隐藏。"
            >
              <Toggle
                checked={form.widgetEnabled}
                disabled={widgetBusy}
                onChange={(checked) => void toggleWidget(checked)}
              />
            </SettingRow>
            <SettingRow
              title="活动记录"
              description="当前版本在内存中保留最近 240 条事件，重启后由各 Agent 的本地历史自动重建。"
            >
              <span className="setting-soon">内存模式</span>
            </SettingRow>
            <SettingRow
              id="setting-demo-mode"
              title="演示模式"
              description={
                deck.canToggleDemo
                  ? "用内置的示例数据预览界面，不读取也不影响本机的真实会话。"
                  : "浏览器预览固定使用演示数据；在桌面版里可以在这里切换回真实数据。"
              }
            >
              <Toggle
                checked={snapshot.demo}
                disabled={!deck.canToggleDemo || demoBusy}
                onChange={(checked) => void toggleDemo(checked)}
              />
            </SettingRow>
          </section>

          <section className="settings-card" id="settings-approval">
            <div className="settings-card-head">
              <span className="settings-card-icon">
                <ShieldCheck size={16} />
              </span>
              <div>
                <h2>监控与审批</h2>
                <p>控制 Agent 在敏感操作前是否需要人工确认</p>
              </div>
            </div>
            <div className="approval-mode-grid">
              {[
                {
                  id: "ask" as const,
                  title: "逐项审批",
                  description: "Claude hooks 安装后，敏感工具调用会暂停并等待你处理。",
                  badge: "推荐"
                },
                {
                  id: "auto" as const,
                  title: "自动批准",
                  description: "仅记录不拦截，适合低风险或受信任的项目。",
                  badge: ""
                },
                {
                  id: "off" as const,
                  title: "关闭审批",
                  description: "不安装审批钩子，只做状态与额度监控。",
                  badge: ""
                }
              ].map((mode) => (
                <button
                  key={mode.id}
                  type="button"
                  className={cn("approval-mode-card", form.approvalMode === mode.id && "is-active")}
                  onClick={() => patch("approvalMode", mode.id)}
                >
                  <span className="approval-mode-radio">
                    {form.approvalMode === mode.id && <span />}
                  </span>
                  <div>
                    <strong>
                      {mode.title}
                      {mode.badge && <em>{mode.badge}</em>}
                    </strong>
                    <p>{mode.description}</p>
                  </div>
                </button>
              ))}
            </div>
            <SettingRow
              title="本地网关端口"
              description="Hook 与通用 HTTP 上报使用该端口，修改后需要重启应用。"
            >
              <div className="port-input">
                <span>127.0.0.1:</span>
                <input
                  type="number"
                  aria-label="本地网关端口"
                  value={form.port}
                  min={1024}
                  max={65535}
                  onChange={(event) => patch("port", Number(event.target.value))}
                />
              </div>
            </SettingRow>
          </section>

          {/* Read-only mode disables every sync and account-pool control at once. */}
          <fieldset className="settings-lock-fieldset" id="settings-sync" disabled={readOnly}>
            <GithubSyncSettings sync={snapshot.sync} onToast={onToast} />
          </fieldset>

          <fieldset className="settings-lock-fieldset" id="settings-zcode" disabled={readOnly}>
            <ZcodePoolSettings
              pool={snapshot.zcodePool}
              onRefresh={onRefresh}
              onToast={onToast}
            />
          </fieldset>

          <fieldset className="settings-lock-fieldset" id="settings-deepseek" disabled={readOnly}>
            <DeepseekPoolSettings
              pool={snapshot.deepseekPool}
              onRefresh={onRefresh}
              onToast={onToast}
            />
          </fieldset>

          <fieldset className="settings-lock-fieldset" id="settings-provider-pools" disabled={readOnly}>
            <ProviderPoolsSettings
              pool={snapshot.providerPools}
              onRefresh={onRefresh}
              onToast={onToast}
            />
          </fieldset>

          <section className="settings-card" id="settings-notifications">
            <div className="settings-card-head">
              <span className="settings-card-icon">
                <Bell size={16} />
              </span>
              <div>
                <h2>通知</h2>
                <p>状态变化与审批请求提醒</p>
              </div>
            </div>
            <SettingRow
              icon={<Bell size={15} />}
              title="系统通知"
              description="审批请求与异常出现时发送原生通知；审批通知可直接批准或拒绝。"
            >
              <Toggle
                checked={form.notifications}
                onChange={(checked) => patch("notifications", checked)}
              />
            </SettingRow>
            <SettingRow
              icon={<Bell size={15} />}
              title="主 Agent 完成通知"
              description="主 Agent 从执行状态进入完成/空闲时发送通知，并显示仍有多少子 Agent 未完成。"
            >
              <Toggle
                checked={form.completionNotifications}
                disabled={!form.notifications}
                onChange={(checked) => patch("completionNotifications", checked)}
              />
            </SettingRow>
            <SettingRow
              icon={<Bell size={15} />}
              title="子 Agent 完成通知"
              description="子 Agent 完成时发送通知，并显示同一主 Agent 下还有多少个子 Agent 未完成。"
            >
              <Toggle
                checked={form.subagentCompletionNotifications}
                disabled={!form.notifications}
                onChange={(checked) => patch("subagentCompletionNotifications", checked)}
              />
            </SettingRow>
            <SettingRow
              icon={<Volume2 size={15} />}
              title="提示音"
              description="事件到达时的轻提示音，与系统通知一同规划。"
            >
              <span className="setting-soon">规划中</span>
              <Toggle aria-label="提示音" checked={false} onChange={() => undefined} disabled />
            </SettingRow>
          </section>

          <DisplaySettingsSection
            display={display}
            feed={displayFeed}
            readOnly={readOnly}
            onSave={saveDisplay}
            onToast={onToast}
            onRefresh={onRefresh}
          />

          <div id="settings-models">
            <ModelConfigEntry />
          </div>
        </div>

        <aside className="settings-side">
          <nav className="settings-jump" aria-label="设置分区">
            <span className="settings-jump-label">跳转到</span>
            {SECTIONS.map((section) => (
              <button
                key={section.id}
                type="button"
                className={cn("settings-jump-item", activeSection === section.id && "is-active")}
                aria-current={activeSection === section.id ? "true" : undefined}
                onClick={() => jumpTo(section.id)}
              >
                {section.label}
              </button>
            ))}
          </nav>
          <section className="settings-card compact">
            <div className="settings-card-head">
              <span className="settings-card-icon">
                <Database size={16} />
              </span>
              <div>
                <h2>数据与隐私</h2>
                <p>本地优先</p>
              </div>
            </div>
            <div className="settings-info-row">
              <span>应用版本</span>
              <code>v{snapshot.server.version}</code>
            </div>
            <div className="settings-info-row">
              <span>网关状态</span>
              <span className="inline-status">
                <span className={cn("status-dot", snapshot.server.running && "is-live")} />
                {snapshot.server.running ? "运行中" : "未启动"}
              </span>
            </div>
            <div className="settings-info-row">
              <span>数据目录</span>
              <button type="button" className="path-copy" onClick={copyDir}>
                ~/.agentdeck
              </button>
            </div>
            <div className="settings-info-row">
              <span>工作区</span>
              {workspaceAgent ? (
                <button
                  type="button"
                  className="path-copy"
                  title={workspaceAgent.projectPath}
                  onClick={() => onOpenPath(workspaceAgent.projectPath)}
                >
                  {compactPath(workspaceAgent.projectPath)}
                </button>
              ) : (
                <span className="path-copy">未检测到</span>
              )}
            </div>
            <div className="settings-side-actions">
              <button
                type="button"
                className="button button-ghost full"
                onClick={() => void openDesktopPanel(() => deck.openWidget())}
              >
                <PanelRight size={14} /> 打开悬浮小组件
              </button>
              <button
                type="button"
                className="button button-ghost full"
                onClick={() => void openDesktopPanel(() => deck.openQuotaWidget())}
              >
                <Timer size={14} /> 打开限额监控
              </button>
              <button type="button" className="button button-ghost full" onClick={() => onOpenPath("~/.agentdeck")}>
                <FolderOpen size={14} /> 打开数据目录
              </button>
              <button
                type="button"
                className="button button-ghost full danger-text"
                disabled={readOnly}
                title={readOnly ? "只读模式下不能清空记录" : undefined}
                onClick={() => void clearEvents()}
              >
                <RotateCcw size={14} /> 清空活动记录
              </button>
            </div>
          </section>

          <section className="settings-card compact">
            <div className="settings-card-head">
              <span className="settings-card-icon">
                <Keyboard size={16} />
              </span>
              <div>
                <h2>快捷键</h2>
                <p>全局操作</p>
              </div>
            </div>
            <div className="shortcut-list">
              <div>
                <span>全局搜索</span>
                <kbd>⌘ K</kbd>
              </div>
              <div>
                <span>关闭详情 / 搜索</span>
                <kbd>Esc</kbd>
              </div>
              <div>
                <span>批准选中的请求</span>
                <kbd>A</kbd>
              </div>
              <div>
                <span>拒绝选中的请求</span>
                <kbd>D</kbd>
              </div>
              <div>
                <span>切换审批请求</span>
                <span className="shortcut-keys">
                  <kbd>↑</kbd>
                  <kbd>↓</kbd>
                </span>
              </div>
            </div>
            <p className="shortcut-note">高风险请求要按两次 A 才会批准，和按钮的两次点击一致。</p>
          </section>

          <section className="settings-card compact about-card">
            <div className="settings-card-head">
              <span className="settings-card-icon">
                <Info size={16} />
              </span>
              <div>
                <h2>关于 AgentDeck</h2>
                <p>跨平台多 Agent 控制台</p>
              </div>
            </div>
            <p className="about-copy">
              用一块屏幕替代硬件状态灯：状态、额度、任务、审批与结果，一屏掌握。
            </p>
            <div className="about-badges">
              <span><Sparkles size={11} /> 本地优先</span>
              <span><ShieldCheck size={11} /> 无遥测</span>
              <span><Monitor size={11} /> Win / macOS / Linux</span>
            </div>
            <div className="update-card">
              <div className="update-copy">
                <span>版本</span>
                <strong>v{update?.currentVersion ?? snapshot.server.version}</strong>
                {update && (
                  <small>
                    {update.updateAvailable
                      ? `发现新版本 v${update.latestVersion}`
                      : "当前已是最新版本"}
                  </small>
                )}
              </div>
              <div className="update-actions">
                <button
                  type="button"
                  className="button button-quiet"
                  onClick={() => void checkForUpdate(true)}
                  disabled={checkingUpdate || downloadingUpdate}
                >
                  <RefreshCw size={13} className={checkingUpdate ? "spin" : undefined} />
                  {checkingUpdate ? "检查中" : "检查更新"}
                </button>
                {update?.updateAvailable && update.downloadUrl && (
                  <button
                    type="button"
                    className="button button-primary"
                    onClick={() => void downloadUpdate()}
                    disabled={downloadingUpdate}
                  >
                    <Download size={13} />
                    {downloadingUpdate ? "下载中" : "下载并打开"}
                  </button>
                )}
              </div>
              {downloadingUpdate && <UpdateProgressBar progress={updateProgress} />}
            </div>
          </section>
        </aside>
      </div>
    </div>
  );
}
