import { AlertTriangle, CheckCircle2, CircleAlert, Info, X } from "lucide-react";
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

export function Toasts({ toasts, onDismiss }: { toasts: ToastItem[]; onDismiss: (id: number) => void }) {
  return (
    <div className="toast-stack" aria-live="polite">
      {toasts.map((toast) => {
        const tone = toast.tone ?? "info";
        const Icon = TONE_ICON[tone];
        return (
          // Errors are time-sensitive, so they bypass the polite queue.
          <div key={toast.id} className={cn("toast", `tone-${tone}`)} role={tone === "error" ? "alert" : undefined}>
            <Icon size={15} />
            <span>{toast.message}</span>
            <button type="button" className="toast-close" aria-label="关闭提示" onClick={() => onDismiss(toast.id)}>
              <X size={13} />
            </button>
          </div>
        );
      })}
    </div>
  );
}
