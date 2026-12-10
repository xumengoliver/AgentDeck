import { useId, useRef } from "react";
import { useDialogFocus } from "./dialogFocus";

export interface UnsavedChangesDialogProps {
  open: boolean;
  saving?: boolean;
  onStay: () => void;
  onDiscard: () => void;
  onSaveAndLeave: () => void;
}

/**
 * Blocks a page change while the settings form has unsaved edits (CONTRACT §3).
 * Escape always means "stay here"; focus is trapped and then returned to the
 * control that started the navigation.
 */
export function UnsavedChangesDialog({
  open,
  saving = false,
  onStay,
  onDiscard,
  onSaveAndLeave
}: UnsavedChangesDialogProps) {
  const titleId = useId();
  const descriptionId = useId();
  const stayRef = useRef<HTMLButtonElement>(null);
  const panelRef = useDialogFocus<HTMLDivElement>(onStay, { open, initialFocus: stayRef });

  if (!open) return null;

  return (
    <div
      className="unsaved-dialog-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onStay();
      }}
    >
      <div
        className="unsaved-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        ref={panelRef}
      >
        <h2 id={titleId}>有未保存的更改</h2>
        <p id={descriptionId}>离开设置页会丢失尚未保存的修改，要先保存吗？</p>
        <div className="unsaved-dialog-actions">
          <button type="button" className="button" onClick={onDiscard} disabled={saving}>
            放弃更改
          </button>
          <button type="button" className="button" onClick={onStay} ref={stayRef} disabled={saving}>
            留在本页
          </button>
          <button type="button" className="button button-primary" onClick={onSaveAndLeave} disabled={saving}>
            {saving ? "正在保存…" : "保存并离开"}
          </button>
        </div>
      </div>
    </div>
  );
}
