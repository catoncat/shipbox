# Shipbox Design Baseline

Cross-repo visual contract for every Shipbox surface (feedback widget, error inbox views, Metrix.Bar panel).
Source of truth in code: `packages/widget/src/styles-tokens.ts` (tokens) and `styles.ts` (layout). Keep this file in sync, not ahead.

## Character
- **Warm Porcelain** (light) / **Obsidian** (dark): quiet, tool-like, native-feeling. The host app is the hero; Shipbox is a guest.
- ~90% neutral ink on neutral surfaces. Colour is rare and always means something.
- No gradients, glows, emoji decoration, or marketing copy inside the widget.

## Palette (`--sb-*`, resolved from `--shipbox-*`)
| Role | Warm Porcelain | Obsidian |
| --- | --- | --- |
| surface / surface-2 | `#ffffff` / `#f6f5f6` | `#1c1b1a` / see tokens |
| ink (text) | `#161616` | `#f3f2ef` |
| ink-2 / muted / faint | `#666` / `#888` / `#a8a6a4` | see tokens |
| line | `#ececec` | `rgba(255,255,255,.085)` |
| **primary CTA** (monochrome) | bg `#161616`, fg `#ffffff` | bg `#f3f2ef`, fg `#141413` |
| **accent** (muted slate blue) | `#2f5f9e` (hover `#254d82`) | `#79a8db` |
| red / mark / amber / green | `#c04447` / `#dc4c4f` / `#d38d50` / `#4e6556` | see tokens |

Rules:
- Primary CTA is **monochrome ink**, never blue. One primary per view.
- Accent (slate blue) is for selection, focus, links and "mine" - not for buttons that commit.
- Red = destructive/failed, amber = waiting/attention, green = done. Soft tints (`*-soft`) for fills; solid only for glyphs/text.
- Text contrast >= 4.5:1 (light and dark). Verify new colours in both themes.

## Signal budget
- A status may use **at most 3** emphasis signals (colour, icon, weight/size, badge, animation). **Never stack 4** on one status.
- Default is one signal: a muted dot or a plain word. Escalate only for failures that block the user.
- Max one animated element per view; respect `prefers-reduced-motion`.

## Layout and type
- Radius: 6-8px controls (6/7px dominant), 999px only for pills/dots. 1px hairlines instead of shadows; one soft shadow for floating layers.
- Font: `-apple-system, "SF Pro Text", "PingFang SC", sans-serif`; 11-13px dense UI (12px default), 14px max in the widget. Tabular numerals for counts.
- Spacing on a 4px grid; hit targets >= 32px (pointer) / 40px (touch).
- Widget never changes host layout: it lives in a Shadow DOM host appended to `<body>` and ignores host CSS.

## Desktop shells (WCO / Electron / Tauri)
- Every Shipbox root and descendant sets `-webkit-app-region: no-drag; app-region: no-drag` so clicks never become window drags.
- Safe-top contract: floating sheets start at `var(--shipbox-sheet-top, max(42px, env(titlebar-area-height, 42px)))`; hosts with taller title bars override the variable, never the CSS.
- Bottom insets use `env(safe-area-inset-bottom, 0px)`.

## Theming bridge
- Hosts theme the widget **only** through `--shipbox-*` custom properties on the page (they inherit through the Shadow DOM boundary); internals read `--sb-*` with `var(--shipbox-x, default)` fallbacks.
- `theme: 'auto'` follows host `data-theme` / `prefers-color-scheme`; `data-theme="dark"` on the host element switches Obsidian.
- Add a token = add the `--sb-*` default in both themes, plus its `--shipbox-*` bridge name. Never hard-code hex outside `styles-tokens.ts`.

## Empty and error states
- Zero fluff: one plain sentence naming the state and, if useful, one action. No illustrations, no "Oops", no exclamation marks.
- Errors say what failed and what to do next; never expose stack traces, ids or raw status text to end users.
- Loading: show immediately, text only ("正在定格画面…"); no skeleton theatre under 1s.

## Copy
- Chinese-first, plain store-floor language; short verbs ("反馈", "撤销", "发送"). No jargon (API, token, payload) in user-facing strings.
