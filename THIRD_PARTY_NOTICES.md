# Third-party logos and trademarks

AgentDeck displays product marks to identify the local agent or provider a session belongs to. These marks are **not** covered by AgentDeck's MIT license; they remain trademarks of their respective owners and are used only for identification. No endorsement is implied.

| Provider | File | Source | Notes |
| --- | --- | --- | --- |
| Claude Code | `src/assets/providers/claude.svg` | <https://claude.com/favicon.svg> | Claude starburst, Anthropic PBC |
| Codex CLI | `src/assets/providers/codex.png` | Official OpenAI Codex desktop app icon, extracted from `Codex.app`; reference: <https://openai.com/codex/> | OpenAI; used to identify Codex CLI |
| DeepSeek Harness | `src/assets/providers/deepseek.svg` | [Simple Icons: DeepSeek](https://simpleicons.org/?q=deepseek) | DeepSeek mark |
| OpenCode | `src/assets/providers/opencode.svg` | [Simple Icons: OpenCode](https://simpleicons.org/?q=opencode) | Recolored for the dark UI |
| ZCode | `src/assets/providers/zcode.png` | <https://github.com/zai-org/ZCode/blob/main/public/logo/icons/1024x1024.png> | Official ZCode icon, Z.ai |
| Gemini CLI | `src/assets/providers/gemini.svg` | Google Gemini sparkle, sourced via [OpenResearch harness assets](https://github.com/alphaXiv/OpenResearch/blob/93f6dcb0ec6867ad6fd1b5908361807832be4017/ui/src/assets/harnesses/gemini.svg) | Google Gemini mark |
| Cursor | `src/assets/providers/cursor.svg` | [Simple Icons: Cursor](https://simpleicons.org/?q=cursor) | Recolored for the dark UI |
| Generic | `src/assets/providers/generic.svg` | AgentDeck project brand (`assets/logo.svg`) | AgentDeck, MIT |

The Simple Icons SVGs are provided by the Simple Icons project (CC0); the marks themselves remain the property of their owners. If you are a rights holder and want a mark changed or removed, please open an issue in this repository.

## Firmware

- `firmware/libraries/TFT_eSPI` is a minimal copy of [TFT_eSPI](https://github.com/Bodmer/TFT_eSPI) by Bodmer, used under its FreeBSD licence (see `firmware/libraries/TFT_eSPI/license.txt`). It is vendored so the NodeMCU sketch uses the same ST7789 initialisation as the reference firmware.
- The pixel font in `firmware/AgentDeckDisplay/pixelfont_data.*` is generated from Fusion Pixel Font under the SIL Open Font License 1.1; the licence text is in `firmware/licenses/`.
