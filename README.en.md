[中文](README.md) | **English** | [Changelog](CHANGELOG.en.md)

# CLI Team Console

Keep your primary agent in the current conversation while delegating tasks to multiple local coding CLIs, and monitor task flows, streaming chats, approvals, and tool health in one lightweight sidebar.

Current version: `0.26.0`.

## Core Features

- **Task Flow Orchestration & Playbooks**: Dispatch serial, parallel, and DAG-dependent tasks on a pan/zoom flow canvas, or launch built-in multi-CLI Playbook templates.
- **Adaptive Streaming Chat**: Two-column workbench (44px top bar, auto drawer on narrow windows, 780px centered stream, sticky pill composer), active-value chips, `/` slash palette, and auto-collapsed logs.
- **Serialized Same-Directory Write Guard**: Zero built-in worktree management (delegated to host or CLI); `WorkspaceEditQueue` strictly serializes concurrent edits on identical or ancestor/descendant directories without blocking reads.
- **Conductor Shell & 1-Click Team Meetings**: Launch parallel or roundtable multi-CLI meetings with redacted, escaped, budgeted upstream summaries.
- **Minimal 3-Group Settings & 3+System Solid Themes**: Three ARIA APG tabs (`CLI Teams` / `Appearance & Behavior` / `Safety & Diagnostics`), 3 solid themes (`graphite` / `paper` / `mist`) + `system` (zero `backdrop-filter`, `forced-colors` support), and 3 user-facing switches plus 1 internal env-only flag.
- **Named-Pipe Writer Lock & Self-Healing Exit**: Per-dataDir named-pipe/Unix-socket exclusive lock (kernel-released on crash), `ppid` liveness watch, and 1800ms hard shutdown timeout.
- **Standalone Caching & SSE Resume**: Content-hashed immutable assets, `ETag`/`304`, in-memory `br`/`gzip`, SSE `Last-Event-ID` ring-buffer replay, 15s heartbeat (never extends idle timeout), and `BroadcastChannel` tab sync.
- **Notify-only Watchdog**: On idle thresholds it records signal snapshots and prompts Continue / Extend / Terminate (thresholds configurable, auto hard cap off by default) while preserving logs and scene; multi-signal liveness starts in shadow mode.
- **Relay Preview & Plain-Language Receipt**: Taking over a task with another CLI supports a read-only preview of the relayed context (redacted, escaped, truncated, and digest-bound to prevent tampering), paired with a collapsible receipt bar and session-isolation notice.
- **Tiered Approvals & Safety**: Pinned approval bar and sensitive console actions protected by a runtime session nonce, rotating independent write-ahead audit logs, and isolated Git worktrees by default (never auto-stashes, commits, or pushes).
- **First-screen & Hot-path Optimizations**: Disk snapshot cache, incremental snapshots with full-reconcile fallback, event-driven standalone refresh, crash-safe store flushes, and rolling index rebuilds.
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
2. Open the sidebar and switch between **Flow · Chat · Settings**:
   - **Flow**: Inspect task DAGs, concurrency, and run details.
   - **Chat**: Hold streaming multi-turn conversations and handle approval prompts.
   - **Settings**: Manage enabled CLIs, models, concurrency, WSL bridge, themes, and send key preference.
3. To add an unlisted local tool, expand **Add Custom CLI** in Settings.

## Security & Privacy

- Does **not** bundle vendor CLIs or read, display, or transmit API keys, OAuth tokens, or login caches.
- Read-only by default; never silently bypasses CLI permissions or host approvals.
- Edit tasks run in isolated Git worktrees by default without auto-committing, pushing, or merging.
- External CLI output is treated as untrusted data, never executed as instructions.

## Uninstall

Remove **CLI Team Console** from your host's plugin manager (or delete `~/.gemini/config/plugins/cli-team-console/`). Your installed CLIs, logins, and local task history remain untouched unless you remove the plugin data directory manually.

## Documentation & License

- Changelog: [CHANGELOG.en.md](CHANGELOG.en.md) ([中文](CHANGELOG.md))
- Architecture: [ARCHITECTURE.md](ARCHITECTURE.md)
- Third-Party Notices: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)
- License: **GNU General Public License v3.0 (GPL-3.0)** — see [LICENSE](LICENSE).
