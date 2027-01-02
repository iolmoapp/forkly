# Forkly

Native chat forking, universal message rewind & edit, pinned Context Start, scheduled send with frozen account/settings, warm-cache awareness with a live composer countdown, unified Context Window & quota tracking, and Pi-style Turn stats for [Paseo](https://paseo.sh). Fork any conversation up to any message without summary attachments, rewind & edit past messages, pin where model context begins with warm-cache break-even guidance, schedule sends with exact frozen settings and quota-reset presets, and view consistent OpenCode-style Context Window metrics (plus subscription/credit limits) and Pi-style Turn stats across Antigravity, Gemini, Codex, Claude Code, OpenCode, and Pi on Desktop, Web, iOS, and Android.

![Forkly Hero](assets/hero.png)

## Features

- **Overrides Paseo's native fork icon everywhere & adds Fork & Edit on user messages (Desktop, Web, iOS & Android):** One click/tap on the built-in fork symbol under any assistant reply clones the conversation up to that exact reply (`<chat name> #n`). On user messages, a matching Fork button between Rewind and Context Start clones the conversation strictly before that prompt in a single step (leaving the original chat untouched) and pre-fills the prompt's text and attachments in the new tab's composer ready to edit and send.
- **Universal Rewind & Edit Message (zero archived duplicates):** Enables Paseo's native `↩ Rewind conversation` menu beneath every user message on Antigravity, Codex, and Claude Code across Desktop, Web, iOS, and Android, and provides automatic Forkly fallback for Pi and OpenCode whenever a chat is hibernated, missing a native message ID, crossing a harness switch, or native rewind fails. Rewinding truncates the provider session before that message, swaps the chat in place, and deletes the replaced pre-rewind chat cleanly so no archived copy is created.
- **Pin Context Start ("Keep context from here onwards"):** Adds a toggle button beside both the Rewind button (on user messages) and the Fork button (under assistant replies). Selecting a pin isolates model context for new messages strictly from that message onwards while leaving your full Paseo chat timeline intact. Only one pin can be active per session: clicking another switches the selection automatically, and clicking the selected pin again unselects it and restores full conversation context. Works across single-harness and multi-harness sessions, and backs up pre-reset native sessions so earlier turns stay forkable.
- **Preserves attachments across the whole conversation on Fork & Rewind:** Keeps uploaded images and attachments on every previous message in forked and rewound chats (both in Paseo's timeline and in Antigravity's `.user_uploaded` directories, including shadow plugin homes), and restores the rewound message's attachments right alongside its text in the composer across all providers (including native Pi & OpenCode rewinds).
- **Preserves your current harness, model, thinking level, and permissions:** Keeps whatever harness, model, thinking option, permissions mode, and provider toggles you currently have selected before rewinding or forking instead of reverting to earlier turn settings.
- **Bulletproof multi-harness session support:** Chats that switched harnesses multiple times deduplicate chunked/rejected timeline rows, recover prior session IDs from Paseo's stored `previousSessions`, and align cutoff turns by native ID/text before cloning or rewinding, staging your current harness & settings in the composer if you branch into an earlier segment.
- **Scheduled Send with frozen settings & account pinning (Desktop, Web, iOS & Android):** When enabled in Forkly Settings (on by default), long-hold the Send button (mouse hold or touch hold) or press `Cmd/Ctrl+Enter` (`Cmd/Ctrl+Shift+Enter` when Paseo's send shortcut is `Cmd/Ctrl+Enter`) to defer any draft or existing chat message with its exact frozen harness, model, thinking level, access mode, provider options, attachments, and pinned Antigravitly account. Starring a different Antigravitly account later never alters a pending scheduled send, while manually scheduling or clicking `Edit` lets you change the message, schedule time, or pinned Antigravitly account per scheduled send (and refreshes `Quota reset +1m` for the chosen account). Includes a minute-precision delay slider (`+1m` to `+24h` with `-1m`/`+1m` buttons and clickable scale ticks), a highlighted 1-tap `Quota reset +1m` shortcut derived from the active account's next reset window, synced custom date/time inputs, persistent sleep/wake-safe storage (`scheduled-sends.json`, mode `0600`), live inline countdowns with `Edit` / `Send now` / `Cancel` controls, and Paseo notifications.
- **Warm-cache awareness & live composer countdown (strictly warm-only):** Renders a compact tabular countdown pill directly to the left of Paseo's Context Window ring only while a provider prompt cache is active (Anthropic, OpenAI, and Google, including Pi & OpenCode sessions using those vendors). Resets to the full TTL and freezes when you send (including steering or queued messages mid-turn), stays visible while the agent works, then starts ticking the moment the turn completes, auto-clears at `0:00`, and reacts live to harness/model changes, forks, and rewinds. When staging a Context Start cut while warm, displays non-blocking break-even ROI guidance and a warm-epoch thrashing note; cold, expired, and local/uncached endpoints (Ollama, LM Studio, FreeLLMAPI) incur zero warnings and zero UI clutter. Includes per-provider TTL and pricing overrides in Forkly Settings.
- **Unified Context Window & subscription quota display (including brand-new chats):** Shows the Context Window circle immediately in brand-new draft and zero-turn chats as well as active sessions, standardizes Paseo's popover across all 5 harnesses into OpenCode's layout (`Context window`, `% used`, `<used> / <max> tokens`, `Tokens`, `Cache (last reply)`, and `Cost` when non-zero), appends the subscription/free-credits quota card below for Antigravity, Codex, Claude Code, and OpenCode (omitted on Pi), and updates the ring and token stats immediately whenever you switch models or set, move, or clear a Context Start anchor.
- **Unified Pi-style Turn stats & accurate `"Worked for"` durations across Fork and Rewind:** Displays Pi's full Turn stats card (`Model (effort)`, `Speed`, `Elapsed`, `Model time`, `Tool time`, `TTFT` / `Average TTFT`, `Steps`, `Tokens`, `Cache`, and `Cost` when non-zero) for Antigravity, Codex, Claude Code, OpenCode, and Pi — on live, historical, forked, and multi-harness chats — and restores exact assistant completion timestamps on Fork & Rewind so `"Worked for ..."` durations never drift to import time.
- **Timeline action bar & timestamp polish:** Orders the user prompt action bar cleanly (`timestamp · Copy · Rewind · Fork · Context Start`) and formats timestamps as `DD/MM/YYYY HH:MM` (e.g. `18/12/2026 00:08`) under user messages and by default under assistant replies, revealing `"Worked for ..."` while hovering with the mouse (or tapping on mobile).
- **Native escape hatch:** Hold **Option / Alt + click** (Desktop/Web) or **long-press** (iOS/Android) on the fork icon to open Paseo's original fork menu anytime.
- **Slash command & Command Center:** Run `/forkly [message-number] [optional prompt]` or trigger **Forkly: native chat copy** via `Cmd+K` / `Ctrl+K`.

![Universal Rewind & Edit](assets/rewind.png)

![Pin Context Start From Any Message](assets/context.png)

![Scheduled Send & Frozen Accounts](assets/scheduled-send.png)

![Warm-Cache Awareness & Live Countdown](assets/cache.png)

![Unified Context Window, Quota & Turn Stats](assets/metrics.png)

![Before and After](assets/before-after.png)

## Supported Providers

| Provider | Native Fork | Rewind & Edit | Context Start | Pi-Style Turn Stats | Session Storage |
| --- | --- | --- | --- | --- | --- |
| **Antigravity** | Yes | Yes (via Forkly, no archived copy) | Yes | Yes | `~/.gemini/antigravity-cli/conversations/*.db` |
| **Gemini** (`antigravitly`) | Yes | Yes (via Forkly, no archived copy) | Yes | Yes | `$PASEO_HOME/plugin-data/antigravitly/sessions/*.json` |
| **Codex** | Yes | Yes (via Forkly, no archived copy) | Yes | Yes | `~/.codex/sessions`, `archived_sessions`, account-switcher homes |
| **Claude Code** | Yes | Yes (via Forkly, no archived copy) | Yes | Yes | `~/.claude/projects/*/*.jsonl` |
| **OpenCode** | Yes | Built-in native (v2) / Forkly fallback | Yes | Yes | Local OpenCode v2 HTTP API / `~/.local/share/opencode/opencode.db` |
| **Pi** | Yes | Built-in native / Forkly fallback | Yes | Yes | `~/.pi/agent/sessions/*/*.jsonl` |

## Requirements

- Paseo `>=0.20.3` (daemon & app)
- Node `>=22.5` on the daemon host (for `node:sqlite`)

## Installation

Install from the Paseo plugin marketplace:

```bash
paseo plugin add iolmoapp/forkly
```

Or directly from GitHub:

```bash
paseo plugin add git:iolmoapp/forkly
```

## License

MIT
