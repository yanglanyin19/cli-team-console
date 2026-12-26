[中文](README.md) | **English** | [Changelog](CHANGELOG.en.md)

# CLI Team Console

Keep your primary agent in the current conversation while delegating tasks to multiple local coding CLIs, and monitor task flows, streaming chats, approvals, and tool health in one lightweight sidebar.

Current version: `0.25.0`.

## Core Features

- **Task Flow Orchestration & Playbooks**: Dispatch serial, parallel, and DAG-dependent tasks on a pan/zoom flow canvas, or launch built-in multi-CLI Playbook templates (Code Review Panel, Plan PK, Pipeline) with a shared Conclusion Card.
- **Adaptive Streaming Chat**: One adaptive layout with active-value chips (model/context/mode), first-time edit confirmation, a `/` slash palette (console built-ins, pass-through CLI commands, skill attach), and auto-collapsed system/tool logs.
- **Worktree Diff Review & Safe Local Merge**: Inspect read-only file-level Unified Diffs and conflict preflight (`merge-tree`) for edit worktrees; when opted in, supports guarded local `--no-ff` merge with backup refs, 24h revert undo, and confirmed worktree cleanup.
- **Strict Windows & WSL Isolation**: Enable and scan CLIs inside a WSL distro directly from Settings. Windows and WSL tools are grouped separately across Settings and Chat, with automatic working-directory pairing and cross-environment guards.
- **Conductor Shell & 1-Click Team Meetings**: The Chat header includes a Conductor Bar to pick a Conductor CLI and launch parallel or roundtable multi-CLI meetings; downstream workers and the synthesis task automatically receive redacted, escaped, budgeted read-only upstream summaries (decoupled from member views).
- **Unified Settings Center & Diagnostics**: A single Master-Detail settings hub (full ARIA `tablist/tab/tabpanel` single-panel switching + arrow-key navigation + cross-section instant search) with switches converged to 5 user-facing options (plus 1 internal env-only flag); includes `team_doctor` strict PII/credential redaction, preflighted updates, avatars, concurrency limits, custom CLIs, and OpenCode verifiable billing/context tiers.
- **Command Palette & Redacted Export**: A `Ctrl/Cmd+K` command palette fuzzy-switches views and themes (including four new material themes: liquid glass, frosted glass, parchment, prism), refreshes, opens settings sections and Diff; Chat/Task views add event-category filtering, per-file collapsible Diff, and a context water-level bar; one-click redacted session export (Markdown/JSON, generated entirely client-side).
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
