import { cn } from "../lib/format";

/** The app's switch: settings rows name it through their title, dialogs through aria-label. */
export function Toggle({
  checked,
  onChange,
  disabled = false,
  title,
  "aria-label": label,
  "aria-labelledby": labelledBy
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  title?: string;
  "aria-label"?: string;
  "aria-labelledby"?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      aria-labelledby={labelledBy}
      title={title}
      className={cn("toggle", checked && "is-on")}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    >
      <span className="toggle-thumb" />
    </button>
  );
}
