import { useId } from "react";

/**
 * AgentDeck mark: a deck of agent panels converging on one command prompt.
 * The front panel carries the live-status dot; the two rear panels represent
 * sibling/sub-agent sessions. No lettering, so it works at 16-32px.
 */
export function AgentDeckLogo({
  size = 28,
  className,
  title = "AgentDeck"
}: {
  size?: number;
  className?: string;
  title?: string;
}) {
  const uid = useId().replace(/[:]/g, "");
  const gradient = `${uid}-gradient`;
  const background = `${uid}-background`;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 512 512"
      className={className}
      role="img"
      aria-label={title}
    >
      <defs>
        <linearGradient id={gradient} x1="132" y1="102" x2="380" y2="410" gradientUnits="userSpaceOnUse">
          <stop stopColor="#e4ff9d" />
          <stop offset="0.5" stopColor="#b9f76b" />
          <stop offset="1" stopColor="#58e0bd" />
        </linearGradient>
        <radialGradient id={background} cx="0.36" cy="0.18" r="0.98">
          <stop stopColor="#15231b" />
          <stop offset="0.55" stopColor="#0a1217" />
          <stop offset="1" stopColor="#050a0f" />
        </radialGradient>
      </defs>
      <rect x="12" y="12" width="488" height="488" rx="118" fill={`url(#${background})`} />
      <rect
        x="12.5"
        y="12.5"
        width="487"
        height="487"
        rx="117.5"
        fill="none"
        stroke="rgba(200,245,106,0.16)"
        strokeWidth="3"
      />
      <rect
        x="164"
        y="174"
        width="184"
        height="224"
        rx="34"
        fill="#0b1419"
        stroke="rgba(200,245,106,0.22)"
        strokeWidth="6"
        transform="rotate(-14 256 286)"
      />
      <rect
        x="184"
        y="160"
        width="184"
        height="224"
        rx="34"
        fill="#0c171b"
        stroke="rgba(200,245,106,0.38)"
        strokeWidth="6"
        transform="rotate(-5 276 272)"
      />
      <rect
        x="206"
        y="176"
        width="184"
        height="224"
        rx="34"
        fill={`url(#${gradient})`}
        stroke="#071014"
        strokeWidth="10"
        transform="rotate(7 298 288)"
      />
      <path
        d="M248 244 286 276 248 308"
        fill="none"
        stroke="#071014"
        strokeWidth="22"
        strokeLinecap="round"
        strokeLinejoin="round"
        transform="rotate(7 298 288)"
      />
      <circle cx="330" cy="222" r="11" fill="#071014" transform="rotate(7 298 288)" />
    </svg>
  );
}
