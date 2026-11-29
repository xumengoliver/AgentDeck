import { AlertTriangle, CheckCircle2, Info, X } from "lucide-react";
import { cn } from "../lib/format";

export interface ToastItem {
  id: number;
  message: string;
  tone?: "info" | "success" | "warn" | "error";
}

export function Toasts({ toasts, onDismiss }: { toasts: ToastItem[]; onDismiss: (id: number) => void }) {
  return (
    <div className="toast-stack" aria-live="polite">
      {toasts.map((toast) => {
        const Icon = toast.tone === "success" ? CheckCircle2 : toast.tone === "warn" ? AlertTriangle : Info;
        return (
          <div key={toast.id} className={cn("toast", `tone-${toast.tone ?? "info"}`)}>
            <Icon size={15} />
            <span>{toast.message}</span>
            <button type="button" className="toast-close" onClick={() => onDismiss(toast.id)}>
              <X size={13} />
            </button>
          </div>
        );
      })}
    </div>
  );
}
