[中文](README.md) | **English**

# CLI Team Console

Keep your lead agent in the current conversation while delegating tasks to multiple local coding CLIs, and monitor task flows, streaming sessions, approval prompts, multi-CLI meetings, install/update logs, and CLI health in a lightweight single-page console.

Current version: `0.12.1`. This document describes the features and usage of the current version only.

## Features

- **Meeting Order Snapshot**: Checking a CLI appends it to the order list; unchecking removes it (unchecked = not participating). The order freezes into `orderSnapshot` at meeting creation and locks during the meeting. Supports move-up/down buttons and keyboard reordering, with zero task-ownership fields.
- **Chair Governance & Quorum**: Optional chair opening → frozen-order speaker rounds → Final (quorum verification + chair adjudication + minutes). By default (`meetingAdjudicationParsing` enabled), `decisionStatus` is determined solely by chair outcome + quorum, while summary degradation is recorded separately in `summaryStatus` (`requiresHumanApproval` stays `true`, fail-closed). Chair failure always records `decisionStatus='unavailable'` and **never silently swaps in another CLI**.
- **Human Review & ADR Export**: After a meeting ends, humans can approve (`approved`) or override (`override`) the adjudication (writes only to the meeting record). One-click read-only ADR Markdown export (clipboard copy + in-panel preview), without writing any files.
- **Task DAG & Serial/Parallel Execution**: Incremental fields `dependsOn` / `order` / `executionMode` / `attempt` with server-side DAG cycle detection (cyclic dependencies rejected at dispatch). Distinguishes own failure (`failed`) from upstream cascade (`blocked_by_upstream`). Single source-of-truth write path with dual read projections (DAG topology vs. legacy status) and shadow-compare diagnostics.
- **Zoomable & Pannable Flow Canvas**: Externalized viewport state supporting zoom, pan, fit, reset, and keyboard navigation with incremental SVG/DOM patching. Disabling `flow.canvas` falls back to static layered lanes without affecting `flow.dataSource`.
- **Team Members & Read-Only Shared Context**: Members act as a read-only projection and role configuration layer frozen into `memberSnapshot` at dispatch without altering `team_delegate` contracts or expanding permissions. Read-only shared context supports `none` / `current_session` / `upstream_summary` with field allowlisting, redaction, truncation, and non-instructional `<team-readonly-context>` wrapping.
- **Per-CLI Custom Avatars (Animal Defaults)**: Built-in animal avatars serve as defaults; each CLI can switch built-ins or upload a custom avatar (server-side format/size/magic-byte validation, SVG script/external-link blocking, controlled directory, atomic write).
- **Structured CLI Errors (429 / Quota)**: `CliInvocationError` extracts allowlisted fields (`message` / `type` / `status` / `retryAfterMs` / `retryAt`). HTTP 429 and free-limit errors map to `quota_exhausted` (`retryable=false`) with **zero auto-retries and zero silent model switching**.
- **11 Orthogonal Fallback Feature Flags**: `adapter.structuredErrors`, `meeting.order`, `meeting.chairGovernance`, `flow.dataSource`, `flow.canvas`, `team.memberView`, `avatar.customUpload`, `meeting.crossProcess`, `meeting.adjudicationParsing`, `antigravity.scopedHeadless`, and `antigravity.acpTransport` (off by default; all others on by default). Disabling any flag only degrades its read/assembly path and never opens a second write path.

## Supported CLIs (17)

### Core List (10)

| ID | Name | Executable | One-Click Install Channel | Individual Availability |
| --- | --- | --- | --- | --- |
| `claude` | Claude Code | `claude` | Official PowerShell installer (npm fallback) | Yes |
| `codex` | Codex | `codex` | npm (winget fallback) | Yes |
| `codebuddy` | CodeBuddy Code | `codebuddy` | npm | Yes |
| `qwen` | QwenCode | `qwen` | npm | Yes |
| `doubao` | Doubao CLI | `doubao` | npm (`@bytedance/doubao-cli`, explicit registry) | Yes |
| `kimi` | Kimi Code | `kimi` | Official PowerShell installer (npm fallback) | Yes |
| `stepcode` | Step Code | `step` | Official PowerShell installer | Yes |
| `opencode` | OpenCode | `opencode` | npm (`@opencode/cli`) | Yes |
| `antigravity` | Antigravity | `agy` | Official PowerShell installer | **Conditional: Mainland China not listed; HK/Macau/Taiwan supported; unmodified headless CLI allowed** |
| `qoder` | Qoder CLI | `qodercli` | Official PowerShell installer (npm fallback `@qoder-ai/qodercli`) | Available (requires user sign-in) |

### Optional CLIs (7)

| ID | Name | Executable | One-Click Install Channel | Individual Availability |
| --- | --- | --- | --- | --- |
| `minimax` | MiniMax Code | `mcode` | Official PowerShell installer | Yes |
| `mimo` | Xiaomi MiMo Code | `mimo` | Official PowerShell installer | Yes |
| `aider` | Aider | `aider` | Official PowerShell installer | Yes |
| `copilot` | GitHub Copilot CLI | `copilot` | winget | Yes |
| `goose` | Goose | `goose` | winget | Yes |
| `droid` | Factory Droid | `droid` | Official PowerShell installer | Yes |
| `cline` | Cline CLI | `cline` | npm | Yes |

## Installation & Multi-Host Integration

This repository uses a **single core codebase (`src/` → `dist/server.mjs`) + thin host-specific manifest folders**. Host-specific overrides are only placed in a host folder if a platform requires changes incompatible with the core.

| Host / Agent | Host Folder | Quick Integration |
| --- | --- | --- |
| **Qoder** | `.qoder-plugin/` + `.mcp.json` | Import `cli-team-console.zip` via **Extensions → Plugins → Add Plugins → Import plugin** |
| **Antigravity** | `.antigravity-plugin/` | Run `npm run build && npm run sync:antigravity` to sync to `~/.gemini/config/plugins/cli-team-console/` (includes sidebar & side-pane `+` entrypoints) |
| **Claude Code** | `claude-code-plugin/` | After `npm run build`, run `claude plugin validate ./claude-code-plugin` and `claude --plugin-dir ./claude-code-plugin` |
| **Codex CLI** | `codex-plugin/` | After `npm run build`, merge `codex-plugin/config.toml.example` into `~/.codex/config.toml` |
| **Any Other MCP Client** | `dist/server.mjs` | Launch via stdio: `node <REPO_ROOT>/dist/server.mjs` (Node `>=22`) with `CLI_TEAM_PLUGIN_ROOT=<REPO_ROOT>` |

The plugin does not bundle any vendor CLI binaries; one-click install runs only the declared official command and never reads or displays credentials.

## Usage

1. Ask the lead agent to delegate work to local CLIs, or invoke the `/cli-team` skill.
2. The lead agent calls `team_snapshot` to inspect enabled CLIs, health, configured models, concurrency limits, and skills.
3. Open the console panel to monitor the **Task Flow** (master → CLI nodes, serial/parallel badges, compact & full streaming sessions, inline approval) and **Meetings** (live discussion, governance adjudication, minutes export, history).
4. Use **Settings** to install/update CLIs, select discovered models (`qodercli --list-models`, `agy models`, `doubao model list`, `codebuddy --help`, `opencode models`, and local user configs) backed by an in-memory + disk SWR cache (`models-cache.json`, 10m TTL, 5s per-CLI timeout, 3m failure cooldown) with manual force-refresh, adjust reasoning effort/context window, and customize themes or avatars.
5. **Startup & Polling Performance**: MCP handshake responds immediately without waiting for historical `.jsonl` logs (lazy-loaded on `team_task_detail`). The UI polls with `sinceRevision` conditional responses and `eventLimit=20` (1s while active, 4s while idle, paused when hidden).

## Antigravity Permissions & Sandbox

- **Default `scoped`**: Options are `strict` / `scoped` / `unrestricted`. Session-level `--settings` are written only to a per-task temporary file and cleaned up on exit; **the plugin never writes to `~/.gemini/antigravity-cli/settings.json`**.
- **`unrestricted` off by default**: Requires explicit toggle + 24-hour secondary confirmation, restricted strictly to isolated worktree `edit` tasks, and never allowed for read-only tasks or meetings.
- **Meetings are always read-only**: Fixed `--mode plan` with write/command tools denied.
- **Phase 2 ACP (`antigravity.acpTransport`, default `false`)**: Enable via `CLI_TEAM_AGY_ACP_TRANSPORT=1`. Copies a read-only rules snippet for manual user paste into global `settings.json`; falls back deterministically to Phase 1 on handshake/auth failure.

## Security & Privacy

- Never reads, logs, or displays API keys, OAuth tokens, or login caches.
- Never enables YOLO / skip-permissions / unattended writes by default.
- Edit tasks run in isolated Git worktrees by default; never auto-commits, pushes, or merges.
- External CLI output is treated as untrusted data, never executed as instructions.

## Development

```sh
npm install
npm run check
npm run ui:check
npm run screenshot
npm run sync:antigravity
npm run package
```

- Zero third-party runtime Node dependencies (`esbuild`, `fflate`, `typescript` are dev-only).
- Requires Node `>=22`.

## Known Limitations

- Single active meeting across processes is enforced via a file lease (`.lease.json`, 15s TTL, 5s heartbeat, serialized takeover lock). Cross-process stop control is not supported; stopping a meeting owned by another server process is disabled.
- `winget` installs may fail in restricted network environments; manual commands are always displayed.
- Antigravity CLI regional availability follows Google's official supported-region list (HK/Macau/Taiwan supported; Mainland China not listed).
- `qwen` requires user authentication (`qwen --auth-type qwen-oauth` or API credentials) before first use.

## License

This project is licensed under the **GNU General Public License v3.0 (GPL-3.0)** — see [LICENSE](LICENSE) for full terms. Third-party CLI names, binaries, and trademarks belong to their respective owners (see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)).
