[中文](ARCHITECTURE.md) | **English**

# Architecture Overview (`0.12.1`)

## Design Goals

- Keep a lightweight **MCP Server + MCP Apps UI** architecture with zero third-party runtime dependencies.
- Share one contract across task state, CLI subprocesses, install/update jobs, meetings, and UI rendering.
- Isolate host-specific concerns into thin manifest/adapter points so the core easily runs across Qoder, Antigravity, Claude Code, Codex, and generic MCP hosts.

## Module Boundaries

### `src/shared/` (Pure Contracts & Projections)

- `types.ts`: Shared contracts for config, tasks, events, approvals, install jobs, meetings, governance/adjudication fields, team members, avatars, and `FeatureFlags`.
- `features.ts`: Single registry (`FEATURE_SWITCHES`) for all 11 orthogonal fallback switches, `switchEnabled()`, `normalizeFeatureFlags()`, and `DEFAULT_FEATURE_FLAGS`.
- `cli-error.ts`: Allowlisted `parseCliInvocationError()`, category-derived `retryable` normalization, and human-readable error formatting.
- `meeting-order.ts`: Deterministic participant ordering, move/dedupe helpers, and `findOwnershipWriteFields()` isolation guard.
- `meeting-governance.ts` & `meeting-adjudication.ts`: Pure read-only governance view, quorum calculation, chair adjudication text parser, and read-only ADR Markdown generator (`buildMeetingAdr()`).
- `task-dag.ts`, `flow-projection.ts`, `flow-canvas.ts`: Deterministic DAG layering, cycle detection, dual read projections (DAG vs. legacy status) with shadow-compare diagnostics, and pure viewport/layout math for the SVG/DOM canvas.
- `team-members.ts`, `team-context.ts`, `avatars.ts`: Member allowlist normalization, frozen `memberSnapshot`, read-only context builder (redaction + budget truncation + non-instructional wrapping), and avatar filename/path validation.
- `providers.ts`: Single source of truth for the 17 built-in CLIs (`10 core + 7 optional`), referencing provider-specific modules under `src/providers/<id>/`.

### `src/server/` (MCP Server & Execution Runtime)

- `index.ts`: MCP stdio transport, immediate `stdin` readiness (`initialize` / `tools/list` / `resources/list` respond without waiting for store/meeting disk init), early `freezeDataDirInfo()`, and lightweight startup health probing only for missing/stale (>5m) enabled providers.
- `paths.ts`: Plugin root resolution (`CLI_TEAM_PLUGIN_ROOT`, `QODER_PLUGIN_ROOT`, or upward manifest probe for `dist/app.html` / `plugin.json` / `mcp_config.json` / `.mcp.json`) and process-wide frozen data directory resolution (`CLI_TEAM_DATA_DIR` → `QODER_PLUGIN_DATA` → `~/.qoder-cn` → XDG), including `models-cache.json`.
- `process-identity.ts` & `meeting-lease.ts`: Process identity (PID, start time, frozen data dir) and cross-process file lease (`.lease.json`, 15s TTL, 5s heartbeat, `wx` takeover lock, `.reclaim` mutex) for single-active-meeting coordination.
- `antigravity-policy.ts` & `acp-runner.ts`: Pure Antigravity permission policy builder (`strict` / `scoped` / `unrestricted`, temporary `--settings`, read-only global rules snippet) and Phase 2 `agy acp --stdio` NDJSON client with live `session/request_permission` bridging and deterministic Phase 1 fallback.
- `tools.ts`: MCP tool definitions (cached entry icons), validation, and dual host UI entrypoints (`qoder/ui` and `com.google.antigravity/ui` coexisting compatibly); `team_snapshot` conditional `sinceRevision` + `eventLimit`, and SWR-aware `team_provider_models` (`cachedOnly` / `force`).
- `tasks.ts`: Task queue, isolated Git worktree management, DAG cycle validation, streaming event logs, interactive approval writeback, lazy `.jsonl` loading on `detail()`/`send()`, and cross-process disk sync.
- `meetings.ts`: Multi-CLI meeting orchestrator (cross-process lease, frozen order, chair Phase 0 / rounds / Final adjudication, quorum, batched disk sync, serialized immutable-snapshot persistence, minutes file export, human review, read-only ADR export).
- `adapters.ts`, `models.ts`, `health.ts`, `process.ts`, `avatars.ts`, `config.ts`, `store.ts`, `skills.ts`, `roots.ts`, `ui.ts`: CLI invocation/parsing adapters, parallel SWR model discovery (`models-cache.json`, 10m TTL, 5s per-CLI timeout, 3m cooldown, skipping disabled/uninstalled CLIs during bulk refresh), cached version/asset/skill/UI assembly, Windows `which()` 60s cache + single-PowerShell deduplicated PATH refresh, and batched task loading without pre-reading `.jsonl` logs.

### `src/ui/` (Single-Page MCP App)

- `bridge.ts`: Standard MCP Apps `postMessage` JSON-RPC bridge (`ui/initialize`, `tools/call`, 25s read timeout, 45s write timeout).
- `app.ts`: Application state, adaptive `sinceRevision` snapshot polling (`eventLimit=20`, 1s active / 4s idle / paused when hidden), on-demand `team_task_detail` modal lazy loading, SWR model loading (`cachedOnly` first + batched background refresh of stale providers), manual-only update checks, session scoping, approval handling, theme/appearance switching.
- `components/flow.ts`, `meetings.ts`, `task-session.ts`, `settings.ts`: Zoomable DAG flow canvas, meeting discussion/governance/ADR UI, compact & modal streaming task session with inline approvals, and settings/installer/model/avatar panel.

## Data Flow

1. The lead agent calls `team_snapshot` to inspect configuration, providers, tasks, health, install jobs, meetings, and skills.
2. `team_delegate` creates a run and tasks (with optional `executionMode`: `serial` / `parallel` / `standalone`, `dependsOnIndexes`, `dependsOnTaskIds`, `worktree`).
3. `TaskManager` spawns each CLI with `shell: false`, parses structured/text streams into bounded event logs, and persists snapshots to disk.
4. The MCP App UI polls `team_snapshot` with `sinceRevision` and `eventLimit=20` (1s while active, 4s while idle); `Store.refreshFromDisk()` and `Meetings.refreshFromDisk()` check files concurrently in batches and return `{ unchanged: true, revision }` when nothing changed. Opening a full task session lazy-loads up to 400 historical events via `team_task_detail`.
5. Approval prompts transition tasks to `waiting_approval`; `team_approve` writes back to CLI stdin (or resolves ACP `session/request_permission`).
6. Meetings run sequentially per round via `MeetingManager`, write minutes to `<workspace>/meetings/` (resolved via explicit `cwd` → MCP `roots/list` → plugin data dir fallback; never server `process.cwd()`), and expose cross-process readback via `team_meeting_list` / `team_meeting_detail`.

## Host Integration Points

1. **Manifests & Launchers**:
   - Qoder: `.qoder-plugin/plugin.json` + `.mcp.json`
   - Antigravity: `.antigravity-plugin/` (`plugin.json`, `mcp_config.json`, `assets/logo.svg`) synced via `npm run sync:antigravity`
   - Claude Code: `claude-code-plugin/` (`.claude-plugin/plugin.json`, `.mcp.json`, `skills/cli-team/`)
   - Codex CLI: `codex-plugin/config.toml.example`
   - Generic MCP host: `node <REPO_ROOT>/dist/server.mjs` (or `package.json` `bin` `cli-team-console`)
2. **UI Metadata**: `ui://cli-team-console/dashboard.html` served with MIME `text/html;profile=mcp-app`; tool `_meta` declares both `qoder/ui` and `com.google.antigravity/ui` (`global` + `aux_pane`) entrypoints.
3. **Request Context**: Reads standard `host/request-context-v1`, `mcp/request-context-v1`, `host/turnContext`, and Qoder-compatible keys.

## Verification Commands

```sh
npm run check
npm run ui:check
npm run screenshot
npm run sync:antigravity
npm run package
```
