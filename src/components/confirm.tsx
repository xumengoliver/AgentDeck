import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ReactNode
} from "react";
import { createPortal } from "react-dom";
import { createRoot } from "react-dom/client";
import { cn } from "../lib/format";
import { useDialogFocus } from "./dialogFocus";

/** How long a two-step confirm stays armed before it resets itself. */
export const CONFIRM_WINDOW_MS = 4000;

/**
 * A confirming click this soon after arming is not deliberate, so a habitual
 * double click cannot carry a two-step action through on its own.
 */
export const CONFIRM_MIN_DELAY_MS = 350;

/**
 * Two-step confirm shared by several actions, each named by a key: the first
 * `run` for a key only arms it, the second within the window executes it.
 * Arming one key never confirms another. The guard lives in a ref so that
 * events arriving before React re-renders (key repeat, double click) see it.
 */
export function useArmedAction(windowMs = CONFIRM_WINDOW_MS, minDelayMs = CONFIRM_MIN_DELAY_MS) {
  const [armedKey, setArmedKey] = useState<string | null>(null);
  const armedRef = useRef<string | null>(null);
  const armedAt = useRef(0);
  const timer = useRef<number | null>(null);

  const reset = useCallback(() => {
    armedRef.current = null;
    setArmedKey(null);
    if (timer.current != null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
  }, []);

  useEffect(() => reset, [reset]);

  const run = useCallback(
    (key: string, twoStep: boolean, action: () => void): boolean => {
      if (!twoStep) {
        reset();
        action();
        return true;
      }
      if (armedRef.current !== key) {
        armedRef.current = key;
        armedAt.current = performance.now();
        setArmedKey(key);
        if (timer.current != null) window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => {
          timer.current = null;
          armedRef.current = null;
          setArmedKey(null);
        }, windowMs);
        return false;
      }
      if (performance.now() - armedAt.current < minDelayMs) return false;
      reset();
      action();
      return true;
    },
    [reset, windowMs, minDelayMs]
  );

  return useMemo(() => ({ armedKey, run, reset }), [armedKey, run, reset]);
}

/**
 * How long the controls stay locked after an action finished. The approval
 * queue moves on the moment a decision lands; this keeps a stray extra click
 * from landing on the request that just moved under the pointer.
 */
export const SETTLE_MS = 800;

export interface BusyJob {
  /** Names the action in flight, in whatever form the caller compares against. */
  key: string;
  /** True once the action finished and only the lock is still held. */
  settling: boolean;
  /** What the action returned, available while settling. */
  value?: unknown;
}

/**
 * Runs one action at a time behind a ref guard, so double clicks and key
 * repeat cannot reach the gateway twice. The lock outlives the action by
 * `settleMs`; `isBusy()` reads the guard directly for handlers that run
 * before React re-renders.
 */
export function useBusyAction(settleMs = SETTLE_MS) {
  const [job, setJob] = useState<BusyJob | null>(null);
  const current = useRef<BusyJob | null>(null);
  const releaseTimer = useRef<number | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (releaseTimer.current != null) window.clearTimeout(releaseTimer.current);
    };
  }, []);

  const run = useCallback(
    async <T,>(
      key: string,
      action: () => Promise<T> | T
    ): Promise<{ ok: true; value: T } | { ok: false }> => {
      if (current.current) return { ok: false };
      current.current = { key, settling: false };
      setJob(current.current);
      try {
        const value = await action();
        current.current = { key, settling: true, value };
        setJob(current.current);
        return { ok: true, value };
      } finally {
        // No bare `return` here: it would swallow a rejection from `action`.
        if (releaseTimer.current != null) window.clearTimeout(releaseTimer.current);
        if (mounted.current) {
          releaseTimer.current = window.setTimeout(() => {
            releaseTimer.current = null;
            current.current = null;
            setJob(null);
          }, settleMs);
        }
      }
    },
    [settleMs]
  );

  return useMemo(
    () => ({ job, busy: job !== null, isBusy: () => current.current !== null, run }),
    [job, run]
  );
}

interface ConfirmButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  /** Shown while armed; the first click only arms the button. */
  confirmLabel: ReactNode;
  confirmTitle?: string;
  confirmWindowMs?: number;
  /**
   * For icon-only buttons: the confirm label floats over the row instead of
   * widening the button, so neighbouring controls keep their place.
   */
  confirmOverlay?: boolean;
  /** Runs on the click that confirms. */
  onConfirm: () => void;
}

/** Button that needs a second click within the confirm window to act. */
export function ConfirmButton({
  confirmLabel,
  confirmTitle,
  confirmWindowMs,
  confirmOverlay = false,
  onConfirm,
  onClick,
  className,
  children,
  title,
  disabled,
  ...rest
}: ConfirmButtonProps) {
  const { armedKey, run, reset } = useArmedAction(confirmWindowMs);
  const armed = armedKey !== null;

  useEffect(() => {
    if (disabled) reset();
  }, [disabled, reset]);

  // The button itself changes label when armed, which screen readers do not
  // hear while focus stays on it. A polite live region (outside the button so
  // it does not alter the button's name) announces the second-click state.
  const announcement = armed ? (typeof confirmLabel === "string" ? confirmLabel : "再次点击确认") : "";

  return (
    <>
      <button
        type="button"
        {...rest}
        className={cn(armed && "is-confirming", confirmOverlay && "is-confirm-overlay", className)}
        title={armed ? confirmTitle ?? title : title}
        data-confirm-armed={armed || undefined}
        disabled={disabled}
        onClick={(event) => {
          onClick?.(event);
          if (disabled || event.defaultPrevented) return;
          run("confirm", true, onConfirm);
        }}
      >
        {confirmOverlay ? (
          <>
            <span className={cn("confirm-idle", armed && "is-hidden")}>{children}</span>
            {armed && <span className="confirm-label">{confirmLabel}</span>}
          </>
        ) : armed ? (
          confirmLabel
        ) : (
          children
        )}
      </button>
      <span className="sr-only confirm-announce" role="status" aria-live="polite">
        {announcement}
      </span>
    </>
  );
}

export interface ConfirmRequest {
  title: string;
  message?: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: "danger" | "default";
}

export function ConfirmDialog({
  title,
  message,
  confirmLabel = "确认",
  cancelLabel = "取消",
  tone = "danger",
  onClose
}: ConfirmRequest & { onClose: (ok: boolean) => void }) {
  const titleId = useId();
  const messageId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const danger = tone === "danger";
  const ref = useDialogFocus<HTMLDivElement>(() => onClose(false), { initialFocus: cancelRef });

  return createPortal(
    <div
      className="dialog-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose(false);
      }}
    >
      <div
        ref={ref}
        className="dialog-card confirm-dialog"
        role={danger ? "alertdialog" : "dialog"}
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={message ? messageId : undefined}
        tabIndex={-1}
      >
        <div className="dialog-card-body">
          <h2>{title}</h2>
          {message && <p id={messageId}>{message}</p>}
        </div>
        <div className="dialog-actions">
          <button
            ref={cancelRef}
            type="button"
            className="button button-ghost"
            onClick={() => onClose(false)}
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            className={cn("button", danger ? "button-danger" : "button-primary")}
            onClick={() => onClose(true)}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}

let activeConfirm: ((ok: boolean) => void) | null = null;

/**
 * In-app replacement for window.confirm: `if (!(await confirm({...}))) return;`
 * A request made while another dialog is open cancels the one on screen.
 */
export function confirm(request: ConfirmRequest): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    activeConfirm?.(false);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      if (activeConfirm === finish) activeConfirm = null;
      // Unmounting runs the dialog's focus cleanup, which returns focus to its opener.
      root.unmount();
      container.remove();
      resolve(ok);
    };
    activeConfirm = finish;
    root.render(<ConfirmDialog {...request} onClose={finish} />);
  });
}
