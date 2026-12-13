[中文](README.md) | **English** | [Changelog](CHANGELOG.en.md)

# CLI Team Console

Keep your primary agent in the current conversation while delegating tasks to multiple local coding CLIs, and monitor task flows, streaming chats, approvals, and tool health in one lightweight sidebar.

Current version: `0.19.5`.

## Core Features

- **Task Flow Orchestration**: Dispatch serial, parallel, and DAG-dependent tasks with a pan/zoom flow canvas and live progress tracking.
- **Clean Streaming Chat**: Multi-turn graphical chat with per-turn model/mode overrides, configurable send shortcut (`Enter` to send / `Shift+Enter` for newline by default), and auto-collapsed system/tool logs.
- **Strict Windows & WSL Isolation**: Enable and scan CLIs inside a WSL distro directly from Settings. Windows and WSL tools are grouped separately across Settings and Chat, with automatic working-directory pairing and cross-environment guards.
- **Minimal Settings & Health Management**: Shows only installed and enabled CLIs by default while keeping secondary sections collapsed; supports health checks, updates, custom avatars, themes, concurrency limits, and custom CLIs.
- **Tiered Approvals & Safety**: Pinned approval bar for user confirmation, independent audit logging before execution, and isolated Git worktrees by default for edit tasks (never auto-commits or pushes).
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
| **Standalone Browser** | Run `node dist/server.mjs --mode=standalone` and open the printed localhost URL |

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
