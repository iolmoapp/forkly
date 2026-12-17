Forkly brings true native chat forking, universal Pi-style message rewind and editing, and pinned Context Start to Antigravity, Codex, Claude Code, OpenCode, and Pi in Paseo.

Instead of creating an empty draft chat with a Chat history attachment card, Forkly clones and truncates the underlying provider session up to any message, imports it into the same workspace, preserves attachments on all previous messages in the conversation, and keeps your currently selected harness, model, permissions mode, thinking level, and provider options.

## Native chat forking

Click or tap Paseo's built-in "Fork chat from here" icon beneath any reply on Desktop, Web, iOS, or Android to open a new peer tab containing the real conversation timeline up to that point, named `<chat name> #n` where `n` is the number of user messages prior to the fork point.

- Desktop and Web: click the fork icon to fork natively, or hold Option or Alt while clicking to open Paseo's original fork menu.
- iOS and Android: tap the fork icon to fork natively, or long-press it to open Paseo's original fork sheet.
- Multi-harness sessions: chats that switched harnesses multiple times deduplicate chunked or rejected timeline rows, recover prior session IDs from Paseo's stored `previousSessions`, align cutoff turns by native message ID or text, and preserve your currently selected harness, model, permissions, and thinking level (staging a provider switch in the composer when the target turn belongs to an earlier harness).
- Unsupported providers fall through to Paseo's original fork menu unchanged.
- The `/forkly [message-number] [optional prompt]` slash command and Command Center action work on all platforms.

## Universal rewind and edit

Forkly enables Paseo's native Rewind menu beneath every user message on Antigravity, Codex, and Claude Code across Desktop, Web, iOS, and Android. On Pi and OpenCode v2, active chats continue using Paseo's built-in in-place rewind first and automatically fall back to Forkly if the chat is hibernated, a message lacks a native ID, the target turn precedes a harness switch, or native rewind fails.

Click or tap the rewind icon under any user message and choose "Rewind conversation". Forkly truncates the matching provider session segment before that message (or starts a clean matching session on your currently selected harness when rewinding message 1), swaps the chat in place, deletes the pre-rewind Paseo agent so no archived copy is left behind, restores both the rewound message text and its attachments (uploaded images, files, issues, pull requests, reviews, and text attachments) into the composer, and preserves your currently selected harness, model, thinking level, and permissions instead of reverting to earlier turn settings.

## Pinned Context Start

Forkly adds a Context Start toggle button beside both the Rewind button (on user messages) and the Fork button (under assistant replies) on Desktop, Web, iOS, and Android. Selecting a Context Start button keeps model context for new messages strictly from that message onwards while leaving your full Paseo chat timeline visible and intact.

- Single-selection per session: only one Context Start button can be selected at a time in a chat. Clicking a different Context Start button moves the selection automatically; clicking the currently selected button again unselects it and restores full conversation context.
- Multi-harness resilient: works across sessions that switched harnesses multiple times, slicing Paseo's canonical timeline from the chosen user message or assistant reply onwards and automatically stripping Paseo's unfiltered switch handoff summary if you switch harnesses again while an anchor is active.
- Fork-safe backups: before resetting a provider's native session file to enforce the new context window, Forkly saves a one-time backup under `$PASEO_HOME/plugin-data/forkly/backups/` so earlier turns remain forkable even after context scoping.

## Setup

No accounts, tokens, or external tools are required. Requires Paseo 0.20.3 or later on the daemon and app, and Node 22.5 or later on the daemon host (used for built-in SQLite support when cloning Antigravity and OpenCode conversations).

Supported providers:

- Antigravity (clones, truncates, or resets `~/.gemini/antigravity-cli/conversations/<sessionId>.db` and copies `.user_uploaded` attachments from both default and shadow Antigravity brain directories)
- OpenCode (forks via the local OpenCode v2 HTTP service discovered from `service.json` or `PASEO_OPENCODE_SERVER_URL`, with direct SQLite fallback for `~/.local/share/opencode/opencode.db` v2 and v1 schemas; uses native Paseo rewind on active v2 chats with automatic Forkly fallback)
- Pi (walks the active `parentId` branch of `~/.pi/agent/sessions/*/*.jsonl` and drops unfinished trailing tool calls; uses native Paseo rewind on active chats with automatic Forkly fallback)
- Codex (clones, truncates, or resets rollout JSONL files from `~/.codex/sessions`, `archived_sessions`, and Paseo account-switcher Codex homes)
- Claude Code (clones, truncates, or resets `~/.claude/projects/*/*.jsonl` and closes any unfinished tool calls)

## Data, permissions, and limits

Forkly runs locally on the daemon host and makes no external network requests. Its build step runs `npm ci --omit=dev --ignore-scripts` to install `@getpaseo/client`.

To inspect full live agent settings, import cloned sessions, create clean rewound sessions on message 1, mirror model, mode, thinking option, and provider options (including syncing live settings after a native rewind via `fork.sync_settings`), refresh an agent session after applying a Context Start window (`daemon.refreshAgent`), and delete the replaced pre-rewind Paseo agent without leaving an archived copy (operations the plugin SDK does not expose directly), the server handler reads `config.json`, `local-credential`, and `agents/**/<agentId>.json` (`previousSessions`) from `$PASEO_HOME` and connects to the local daemon endpoint. After importing or creating a forked or rewound session, the server preserves full multi-harness history in `$PASEO_HOME/paseo.db` (copying pre-switch timeline rows and `provider_switch` markers before the active segment and moving Paseo's raw `<chat-history-summary>` handoff prompt into `providerPromptText` so the UI displays clean user messages without losing earlier segments), restores Paseo-persisted image and attachment metadata, original message timestamps, and clean `item.text` / `providerPromptText` separation onto active-segment `user_message` rows (so workspace file, folder, and quoted-message text attachments do not flatten into visible message text and also restore into the composer on rewind), tags the new agent with `forkly.sourceCreatedAt` and `forkly.sourceLastActivityAt` labels, and aligns `createdAt`, `updatedAt`, `lastUserMessageAt`, and prior `previousSessions` in its `$PASEO_HOME/agents/**/<agentId>.json` record so forking or rewinding keeps full history and does not register as brand-new recent activity in sidebars. Agent deletion is strictly scoped to the specific source agent ID that `fork.rewind` just replaced.

For Context Start, Forkly persists per-agent anchor state in `$PASEO_HOME/plugin-data/forkly/context-state.json`, saves one-time pre-reset session backups under `$PASEO_HOME/plugin-data/forkly/backups/`, registers an `agent.open.before` hook that appends the scoped conversation transcript to `appendSystemPrompt` only for agents with an active Context Start window, and registers an `agent.turn.after` hook to clean unfiltered provider-switch handoff summaries when a harness switch happens while an anchor is active. For OpenCode, the server reads the loopback URL and local password from `$XDG_STATE_HOME/opencode/service.json` (or `PASEO_OPENCODE_SERVER_URL`) to call the local OpenCode session fork API, falling back to local SQLite if no service is reachable. Forked, rewound, and context-scoped sessions continue talking to the same model provider as the source chat.

The built-in fork icon, rewind menu, Context Start toggle buttons, attachment restoration, and live control capture integrations rely on Paseo's internal component props and shared `react/jsx-runtime` (plus DOM capture on desktop and web). If a future Paseo release changes those internals, Paseo falls back cleanly to its default behavior and `/forkly` continues to work.
