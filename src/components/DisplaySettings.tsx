import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  RefreshCw,
  Tablet,
  Unplug,
  Wifi,
  X
} from "lucide-react";
import { useEffect, useId, useState } from "react";
import { createPortal } from "react-dom";
import type { DisplayDevice, DisplaySettings, DisplayStatus } from "../types";
import { cn } from "../lib/format";
import { copyToClipboard, deck } from "../lib/deckClient";
import {
  DISPLAY_INTERVAL_OPTIONS,
  DISPLAY_PAGE_CATALOG,
  displayAddress,
  displayDeviceActivity,
  formatPollAge,
  moveDisplayPage,
  sortedDisplayDevices,
  toggleDisplayPage
} from "../lib/display";
import { confirm } from "./confirm";
import { useDialogFocus } from "./dialogFocus";
import { Toggle } from "./Toggle";

interface DisplayText {
  text: string;
  /** idle = nothing listening, live = feed up, error = endpoint failed. */
  tone: "idle" | "live" | "error";
}

/** One line describing the state of the feed, shared by the card and the dialog. */
function displayFeedText(display: DisplaySettings, feed?: DisplayStatus | null): DisplayText {
  if (!display.enabled) return { text: "状态推送未启用", tone: "idle" };
  if (feed?.error) return { text: feed.error, tone: "error" };
  if (!feed?.running) return { text: "状态端点启动中…", tone: "idle" };
  if (!feed.lanIp) {
    return {
      text: `运行中 · 未识别局域网地址，请在屏幕上使用本机 IP 与端口 ${feed.port}`,
      tone: "live"
    };
  }
  const pollAge = formatPollAge(feed.lastPollAt);
  if (!pollAge) return { text: "运行中 · 等待屏幕连接", tone: "live" };
  return {
    text: pollAge === "刚刚" ? "运行中 · 屏幕刚刚轮询" : `运行中 · 屏幕在 ${pollAge}轮询`,
    tone: "live"
  };
}

/** Card summary line: how many screens, which pages, and how the screen rotates them. */
function displayRotationSummary(display: DisplaySettings, pairedScreens: number): string {
  const pages = `${display.pages.length} 个页面`;
  const pinned = DISPLAY_PAGE_CATALOG.find((page) => page.id === display.pinned);
  if (display.pinned) {
    return `已配对 ${pairedScreens} 块屏幕 · ${pages} · 固定显示${pinned ? `：${pinned.label}` : ""}`;
  }
  return `已配对 ${pairedScreens} 块屏幕 · ${pages} · 每 ${display.intervalSecs} 秒翻一屏`;
}

interface DisplaySettingsSectionProps {
  /** Normalized display settings currently in the settings form. */
  display: DisplaySettings;
  /** Runtime state of the LAN feed, from the dashboard snapshot. */
  feed?: DisplayStatus | null;
  readOnly: boolean;
  /** Marks the dialog save as immediate (it writes without the page save button). */
  instant?: boolean;
  /** Persists the full settings with `display` merged in, like the page save button. */
  onSave: (display: DisplaySettings) => Promise<void>;
  onToast: (message: string) => void;
  onRefresh: () => Promise<void>;
}

/**
 * The hardware display settings: a compact card on the settings page and a
 * guided dialog holding the actual configuration.
 */
export function DisplaySettingsSection({
  display,
  feed,
  readOnly,
  instant = false,
  onSave,
  onToast,
  onRefresh
}: DisplaySettingsSectionProps) {
  const [open, setOpen] = useState(false);
  const status = displayFeedText(display, feed);
  const pairedScreens = (feed?.devices ?? display.devices).length;

  return (
    <>
      <section className="settings-card display-card" id="settings-display">
        <div className="display-card-main">
          <span className="settings-card-icon display-card-icon">
            <Tablet size={16} />
          </span>
          <div className="display-card-copy">
            <div className="display-card-head">
              <h2>外接监视屏</h2>
              <span
                className={cn(
                  "display-card-status",
                  status.tone === "live" && "is-live",
                  status.tone === "error" && "is-error"
                )}
              >
                <span className={cn("status-dot", status.tone === "live" && "is-live")} />
                {status.text}
              </span>
              {instant && (
                <span className="instant-badge" title="在对话框里保存后立即生效，不受页面「保存设置」控制">
                  即时生效
                </span>
              )}
            </div>
            <p className="display-card-description">
              把状态、进度与余额显示到桌面上的硬件屏幕。
            </p>
            <p className="display-card-summary">{displayRotationSummary(display, pairedScreens)}</p>
          </div>
          <div className="display-card-action">
            <button type="button" className="button button-primary" onClick={() => setOpen(true)}>
              配置监视屏
            </button>
          </div>
        </div>
      </section>
      {open && (
        <DisplayDialog
          initial={display}
          feed={feed}
          readOnly={readOnly}
          onSave={onSave}
          onClose={() => setOpen(false)}
          onToast={onToast}
          onRefresh={onRefresh}
        />
      )}
    </>
  );
}

interface DisplayDialogProps {
  initial: DisplaySettings;
  feed?: DisplayStatus | null;
  readOnly: boolean;
  onSave: (display: DisplaySettings) => Promise<void>;
  onClose: () => void;
  onToast: (message: string) => void;
  onRefresh: () => Promise<void>;
}

const READ_ONLY_TITLE = "只读模式下不能修改监视屏设置";

function DisplayDialog({
  initial,
  feed,
  readOnly,
  onSave,
  onClose,
  onToast,
  onRefresh
}: DisplayDialogProps) {
  // Pairing and revoking apply immediately on the server, so they are not part
  // of the draft: Cancel only ever discards the feed and page edits below.
  const [draft, setDraft] = useState<DisplaySettings>(() => ({
    ...initial,
    devices: [...initial.devices],
    pages: [...initial.pages]
  }));
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deviceBusy, setDeviceBusy] = useState<string | null>(null);
  const [pairingLeft, setPairingLeft] = useState(feed?.pairingOpensInSecs ?? 0);
  const titleId = useId();
  const introId = useId();
  const sectionOneId = useId();
  const sectionTwoId = useId();
  const sectionThreeId = useId();
  const advancedId = useId();
  const hintId = useId();
  const readOnlyTitle = readOnly ? READ_ONLY_TITLE : undefined;
  const readOnlyDescription = readOnly ? hintId : undefined;

  // Closing always means "discard the draft", so Cancel, X, Escape and the
  // backdrop share one path that is inert while a save is in flight.
  const requestClose = () => {
    if (!saving) onClose();
  };
  const dialogRef = useDialogFocus<HTMLDivElement>(requestClose, { focusContainer: true });

  useEffect(() => {
    setPairingLeft(feed?.pairingOpensInSecs ?? 0);
  }, [feed?.pairingOpensInSecs]);

  useEffect(() => {
    if (pairingLeft <= 0) return;
    const timer = window.setInterval(() => {
      setPairingLeft((left) => Math.max(0, left - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [pairingLeft > 0]);

  // The feed reports what is saved, not what the draft currently has.
  const savedEnabled = feed?.enabled ?? initial.enabled;
  const savedDisplay: DisplaySettings = { ...initial, enabled: savedEnabled };
  const enabledPending = draft.enabled !== savedEnabled;
  const feedLine: DisplayText & { pending?: boolean } = enabledPending
    ? { text: "保存设置后生效", tone: "idle", pending: true }
    : displayFeedText(savedDisplay, feed);
  const address = displayAddress(feed);
  const addressText = address ? `http://${address}` : "";
  const endpointText = address ? `http://${address}/device/state` : "";
  const devices = sortedDisplayDevices(feed?.devices ?? initial.devices);
  const intervalOptions = Array.from(
    new Set([draft.intervalSecs, ...DISPLAY_INTERVAL_OPTIONS])
  ).sort((left, right) => left - right);

  // The same three steps teach the flow whether the feed is already on or not.
  const setupSteps = (
    <ol className="display-steps">
      <li>
        <span className="display-step-index">1</span>
        <div className="display-step-copy">
          <strong>给屏幕上电</strong>
          <p>
            第一次开机会出现一个名为 <code>AgentDeck-XXXX</code> 的热点。
          </p>
        </div>
      </li>
      <li>
        <span className="display-step-index">2</span>
        <div className="display-step-copy">
          <strong>手机连上这个热点</strong>
          <p>
            用浏览器打开 <code>192.168.4.1</code>，进入屏幕自己的配网页。
          </p>
        </div>
      </li>
      <li>
        <span className="display-step-index">3</span>
        <div className="display-step-copy">
          <strong>选择 WiFi、输入密码并保存</strong>
          <p>屏幕重启后会自动找到这台电脑，不需要再填地址或令牌。</p>
        </div>
      </li>
    </ol>
  );

  const openPairing = async () => {
    setDeviceBusy("pairing");
    try {
      const result = await deck.openDisplayPairing(120);
      onToast(result.message);
      await onRefresh();
    } catch (cause) {
      onToast(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setDeviceBusy(null);
    }
  };

  const forgetDevice = async (device: DisplayDevice) => {
    const name = device.name || "这块屏幕";
    const confirmed = await confirm({
      title: `解除与「${name}」的配对？`,
      message: "它的配对令牌会立即失效，屏幕下次轮询会被拒绝，需要重新配对。",
      confirmLabel: "解除配对"
    });
    if (!confirmed) return;
    setDeviceBusy(device.id);
    try {
      const result = await deck.forgetDisplayDevice(device.id);
      onToast(result.message);
      await onRefresh();
    } catch (cause) {
      onToast(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setDeviceBusy(null);
    }
  };

  const forgetAllDevices = async () => {
    const confirmed = await confirm({
      title: "解除全部屏幕配对？",
      message: "所有屏幕的令牌都会失效，它们会回到「正在查找 AgentDeck」，需要重新配对。",
      confirmLabel: "全部解除"
    });
    if (!confirmed) return;
    setDeviceBusy("all");
    try {
      const result = await deck.forgetAllDisplayDevices();
      onToast(result.message);
      await onRefresh();
    } catch (cause) {
      onToast(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setDeviceBusy(null);
    }
  };

  const copyValue = async (value: string, message: string) => {
    try {
      await copyToClipboard(value);
      onToast(message);
    } catch (cause) {
      onToast(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const saveDraft = async () => {
    if (readOnly || saving) return;
    setSaving(true);
    try {
      await onSave(draft);
      onClose();
    } catch (cause) {
      onToast(cause instanceof Error ? cause.message : String(cause));
      setSaving(false);
    }
  };

  const toggleAdvanced = () => setAdvancedOpen((open) => !open);

  return createPortal(
    <div
      className="dialog-backdrop display-dialog-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) requestClose();
      }}
    >
      <div
        ref={dialogRef}
        className="dialog-card display-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={introId}
        tabIndex={-1}
      >
        <header className="display-dialog-head">
          <span className="settings-card-icon display-dialog-icon">
            <Tablet size={16} />
          </span>
          <div className="display-dialog-heading">
            <h2 id={titleId}>外接监视屏</h2>
            <p id={introId}>
              在小屏幕上显示状态、进度与余额。屏幕和电脑连在同一个 WiFi 时会自动配对，数据只在局域网内传输。
            </p>
          </div>
          <button type="button" className="display-dialog-close" aria-label="关闭" onClick={requestClose}>
            <X size={16} />
          </button>
        </header>

        <div className="display-dialog-body">
          <section className="display-dialog-section" aria-labelledby={sectionOneId}>
            <div className="display-section-head">
              <span className="display-section-number">1</span>
              <div>
                <h3 id={sectionOneId}>连接屏幕</h3>
                <p>屏幕和电脑连在同一个 WiFi，屏幕会自动找到这台电脑，不需要填地址。</p>
              </div>
            </div>

            <div className={cn("display-enable-row", !draft.enabled && "is-off")}>
              <span className="display-enable-icon">
                {draft.enabled ? <Wifi size={15} /> : <AlertTriangle size={15} />}
              </span>
              <div className="display-enable-copy">
                <strong>{draft.enabled ? "状态推送已启用" : "状态推送未启用"}</strong>
                <p>
                  {draft.enabled
                    ? "这台电脑会在局域网里开放一个只读状态端点，供已配对的屏幕轮询。"
                    : "打开开关并保存后，这台电脑才会开放状态端点，屏幕才能找到它。"}
                </p>
              </div>
              <Toggle
                checked={draft.enabled}
                aria-label="启用状态推送"
                disabled={readOnly || saving}
                aria-disabled={readOnly || undefined}
                aria-describedby={readOnlyDescription}
                title={readOnlyTitle}
                onChange={(checked) => setDraft({ ...draft, enabled: checked })}
              />
            </div>

            {draft.enabled ? (
              <>
                <p
                  className={cn(
                    "display-feed-status",
                    feedLine.tone === "live" && "is-live",
                    feedLine.tone === "error" && "is-error",
                    feedLine.pending && "is-pending"
                  )}
                  role="status"
                >
                  <span className={cn("status-dot", feedLine.tone === "live" && "is-live")} />
                  {feedLine.text}
                </p>

                <div className="display-address-row">
                  <span className="display-row-label">本机地址</span>
                  {addressText ? (
                    <>
                      <code>{addressText}</code>
                      <button
                        type="button"
                        className="button button-quiet display-copy-button"
                        aria-label="复制本机地址"
                        onClick={() => void copyValue(addressText, "已复制本机地址")}
                      >
                        <Copy size={12} /> 复制
                      </button>
                    </>
                  ) : (
                    <span className="display-address-empty">
                      {enabledPending ? "保存后识别" : "端点启动后识别"}
                    </span>
                  )}
                </div>

                <div className="display-onboarding">
                  <div className="display-block-head">
                    <span className="setting-title">屏幕第一次连接</span>
                    <p className="setting-description">
                      一块屏幕配对一次，之后会自动重连；每块屏幕一个配对令牌。
                    </p>
                  </div>
                  {setupSteps}
                  <p className="display-success">
                    <Check size={12} />
                    <span>
                      下方出现这块屏幕，并且状态变为「运行中 · 屏幕在几秒前轮询」，就配置完成了。
                    </span>
                  </p>
                </div>

                <div className="display-devices">
                  <div className="display-block-head">
                    <span className="setting-title">已配对的屏幕 · {devices.length}</span>
                    <p className="setting-description">
                      每块屏幕一个配对令牌。局域网里有多台电脑时，只有点开配对窗口的那台会接收新屏幕。
                    </p>
                  </div>
                  <ul className="display-device-list">
                    {devices.map((device) => (
                      <li key={device.id} className="display-device">
                        <span className="display-device-mark">
                          <Tablet size={13} />
                        </span>
                        <span className="display-device-main">
                          <span className="display-device-name">{device.name || "未命名屏幕"}</span>
                          <span className="display-device-meta">
                            {device.ip || "地址未知"} · {displayDeviceActivity(device)}
                          </span>
                        </span>
                        <button
                          type="button"
                          className="button button-quiet"
                          disabled={readOnly || saving || deviceBusy !== null}
                          aria-disabled={readOnly || undefined}
                          aria-describedby={readOnlyDescription}
                          title={readOnlyTitle}
                          onClick={() => void forgetDevice(device)}
                        >
                          <Unplug size={13} /> 解除配对
                        </button>
                      </li>
                    ))}
                    {devices.length === 0 && (
                      <li className="display-device is-empty">
                        还没有屏幕配对，按上面三步连上后会出现在这里
                      </li>
                    )}
                  </ul>
                  <div className="display-pairing-actions">
                    <button
                      type="button"
                      className="button button-quiet"
                      disabled={
                        readOnly ||
                        saving ||
                        deviceBusy !== null ||
                        pairingLeft > 0 ||
                        enabledPending
                      }
                      aria-disabled={readOnly || undefined}
                      aria-describedby={readOnlyDescription}
                      title={
                        enabledPending
                          ? "保存设置后才能开放配对"
                          : readOnlyTitle ??
                            "只有点开配对窗口，没配对过的屏幕才会连上来"
                      }
                      onClick={() => void openPairing()}
                    >
                      <RefreshCw size={13} />{" "}
                      {pairingLeft > 0 ? `配对窗口 ${pairingLeft}s` : "开放配对 2 分钟"}
                    </button>
                    {devices.length > 0 && (
                      <button
                        type="button"
                        className="button button-quiet"
                          disabled={readOnly || saving || deviceBusy !== null}
                          aria-disabled={readOnly || undefined}
                          aria-describedby={readOnlyDescription}
                          title={readOnlyTitle}
                        onClick={() => void forgetAllDevices()}
                      >
                        <Unplug size={13} /> 全部解除
                      </button>
                    )}
                    {enabledPending && (
                      <span className="display-pairing-note">保存设置后才能配对新屏幕</span>
                    )}
                  </div>
                </div>

                <p className="display-troubleshoot">
                  如果屏幕一直停在「正在查找 AgentDeck」：确认它和电脑在同一个 WiFi，并在系统防火墙里允许
                  AgentDeck 的专用网络访问（UDP 47824）。
                </p>
              </>
            ) : (
              <div className="display-onboarding is-off">
                <p className="display-off-note">
                  先打开上面的开关并保存，再按下面三步连接屏幕。
                  {savedEnabled &&
                    " 保存后状态推送会停止，屏幕会回到「正在查找 AgentDeck」。"}
                </p>
                {setupSteps}
              </div>
            )}
          </section>

          <section className="display-dialog-section" aria-labelledby={sectionTwoId}>
            <div className="display-section-head">
              <span className="display-section-number">2</span>
              <div>
                <h3 id={sectionTwoId}>显示内容</h3>
                <p>
                  勾选要显示的页面并调整顺序；关闭的页面不会出现在屏幕上，也不参与轮播。保存后，屏幕会在下一次轮询时切换。
                </p>
              </div>
            </div>
            <div className="display-skip-empty">
              <div className="display-skip-empty-copy">
                <strong>隐藏空数据页面</strong>
                <p>
                  打开后，没有数据的页面不会出现在轮播里：没有待审批就不显示审批页，没有进行中的会话就不显示进度和任务页，没有余额就不显示余额页；总览和时钟始终显示。
                </p>
              </div>
              <Toggle
                aria-label="隐藏空数据页面"
                checked={draft.skipEmptyPages}
                disabled={readOnly || saving}
                aria-disabled={readOnly || undefined}
                aria-describedby={readOnlyDescription}
                title={readOnlyTitle}
                onChange={(checked) => setDraft({ ...draft, skipEmptyPages: checked })}
              />
            </div>
            <ul className="display-page-list">
              {DISPLAY_PAGE_CATALOG.map((page) => {
                const position = draft.pages.indexOf(page.id);
                const on = position >= 0;
                return (
                  <li key={page.id} className={cn("display-page", on && "is-on")}>
                    <Toggle
                      checked={on}
                      aria-label={`显示${page.label}页面`}
                      disabled={readOnly || saving}
                      aria-disabled={readOnly || undefined}
                      aria-describedby={readOnlyDescription}
                      title={readOnlyTitle}
                      onChange={(checked) => setDraft(toggleDisplayPage(draft, page.id, checked))}
                    />
                    <div className="display-page-copy">
                      <span>{page.label}</span>
                      <small>{page.description}</small>
                    </div>
                    {on && <span className="display-page-order">{position + 1}</span>}
                    <span className="display-page-move">
                      <button
                        type="button"
                        aria-label={`上移${page.label}页面`}
                        disabled={readOnly || saving || !on || position <= 0}
                        aria-disabled={readOnly || undefined}
                        aria-describedby={readOnlyDescription}
                        title={readOnlyTitle}
                        onClick={() => setDraft(moveDisplayPage(draft, page.id, -1))}
                      >
                        <ChevronUp size={14} />
                      </button>
                      <button
                        type="button"
                        aria-label={`下移${page.label}页面`}
                        disabled={readOnly || saving || !on || position === draft.pages.length - 1}
                        aria-disabled={readOnly || undefined}
                        aria-describedby={readOnlyDescription}
                        title={readOnlyTitle}
                        onClick={() => setDraft(moveDisplayPage(draft, page.id, 1))}
                      >
                        <ChevronDown size={14} />
                      </button>
                    </span>
                  </li>
                );
              })}
            </ul>
            <div className="display-mode">
              <label>
                <span>显示方式</span>
                <span className="select-wrap">
                  <select
                    aria-label="显示方式"
                    value={draft.pinned ?? ""}
                    disabled={readOnly || saving}
                    aria-disabled={readOnly || undefined}
                    aria-describedby={readOnlyDescription}
                    title={readOnlyTitle}
                    onChange={(event) =>
                      setDraft({
                        ...draft,
                        pinned: (event.target.value || null) as DisplaySettings["pinned"]
                      })
                    }
                  >
                    <option value="">自动轮播（已选 {draft.pages.length} 页）</option>
                    {DISPLAY_PAGE_CATALOG.filter((page) => draft.pages.includes(page.id)).map(
                      (page) => (
                        <option key={page.id} value={page.id}>
                          固定显示：{page.label}
                        </option>
                      )
                    )}
                  </select>
                  <ChevronDown size={13} />
                </span>
              </label>
              {draft.pinned === null && (
                <label>
                  <span>每屏停留</span>
                  <span className="select-wrap">
                    <select
                      aria-label="每屏停留时间"
                      value={draft.intervalSecs}
                      disabled={readOnly || saving}
                      aria-disabled={readOnly || undefined}
                      aria-describedby={readOnlyDescription}
                      title={readOnlyTitle}
                      onChange={(event) =>
                        setDraft({ ...draft, intervalSecs: Number(event.target.value) })
                      }
                    >
                      {intervalOptions.map((seconds) => (
                        <option key={seconds} value={seconds}>
                          {seconds} 秒
                        </option>
                      ))}
                    </select>
                    <ChevronDown size={13} />
                  </span>
                </label>
              )}
            </div>
            {draft.pages.length === 0 && (
              <p className="display-pages-empty">还没有勾选任何页面，屏幕会提示回到这里选择。</p>
            )}
          </section>

          {draft.enabled && (
            <section className="display-dialog-section display-advanced" aria-labelledby={sectionThreeId}>
              <div className="display-section-head">
                <span className="display-section-number">3</span>
                <div>
                  <h3 id={sectionThreeId}>高级</h3>
                  <p>端口、配对策略与状态端点。日常使用不需要改。</p>
                </div>
                <button
                  type="button"
                  className="display-advanced-toggle"
                  aria-expanded={advancedOpen}
                  aria-controls={advancedId}
                  onClick={toggleAdvanced}
                >
                  {advancedOpen ? "收起" : "展开"}
                  <ChevronDown size={13} />
                </button>
              </div>

              {advancedOpen && (
                <div className="display-advanced-body" id={advancedId}>
                  <div className="display-advanced-row">
                    <div className="display-advanced-copy">
                      <strong>监视屏端口</strong>
                      <p>硬件屏幕通过这个端口读取状态，和本地网关端口相互独立。</p>
                    </div>
                    <div className="port-input">
                      <span>0.0.0.0:</span>
                      <input
                        type="number"
                        aria-label="监视屏端口"
                        value={draft.port}
                        min={1024}
                        max={65535}
                        disabled={readOnly || saving}
                        aria-disabled={readOnly || undefined}
                        aria-describedby={readOnlyDescription}
                        title={readOnlyTitle}
                        onChange={(event) =>
                          setDraft({ ...draft, port: Number(event.target.value) })
                        }
                      />
                    </div>
                  </div>
                  <div className="display-advanced-row">
                    <div className="display-advanced-copy">
                      <strong>允许新屏幕自动配对</strong>
                      <p>开启后，没配对过的屏幕不用点「开放配对」也能连上。</p>
                      <p>局域网里有多台 AgentDeck 时建议关闭，屏幕就不会连错电脑。</p>
                    </div>
                    <Toggle
                      aria-label="允许新屏幕自动配对"
                      checked={draft.autoPair}
                      disabled={readOnly || saving}
                      aria-disabled={readOnly || undefined}
                      aria-describedby={readOnlyDescription}
                      title={readOnlyTitle}
                      onChange={(checked) => setDraft({ ...draft, autoPair: checked })}
                    />
                  </div>
                  <div className="display-advanced-row">
                    <div className="display-advanced-copy">
                      <strong>天气城市</strong>
                      <p>
                        屏幕的时钟页会显示城市、天气和气温；天气来自 open-meteo.com，只发送城市名，大约每
                        10 分钟更新一次。
                      </p>
                    </div>
                    <div className="display-city-input">
                      <input
                        type="text"
                        aria-label="天气城市"
                        placeholder="例如：上海，留空不显示"
                        value={draft.weatherCity}
                        disabled={readOnly || saving}
                        aria-disabled={readOnly || undefined}
                        aria-describedby={readOnlyDescription}
                        title={readOnlyTitle}
                        onChange={(event) =>
                          setDraft({ ...draft, weatherCity: event.target.value })
                        }
                        onBlur={() =>
                          setDraft((current) =>
                            current.weatherCity === current.weatherCity.trim()
                              ? current
                              : { ...current, weatherCity: current.weatherCity.trim() }
                          )
                        }
                      />
                    </div>
                  </div>
                  <div className="display-advanced-row">
                    <div className="display-advanced-copy">
                      <strong>状态端点</strong>
                      <p>调试用，请求需要配对令牌；屏幕自己会带上。</p>
                    </div>
                    {endpointText ? (
                      <span className="display-endpoint">
                        <code>{endpointText}</code>
                        <button
                          type="button"
                          className="button button-quiet display-copy-button"
                          aria-label="复制状态端点"
                          onClick={() => void copyValue(endpointText, "已复制状态端点")}
                        >
                          <Copy size={12} />
                        </button>
                      </span>
                    ) : (
                      <span className="display-address-empty">端点启动后识别</span>
                    )}
                  </div>
                </div>
              )}
            </section>
          )}
        </div>

        <footer className="display-dialog-foot">
          <p className="display-dialog-hint" id={hintId}>
            修改只在保存后生效，屏幕下一次轮询就会切换。
            {readOnly && " 只读模式下不能修改监视屏设置。"}
          </p>
          <div className="display-dialog-actions">
            <button
              type="button"
              className="button button-ghost"
              disabled={saving}
              onClick={requestClose}
            >
              取消
            </button>
            <button
              type="button"
              className="button button-primary"
              disabled={readOnly || saving}
              aria-disabled={readOnly || undefined}
              aria-describedby={readOnlyDescription}
              title={readOnlyTitle}
              onClick={() => void saveDraft()}
            >
              {saving ? "保存中…" : "保存并关闭"}
            </button>
          </div>
        </footer>
      </div>
    </div>,
    document.body
  );
}
