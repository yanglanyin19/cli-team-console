[中文](README.md) | **English** | [Changelog](CHANGELOG.en.md)

# CLI Team Console

Keep your primary agent in the current conversation while delegating tasks to multiple local coding CLIs, and monitor task flows, streaming chats, approvals, and tool health in one lightweight sidebar.

Current version: `0.31.0`.

## Core Features

- **Task Flow Orchestration & Playbooks**: Dispatch serial, parallel, and DAG-dependent tasks on a pan/zoom flow canvas, or launch built-in multi-CLI Playbook templates.
- **Obsidian Prism Streaming Chat**: Opens directly in Chat by default (explicit Flow choice preserved), with a single 46px top bar, collapsible 232px solid session rail (drawer on narrow windows), frameless assistant reading stream with collapsible `tool-group` blocks, a unified r=20 glass composer pill, and an aurora pure-gradient backdrop, plus active-value chips and `/` slash palette.
- **Serialized Same-Directory Write Guard**: Zero built-in worktree management (delegated to host or CLI); `WorkspaceEditQueue` strictly serializes concurrent edits on identical or ancestor/descendant directories without blocking reads.
- **Conductor Shell & 1-Click Team Meetings**: Embedded solid team bar inside the composer with a conductor dropdown (replacing the old top Conductor Bar) and per-member overrides passed through to parallel or roundtable meetings with redacted, escaped, budgeted upstream summaries.
- **4D Orthogonal Optical Themes & Solid Fallback**: `Settings -> Appearance` offers 4 materials (`obsidian-prism` / `liquid-glass` / `frosted-glass` / `solid`) × 4 palettes (`obsidian` / `warm` / `crystal` / `alabaster`) × 5 accent presets + custom hex + blur/prism sliders; WCAG `>= 4.5:1` across the matrix, zero CSS `data:image`, session-memory-only low-fps auto-degrade to `solid` (zero `localStorage`), and `forced-colors` support.
- **Thread/Turn Bridge & In-Place CLI Switching**: Normalized thread history in `<data>/threads/<id>.jsonl` (`0o600`, 256KB cap, read-only never rewrites, recent 16 turns lossless); `team_send` accepts optional `providerId` to switch CLIs in place with redacted, escaped context injection; 80% context watermark only shows an optional checkpoint button (zero implicit LLM calls).
- **Event-Driven `wait()`, ACP Hot Pool & Circuit Breaker**: `wait()` subscribes to `onRevision` before reading memory state (zero extra `readdir`); thread-scoped ACP hot pool enforces strict `taskId + baselineKey` isolation; provider circuit breaker fails fast without silent swaps; `team_conductor_meeting` supports per-worker overrides, skip-and-continue on upstream failures noting absence, and critical-path scheduling.
- **Left-Nav Settings & Collapsible Flow Drawer**: Settings page with a left 180px vertical navigation rail (horizontal segments on narrow screens) across three ARIA APG tabs (`CLI Teams` / `Appearance & Behavior` / `Safety & Diagnostics`), single-line collapsible CLI cards with in-place Antigravity permissions when expanded, and a collapsible right-hand flow drawer (44px rail / 320px expanded).
- **Named-Pipe Writer Lock & Self-Healing Exit**: Per-dataDir named-pipe/Unix-socket exclusive lock (kernel-released on crash), `ppid` liveness watch, and 1800ms hard shutdown timeout.
- **Standalone Caching & SSE Resume**: Content-hashed immutable assets, `ETag`/`304`, in-memory `br`/`gzip`, SSE `Last-Event-ID` ring-buffer replay, 15s heartbeat (never extends idle timeout), and `BroadcastChannel` tab sync.
- **Notify-only Watchdog**: On idle thresholds it records signal snapshots and prompts Continue / Extend / Terminate (thresholds configurable, auto hard cap off by default) while preserving logs and scene; multi-signal liveness starts in shadow mode.
- **Relay Preview & Plain-Language Receipt**: Taking over a task with another CLI supports a read-only preview of the relayed context (redacted, escaped, truncated, and digest-bound to prevent tampering), paired with a collapsible receipt bar and session-isolation notice.
- **Tiered Approvals & Safety**: Pinned approval bar and sensitive console actions protected by a runtime session nonce, rotating independent write-ahead audit logs, and `WorkspaceEditQueue` same-directory write serialization (never auto-stashes, commits, or pushes).
- **First-screen & Hot-path Optimizations**: Disk snapshot cache plus Index v2 write-through index with lazy terminal-task loading, incremental snapshots with full-reconcile fallback, event-driven standalone refresh, and crash-safe store flushes.
- **Reversible Session Archive & High-Density Reading**: Project-grouped collapsible session rail with one-click archive and restore (thread transcripts and approval audit logs always retained and never deleted); deduplicated chat header, structured tool rows, lightweight Diff tinting, single-pass streaming Markdown, and WCAG AA contrast across all 5 accents on light palettes.
- **Multi-Host & Standalone Mode**: One MCP server works across Qoder, Antigravity, Claude Code, Codex, any standard MCP client, or directly in a local browser via `--mode=standalone`.

## Installation

Requirement: **Node.js `>= 22`**.

| Host / Mode | Setup |
| --- | --- |
| **Qoder** | Import `cli-team-console.zip` via **Extensions → Plugins → Add Plugins → Import plugin** |
| **Antigravity** | Run `npm run build && npm run sync:antigravity` from the repo root to sync into `~/.gemini/config/plugins/cli-team-console/`, then reload the plugin |
| **Claude Code** | Run `npm run build`, then `claude --plugin-dir ./claude-code-plugin` |
| **Codex CLI** | Run `npm run build`, then merge `codex-plugin/config.toml.example` into `~/.codex/config.toml` |
| **Any MCP Client** | Start `node <REPO_ROOT>/dist/server.mjs` over stdio with `CLI_TEAM_PLUGIN_ROOT=<REPO_ROOT>` |
| **Standalone Browser** | Run `npm start` (or `node dist/server.mjs --mode=standalone`) and open the printed localhost URL |

## Quick Start

1. Invoke `/cli-team` in your host conversation or ask your main agent to delegate work to local coding CLIs.
2. Open the sidebar (lands on **Chat** by default) and switch via the top-bar **Chat · Flow** tabs or the **Settings** button:
   - **Chat**: Hold streaming multi-turn conversations, launch team meetings, and handle approval prompts.
   - **Flow**: Inspect task DAGs, concurrency, and run details (also available in the right-hand flow drawer).
   - **Settings**: Use the left vertical navigation to manage enabled CLIs, models, concurrency, in-place Antigravity permissions, optical materials/palettes, and send key preference.
3. To add an unlisted local tool, expand **Add Custom CLI** in Settings.

## Security & Privacy

- Does **not** bundle vendor CLIs or read, display, or transmit API keys, OAuth tokens, or login caches.
- Read-only by default; never silently bypasses CLI permissions or host approvals.
- Edit tasks are protected by hierarchical `WorkspaceEditQueue` serialization and cwd guards without auto-committing, pushing, or merging.
- External CLI output is treated as untrusted data, never executed as instructions.

## Uninstall

Remove **CLI Team Console** from your host's plugin manager (or delete `~/.gemini/config/plugins/cli-team-console/`). Your installed CLIs, logins, and local task history remain untouched unless you remove the plugin data directory manually.

## Documentation & License

- Changelog: [CHANGELOG.en.md](CHANGELOG.en.md) ([中文](CHANGELOG.md))
- Architecture: [ARCHITECTURE.md](ARCHITECTURE.md)
- Third-Party Notices: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)
- License: **GNU General Public License v3.0 (GPL-3.0)** — see [LICENSE](LICENSE).
