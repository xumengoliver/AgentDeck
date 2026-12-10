import { useEffect, useState } from "react";
import {
  Copy,
  ExternalLink,
  GitBranch,
  LockKeyhole,
  LogOut,
  RefreshCw,
  ShieldAlert
} from "lucide-react";
import type { SyncSnapshot } from "../types";
import { copyToClipboard, deck } from "../lib/deckClient";
import { cn } from "../lib/format";
import { confirm } from "./confirm";
import "./GithubSyncSettings.css";

interface Props {
  sync: SyncSnapshot;
  onToast: (message: string) => void;
}

const STATUS_LABEL: Record<string, string> = {
  signed_out: "未登录",
  awaiting_authorization: "等待授权",
  needs_pin: "等待设置 PIN",
  syncing: "同步中",
  synced: "已同步",
  error: "同步异常"
};

export function GithubSyncSettings({ sync, onToast }: Props) {
  const [busy, setBusy] = useState(false);
  const [pin, setPin] = useState("");
  const [showPin, setShowPin] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (sync.status !== "awaiting_authorization" || !sync.device) return;
    const timer = window.setInterval(() => {
      void deck.githubLoginPoll().catch(() => undefined);
    }, 3500);
    return () => window.clearInterval(timer);
  }, [sync.status, sync.device?.userCode]);

  const startLogin = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      // Open the page first; this must not depend on the device-code request.
      await deck.openGitHubLogin("https://github.com/login/device");
      const snapshot = await deck.githubLoginStart();
      if (snapshot.device) {
        await deck.openExternal(snapshot.device.verificationUri);
      }
      onToast("请按提示完成 GitHub 授权");
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(message);
      onToast(message);
    } finally {
      setBusy(false);
    }
  };

  const act = async (task: () => Promise<SyncSnapshot>, message: string) => {
    if (busy) return;
    setBusy(true);
    try {
      await task();
      setError(null);
      onToast(message);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(message);
      onToast(message);
    } finally {
      setBusy(false);
    }
  };

  const copyCode = async (code: string) => {
    await copyToClipboard(code);
    onToast("GitHub 授权码已复制");
  };

  const setupPin = async () => {
    if (!/^\d{6}$/.test(pin)) {
      onToast("请输入 6 位数字 PIN");
      return;
    }
    await act(() => deck.githubSetupPin(pin), "加密同步已启用");
    setPin("");
  };

  const logout = async () => {
    const ok = await confirm({
      title: "退出 GitHub 同步？",
      message: "本机同步密钥会被删除，远端加密配置保留。",
      confirmLabel: "退出同步"
    });
    if (ok) await act(() => deck.githubLogout(), "已退出 GitHub 同步");
  };

  return (
    <section className="settings-card sync-card">
      <div className="settings-card-head">
        <span className="settings-card-icon"><GitBranch size={16} /></span>
        <div>
          <h2>GitHub 同步</h2>
          <p>配置和账号池端到端加密后同步到 secret Gist</p>
        </div>
        <span className="instant-badge" title="同步操作会立即生效，不需要页面「保存设置」">即时生效</span>
        <span className={cn("sync-status", `is-${sync.status}`)}>
          {STATUS_LABEL[sync.status] ?? sync.status}
        </span>
      </div>

      {(error || sync.error) && (
        <div className="sync-error"><ShieldAlert size={13} /><span>{error ?? sync.error}</span></div>
      )}

      {sync.status === "signed_out" && (
        <div className="sync-body">
          <p className="sync-copy">
            使用 GitHub Device Flow 登录，不需要客户端密钥。配置、ZCode / DeepSeek 账号池和 API Key
            都会加密后上传；GitHub 只能看到密文。
          </p>
          <button
            type="button"
            className="button button-primary sync-main-button"
            disabled={busy}
            onClick={() => void startLogin()}
          >
            <GitBranch size={14} /> 使用 GitHub 登录
          </button>
        </div>
      )}

      {sync.status === "awaiting_authorization" && sync.device && (
        <div className="sync-body sync-device">
          <p className="sync-copy">在 GitHub 打开下面的地址，输入授权码：</p>
          <button
            type="button"
            className="button button-primary sync-main-button"
            onClick={() =>
              void deck
                .openExternal(sync.device!.verificationUri)
                .catch(() => window.open(sync.device!.verificationUri, "_blank", "noopener,noreferrer"))
            }
          >
            <ExternalLink size={13} /> 打开 GitHub 授权页
          </button>
          <code className="sync-verification">{sync.device.verificationUri}</code>
          <div className="sync-code-row">
            <strong className="sync-user-code">{sync.device.userCode}</strong>
            <button type="button" className="sync-icon-button" onClick={() => void copyCode(sync.device!.userCode)} title="复制授权码">
              <Copy size={14} />
            </button>
          </div>
          <span className="sync-waiting"><RefreshCw size={12} className="spin" /> 等待 GitHub 授权…</span>
        </div>
      )}

      {sync.status === "needs_pin" && (
        <div className="sync-body">
          <div className="sync-account-line">
            <GitBranch size={13} /><strong>{sync.login ?? "GitHub 已登录"}</strong>
            <span>已连接</span>
          </div>
          <p className="sync-copy">
            设置 6 位 PIN。它用于加密同步内容；退出登录后会从 Keychain 删除派生密钥。
          </p>
          <div className="sync-pin-row">
            <input
              type={showPin ? "text" : "password"}
              inputMode="numeric"
              maxLength={6}
              value={pin}
              onChange={(event) => setPin(event.target.value.replace(/\D/g, "").slice(0, 6))}
              placeholder="6 位数字 PIN"
              aria-label="6 位同步 PIN"
            />
            <button type="button" className="button button-quiet" onClick={() => setShowPin((value) => !value)}>
              {showPin ? "隐藏" : "显示"}
            </button>
            <button type="button" className="button button-primary" disabled={busy || pin.length !== 6} onClick={() => void setupPin()}>
              <LockKeyhole size={13} /> 启用加密同步
            </button>
          </div>
          <p className="sync-warning">
            <ShieldAlert size={12} />
            6 位 PIN 只有 100 万种组合，无法抵御离线暴力破解。请勿把高价值账号的 Key 放进同步池。
          </p>
        </div>
      )}

      {sync.authenticated && sync.hasKey && sync.status !== "needs_pin" && (
        <div className="sync-body">
          <div className="sync-account-line">
            <GitBranch size={13} /><strong>{sync.login ?? "GitHub"}</strong>
            {sync.gistId && (
              <a href={`https://gist.github.com/${sync.login ?? ""}/${sync.gistId}`} target="_blank" rel="noreferrer">
                secret gist <ExternalLink size={10} />
              </a>
            )}
            <span className={cn("sync-auto", sync.autoSync && "is-on")}>
              {sync.autoSync ? "自动同步" : "手动同步"}
            </span>
          </div>
          <p className="sync-copy">
            配置修改后会自动加密上传；后台每 90 秒检查一次远端更新。PIN 派生密钥保存在 macOS Keychain。
          </p>
          <div className="sync-actions">
            <span className="sync-last">
              上次同步：{sync.lastSync ? new Date(sync.lastSync).toLocaleString("zh-CN") : "尚未同步"}
            </span>
            <button type="button" className="button button-quiet" disabled={busy} onClick={() => void act(() => deck.githubSyncNow(), "同步完成")}>
              <RefreshCw size={13} /> 立即同步
            </button>
            <button type="button" className="button button-quiet sync-logout" disabled={busy} onClick={() => void logout()}>
              <LogOut size={13} /> 退出
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
