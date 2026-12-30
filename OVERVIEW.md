Forkly brings true native chat forking, universal Pi-style message rewind and editing, pinned Context Start, scheduled send with frozen account and execution settings, warm-cache awareness and live composer countdown, unified Context Window and quota tracking, and Pi-style Turn stats to Antigravity, Gemini (`antigravitly`), Codex, Claude Code, OpenCode, and Pi in Paseo.

Instead of creating an empty draft chat with a Chat history attachment card, Forkly clones and truncates the underlying provider session up to any message, imports it into the same workspace, preserves attachments on all previous messages in the conversation, and keeps your currently selected harness, model, permissions mode, thinking level, and provider options.

## Native chat forking

Click or tap Paseo's built-in "Fork chat from here" icon beneath any assistant reply on Desktop, Web, iOS, or Android to open a new peer tab containing the real conversation timeline up to that point, named `<chat name> #n` where `n` is the number of user messages prior to the fork point.

Forkly also adds a Fork button directly on every user message, placed between Rewind and Context Start (`Copy`, `Rewind`, `Fork`, `Context Start`). Clicking or tapping it forks the conversation in a single step strictly before that user message (or opens a clean matching session when forking message 1), leaves the original chat untouched, and pre-fills that user message's text and attachments into the new chat's composer so you can edit and send it immediately.

- Desktop and Web: click the fork icon to fork natively, or hold Option or Alt while clicking to open Paseo's original fork menu.
- iOS and Android: tap the fork icon to fork natively, or long-press it to open Paseo's original fork sheet.
- Multi-harness sessions: chats that switched harnesses multiple times deduplicate chunked or rejected timeline rows, recover prior session IDs from Paseo's stored `previousSessions`, align cutoff turns by native message ID or text, and preserve your currently selected harness, model, permissions, and thinking level (staging a provider switch in the composer when the target turn belongs to an earlier harness).
- Unsupported providers fall through to Paseo's original fork menu unchanged.
- The `/forkly [message-number] [optional prompt]` slash command and Command Center action work on all platforms.

## Universal rewind and edit

Forkly enables Paseo's native Rewind menu beneath every user message on Antigravity, Gemini, Codex, and Claude Code across Desktop, Web, iOS, and Android. On Pi and OpenCode v2, active chats continue using Paseo's built-in in-place rewind first and automatically fall back to Forkly if the chat is hibernated, a message lacks a native ID, the target turn precedes a harness switch, or native rewind fails.

Click or tap the rewind icon under any user message and choose "Rewind conversation". Forkly truncates the matching provider session segment before that message (or starts a clean matching session on your currently selected harness when rewinding message 1), swaps the chat in place, deletes the pre-rewind Paseo agent so no archived copy is left behind, restores both the rewound message text and its attachments (uploaded images, files, issues, pull requests, reviews, and text attachments) into the composer, and preserves your currently selected harness, model, thinking level, and permissions instead of reverting to earlier turn settings.

## Pinned Context Start

Forkly adds a Context Start toggle button beside both the Rewind button (on user messages) and the Fork button (under assistant replies) on Desktop, Web, iOS, and Android. Selecting a Context Start button keeps model context for new messages strictly from that message onwards while leaving your full Paseo chat timeline visible and intact.

- Single-selection per session: only one Context Start button can be selected at a time in a chat. Clicking a different Context Start button moves the selection automatically; clicking the currently selected button again unselects it and restores full conversation context.
- Multi-harness resilient: works across sessions that switched harnesses multiple times, slicing Paseo's canonical timeline from the chosen user message or assistant reply onwards and automatically stripping Paseo's unfiltered switch handoff summary if you switch harnesses again while an anchor is active.
- Fork-safe backups: before resetting any provider's native session (including OpenCode's local SQLite rows, saved as a JSON snapshot) to enforce the new context window, Forkly saves a one-time backup (mode `0600`) under `$PASEO_HOME/plugin-data/forkly/backups/` so earlier turns remain forkable, rewindable, and readable for Turn stats even after context scoping.

## Warm-cache awareness and live countdown

Forkly tracks provider prompt-cache windows locally (Anthropic, OpenAI, and Google, including Pi and OpenCode sessions routed to those vendors) and activates cache UI strictly while a session's prompt cache is warm. When a cache is cold, expired, or from a local or uncached endpoint (such as Ollama, LM Studio, or FreeLLMAPI), Forkly shows zero countdowns, zero warnings, and zero blocking UI.

- Live composer cache countdown: renders a compact tabular countdown pill immediately to the left of Paseo's Context Window ring only while the cache is warm, with hover details on desktop/web and a tap modal on mobile. The countdown disappears the instant you send a message, remains hidden while the agent is actively working, starts fresh right after the turn finishes, auto-clears at `0:00`, and reacts immediately to harness or model switches, forks, and rewinds (clearing on session-ID-keyed providers like Antigravity and Codex until a new post-fork reply completes, while preserving prefix-cached Claude Code, Pi, and OpenCode tail branches).
- Warm-cache-only break-even guidance: when staging a Context Start cut or full-context restore on a warm session, calculates break-even turns from kept and dropped tokens using each provider's write/read cache multipliers, displays a non-blocking high-ROI, moderate, or low-ROI hint, flags repeated cache-busting slices within the same active TTL window, and transitions cleanly to "Cache expired — 0 penalty" at `0:00`.
- Clean tool-call boundaries and static prefix pinning: aligns fork and Context Start slice boundaries so assistant tool calls are never orphaned from their matching tool results, and keeps static metadata at the top of `<forkly-active-context>` blocks.
- Configurable in Forkly settings: toggle warm-cache awareness on or off and override Anthropic (5m / 1h), OpenAI (5m / 30m / 12h / 24h), and Google (5m / 1h, plus 1.00x implicit or 1.25x Gemini 4 write pricing) cache profiles.

## Unified Turn stats and timeline polish

Forkly standardizes Turn stats popovers across Antigravity, Codex, Claude Code, OpenCode, and Pi into Pi's compact layout (`Model` with active thinking or effort level, `Speed`, `Elapsed`, `Model time`, `Tool time`, `TTFT` or `Average TTFT`, `Steps`, `Tokens`, `Cache` with green highlight at 50% or higher, and `Cost` when non-zero), working across live, historical, forked, and multi-harness sessions.

- Antigravity: reads per-step generation metadata, token counts, TTFT, streaming duration, and tool call execution intervals directly from `~/.gemini/antigravity-cli/conversations/<sessionId>.db` instead of showing only the model name.
- Gemini (`antigravitly`): reads per-turn timestamps, token counts, elapsed duration, step count, model label, and thinking effort directly from `$PASEO_HOME/plugin-data/antigravitly/sessions/<sessionId>.json` and displays single-account Gemini Web quota windows synchronized with Antigravitly's composer account switcher.
- Codex: extracts per-step token usage, cache hits, thinking effort, turn duration, TTFT, and tool execution intervals from rollout JSONL logs and surfaces the Turn stats button under every completed turn.
- Claude Code: enriches Paseo's live turn metrics with effort level, token generation speed, and tool execution time from `~/.claude/projects/*/<sessionId>.jsonl`, and reconstructs full Turn stats on replayed or forked sessions.
- OpenCode: aligns model labels (omitting provider prefixes and redundant default tags) and combines speed into Pi's single `Speed` row, with direct SQLite fallback for `~/.local/share/opencode/opencode.db`.
- Pi: preserves live Paseo Turn stats as-is and fills in native JSONL metrics if a forked or imported turn lacks persisted stats.
- Timeline action bar refinements: places the Copy button first to the left beside the timestamp beneath user prompts (followed by Rewind, Fork, and Context Start), formats timestamps as `DD/MM/YYYY HH:MM` (for example `18/12/2026 00:08`) beneath user messages and by default under assistant replies (revealing "Worked for ..." while hovering on desktop or tapping on mobile), and restores exact assistant completion timestamps on forked and rewound chats (plus live footer duration repair) so "Worked for ..." never drifts to import time.

## Unified Context Window display

Forkly standardizes Paseo's composer Context Window meter and popover across all five supported harnesses — including brand-new draft and zero-turn chats before the first message is sent — so every chat shows the same OpenCode-style top breakdown (`Context window`, `% used`, `<used> / <max> tokens`, `Tokens`, `Cache (last reply)`, and `Cost` when non-zero) backed by live usage and native session logs.

- Brand-new chats: renders the Context Window circle immediately inside new chat composers, updating the model context limit and provider quota card live as you switch harnesses or models before sending your first prompt.
- Subscription and free-credit quota section: displays Paseo's provider quota and reset bars below the Context Window breakdown for harnesses tied to subscriptions or credits (Antigravity, Codex, Claude Code, and OpenCode) with inline refresh support, while omitting subscription cards on Pi.
- Live Context Start awareness: pinning, moving, or clearing a Context Start anchor immediately recalculates the displayed context ring percentage, token count, `Tokens`, and `Cache (last reply)` to match the scoped context window before and after the next turn runs.

## Scheduled send

When enabled in Forkly settings ("Hold Send or Cmd/Ctrl+Enter to schedule", on by default), long-holding the Send button (desktop mouse hold or mobile touch hold) or pressing Cmd/Ctrl+Enter (Cmd/Ctrl+Shift+Enter when Paseo's send shortcut is Cmd/Ctrl+Enter) opens a Schedule send modal.

- Frozen execution settings: captures the exact harness, model, thinking level, access mode, provider options, and pinned Antigravitly account at schedule time. Starring a different Antigravitly account later does not alter a pending scheduled send.
- Quick presets and quota reset shortcut: offers quick relative presets (`+1m`, `+15m`, `+30m`, `+1h`, `+2h`, `Tomorrow 09:00`), a highlighted `Quota reset +1m` preset whenever the active Antigravitly or provider quota has an upcoming reset time, and custom date/time inputs.
- Persistent timer and inline management: stores pending schedules under `$PASEO_HOME/plugin-data/forkly/scheduled-sends.json` (mode `0600`), survives daemon restarts and system sleep/wake, surfaces pending sends with live countdowns plus `Send now` and `Cancel` controls inside the chat footer and Forkly settings, and sends a Paseo notification when a scheduled send fires or fails.

## Setup

No accounts, tokens, or external tools are required. Requires Paseo 0.20.3 or later on the daemon and app, and Node 22.5 or later on the daemon host (used for built-in SQLite support when cloning Antigravity and OpenCode conversations).

Supported providers:

- Antigravity (clones, truncates, or resets `~/.gemini/antigravity-cli/conversations/<sessionId>.db` and copies `.user_uploaded` attachments from both default and shadow Antigravity brain directories)
- Gemini (`antigravitly`, clones, truncates, or resets `$PASEO_HOME/plugin-data/antigravitly/sessions/<sessionId>.json` while preserving account binding, model, mode, and thinking level)
- OpenCode (forks via the local OpenCode v2 HTTP service discovered from `service.json` or `PASEO_OPENCODE_SERVER_URL`, with direct SQLite fallback for `~/.local/share/opencode/opencode.db` v2 and v1 schemas; uses native Paseo rewind on active v2 chats with automatic Forkly fallback)
- Pi (walks the active `parentId` branch of `~/.pi/agent/sessions/*/*.jsonl` and drops unfinished trailing tool calls; uses native Paseo rewind on active chats with automatic Forkly fallback)
- Codex (clones, truncates, or resets rollout JSONL files from `~/.codex/sessions`, `archived_sessions`, and Paseo account-switcher Codex homes)
- Claude Code (clones, truncates, or resets `~/.claude/projects/*/*.jsonl` and closes any unfinished tool calls)

## Data, permissions, and limits

Forkly runs locally on the daemon host and makes no external network requests. All warm-cache TTL, timestamp, and break-even calculations run locally using native session files and Paseo timeline metadata; warm-cache preferences are stored via Paseo's host plugin settings (`forkly-settings`). Its build step runs `npm ci --omit=dev --ignore-scripts` to install `@getpaseo/client`.

To inspect full live agent settings, import cloned sessions, create clean rewound sessions on message 1, mirror model, mode, thinking option, and provider options (including syncing live settings after a native rewind via `fork.sync_settings`), refresh an agent session after applying a Context Start window (`daemon.refreshAgent`), and delete the replaced pre-rewind Paseo agent without leaving an archived copy (operations the plugin SDK does not expose directly), the server handler connects to the local daemon endpoint via owner IPC from `$PASEO_HOME/worker-owner-endpoint.json` or `$PASEO_HOME/paseo.pid` (falling back to `config.json` and `local-credential` on older daemons) and reads `agents/**/<agentId>.json` (`previousSessions`) from `$PASEO_HOME`. After importing or creating a forked or rewound session, the server preserves full multi-harness and pre-Context-Start-reset history in `$PASEO_HOME/paseo.db` (copying pre-switch and pre-reset timeline rows, `provider_switch` markers, and remapped Context Start state onto the new agent's scope, moving Paseo's raw `<chat-history-summary>` handoff prompt into `providerPromptText` when crossing a harness switch, and hardlinking or copying any immutable pre-reset backup onto the new agent so earlier chat history, Context Start pins, Turn stats, and chained forks remain intact), restores Paseo-persisted image and attachment metadata, original message timestamps, and clean `item.text` / `providerPromptText` separation onto active-segment `user_message` rows (so workspace file, folder, and quoted-message text attachments do not flatten into visible message text and also restore into the composer on rewind), tags the new agent with `forkly.sourceCreatedAt` and `forkly.sourceLastActivityAt` labels, and aligns `createdAt`, `updatedAt`, `lastUserMessageAt`, and prior `previousSessions` in its `$PASEO_HOME/agents/**/<agentId>.json` record so forking or rewinding keeps full history and does not register as brand-new recent activity in sidebars. Agent deletion is strictly scoped to the specific source agent ID that `fork.rewind` just replaced.

For Context Start, Forkly persists per-agent anchor state in `$PASEO_HOME/plugin-data/forkly/context-state.json`, persists scheduled sends (including frozen harness/model/mode/thinking/account config and inline image attachments) in `$PASEO_HOME/plugin-data/forkly/scheduled-sends.json` (mode `0600`), saves one-time pre-reset session backups (mode `0600`) under `$PASEO_HOME/plugin-data/forkly/backups/` for all five supported providers — including a JSON snapshot of OpenCode's session rows before clearing `session_part`/`session_message` (or v1 `part`/`message`) in `opencode.db` — registers an `agent.open.before` hook that appends the scoped conversation transcript to `appendSystemPrompt` only for agents with an active Context Start window, and registers an `agent.turn.after` hook to clean unfiltered provider-switch handoff summaries when a harness switch happens while an anchor is active. For Turn stats (`fork.turn_metrics`) and Context Window data (`fork.context_window` and `fork.draft_context_window`), the server performs read-only local reads of the same provider session files (and pre-reset backups when present), reads local model context limits from `~/.pi/agent/models.json`, `~/.config/opencode/opencode.json`, and `~/.codex/config.toml` when available, and queries local daemon usage reports (`listUsageReports`, with manual refresh via `fork.refresh_usage`) without modifying session data. For OpenCode, the server reads the loopback URL and local password from `$XDG_STATE_HOME/opencode/service.json` (or `PASEO_OPENCODE_SERVER_URL`) to call the local OpenCode session fork API, falling back to local SQLite if no service is reachable. Forked, rewound, and context-scoped sessions continue talking to the same model provider as the source chat.

The built-in fork icon, rewind menu, Context Start toggle buttons, user prompt action bar ordering, `DD/MM/YYYY HH:MM` message timestamps, unified Turn stats injection, unified Context Window meter and usage card integration, attachment restoration, and live control capture integrations rely on Paseo's internal component props and shared `react/jsx-runtime` (plus DOM capture on desktop and web). If a future Paseo release changes those internals, Paseo falls back cleanly to its default behavior and `/forkly` continues to work.
