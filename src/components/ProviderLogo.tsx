import type { CSSProperties } from "react";
import type { ProviderId } from "../types";
import claudeLogo from "../assets/providers/claude.svg";
import codexLogo from "../assets/providers/codex.png";
import deepseekLogo from "../assets/providers/deepseek.svg";
import geminiLogo from "../assets/providers/gemini.svg";
import opencodeLogo from "../assets/providers/opencode.svg";
import zcodeLogo from "../assets/providers/zcode.png";
import cursorLogo from "../assets/providers/cursor.svg";
import genericLogo from "../assets/providers/generic.svg";

const LOGOS: Record<ProviderId, string> = {
  claude: claudeLogo,
  codex: codexLogo,
  dsh: deepseekLogo,
  opencode: opencodeLogo,
  zcode: zcodeLogo,
  gemini: geminiLogo,
  cursor: cursorLogo,
  generic: genericLogo
};

/** Providers whose official mark is already a complete app icon. */
export const APP_ICON_PROVIDERS: ReadonlySet<ProviderId> = new Set<ProviderId>(["codex", "zcode"]);

interface ProviderLogoProps {
  provider: ProviderId;
  size?: number;
  className?: string;
  title?: string;
}

export function ProviderLogo({ provider, size = 24, className, title }: ProviderLogoProps) {
  const appIcon = APP_ICON_PROVIDERS.has(provider);
  return (
    <img
      src={LOGOS[provider]}
      alt=""
      aria-hidden={title ? undefined : true}
      title={title}
      width={size}
      height={size}
      draggable={false}
      className={`provider-logo${appIcon ? " is-app-icon" : ""}${className ? ` ${className}` : ""}`}
      style={{ width: size, height: size } as CSSProperties}
    />
  );
}
