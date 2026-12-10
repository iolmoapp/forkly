Forkly replaces Paseo's summary-attachment chat fork with a true native copy of the conversation up to any message.

Instead of opening an empty draft chat with a Chat history attachment card on your first prompt, Forkly duplicates and truncates the underlying provider session up to the chosen user message, imports it into the same workspace as a new tab, mirrors the source agent's model, mode, thinking level, and provider options, and names the tab `<chat name> #n`, where `n` is the number of user messages prior to the fork point.

## How it works

On Paseo Desktop and Web, Forkly intercepts clicks on Paseo's built-in "Fork chat from here" icon beneath each reply for supported providers and forks immediately into a new tab in one click. Hold Option or Alt while clicking the fork icon to open Paseo's original fork menu instead. Unsupported providers fall through to Paseo's original fork menu unchanged.

On iOS and Android, Forkly provides a Forkly composer pill that opens a message picker for any turn in the chat. The `/forkly [message-number] [optional prompt]` slash command and the Command Center action work on all platforms.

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

The built-in fork icon override on desktop and web relies on Paseo's internal `assistant-fork-menu-trigger` element and React fiber metadata. If a future Paseo release changes those internals, clicking the fork icon falls back cleanly to Paseo's built-in fork menu, and `/forkly` continues to work.
