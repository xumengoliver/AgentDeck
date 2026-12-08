import type { DisplayPage, DisplaySettings, DisplayStatus } from "../types";

export interface DisplayPageInfo {
  id: DisplayPage;
  label: string;
  description: string;
}

/** Every page a hardware screen can show, in the order the settings list them. */
export const DISPLAY_PAGE_CATALOG: readonly DisplayPageInfo[] = [
  {
    id: "overview",
    label: "总览",
    description: "执行中、待审批、待输入与异常的数量，加上任务进度"
  },
  { id: "progress", label: "进度", description: "每个进行中会话的进度条" },
  { id: "balance", label: "余额", description: "账号余额与 5 小时 / 本周额度，告警项排在最前" },
  { id: "tasks", label: "任务", description: "进行中的会话与当前正在做的任务" },
  { id: "approvals", label: "审批", description: "等待处理的审批请求，高风险优先" },
  { id: "clock", label: "时钟", description: "时间与日期" }
];

/** Seconds a page stays on screen before the screen moves to the next one. */
export const DISPLAY_INTERVAL_OPTIONS = [3, 5, 10, 15, 30] as const;

export const DISPLAY_DEFAULT_PORT = 47824;
export const DISPLAY_DEFAULT_INTERVAL = 5;

export function defaultDisplaySettings(): DisplaySettings {
  return {
    enabled: false,
    port: DISPLAY_DEFAULT_PORT,
    token: "",
    pages: DISPLAY_PAGE_CATALOG.map((page) => page.id),
    intervalSecs: DISPLAY_DEFAULT_INTERVAL,
    pinned: null
  };
}

/**
 * Fill in whatever a settings object leaves out and drop pages that no longer
 * exist, keeping the saved rotation order.
 */
export function normalizeDisplaySettings(
  value?: Partial<DisplaySettings> | null
): DisplaySettings {
  const merged: DisplaySettings = { ...defaultDisplaySettings(), ...(value ?? {}) };
  const known = new Set<string>(DISPLAY_PAGE_CATALOG.map((page) => page.id));
  const pages = merged.pages.filter(
    (id, index) => known.has(id) && merged.pages.indexOf(id) === index
  );
  return { ...merged, pages };
}

/** Add a page to the end of the rotation, or drop it. Dropping the pinned page returns to rotation. */
export function toggleDisplayPage(
  settings: DisplaySettings,
  page: DisplayPage,
  on: boolean
): DisplaySettings {
  const has = settings.pages.includes(page);
  if (on === has) return settings;
  const pages = on ? [...settings.pages, page] : settings.pages.filter((id) => id !== page);
  return { ...settings, pages, pinned: !on && settings.pinned === page ? null : settings.pinned };
}

/** Move a page one slot up (-1) or down (1) in the rotation. */
export function moveDisplayPage(
  settings: DisplaySettings,
  page: DisplayPage,
  offset: -1 | 1
): DisplaySettings {
  const from = settings.pages.indexOf(page);
  const to = from + offset;
  if (from < 0 || to < 0 || to >= settings.pages.length) return settings;
  const pages = [...settings.pages];
  [pages[from], pages[to]] = [pages[to], pages[from]];
  return { ...settings, pages };
}

/** 16-character URL-safe token carrying 96 random bits, in the backend's format. */
export function generateDisplayToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  let binary = "";
  bytes.forEach((byte) => {
    binary += String.fromCharCode(byte);
  });
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_");
}

/** LAN address of the status feed, `host:port`; null while the feed is down or its address is unknown. */
export function displayAddress(status?: DisplayStatus | null): string | null {
  if (!status?.running || !status.lanIp) return null;
  return `${status.lanIp}:${status.port}`;
}

/** How long ago a screen last polled, in the words the settings page uses. */
export function formatPollAge(iso?: string | null, now = Date.now()): string | null {
  if (!iso) return null;
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return null;
  const seconds = Math.max(0, Math.round((now - then) / 1000));
  if (seconds < 5) return "刚刚";
  if (seconds < 60) return `${seconds} 秒前`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟前`;
  return `${Math.floor(minutes / 60)} 小时前`;
}
