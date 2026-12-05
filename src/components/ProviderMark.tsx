import type { CSSProperties } from "react";
import type { ProviderId } from "../types";
import { providerOf } from "../lib/providers";
import { APP_ICON_PROVIDERS, ProviderLogo } from "./ProviderLogo";

interface ProviderMarkProps {
  provider: ProviderId;
  size?: number;
  muted?: boolean;
}

export function ProviderMark({ provider, size = 34, muted = false }: ProviderMarkProps) {
  const meta = providerOf(provider);
  const appIcon = APP_ICON_PROVIDERS.has(provider);
  const logoSize = appIcon ? Math.max(8, size - 2) : Math.round(size * 0.62);
  const style = {
    "--mark-color": meta.color,
    "--mark-glow": meta.glow,
    width: size,
    height: size
  } as CSSProperties;
  return (
    <span
      className={`provider-mark${appIcon ? " is-app-icon" : ""}${muted ? " is-muted" : ""}`}
      style={style}
      title={meta.name}
    >
      <ProviderLogo provider={provider} size={logoSize} />
    </span>
  );
}
