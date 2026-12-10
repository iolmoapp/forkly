Forkly replaces Paseo's summary-attachment chat fork with a true native copy of the conversation up to any message.

Instead of opening an empty draft chat with a Chat history attachment card on your first prompt, Forkly duplicates and truncates the underlying provider session up to the chosen user message, imports it into the same workspace as a new tab, mirrors the source agent's model, mode, thinking level, and provider options, and names the tab `<chat name> #n`, where `n` is the number of user messages prior to the fork point.

## How it works

Forkly overrides Paseo's built-in "Fork chat from here" icon beneath each reply on Desktop, Web, iOS, and Android for supported providers so tapping or clicking the fork icon forks immediately into a new tab in one step.

- Desktop and Web: click the fork icon to fork natively, or hold Option or Alt while clicking to open Paseo's original fork menu.
- iOS and Android: tap the fork icon to fork natively, or long-press it to open Paseo's original fork sheet. If a future mobile release blocks the built-in button override, Forkly falls back to a Forkly composer pill automatically.
- Unsupported providers fall through to Paseo's original fork menu unchanged.
- The `/forkly [message-number] [optional prompt]` slash command and Command Center action work on all platforms.

## Setup

No accounts, tokens, or external tools are required. Requires Paseo 0.20.3 or later on the daemon and app, and Node 22.5 or later on the daemon host (used for built-in SQLite support when cloning Antigravity conversations).

Supported providers:

- Antigravity (clones and truncates `~/.gemini/antigravity-cli/conversations/<sessionId>.db` and copies `.user_uploaded` attachments if present)
- Pi (walks the active `parentId` branch of `~/.pi/agent/sessions/*/*.jsonl` and drops unfinished trailing tool calls)
- Codex (clones and truncates rollout JSONL files from `~/.codex/sessions`, `archived_sessions`, and Paseo account-switcher Codex homes)
- Claude Code (clones and truncates `~/.claude/projects/*/*.jsonl` and closes any unfinished tool calls)

## Data, permissions, and limits

Forkly runs locally on the daemon host and makes no external network requests. Its build step runs `npm ci --omit=dev --ignore-scripts` to install `@getpaseo/client`.

To import cloned sessions and mirror model, mode, thinking option, and provider options (which the plugin SDK does not expose directly), the server handler reads `config.json` and `local-credential` from `$PASEO_HOME` and connects to the local daemon endpoint. Forked sessions are sent to the same model provider as the source chat when you continue them.

The built-in fork icon override relies on Paseo's internal `assistant-fork-menu-trigger` element and component props (via DOM capture on desktop and web, and via the shared `react/jsx-runtime` on iOS and Android). If a future Paseo release changes those internals, clicking the fork icon falls back cleanly to Paseo's built-in fork menu, and `/forkly` continues to work.
