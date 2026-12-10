# Forkly

Native chat forking for [Paseo](https://paseo.sh). Click Paseo's built-in **Fork chat from here** icon beneath any reply to create a real copy of the conversation up to that message instead of attaching a `Chat history` summary card.

![Forkly Hero](assets/hero.png)

## Why Forkly?

Paseo's default fork creates an empty draft tab with a `<chat-history-summary>` attachment on your first prompt. Forkly duplicates and truncates the provider's native session on disk under a fresh session ID, imports it directly into Paseo, mirrors your model, mode, thinking level, and provider options, and opens the forked chat right beside your original tab.

Forked chats are named cleanly as `<chat name> #n`, where `n` is the number of user messages included before the fork point (e.g., forking a 4-message chat `"API Redesign"` after message 3 creates `"API Redesign #3"`).

![Before and After](assets/before-after.png)

## Features

- **Overrides Paseo's native fork icon (Desktop & Web):** One click on the built-in fork symbol clones the conversation up to that exact reply.
- **Native escape hatch:** Hold **Option / Alt + click** on the fork icon to open Paseo's original fork menu anytime (e.g. for "Fork in a new workspace").
- **Unsupported providers untouched:** Chats on other providers automatically fall through to Paseo's default fork menu.
- **Mobile fallback:** Shows a compact **Forkly** composer pill with a turn picker on iOS and Android.
- **Slash command & Command Center:** Run `/forkly [message-number] [optional prompt]` or trigger **Forkly: native chat copy** via `Cmd+K` / `Ctrl+K`.

## Supported Providers

| Provider | Session Storage | Truncation |
| --- | --- | --- |
| **Antigravity** | `~/.gemini/antigravity-cli/conversations/*.db` | Exact user-step & metadata truncation + `.user_uploaded` preservation |
| **Pi** | `~/.pi/agent/sessions/*/*.jsonl` | Walks active `parentId` branch cleanly & trims dangling tool calls |
| **Codex** | `~/.codex/sessions`, `archived_sessions`, account-switcher homes | Exact turn truncation & writes active rollout under `sessions/YYYY/MM/DD` |
| **Claude Code** | `~/.claude/projects/*/*.jsonl` | Exact turn truncation & closes any unfinished `tool_use` blocks |

## Requirements

- Paseo `>=0.20.3` (daemon & app)
- Node `>=22.5` on the daemon host (for `node:sqlite`)

## Installation

Install directly from GitHub:

```bash
paseo plugin add git:iolmoapp/forkly
```

Or once approved in the Paseo plugin marketplace:

```bash
paseo plugin add iolmoapp/forkly
```

## License

MIT
