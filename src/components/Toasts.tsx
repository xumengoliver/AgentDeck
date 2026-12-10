import { AlertTriangle, CheckCircle2, CircleAlert, Info, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { cn } from "../lib/format";

export interface ToastItem {
  id: number;
  message: string;
  tone?: "info" | "success" | "warn" | "error";
}

const TONE_ICON = {
  success: CheckCircle2,
  warn: AlertTriangle,
  error: CircleAlert,
  info: Info
} as const;

/** Errors linger long enough to be read; everything else is a quick glance. */
const AUTO_DISMISS_MS: Record<NonNullable<ToastItem["tone"]>, number> = {
  info: 3_800,
  success: 3_800,
  warn: 6_000,
  error: 8_000
};

function ToastRow({
  toast,
  stackRef,
  onDismiss
}: {
  toast: ToastItem;
  stackRef: React.RefObject<HTMLDivElement | null>;
  onDismiss: (id: number) => void;
}) {
  const tone = toast.tone ?? "info";
  const Icon = TONE_ICON[tone];
  const rowRef = useRef<HTMLDivElement>(null);
  const remainingRef = useRef(AUTO_DISMISS_MS[tone]);
  const startedAtRef = useRef(0);
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    if (paused) return;
    startedAtRef.current = Date.now();
    const timer = window.setTimeout(() => {
      // Never unmount the row while one of its controls holds focus.
      const row = rowRef.current;
      if (row && row.contains(document.activeElement)) stackRef.current?.focus();
      onDismiss(toast.id);
    }, remainingRef.current);
    return () => {
      window.clearTimeout(timer);
      if (!paused) {
        remainingRef.current = Math.max(1_500, remainingRef.current - (Date.now() - startedAtRef.current));
      }
    };
  }, [paused, onDismiss, stackRef, toast.id]);

  const dismiss = () => {
    const row = rowRef.current;
    if (row && row.contains(document.activeElement)) stackRef.current?.focus();
    onDismiss(toast.id);
  };

  return (
    <div
      ref={rowRef}
      className={cn("toast", `tone-${tone}`)}
      // Errors are time-sensitive, so they bypass the polite queue.
      role={tone === "error" ? "alert" : undefined}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setPaused(false);
      }}
    >
      <Icon size={15} aria-hidden="true" />
      <span>{toast.message}</span>
      <button type="button" className="toast-close" aria-label="关闭提示" onClick={dismiss}>
        <X size={13} aria-hidden="true" />
      </button>
    </div>
  );
}

export function Toasts({ toasts, onDismiss }: { toasts: ToastItem[]; onDismiss: (id: number) => void }) {
  const stackRef = useRef<HTMLDivElement>(null);
  return (
    <div className="toast-stack" aria-live="polite" aria-label="操作提示" ref={stackRef} tabIndex={-1}>
      {toasts.map((toast) => (
        <ToastRow key={toast.id} toast={toast} stackRef={stackRef} onDismiss={onDismiss} />
      ))}
    </div>
  );
}
