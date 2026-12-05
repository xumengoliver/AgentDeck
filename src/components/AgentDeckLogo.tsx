import { useId } from "react";

/**
 * AgentDeck mark: a D-shaped console ring carrying three agent nodes, with the
 * control point at its centre. The ring doubles as the "D" in AgentDeck, and
 * nothing depends on lettering, so it still reads at 16-32px.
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
        <linearGradient id={gradient} x1="0" y1="-130" x2="160" y2="130" gradientUnits="userSpaceOnUse">
          <stop stopColor="#e4ff9d" />
          <stop offset="0.52" stopColor="#b9f76b" />
          <stop offset="1" stopColor="#58e0bd" />
        </linearGradient>
        <radialGradient id={background} cx="0.36" cy="0.18" r="0.98">
          <stop stopColor="#15231b" />
          <stop offset="0.55" stopColor="#0a1217" />
          <stop offset="1" stopColor="#050a0f" />
        </radialGradient>
      </defs>
      <rect x="12" y="12" width="488" height="488" rx={118} fill={`url(#${background})`} />
      <rect
        x="12.5"
        y="12.5"
        width="487"
        height="487"
        rx="117.5"
        fill="none"
        stroke="rgba(200,245,106,0.16)"
        strokeWidth={3}
      />
      <g transform="translate(256 256) scale(1.18) translate(-77 0)">
        <path
          d="M0 -128 H40 C118 -128 154 -70 154 0 C154 70 118 128 40 128 H0 Z"
          fill="none"
          stroke={`url(#${gradient})`}
          strokeWidth={42}
          strokeLinejoin="round"
        />
        <circle cx={66} cy={0} r={30} fill={`url(#${gradient})`} stroke="#071014" strokeWidth={10} />
        <circle cx={126} cy={-90} r={22} fill="#e4ff9d" stroke="#071014" strokeWidth={10} />
        <circle cx={154} cy={0} r={22} fill="#b9f76b" stroke="#071014" strokeWidth={10} />
        <circle cx={126} cy={90} r={22} fill="#58e0bd" stroke="#071014" strokeWidth={10} />
      </g>
    </svg>
  );
}
