import {
  Bell,
  Check,
  ChevronDown,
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
import { useEffect, useState } from "react";
import type { DashboardSnapshot, DeckSettings, UpdateInfo } from "../types";
import { cn } from "../lib/format";
import { copyToClipboard, deck } from "../lib/deckClient";
import { compactPath, primaryWorkspaceAgent } from "../lib/agents";
import { ZcodePoolSettings } from "../components/ZcodePoolSettings";
import { DeepseekPoolSettings } from "../components/DeepseekPoolSettings";
import { ProviderPoolsSettings } from "../components/ProviderPoolsSettings";
import { GithubSyncSettings } from "../components/GithubSyncSettings";
import { ModelConfigEntry } from "../components/ModelConfigEntry";

function Toggle({
  checked,
  onChange,
  disabled = false
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      className={cn("toggle", checked && "is-on")}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    >
      <span className="toggle-thumb" />
    </button>
  );
}

function SettingRow({
  icon,
  title,
  description,
  children
}: {
  icon?: React.ReactNode;
  title: string;
  description: string;
  children: React.ReactNode;
}) {
  return (
    <div className="setting-row">
      <div className="setting-copy">
        {icon && <span className="setting-icon">{icon}</span>}
        <div>
          <span className="setting-title">{title}</span>
          <p className="setting-description">{description}</p>
        </div>
      </div>
      <div className="setting-control">{children}</div>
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
}

export function Settings({
  snapshot,
  onSave,
  onOpenPath,
  onClearEvents,
  onToast,
  onRefresh
}: SettingsProps) {
  const workspaceAgent = primaryWorkspaceAgent(snapshot.agents);
  const [form, setForm] = useState<DeckSettings>({ ...snapshot.settings, demoMode: snapshot.demo });
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [update, setUpdate] = useState<UpdateInfo | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [downloadingUpdate, setDownloadingUpdate] = useState(false);
  const [widgetBusy, setWidgetBusy] = useState(false);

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
    try {
      const result = await deck.downloadUpdate(update.downloadUrl, update.latestVersion);
      onToast(result.message);
    } catch (cause) {
      onToast(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setDownloadingUpdate(false);
    }
  };

  useEffect(() => {
    if (snapshot.demo) return;
    void checkForUpdate(false);
    // Settings checks once per open; the console also does a startup/scheduled check.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snapshot.demo]);

  const dirty = JSON.stringify(form) !== JSON.stringify({ ...snapshot.settings, demoMode: snapshot.demo });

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

  const save = async () => {
    setSaving(true);
    try {
      await onSave(form);
      setSaved(true);
      window.setTimeout(() => setSaved(false), 2_500);
    } finally {
      setSaving(false);
    }
  };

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

  return (
    <div className="page settings-page">
      <div className="page-heading">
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
          <section className="settings-card">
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
              description="只查看本机 Agent 数据；禁止停止/恢复、审批、修改账号池、安装接入与清空记录。"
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
          </section>

          <section className="settings-card">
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
                  title: "自动放行",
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
                  value={form.port}
                  min={1024}
                  max={65535}
                  onChange={(event) => patch("port", Number(event.target.value))}
                />
              </div>
            </SettingRow>
          </section>

          <GithubSyncSettings
            sync={snapshot.sync}
            onToast={onToast}
          />

          <ZcodePoolSettings
            pool={snapshot.zcodePool}
            onRefresh={onRefresh}
            onToast={onToast}
          />

          <DeepseekPoolSettings
            pool={snapshot.deepseekPool}
            onRefresh={onRefresh}
            onToast={onToast}
          />

          <ProviderPoolsSettings
            pool={snapshot.providerPools}
            onRefresh={onRefresh}
            onToast={onToast}
          />

          <section className="settings-card">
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
              <Toggle checked={false} onChange={() => undefined} disabled />
            </SettingRow>
          </section>

          <ModelConfigEntry />
        </div>

        <aside className="settings-side">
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
              <button type="button" className="button button-ghost full" onClick={() => void deck.openWidget()}>
                <PanelRight size={14} /> 打开悬浮小组件
              </button>
              <button type="button" className="button button-ghost full" onClick={() => void deck.openQuotaWidget()}>
                <Timer size={14} /> 打开限额监控
              </button>
              <button type="button" className="button button-ghost full" onClick={() => onOpenPath("~/.agentdeck")}>
                <FolderOpen size={14} /> 打开数据目录
              </button>
              <button type="button" className="button button-ghost full danger-text" onClick={onClearEvents}>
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
                <span>批准选中请求</span>
                <kbd>A</kbd>
              </div>
              <div>
                <span>拒绝选中请求</span>
                <kbd>D</kbd>
              </div>
            </div>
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
            </div>
          </section>
        </aside>
      </div>
    </div>
  );
}
