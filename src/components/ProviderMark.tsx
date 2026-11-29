import type { CSSProperties } from "react";
import type { ProviderId } from "../types";
import { providerOf } from "../lib/providers";

interface ProviderMarkProps {
  provider: ProviderId;
  size?: number;
  muted?: boolean;
}

export function ProviderMark({ provider, size = 34, muted = false }: ProviderMarkProps) {
  const meta = providerOf(provider);
  const style = {
    "--mark-color": meta.color,
    "--mark-glow": meta.glow,
    width: size,
    height: size,
    fontSize: Math.round(size * 0.42)
  } as CSSProperties;
  return (
    <span className={`provider-mark${muted ? " is-muted" : ""}`} style={style} title={meta.name}>
      <span className="provider-mark-glyph">{meta.monogram}</span>
    </span>
  );
}
