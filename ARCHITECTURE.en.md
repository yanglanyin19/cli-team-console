[中文](ARCHITECTURE.md) | **English**

# Architecture Overview (`0.19.5`)

## Goals

- Keep a lightweight MCP Server + MCP Apps UI architecture with no third-party runtime Node dependencies.
- Share one contract across task state, CLI subprocesses, install/update jobs, and UI rendering.
- Isolate host-specific concerns in a small number of adapter points.
- Keep multi-CLI discussion host-led: the plugin dispatches tasks, supervises progress, and returns results.

## Module Boundaries

### `src/shared/` — Pure Contracts and Projections

- `types.ts`: Shared config, task, event, approval, install-job, theme, member, and avatar contracts, including `ChatSendKey`, `WslBridgeConfig`, `CliInvocationError`, and `FeatureFlags`.
- `features.ts`: The single registry of fifteen orthogonal fallback switches, plus `switchEnabled()`, `normalizeFeatureFlags()`, and `DEFAULT_FEATURE_FLAGS`.
- `cli-error.ts`: Allowlisted parsing and truncation, normalization, headlines, descriptions, and retry-after formatting.
- `task-dag.ts`: Deterministic DAG layering, cycle detection, `IMPLICIT_ROOT_LANE`, and `CYCLIC_LANE`.
- `flow-projection.ts`: DAG and legacy read projections, switch-aware selection, shadow comparison, and legacy status ranking.
- `flow-canvas.ts`: Viewport state, normalization, anchored zoom, pan, fit, keyboard navigation, and deterministic layout.
- `team-members.ts` / `team-context.ts`: Member normalization, permission guards, frozen member snapshots, briefs, and read-only context export with redaction, budget truncation, and non-instructional wrapping.
- `avatars.ts`: Avatar normalization, built-in ID resolution, and path/filename validation.
- `providers.ts`: The single catalog for 17 built-in CLIs, including executables, install/update/detection commands, model discovery, colors, groups, headless arguments, and individual-availability notices.

### `src/server/` — MCP Server and Execution Runtime

- `index.ts`: MCP stdio transport, request dispatch, host-context resolution, and non-blocking startup. The data directory is frozen early and stdin is listened on immediately, so `initialize`, `tools/list`, and `resources/list` do not wait for Store initialization.
- `paths.ts`: Plugin-root and data-directory resolution. `freezeDataDirInfo()` resolves once at startup for Store, process identity, and model cache.
- `process-identity.ts`: Server process identity and the latest request session ID for diagnostics and logs.
- `features.ts`: Environment-backed switch reads; effective values are exposed through `team_snapshot.features`.
- `antigravity-policy.ts`: Pure permission policy assembly, including sandbox detection, temporary session `--settings`, built-in deny rules, extra allow-rule validation, the `unrestricted` gate, and read-only global rule snippets.
- `acp-runner.ts`: NDJSON client for `agy acp --stdio` with a generation-aware, per-session hot-reuse state machine, handshake, session updates, live permissions, cancellation, baseline-change rebuilds, and process-tree cleanup. The task layer falls back deterministically to Phase 1 on failure.
- `tools.ts`: MCP tool definitions and validation, conditional compact snapshots, event limits, task details, model discovery, asset reads, UI resource listings, and the `team_chat_resources` / `team_chat_close` session-resource tools.
- `tasks.ts`: Task queue (global `1–32`, per-provider `1–16` default `2`), concurrent `preferContinue` disabling, `scopePaths` overlap and post-run cross-modification alerts, process startup, event streaming, approvals, DAG validation, member brief/context assembly, worktree management, and cross-process disk synchronization.
- `concurrency-guard.ts`: Pure helpers for process liveness checks, edit `scopePaths` overlap detection, and `modifiedFiles` cross-modification matching.
- `adapters.ts`: CLI argument construction and output parsing. Generic text CLIs reuse catalog `promptArgs`; structured error parsing is gated by `adapter.structuredErrors`.
- `avatars.ts`: Controlled custom-avatar storage, mtime-cached portable pocket (`avatars/<cli>.<ext>`) hot loading, and PNG/JPEG/WebP/SVG/GIF server-side safety validation, gated by `avatar.customUpload`.
- `health.ts`: Version, authentication, quota, and update probes; install/update job state and streamed lines; broken-launcher detection; Python interpreter resolution.
- `models.ts`: Read-only model discovery with an in-memory + disk SWR cache, `cachedOnly` fast path, and `force` rescan.
- `config.ts`: Defaults, provider catalog mapping, patch validation, and filtering of providers outside the catalog.
- `store.ts`: Config, task, run, and health persistence with startup single-writer lock (`writer.lock.json`), fail-closed recovery guard keyed by `ownerPid`/`ownerStartTime` (active peer tasks are never killed; a second live process enters read-only mode), revision increments, per-task serialized write queues, batched flushes, and lazy loading of `.jsonl` history.
- `assets.ts` / `ui.ts`: Image DataURLs, self-contained UI HTML, and on-demand MCP resource reads.
- `skills.ts`: Builtin and trusted skill catalogs remain compatible. The dual-source catalog adds host and target-or-enabled CLI global skills under the strict `skills/*/SKILL.md` boundary, with subdirectory, file, realpath, and symlink checks.
- `mcp-discovery.ts`: Pure read-only MCP discovery from allowlisted configs. It emits safe source labels and credential-free JSON snippets, with no writes or subprocesses.
- `process.ts`: Windows shims, Node entrypoints, process-tree management, and streaming command execution with cached `which()` and deduplicated PATH refresh.
- `roots.ts`: Client roots capability tracking and `roots/list` response handling for host context.

### `src/ui/` — Single-Page MCP App

- `bridge.ts`: MCP Apps postMessage JSON-RPC bridge.
- `app.ts`: Application state, **Flow · Chat · Settings** primary navigation, debounced refresh, `sinceRevision` polling with `eventLimit=20`, task-detail lazy loading, model cache handling, approvals, and theme application.
- `components/flow.ts`: Lead node, task cards, provider status, DAG/legacy read projections, and zoomable/pannable canvas. Numeric indicators use `is-tabular`, and running indicators remain static.
- `components/chat.ts`: Incremental controller for the standalone Chat tab. It submits per-turn overrides, surfaces resume/hot-reuse state, reuses sticky approvals and the sole task dispatch channel, and preserves composer focus across polls.
- `components/task-session.ts`: Compact session, full-session dialog, inline approvals, scroll preservation, and permission warnings. ACP rule-denial warnings deep-link to the read-only rules area in Settings.
- `components/shared.ts`: Shared status pills, avatar fallback, phase rail, and common UI primitives. Status pills do not use pulse animations.
- `components/settings.ts`: Providers, install/update logs, models, themes, assets, custom CLIs, team members, and the Antigravity permission editor. Regular fields share debounced auto-save; provider cards and advanced permission areas expand on demand.
- `model.ts`: Snapshot normalization, session scope, provider ordering, install-job normalization, structured errors, and switch normalization.
- `theme.ts` / `assets.ts`: Theme presets, custom colors, built-in animal avatars, and safe asset resolution.

## Settings Persistence and UI Accessibility

- **Regular-field persistence**: model, reasoning effort, context window, theme, and color fields share a debounced save queue. Saved values affect later dispatches only and never rewrite frozen snapshots on running or completed tasks.
- **Provider-card hierarchy**: each card has at most one primary action; secondary actions move into the `…` menu. The avatar editor is collapsed by default to reduce visual noise beside streaming tasks.
- **Antigravity permission hierarchy**: **Advanced Permissions & ACP** is collapsed by default and contains a `strict` / `scoped` / `unrestricted` segmented selector. `unrestricted` requires explicit confirmation. Extra allow rules and ACP global rule snippets retain manual saving or merging and do not enter the regular auto-save queue.
- **ACP denial deep link**: `task-session.ts` renders a static warning for `acp_rule_denied`. Its copy action calls `app.openAntigravityAcpSnippet()`, which sets `settingsOpenAgySnippet = true` and opens Antigravity provider settings; the settings component then expands the read-only ACP rules area.
- **Streaming readability**: `flow.ts` and `task-session.ts` add `is-tabular` to durations, percentages, event counts, token estimates, rounds, attempts, and zoom scale. Status pills in `shared.ts`, session status dots, and lead running markers use static colors and shapes rather than continuous pulses.
- **Accessibility and responsiveness**: text targets at least the WCAG AA 4.5:1 contrast ratio. Below 360px container width, toolbars, cards, and actions wrap or stack. Decorative status icons are hidden from assistive technology, while text labels convey status.

## Data Flow

1. The lead agent calls `team_snapshot` for configuration, providers, tasks, health, install jobs, and skills.
2. `team_delegate` creates a run and tasks with session ID, model, reasoning effort, context window, dependencies, and an optional member snapshot.
3. `TaskManager` starts each CLI with `shell: false`, parses stdout/stderr, and writes bounded events to task and log queues.
4. The UI polls with `sinceRevision` and `eventLimit=20`; the server compares disk changes in batches and returns `{ unchanged: true, revision }` when nothing changed.
5. Opening a full session renders the snapshot tail first, then calls `team_task_detail` on demand for complete history.
6. **Tiered Approval & Audit Store**:
   - Pending prompts pass through fail-closed classification in `src/server/approval-policy.ts` (`low_risk` / `high_risk`) into a multi-slot `pendingApprovals` queue;
   - The host agent submits first-line review via `team_host_review_approval` (`actor: "host"` enforced server-side): low-risk in-workspace requests may be allowed, while high-risk/out-of-scope allow attempts are blocked by an unbypassable server guard and must be denied or escalated (`escalate`) with a Chinese risk assessment;
   - Console single-item (`team_approve`) and digest-checked batch approval (`team_approve_batch`) are restricted to `appOnlyMeta` (`actor: "user"`), strictly enforcing **persist `<data>/audit/approvals.jsonl` first → then write to CLI stdin or ACP** (if audit persistence fails, approval never fires).
7. Install/update jobs return immediately and stream output into `job.lines`; the UI refreshes through snapshots.
8. Settings reads model cache and local configuration first, then refreshes stale providers in background batches; update checks are manual.
9. `team_snapshot.scheduler` reports real `maxParallel` (`1–32`), `maxParallelPerProvider` (`1–16`, default `2`), `activeByProvider`, active cwds, same-cwd lock waits, and single-writer read-only fallback (`readOnlyMode`/`readOnlyReason`); tasks carry independent `instanceNumber`, `ownerPid`/`ownerStartTime`, optional `scopePaths`, and worktree `modifiedFiles`/`crossModifiedFiles` alerts from `listWorktreeChangedFiles()`.
10. Chat Tab messages pass through incremental validation and override normalization in `chat.ts`, then enter the same underlying dispatch path as `team_delegate` / `team_send`. Approvals still use the same audit queue and remain pinned in the UI.
11. The ACP runner tracks generation and baseline state per session. It hot-reuses an unchanged session, rebuilds after baseline changes, and releases resources through `team_chat_close`.
12. Dual-source skill discovery and MCP discovery are read-only: skills scan only strict global subdirectories, while MCP returns sanitized summaries from allowlisted configs.

## CLI Chat Tab and Per-Session ACP Reuse

- **Incremental control**: `chat.ts` owns conversation state, per-turn override validation, summary-continuation labels, and resource lifecycle. Task creation, cancellation, approvals, and persistence remain in existing modules.
- **One underlying channel**: Graphical chat does not assemble a second CLI launch path or write approval results directly. It reuses unified dispatch and approval channels so Flow and Chat stay consistent.
- **Per-turn overrides**: `model`, `reasoningEffort`, `contextWindow`, `skillIds`, and `mode` apply only to the current turn. Models and skills still use existing catalog and path-boundary validation.
- **Transparent continuation**: Native resume and summary continuation are recorded and displayed separately. Summary continuation is labeled explicitly and never fabricates a native session identifier.
- **ACP state machine**: `generation` identifies the reusable session incarnation. Handshake, active, awaiting-approval, closed, and rebuild states are explicit. A baseline change invalidates the old generation, and the next message is accepted only after a successful rebuild.
- **Approvals and resources**: The approval bar stays pinned without changing the approval flow. `team_chat_resources` exposes the session-resource view, and `team_chat_close` closes and releases per-session ACP resources.

## Dual-Source Skill and Read-Only MCP Discovery Boundaries

- **Compatible skill catalogs**: `builtinSkillCatalog`, `trustedSkillCatalog`, `fullSkillCatalog`, and `skillCatalogEntries` retain their builtin/trusted semantics. Only `dualSourceSkillCatalog` adds host/CLI global sources.
- **Strict global skill paths**: Only `<real-skills-root>/<single-subdir>/SKILL.md` is accepted. The relative path must contain exactly two segments with an exact-case `SKILL.md` filename. Nested paths, sibling files, symlinks, and realpath escapes are rejected.
- **CLI targeting**: An explicit `providerId` selects one CLI; otherwise enabled CLIs are combined. Host roots always scan only the fixed `skills` subdirectory, never the parent config directory.
- **MCP allowlist**: Only Antigravity, Qoder, Qoder CN, Claude Code top-level `mcpServers`, and deduplicated workspace `.mcp.json` files are read. Config paths containing symlinks are skipped.
- **Credential-free MCP snippets**: Environment variables and headers retain keys only; URLs lose userinfo, query strings, and fragments; commands retain only the basename; sensitive flags, `KEY=VALUE`, token prefixes, and long high-entropy arguments are redacted. Unknown sensitive fields are dropped.

## Host-Led Multi-Round Discussion Protocol

The protocol is orchestrated by the host agent.

1. **Parallel read-only first round**: the host splits the topic into clear questions and delegates read-only tasks with `team_delegate`; each CLI returns conclusions, evidence, assumptions, risks, and open questions.
2. **Host synthesis**: the host extracts consensus, disagreements, and evidence gaps into cross-review material.
3. **Second and third rounds**: the host uses `team_send` to ask relevant CLIs to respond, revise, or maintain their positions with reasons.
4. **Final host summary**: the host reports the topic, consensus, unresolved disagreements and dissents, risks and unknowns, recommendations, and next steps. Open dissent and risks are preserved.

An existing user-local `meetings/` directory remains in place. It is not deleted or migrated, and the protocol does not depend on or rewrite its historical records.

## Task Dependencies and Flow Projections

- Incremental fields: `dependsOn: string[]`, optional `order`, `executionMode: 'serial' | 'parallel' | 'standalone'`, and `attempt`.
- Own failure (`failed`) is distinct from upstream cascade (`blocked_by_upstream`).
- Writes and reads perform DAG cycle detection; dispatch rejects cycles and the UI shows a `cyclic` diagnostic lane.
- Task facts have one write path. DAG and legacy projections both read those facts; differences are shadow-compare diagnostics only.
- Historical tasks without dependencies and independently dispatched tasks use `implicit_root`, without fabricating status-based causality.
- Disabling `flow.dataSource` selects `legacyStatusProjection()` without changing writes or incremental fields.

## Flow Canvas

- Viewport state is externalized as `FlowViewport` (`x`, `y`, `scale`, `userAdjusted`) and calculated by pure functions.
- Interactions include wheel/pinch anchored zoom, pointer pan, fit, reset, directional keyboard navigation, and node focus.
- Rendering uses incremental native SVG/DOM patches; stable layouts keep existing nodes in place and suppress full-page redraws during interaction.
- Disabling `flow.canvas` falls back to static layered lanes without changing `flow.dataSource` or task writes.

## Team Members and Read-Only Context

- `TeamMember` is a read-only projection and role layer; dispatch freezes an immutable `MemberSnapshot`.
- `team_delegate` inputs, session management, `providerId` ownership, and status writeback remain unchanged; `memberId` resolves only to `providerId`.
- Context Builder supports `none` / `current_session` / `upstream_summary` with allowlisting, secondary redaction, character/token budgets, and non-instructional wrapping.
- Disabling `team.memberView` omits member snapshots, briefs, and context, and returns the UI to provider-only view.

## Custom Avatars

- Each CLI can select a built-in avatar or upload a custom one using `avatar: { source, builtinId?, customFile?, contentHash?, updatedAt? }`.
- Server validation covers format allowlists, magic bytes, MIME, extension, size, and pixel limits; SVG scripts, event attributes, dangerous protocols, external links, and embedded documents are rejected.
- Writes use a controlled directory, server-forced naming, atomic replacement, and old-file cleanup.
- The UI always uses `<img>` with fallback order custom → provider animal → global animal → text badge.
- Custom avatars prefer MCP `resources/read` (`ui://cli-team-console/avatar/<file>?v=<hash>`) and fall back to `team_avatar_read` when the host does not support resources or the read fails; standalone `/rpc` reuses the same `resourcesReadResult`.
- Disabling `avatar.customUpload` rejects uploads and keeps saved custom configuration read-only.

## Capability Matrix, Two-Stage Fallback & Cancellation

- **Capability matrix (`src/shared/capabilities.ts`)**: Shared single source of truth for per-CLI `reasoningEfforts` and `contextWindows` consumed by adapters and settings UI; `config.ts` preserves incompatible saved values instead of silently clearing them, while UI renders an explicit warning.
- **Two-stage explicit fallback**: (1) `resolveEffortDegradation` / `resolveContextDegradation` perform nearest safe fallback at dispatch/ACP preference time and emit auditable `degradedParams` events (no longer silently dropping `minimal`); (2) at runtime, if startup fails on allowlisted argument errors before any `tool` or assistant output side effect occurs, a single optional-param-stripped retry runs without ever switching models.
- **MCP cancellation**: `src/server/index.ts` tracks active `tools/call` requests with `AbortController` and consumes `notifications/cancelled`, propagating `AbortSignal` into `team_wait` and batched health/update probes.

## Structured CLI Errors

- Parsing priority is `error.message` → safely parsed `error.response.body` → `extractText` → readable fallback.
- It extracts `error.type`, `error.status`, and `error.retryAfterMs`, and derives `retryAt`.
- HTTP 429, `provider.free-limit`, and `FreeUsageLimitError` map to `quota_exhausted` with `retryable=false`; adapters never retry automatically or silently switch models.
- Only allowlisted fields enter `CliInvocationError`, truncated to 500 characters; headers, credentials, and raw response bodies are never forwarded.
- Disabling `adapter.structuredErrors` keeps basic error text while preserving zero-retry and no-silent-model-switch guarantees.

## Orthogonal Fallback Switches

Fifteen switches are declared in `src/shared/features.ts`. The server reads environment values on each call and exposes effective values through `team_snapshot.features`. Disabling a switch only degrades its read or assembly path and never opens a second write path. The six hot-path switches are off by default; decided: they stay off and must not be enabled early until the real-CLI first-probe p95 and firstSnapshot metrics are met under the original definitions and accepted.

| Switch | Snapshot Field | Environment Variable | Fallback |
| --- | --- | --- | --- |
| `adapter.structuredErrors` | `adapterStructuredErrors` | `CLI_TEAM_ADAPTER_STRUCTURED_ERRORS` | Basic error text; no retries or silent model switching |
| `flow.dataSource` | `flowDataSource` | `CLI_TEAM_FLOW_DATA_SOURCE` | Legacy status read projection; writes and incremental fields unchanged |
| `flow.canvas` | `flowCanvas` | `CLI_TEAM_FLOW_CANVAS` | Static layered lanes; interactive rendering disabled; `flow.dataSource` unchanged |
| `team.memberView` | `memberView` | `CLI_TEAM_MEMBER_VIEW` | Provider-only view; no member snapshot, brief, or context |
| `avatar.customUpload` | `avatarCustomUpload` | `CLI_TEAM_AVATAR_CUSTOM_UPLOAD` | Built-in animal avatars only |
| `antigravity.scopedHeadless` | `antigravityScopedHeadless` | `CLI_TEAM_AGY_SCOPED_HEADLESS` | No session `--settings`; keep `--mode`/`--effort`/`--add-dir` and soft-deny diagnostics |
| `antigravity.acpTransport` | `antigravityAcpTransport` | `CLI_TEAM_AGY_ACP_TRANSPORT` | Off by default; Phase 1 headless, or ACP with deterministic Phase 1 fallback |
| `health.probeCache` | `healthProbeCache` | `CLI_TEAM_HEALTH_PROBE_CACHE` | Off by default; when on, health results carry live/cache/stale-cache and cachedAt with exponential backoff after failures |
| `store.idleSkipScan` | `storeIdleSkipScan` | `CLI_TEAM_STORE_IDLE_SKIP_SCAN` | Off by default; when on, a single writer skips the full tasks disk scan when nothing changed externally; read-only instances still scan |
| `event.frameCoalesce` | `eventFrameCoalesce` | `CLI_TEAM_EVENT_FRAME_COALESCE` | Off by default; when on, message/raw output is coalesced in 24ms frames; terminal states, approvals, errors, and cancellations are persisted immediately |
| `capability.negotiation` | `capabilityNegotiation` | `CLI_TEAM_CAPABILITY_NEGOTIATION` | Off by default; when on, unsupported parameters (for example on opencode) are explicitly recorded in degradedParams |
| `startup.snapshotPrebuild` | `startupSnapshotPrebuild` | `CLI_TEAM_STARTUP_SNAPSHOT_PREBUILD` | Off by default; when on, initialize waits for the startup snapshot prebuild and the first team_snapshot returns the cold-built snapshot; the cost moves to startup and end-to-end cold start time is not reduced |
| `task.watchdog` | `taskWatchdog` | `CLI_TEAM_TASK_WATCHDOG` | Off by default; when on, abnormal headless exits or long silent periods clean up the process group and preserve partial output; recovery tools only declare appOnly metadata and model-side hiding depends on the host; no automatic model switch, permission widening, or approval; when off, error text keeps the legacy path |
| `wsl.cliBridge` | `wslCliBridge` | `CLI_TEAM_WSL_CLI_BRIDGE` | Off by default; when on, CLIs inside WSL distros can be probed and executed; only distro-local absolute paths are accepted and /mnt hits are rejected; WSL + worktree is fail-closed |
| `session.t3Layout` | `sessionT3Layout` | `CLI_TEAM_WORKBENCH_LAYOUT` | Off by default; when on, the chat view becomes a three-column workbench with a read-only inspector that collapses on narrow containers; when off, the single-column layout is kept |

## Startup, Snapshots, and Log Performance

- **Non-blocking initialization**: stdin is attached at startup; `initialize`, `tools/list`, and `resources/list` do not wait for Store disk initialization. Tool calls wait for background readiness.
- **Compact snapshots**: `team_snapshot` returns 80 tail events per task by default and the UI requests 20; full history is loaded on demand through `team_task_detail`, up to 2000 events.
- **On-demand resources**: UI HTML, icons, avatars, and animal assets are read through MCP resources instead of being inlined into every snapshot.
- **Debounced refresh**: repeated refreshes are coalesced and polling uses `sinceRevision`; active interval is 1 second, idle is 4 seconds, hidden pages pause, and unchanged state returns unchanged.
- **Batched log flush**: task JSON and `.jsonl` writes use per-task serialized queues; short-lived state changes are coalesced, and terminal states/shutdown wait for in-flight writes.

## Installation and Update Model

`ProviderInstallJob` contains `providerId`, `kind = install | update`, a readable full argv, `status = running | succeeded | failed`, sequenced timestamped `lines[]`, start/end times, exit code, error, and post-job health.

Constraints:

- One install/update job per provider at a time.
- At most 500 output lines, each truncated to 4 KB.
- Only fixed catalog commands are accepted; user-supplied shell strings are not.
- `shell: true` is never used; PowerShell installers run through `powershell -Command` with fixed arguments.
- Timeout is 10 minutes, followed by process-tree termination.
- Failures retain a readable error and complete manual command.

### Detection and Refresh

- A `which` hit must pass a version command with exit code 0 and a parseable version.
- Windows App Execution Alias reparse points are identified and spawned directly.
- Failed version checks become missing with a `detectionNote`.
- An npm package with a missing launcher becomes broken and repairable.
- After install/update, Windows PATH is refreshed and the provider is forcibly re-probed.
- PowerShell installer output is decoded as UTF-8.

### Configuration and Model Sources

- Built-in provider commands, executables, and links come from the catalog; user model, reasoning, context, enabled state, color, and avatar preferences are preserved.
- Custom providers are not overwritten by the catalog.
- Model discovery combines live CLI lists, user configuration, and built-in snapshots; successful live results replace old snapshots, while failures fall back with source labels.
- Windows `which()` checks PATHEXT matches across PATH before extensionless files, avoiding Git Bash shim precedence.

## Host Integration Points

1. **Manifests and launchers**
   - Qoder: `.qoder-plugin/plugin.json` + `.mcp.json`
   - Antigravity: `.antigravity-plugin/`
   - Claude Code: `claude-code-plugin/`
   - Codex CLI: `codex-plugin/config.toml.example`
   - Generic MCP: `node <REPO_ROOT>/dist/server.mjs`

2. **MCP Apps UI metadata**
   - `ui://cli-team-console/dashboard.html` with `text/html;profile=mcp-app`.
   - Tool `_meta` declares Qoder and Antigravity UI entrypoints.

3. **Request context**
   - Reads `host/request-context-v1`, `mcp/request-context-v1`, `requestContext`, `context`, `host/turnContext`, and `turnContext`.
   - Qoder-compatible keys remain supported; new hosts can inject a generic key or `sessionId`.

4. **Data directory**
   - Precedence: `CLI_TEAM_DATA_DIR`, `QODER_PLUGIN_DATA`, then Qoder/XDG fallback.
   - `freezeDataDirInfo()` fixes the path at startup.
   - Subdirectories include `tasks/`, `logs/`, `worktrees/`, `bundles/`, `assets/`, and `tmp/`; existing user-local `meetings/` directories are preserved.

5. **Plugin root**
   - Precedence: `CLI_TEAM_PLUGIN_ROOT`, `QODER_PLUGIN_ROOT`, then upward manifest discovery from `dist/server.mjs`.

## WSL Bridge

- **Discovery**: `src/server/wsl.ts` first checks that the host `wsl.exe` is visible and falls back to the system-directory absolute path when it is not; `wsl --list --quiet` is decoded as UTF-16LE to enumerate distros; a single `find -L` scans `/usr/local/bin`, `~/.local/bin`, and `~/.nvm/versions/node/*/bin` so symlinked CLIs are discovered before `readlink -f` validation. `team_wsl_discover` exposes discovered candidates to Settings.
- **No shell**: every call looks like `wsl.exe -d <distro> -- env PATH=... <absolute path> <args>`; distro names and executable names are validated before entering argv. `wsl.exe` re-parses the command line, so no `sh -c` scripts are used.
- **False-hit protection**: a hit path must be re-checked with `readlink -f`, and anything landing under `/mnt` is rejected; `health.source` is `host | wsl:<distro> | cache`.
- **Cwd fork**: a WSL CLI cwd is canonicalized with `readlink -f` (rejecting a final `/mnt` landing) and validated inside the distro with `/usr/bin/test -d`; a host path is rejected with its `toWslPath` mapping, while a `/mnt` landing is rejected with the corresponding `toWindowsPath`; launch uses `wsl.exe --cd`, and the host `spawn` cwd is left undefined instead of passing a Linux path to Windows.
- **Inner lifecycle**: each task gets a random `CLI_TEAM_WSL_TASK` marker in the explicit inner env; `killProcessTree` reads the distro and marker from `wsl.exe` spawnargs, filters `/proc/*/environ` with shell-free `find ... -exec grep -l`, and kills only those pids with `/usr/bin/kill -KILL` before the usual host `taskkill /T /F`.
- **Isolation**: host `QODER_CONFIG_DIR`, `QODER_PLUGIN_ROOT`, and `QODER_NODE_RUNTIME` are never passed into the distro; the inner env only sets PATH/HOME/LANG/TERM and required proxies explicitly.
- **First-phase boundary**: WSL + `worktree:true` is fail-closed on every path; no WSL ACP; no cross-filesystem worktrees.
- **Strict bidirectional isolation**: Host Windows and WSL environments are strictly isolated: `chooseAutoProvider()` filters CLIs by whether `cwd` starts with `/` (on `win32`); `team_delegate` rejects Linux `/` paths passed to host CLIs; `validateWslCwd` rejects host paths and `/mnt` mounts; Settings and Chat UI group CLIs by environment and auto-pair/guard working directories.
- **Switch & Config**: `wsl.cliBridge` (`CLI_TEAM_WSL_CLI_BRIDGE`) is off by default; Settings persists `TeamConfig.wsl` (`enabled`, `distro`, `defaultCwd`) as runtime fallback while environment variables keep highest precedence.

## Standalone Dual Mode and Transport Bridge

- **Entry**: `src/server/index.ts` recognizes `--mode=standalone` (default `mcp`); the standalone branch does not register the stdio transport and only starts the loopback HTTP service in `src/server/standalone.ts`.
- **Response routing**: `writeMessage` looks up `responseSinks` by request id and writes back to the matching HTTP request; notifications without an id are broadcast over SSE in standalone mode and still written to stdout in MCP mode.
- **Client**: `HostBridge` in `src/ui/bridge.ts` switches to HTTP transport (`fetch /rpc` + `EventSource /events`) in top-level standalone pages (`#token=` or `<meta name="cli-team-standalone" content="1">`), exchanges the one-time token for the `HttpOnly` session cookie, and clears `#token=` from the URL via `history.replaceState` so refreshes continue seamlessly.
- **Avatar micro-endpoint**: standalone exposes a session-authenticated `GET /avatars/<file>` route returning validated custom and pocket avatars with `AVATAR_SECURITY_HEADERS`.
- **App shell**: standalone replaces the `/* APP_STYLE */` and `/* APP_SCRIPT */` placeholders in `app.html` with `/app.css` and `/app.js` references, keeping the strict `script-src 'self'` CSP with no inline scripts.
- **Build**: server bundling in `scripts/build.mjs` enables esbuild `splitting`, so lazily loaded modules become separate chunks while the entry still emits `dist/server.mjs`; this is the main source of server.mjs budget headroom.
- **Chunk gate**: `scripts/check.mjs` resolves relative module references in `server.mjs`, `app.js`, and every chunk, asserting that targets exist, modules are non-empty, and every chunk is reachable from an entry; missing, escaping, and stale orphan chunks fail without hard-coding content-hashed names.
- **Portable profile**: `CLI_TEAM_PROFILE_DIR` resolves to the data directory in `paths.ts`, with `CLI_TEAM_DATA_DIR` taking precedence; the resolved value is still frozen at process start.

## Chat Workbench (t3)

- **Switch**: `session.t3Layout` (`CLI_TEAM_WORKBENCH_LAYOUT`) is off by default during development and turns on by default after acceptance.
- **Structure**: `chat-view[data-layout="t3"]` is an `auto / minmax(0,1fr) / auto` three-column grid; nodes produced by `build()` move into `.chat-center`, and both side columns are read-only containers that are not rebuilt on polling.
- **Incremental stream**: `src/ui/stream-diff.ts` provides `eventSignature` and `planStreamUpdate`; `syncStream()` only deletes and redraws the tail after a signature divergence, so the DOM of finished messages stays frozen (appending 1 event to 500 renders 1 row).
- **Read-only boundary**: the inspector header explicitly states “工具事件与变更记录（非文件级 Diff）” and shows only pending approval counts, tool events, and changed-file lists; approvals remain exclusively on the sticky approval bar, tool/status events fold into single-line `<details>` capsules, and the composer supports `@cli` / `/model` shortcuts.
- **Narrow screens**: container width ≤959px hides the inspector and ≤719px hides the rail; no horizontal overflow at 360px.

## Verification Commands

```sh
npm run check
npm run ui:check
npm run screenshot
npm run bench 10 artifacts/metrics.json
npm run package
```

Mock UI validation is not evidence of a real host panel. Claims about Qoder, Antigravity, or Claude Code panels require evidence from the corresponding host.
