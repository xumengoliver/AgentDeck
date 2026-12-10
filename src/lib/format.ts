export function cn(...values: Array<string | false | null | undefined>): string {
  return values.filter(Boolean).join(" ");
}

export function relativeTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const stamp = new Date(iso).getTime();
  if (!Number.isFinite(stamp)) return "—";
  const diff = Date.now() - stamp;
  const sec = Math.max(0, Math.round(diff / 1000));
  if (sec < 10) return "刚刚";
  if (sec < 60) return `${sec} 秒前`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min} 分钟前`;
  const hour = Math.round(min / 60);
  if (hour < 24) return `${hour} 小时前`;
  const day = Math.round(hour / 24);
  if (day < 7) return `${day} 天前`;
  return formatDate(iso);
}

export function formatDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
}

export function clockTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
}

export function dateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return `${d.getMonth() + 1}月${d.getDate()}日 ${clockTime(iso)}`;
}

export function elapsedSince(iso: string): string {
  const stamp = new Date(iso).getTime();
  if (!Number.isFinite(stamp)) return "—";
  const diff = Math.max(0, Date.now() - stamp);
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return "不足 1 分钟";
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours < 24) return rest > 0 ? `${hours} 小时 ${rest} 分` : `${hours} 小时`;
  return `${Math.floor(hours / 24)} 天 ${hours % 24} 小时`;
}

export function resetCountdown(iso: string | null | undefined): string {
  if (!iso) return "";
  const stamp = new Date(iso).getTime();
  if (!Number.isFinite(stamp)) return "";
  const diff = stamp - Date.now();
  if (diff <= 0) return "即将重置";
  const minutes = Math.ceil(diff / 60_000);
  if (minutes < 60) return `${minutes} 分钟后重置`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours < 24) return rest > 0 ? `${hours}h ${rest}m 后重置` : `${hours} 小时后重置`;
  return `${Math.floor(hours / 24)} 天后重置`;
}

/**
 * Compact token counts: one decimal where it helps, none once the rounded
 * integer would be exact. Boundaries round up instead of jumping to "1000K"
 * or "10.0M", so 999_999 renders as "1.0M" (LOGIC-20).
 */
export function compactNumber(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  const sign = value < 0 ? "-" : "";
  const abs = Math.abs(value);
  if (abs >= 999_950) {
    const scaled = abs / 1_000_000;
    return `${sign}${scaled.toFixed(scaled >= 9.95 ? 0 : 1)}M`;
  }
  if (abs >= 1_000) {
    const scaled = abs / 1_000;
    return `${sign}${scaled.toFixed(scaled >= 99.95 ? 0 : 1)}K`;
  }
  return String(value);
}

export function fullNumber(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return value.toLocaleString("zh-CN");
}

/**
 * Dollar costs: sub-dollar amounts keep three decimals, but the switch to two
 * happens at the rounded value so 0.9995 never renders as "$1.000" (LOGIC-20).
 */
export function money(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  if (value === 0) return "$0.00";
  return `$${value.toFixed(Math.abs(value) < 0.9995 ? 3 : 2)}`;
}

/**
 * macOS exposes ⌘ shortcuts while Windows/Linux users press Ctrl; the UI must
 * show the key they actually have (copy P1-7 / A11Y-24).
 */
export function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const platform = nav.userAgentData?.platform ?? navigator.platform ?? "";
  if (/mac|iphone|ipad|ipod/i.test(platform)) return true;
  return /mac os x|macintosh/i.test(navigator.userAgent ?? "");
}

export function commandKeyLabel(): "⌘" | "Ctrl" {
  return isMacPlatform() ? "⌘" : "Ctrl";
}

/** Accessible `aria-keyshortcuts` value for the global search shortcut. */
export function searchShortcutAria(): string {
  return isMacPlatform() ? "Meta+K" : "Control+K";
}

export function pct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

export function shortenPath(path: string, max = 46): string {
  if (!path) return "—";
  if (path.length <= max) return path;
  const parts = path.split("/");
  const tail = parts.slice(-2).join("/");
  return `…/${tail}`;
}

export function riskLabel(risk: "low" | "medium" | "high"): string {
  return { low: "低风险", medium: "中风险", high: "高风险" }[risk];
}

export function plural(count: number, singular: string, pluralForm?: string): string {
  return `${count} ${count === 1 ? singular : pluralForm ?? singular}`;
}

/** Cache reads as a share of all prompt-side tokens. */
export function cacheHitRate(tokens: { input: number; cached: number }): number | null {
  const denominator = tokens.input + tokens.cached;
  if (denominator <= 0) return null;
  return Math.round((tokens.cached / denominator) * 1000) / 10;
}
