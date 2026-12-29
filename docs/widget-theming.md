# Widget Internationalization & Theming (`@shipbox/widget`)

`@shipbox/widget` is licensed under **MIT** and renders inside a Shadow DOM root (`[data-shipbox-root="true"]`) to isolate component styles. Inherited properties and CSS variables can still cross the boundary.

## Localization (`locale` & `strings`)

Shipbox ships with built-in **English (`en`)** and **Simplified Chinese (`zh`)** copy.

### Script Tag Configuration

```html
<script
  defer
  src="https://inbox.example.com/widget.js"
  data-app="my-app"
  data-key="sbk_..."
  data-locale="auto"
></script>
```

- `data-locale="auto"` (default): Detects `document.documentElement.lang` first, then `navigator.language`. Any `zh*` locale resolves to Chinese; everything else resolves to English.
- `data-locale="en"` or `data-locale="zh"`: Forces a specific locale.

Status notes and default author names that Shipbox writes into a thread follow the viewer's locale too, including on older threads. Text written by people or a coding agent is shown as written.

### Programmatic API & Custom Strings

```ts
import { mountShipboxFeedback } from '@shipbox/widget';

const widget = mountShipboxFeedback({
  endpoint: 'https://inbox.example.com',
  appId: 'my-app',
  ingestKey: 'sbk_...',
  locale: 'en',
  strings: {
    launcherMark: 'Report a Bug',
    actionSend: 'Send Report',
  },
});
```

## Light / Dark Mode

Set `theme: 'auto' | 'light' | 'dark'` (or `data-theme="auto|light|dark"` on the `<script>` tag):
- `auto` observes your document's theme attributes (`data-theme="dark"`, `.dark` class) and `prefers-color-scheme: dark`.

## CSS Custom Properties

Override any `--shipbox-*` variable on `[data-shipbox-root="true"]` (or `:root` — CSS custom properties inherit into Shadow DOM):

```css
:root {
  --shipbox-accent: #2563eb;
  --shipbox-accent-hover: #1d4ed8;
  --shipbox-primary-bg: #111827;
  --shipbox-primary-fg: #ffffff;
  --shipbox-surface: #ffffff;
  --shipbox-surface-2: #f9fafb;
  --shipbox-ink: #111827;
  --shipbox-ink-2: #4b5563;
  --shipbox-line: #e5e7eb;
  --shipbox-mark: #ef4444;
}
```

### Available Tokens

| Variable | Default (Light) | Default (Dark) | Role |
| :--- | :--- | :--- | :--- |
| `--shipbox-surface` | `#ffffff` | `#1c1b1a` | Sheet & card surface |
| `--shipbox-surface-2` | `#f6f5f6` | `#242321` | Secondary surface / input fill |
| `--shipbox-ink` | `#161616` | `#f3f2ef` | Primary text |
| `--shipbox-ink-2` | `#666666` | `#a4a19c` | Secondary text |
| `--shipbox-muted` | `#888888` | `#78756f` | Muted metadata |
| `--shipbox-line` | `#ececec` | `rgba(255,255,255,0.085)` | Borders & dividers |
| `--shipbox-primary-bg` | `#161616` | `#f3f2ef` | Primary CTA background |
| `--shipbox-primary-fg` | `#ffffff` | `#141413` | Primary CTA text |
| `--shipbox-accent` | `#2f5f9e` | `#79a8db` | Unread dot & focus accent |
| `--shipbox-mark` | `#dc4c4f` | `#ef6d70` | Pin & rectangle annotation stroke |
| `--shipbox-red` | `#c04447` | `#f5a1a3` | Destructive / error indicator |
| `--shipbox-amber` | `#d38d50` | `#d99b52` | Waiting / needs-info indicator |
| `--shipbox-green` | `#4e6556` | `#6ea08c` | Resolved / success indicator |

## Host navigation

Use `data-mode="menu"` to open the widget from your app's own controls. Keep viewing feedback and marking the current page as two separate entries: one entry opens `window.ShipboxFeedback.open('history')` (with the `unreadCount` badge) for viewing submitted feedback, and another calls `window.ShipboxFeedback.open('mark')` (with the `cartCount` badge) to annotate the page in view from a top toolbar. The marking toolbar only holds the current multi-spot drafts (`cart`) and a visible cancel button; it is not the entry for viewing past feedback. After the deferred script loads, you can also call `open('history')`, `open('cart')`, `openRequirements()` or `openThread(id)` on the same object. Use `subscribe(listener)` for state updates and call its returned cleanup function when the host component unmounts. `data-audience-label` changes the displayed group label. Visibility comes from server-verified identity.

## Reply cards

A reply appears as a card in the corner of the page, with no code in your app. A question or a result stays until the reporter opens it, closes it or opens the list of their feedback, also across page loads. A progress update leaves after 8 seconds. The widget checks for replies about once a minute while a report is open and whenever the page gets focus again.

On phones the card of `data-mode="menu"` keeps 72px free at the bottom for a tab bar. Set `--shipbox-notif-bottom` on the page to move it. Set `data-notifications="false"` on the script, or pass `notifications: false` to `mount()`, to turn cards off, and use `unreadCount` from `subscribe(listener)` for your own badge.

## Diagnostic content

The configured inbox and its agents receive the original error messages and
trimmed stacks. Values already in those strings, including customer identifiers
and tokens, travel with the report. Use a trusted inbox. Route grouping and
duplicate detection ignore query values without rewriting the error sample.
