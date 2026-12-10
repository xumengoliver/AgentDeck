import { cn } from "../lib/format";

/**
 * The app's switch: settings rows name it through their title, dialogs through
 * aria-label. A disabled switch can still carry the explanation for *why* it is
 * disabled through `aria-describedby` (the reason is usually a visible notice).
 */
export function Toggle({
  checked,
  onChange,
  disabled = false,
  title,
  "aria-label": label,
  "aria-labelledby": labelledBy,
  "aria-describedby": describedBy,
  "aria-disabled": ariaDisabled
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  title?: string;
  "aria-label"?: string;
  "aria-labelledby"?: string;
  "aria-describedby"?: string;
  "aria-disabled"?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
      aria-disabled={ariaDisabled}
      title={title}
      className={cn("toggle", checked && "is-on")}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    >
      <span className="toggle-thumb" />
    </button>
  );
}
