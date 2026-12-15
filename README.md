# Forkly

Native chat forking and Pi-style message rewind for [Paseo](https://paseo.sh). Fork any conversation up to any message without summary attachments, and rewind & edit past messages across Antigravity, Codex, Claude Code, OpenCode, and Pi on Desktop, Web, iOS, and Android.

![Forkly Hero](assets/hero.png)

## Features

- **Overrides Paseo's native fork icon everywhere (Desktop, Web, iOS & Android):** One click/tap on the built-in fork symbol clones the conversation up to that exact reply and names the tab `<chat name> #n` (where `n` is the number of user messages prior to the fork point).
- **Universal Rewind & Edit Message (zero archived duplicates):** Enables Paseo's native `↩ Rewind conversation` menu beneath every user message on Antigravity, Codex, and Claude Code across Desktop, Web, iOS, and Android, and provides automatic Forkly fallback for Pi and OpenCode whenever a chat is hibernated, missing a native message ID, or native rewind fails. Rewinding truncates the provider session before that message, swaps the chat in place, deletes the replaced pre-rewind chat cleanly so no archived copy is created, and puts the message back into your composer ready to edit and resend.
- **Native escape hatch:** Hold **Option / Alt + click** (Desktop/Web) or **long-press** (iOS/Android) on the fork icon to open Paseo's original fork menu anytime.
- **Unsupported providers untouched:** Chats on other providers automatically fall through to Paseo's default fork menu.
- **Slash command & Command Center:** Run `/forkly [message-number] [optional prompt]` or trigger **Forkly: native chat copy** via `Cmd+K` / `Ctrl+K`.

![Universal Rewind & Edit](assets/rewind.png)

![Before and After](assets/before-after.png)

## Supported Providers

| Provider | Native Fork | Rewind & Edit | Session Storage |
| --- | --- | --- | --- |
| **Antigravity** | Yes | Yes (via Forkly, no archived copy) | `~/.gemini/antigravity-cli/conversations/*.db` |
| **Codex** | Yes | Yes (via Forkly, no archived copy) | `~/.codex/sessions`, `archived_sessions`, account-switcher homes |
| **Claude Code** | Yes | Yes (via Forkly, no archived copy) | `~/.claude/projects/*/*.jsonl` |
| **OpenCode** | Yes | Built-in native (v2) / Forkly fallback | Local OpenCode v2 HTTP API / `~/.local/share/opencode/opencode.db` |
| **Pi** | Yes | Built-in native / Forkly fallback | `~/.pi/agent/sessions/*/*.jsonl` |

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
