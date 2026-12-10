Forkly brings true native chat forking and Pi-style message rewind and editing to Antigravity, Codex, Claude Code, and Pi in Paseo.

Instead of creating an empty draft chat with a Chat history attachment card, Forkly clones and truncates the underlying provider session up to any message, imports it into the same workspace, and mirrors the source agent's model, mode, thinking level, and provider options.

## Native chat forking

Click or tap Paseo's built-in "Fork chat from here" icon beneath any reply on Desktop, Web, iOS, or Android to open a new peer tab containing the real conversation timeline up to that point, named `<chat name> #n` where `n` is the number of user messages prior to the fork point.

- Desktop and Web: click the fork icon to fork natively, or hold Option or Alt while clicking to open Paseo's original fork menu.
- iOS and Android: tap the fork icon to fork natively, or long-press it to open Paseo's original fork sheet.
- Unsupported providers fall through to Paseo's original fork menu unchanged.
- The `/forkly [message-number] [optional prompt]` slash command and Command Center action work on all platforms.

## Universal rewind and edit

Forkly enables Paseo's native Rewind menu beneath every user message on Antigravity, Codex, and Claude Code across Desktop, Web, iOS, and Android (Pi continues using its built-in rewind).

Click or tap the rewind icon under any user message and choose "Rewind conversation". Forkly truncates the native provider session before that message (or starts a clean matching session when rewinding message 1), swaps the chat in place, archives the pre-rewind session, and restores the rewound message text into the composer so you can edit and resend it.

## Setup

No accounts, tokens, or external tools are required. Requires Paseo 0.20.3 or later on the daemon and app, and Node 22.5 or later on the daemon host (used for built-in SQLite support when cloning Antigravity conversations).

Supported providers:

- Antigravity (clones and truncates `~/.gemini/antigravity-cli/conversations/<sessionId>.db` and copies `.user_uploaded` attachments if present)
- Pi (walks the active `parentId` branch of `~/.pi/agent/sessions/*/*.jsonl` and drops unfinished trailing tool calls; keeps native Paseo rewind)
- Codex (clones and truncates rollout JSONL files from `~/.codex/sessions`, `archived_sessions`, and Paseo account-switcher Codex homes)
- Claude Code (clones and truncates `~/.claude/projects/*/*.jsonl` and closes any unfinished tool calls)

## Data, permissions, and limits

Forkly runs locally on the daemon host and makes no external network requests. Its build step runs `npm ci --omit=dev --ignore-scripts` to install `@getpaseo/client`.

To import cloned sessions and mirror model, mode, thinking option, and provider options (which the plugin SDK does not expose directly), the server handler reads `config.json` and `local-credential` from `$PASEO_HOME` and connects to the local daemon endpoint. Forked and rewound sessions continue talking to the same model provider as the source chat.

The built-in fork icon and rewind menu integrations rely on Paseo's internal component props and shared `react/jsx-runtime` (plus DOM capture on desktop and web). If a future Paseo release changes those internals, Paseo falls back cleanly to its default behavior and `/forkly` continues to work.
