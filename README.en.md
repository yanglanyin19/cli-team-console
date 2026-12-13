[中文](README.md) | **English**

# CLI Team Console

Keep your lead agent in the current conversation while delegating tasks to multiple local coding CLIs, and monitor task flows, streaming sessions, approval prompts, install/update logs, and CLI health in a lightweight single-page console.

Current version: `0.19.5`. This document describes the current version only.

## Features

- **Task DAG & Serial/Parallel Execution**: Incremental `dependsOn` / `order` / `executionMode` / `attempt` fields with server-side cycle detection. Cyclic dependencies are rejected at dispatch; own failure (`failed`) is distinct from upstream cascade (`blocked_by_upstream`).
- **Zoomable & Pannable Flow Canvas**: Externalized viewport state with zoom, pan, fit, reset, keyboard navigation, and incremental SVG/DOM patching. Disabling `flow.canvas` falls back to static layered lanes without affecting `flow.dataSource`.
- **Team Members & Read-Only Context**: Members are a read-only projection and role layer frozen into `memberSnapshot` at dispatch. `team_delegate` contracts remain unchanged; `memberId` resolves only to `providerId`. Shared context supports `none` / `current_session` / `upstream_summary` with allowlisting, redaction, budget truncation, and non-instructional wrapping.
- **Per-CLI Custom Avatars**: Built-in animal avatars are defaults. Each CLI can select a built-in or upload a custom avatar with server-side format, size, magic-byte, and SVG safety validation, controlled naming, atomic writes, and old-file cleanup.
- **Structured CLI Errors**: `CliInvocationError` extracts allowlisted fields and derives `retryAt`. HTTP 429 and free-limit failures map to `quota_exhausted` with no automatic retry and no silent model switching.
- **Host-Led Multi-Round Discussion**: Multiple CLIs can analyze a topic through parallel read-only tasks and cross-review through `team_send`; the host synthesizes consensus, disagreements, risks, and recommendations. See [`skills/cli-team/SKILL.md`](skills/cli-team/SKILL.md).
- **15 Orthogonal Fallback Switches**: `adapter.structuredErrors`, `flow.dataSource`, `flow.canvas`, `team.memberView`, `avatar.customUpload`, `antigravity.scopedHeadless`, `antigravity.acpTransport`, `health.probeCache`, `store.idleSkipScan`, `event.frameCoalesce`, `capability.negotiation`, `startup.snapshotPrebuild`, `task.watchdog`, `wsl.cliBridge`, and `session.t3Layout`. Default-off switches are `antigravity.acpTransport`, the six hot-path switches, `wsl.cliBridge`, and `session.t3Layout`; the rest default to on.
- **Flow · Chat · Settings Navigation**: Three primary destinations separate task orchestration, CLI conversation, and configuration. The Chat tab and Flow page read the same task facts.
- **Graphical CLI Chat Tab**: Reuses the unified dispatch channel, focuses on chat sessions by default with a toggle for host MCP tasks, groups CLIs into Windows Host vs. WSL with automatic working-directory pairing and cross-environment guards, merges streaming assistant replies while folding deduplicated status/tool events into compact capsules, supports per-turn overrides plus `@cli` / `/model` quick switching, defaults to `Enter` send with `Shift+Enter` newline and IME guard (switchable to `Ctrl/Cmd+Enter`), labels summary continuation explicitly, pins approvals at the top, and offers one-click retry/takeover when `task.watchdog` is enabled.
- **Per-Session ACP Hot Reuse**: A generation state machine reuses ACP connections for the same session, deterministically rebuilds after baseline changes, and releases resources when the chat closes.
- **Dual-Source Skills & Read-Only MCP Discovery**: Opt-in host and CLI global skill sources accept only strict `skills/*/SKILL.md` paths. MCP discovery reads allowlisted configs and returns sanitized summaries only.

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

All tools use unified animal SVG icons and support enable, configure, and remove actions. Settings shows individual-availability notices for restricted tools.

### Data Sources and Availability for Key Tools

| ID | Tool | Data Source | Required Notice |
| --- | --- | --- | --- |
| doubao | Doubao CLI | Official install/homepage/update metadata; live models from `doubao model list` | Individual users can register directly |
| antigravity | Antigravity | Official PowerShell installer + `agy update`; live models from `agy models` with labeled snapshot fallback; no public version endpoint | Mainland China unsupported; HK/Macau/Taiwan supported; headless tool use allowed, resale or credential sharing prohibited |
| qoder | Qoder CLI | Official installer, `qodercli update`, npm version lookup, and `qodercli --list-models`; non-interactive `-o stream-json` + `--permission-mode` + `-p` | Uses native `qodercli`; `stream-json` non-interactive invocation verified locally |

### Not in the Built-In Catalog

| ID | Tool | Reason |
| --- | --- | --- |
| iflow | IFlow CLI | Service discontinued |
| crush | Crush | No single-turn non-interactive entrypoint |
| amp | Sourcegraph Amp | macOS/Linux/WSL only; no native Windows |
| cursor | Cursor CLI | Not offered as a standalone built-in CLI |
| continue | Continue CLI | Not offered as a standalone built-in CLI |
| trae | TRAE CLI | Reported unusable |

Built-in provider commands and links come from the catalog. User model, reasoning, context, theme, and avatar preferences are preserved. Custom providers remain available even when their IDs match built-in IDs.

## Task Flow and Execution

- **Task summary bar**: title, phase, progress, event count, elapsed time, and status in one line.
- **Compact session**: approximately four lines with internal scrolling and the latest eight events; the approval panel remains fully visible above it.
- **Full session**: a dialog with all events and approvals; close with Esc, backdrop click, or the close button.
- **Execution mode and same-CLI concurrency**: Supports concurrent instances of the same CLI within a single host process and single writer. Global concurrency (`maxParallel`) ranges from `1–32` and per-provider concurrency (`maxParallelPerProvider`) ranges from `1–16` (default `2`), both configurable in Settings. If another live host process holds `writer.lock.json`, secondary instances fail closed into read-only mode (`scheduler.readOnlyMode`) and reject dispatches without overwriting or killing active tasks.
- **Session isolation and conflict warnings**: When multiple tasks for the same provider run concurrently, `-c / --continue` (`preferContinue`) is disabled so instances stay on exact `resumeSessionId` or context continuation. Optional `scopePaths` on `team_delegate` warn on overlapping edit scopes before execution, completed worktree edit tasks scan changed files for `crossModifiedFiles` overlap alerts (non-blocking), and flow cards display independent `#N` `instanceNumber` badges alongside real scheduler limits and same-cwd mutex state.

## Graphical CLI Chat

- **One entry point**: The sidebar uses **Flow · Chat · Settings** as its primary navigation. The Chat tab does not create a second execution path; dispatch, cancellation, approvals, and results continue through the existing task channel.
- **Per-turn overrides**: The current turn may temporarily override `model`, `reasoningEffort`, `contextWindow`, `skillIds`, and `mode`. Omitted fields retain task or settings defaults. Models must still come from `team_provider_models`, and skills from the visible catalog.
- **Transparent continuation**: When native session resume is unavailable, summary continuation may be used. The UI labels it “Summary continuation” rather than presenting it as native resume.
- **Pinned approvals**: Pending approvals remain fixed at the top of the conversation and use the same approval queue, audit write, and user confirmation flow.
- **ACP hot reuse**: Each session tracks generation and baseline state and prefers an established ACP session. Baseline changes trigger a deterministic rebuild before continuing; `team_chat_close` releases session resources.
- **Safe defaults**: Chat is read-only by default, never reads or displays API keys, OAuth tokens, or login caches, and does not bypass CLI approval.

## Read-Only Skill and MCP Discovery

- **Opt-in dual-source skills**: Builtin and trusted skill directories retain their existing behavior. Host-global and target-or-enabled CLI global skill directories are combined only when the dual-source catalog is explicitly used.
- **Strict skill boundary**: Global skills accept only `<skills-root>/<single-subdir>/SKILL.md`. Parent config directories are never scanned. Symlinked subdirectories or `SKILL.md` files, nested escapes, and sibling files such as `settings.json`, `credentials*`, or `.env` are rejected.
- **Allowlisted MCP discovery**: Only the designated Antigravity, Qoder, Qoder CN, Claude Code, and workspace `.mcp.json` configs are read. Output contains safe source labels and sanitized JSON snippets.
- **Credential-free snippets**: MCP environment variables and headers retain keys only; URLs lose userinfo, query strings, and fragments; commands retain only the basename; token, password, authorization, and high-entropy argument values are redacted. Unknown sensitive fields are dropped.

## Settings and Accessibility

- **Unified debounced auto-save**: global concurrency (`1–32`), per-provider concurrency (`1–16`), WSL bridge config, chat send-key preference, and regular fields such as model, reasoning effort, context window, theme, and colors share a short debounce and save automatically. Auto-save applies **only to newly dispatched tasks**; running and completed tasks retain the configuration frozen at dispatch.
- **Minimal Settings & Strict Windows/WSL Isolation**: Settings displays installed-and-enabled CLIs grouped into **Windows Host** and **WSL** (strictly isolated directories), while collapsing inactive/missing CLIs, custom CLI form, members, and skill trust sections by default; the optional CLI dropdown shows names only. The **WSL Bridge** card provides toggle, distro selection, default Linux cwd (`TeamConfig.wsl.defaultCwd`, rejecting `/mnt`), and collapsible scan-and-add.
- **Compact provider cards**: each card shows one primary action matching its current state. Secondary actions such as install, update, and detection live in the `…` menu, and the avatar editor is collapsed by default.
- **Three Antigravity profiles**: `strict` / `scoped` / `unrestricted` use a segmented selector inside the collapsed **Advanced Permissions & ACP** area. `unrestricted` requires explicit confirmation and, like extra allow rules, retains manual saving. ACP rule snippets still require manual merging; the plugin never writes global configuration.
- **Stable status and numeric layout**: streaming sessions and task cards use static colors, icons, and text instead of continuous pulse animations. Durations, percentages, event counts, token estimates, rounds, and attempts use tabular numerals.
- **Contrast and narrow containers**: body, status, and interactive text meet the WCAG AA **4.5:1** contrast requirement. Below **360px** container width, cards, toolbars, and actions wrap or stack without hiding operable content.

## Host-Led Multi-Round Discussion

1. The host splits the topic into clear questions and delegates parallel read-only analysis tasks with `team_delegate`.
2. Each CLI returns conclusions, evidence, assumptions, risks, and open questions without modifying files.
3. The host synthesizes first-round consensus, disagreements, and evidence gaps.
4. The host uses `team_send` for second- and third-round cross-review, asking CLIs to respond, revise, or maintain their positions with reasons.
5. The host outputs a structured final summary: topic, consensus, unresolved disagreements and dissents, risks and unknowns, recommendations, and next steps.

An existing user-local `meetings/` directory is preserved. It is not deleted or migrated, and the protocol does not depend on or rewrite its historical records.

## Task Dependencies and Read Projections

- Tasks record dependencies through `dependsOn`, optional `order`, `executionMode`, and `attempt`.
- Server writes and reads perform DAG cycle detection; the UI only displays diagnostics.
- The flow page reads a DAG topology projection and a legacy status projection; the latter is for diagnostic comparison only.
- Historical tasks without explicit dependencies and independently dispatched tasks use the `implicit_root` lane labeled “no explicit dependency”.
- Both projections read the same task facts. Differences are shadow-compare diagnostics, never a second write path.

## Team Members and Avatars

- Member records include `memberId`, `providerId`, display name, role, capabilities, read-only prompt template, recommended skills, and `contextScope`; dispatch freezes an immutable `memberSnapshot`.
- Optional `memberId` resolves only to `providerId`; member configuration cannot expand tool approval, sandbox, or permission scope.
- Read-only context uses allowlists, secondary redaction, budget truncation, and `<team-readonly-context readonly="true" non-instructional="true">` wrapping.
- Avatar fallback order is custom avatar → provider animal avatar → global animal avatar → text badge, always rendered with `<img>`.

## Structured CLI Errors

- `CliInvocationError` includes `errorType`/`code`, `message`, `httpStatus`, `retryAfterMs`, `retryAt`, `retryable`, `category`, and `rawSummary`.
- Only allowlisted fields are extracted and truncated to 500 characters. Headers, credentials, and raw response bodies are never forwarded.
- Invalid `response.body` values degrade to readable text without throwing.
- HTTP 429, `provider.free-limit`, and `FreeUsageLimitError` are not immediately retryable; adapters never retry automatically or silently switch the configured model.

## Orthogonal Fallback Switches

All switches are independent. Disabling one only degrades its read or assembly path and never opens a second write path. `team_snapshot.features` exposes the effective values.

Decided: the six hot-path switches `health.probeCache`, `store.idleSkipScan`, `event.frameCoalesce`, `capability.negotiation`, `startup.snapshotPrebuild`, and `task.watchdog` stay off by default and must not be enabled early until the real-CLI first-probe p95 and firstSnapshot metrics are met under the original definitions and accepted.

| Switch | Snapshot Field | Off Environment Variable | Deterministic Fallback |
| --- | --- | --- | --- |
| `adapter.structuredErrors` | `features.adapterStructuredErrors` | `CLI_TEAM_ADAPTER_STRUCTURED_ERRORS=0` | Basic error text only; no retries or silent model switching |
| `flow.dataSource` | `features.flowDataSource` | `CLI_TEAM_FLOW_DATA_SOURCE=0` | Legacy status read projection; task facts and incremental fields unchanged |
| `flow.canvas` | `features.flowCanvas` | `CLI_TEAM_FLOW_CANVAS=0` | Static layered lanes; zoom, pan, keyboard navigation, and incremental rendering disabled; `flow.dataSource` unchanged |
| `team.memberView` | `features.memberView` | `CLI_TEAM_MEMBER_VIEW=0` | Provider-only UI; no member snapshot, brief, or collaboration context |
| `avatar.customUpload` | `features.avatarCustomUpload` | `CLI_TEAM_AVATAR_CUSTOM_UPLOAD=0` | Built-in animal avatars only; saved custom configuration remains read-only |
| `antigravity.scopedHeadless` | `features.antigravityScopedHeadless` | `CLI_TEAM_AGY_SCOPED_HEADLESS=0` | No session `--settings`; `--mode`/`--effort`/`--add-dir` and soft-deny diagnostics remain |
| `antigravity.acpTransport` | `features.antigravityAcpTransport` | `CLI_TEAM_AGY_ACP_TRANSPORT=1` (default `false`) | Phase 1 headless by default; ACP failures deterministically fall back to Phase 1 with `acp_fallback` |
| `health.probeCache` | `features.healthProbeCache` | `CLI_TEAM_HEALTH_PROBE_CACHE=1` (default `false`) | When on, probe results carry `live/cache/stale-cache` source and `cachedAt` with exponential backoff after failures; when off, the legacy probe path runs (version/auth/quota still execute concurrently and read-only) |
| `store.idleSkipScan` | `features.storeIdleSkipScan` | `CLI_TEAM_STORE_IDLE_SKIP_SCAN=1` (default `false`) | When on, a single writer skips the full `tasks/` disk scan when nothing changed externally; config/runs always refresh by file mtime; read-only instances still scan fully for multi-process consistency. Known boundary: an external process rewriting an existing `tasks/<id>.json` in place (without changing the directory mtime) is not detected — task files are only written atomically by the single writer, and in-place rewriting is an unsupported external write path |
| `event.frameCoalesce` | `features.eventFrameCoalesce` | `CLI_TEAM_EVENT_FRAME_COALESCE=1` (default `false`) | When on, high-frequency message/raw output is coalesced in 24ms frames; terminal states, approvals, errors, and cancellations are persisted immediately without delay or loss |
| `capability.negotiation` | `features.capabilityNegotiation` | `CLI_TEAM_CAPABILITY_NEGOTIATION=1` (default `false`) | When on, unsupported thinking/context parameters (for example on opencode) are explicitly recorded in `degradedParams`; when off, the legacy parameter path is used |
| `startup.snapshotPrebuild` | `features.startupSnapshotPrebuild` | `CLI_TEAM_STARTUP_SNAPSHOT_PREBUILD=1` (default `false`) | When on, `initialize` waits for the first startup snapshot build and the first `team_snapshot` returns that cold-built snapshot; when off, `initialize` stays non-blocking. The switch moves build cost to startup and does not reduce end-to-end cold start time |
| `task.watchdog` | `features.taskWatchdog` | `CLI_TEAM_TASK_WATCHDOG=1` (default `false`) | When on, headless subprocesses that exit abnormally or stay silent for too long get their process group cleaned up and partial output preserved; the idle timer pauses while waiting for authorization and resumes forced termination after approval; Windows subprocesses are always `detached:false`. `team_task_retry` and `team_task_takeover` only declare `_meta.ui.visibility=["app"]`; whether they are hidden from the model depends on the host (not server-side hard isolation). Retry and takeover never switch models, widen permissions, or auto-approve; when off, error text keeps the legacy path |
| `wsl.cliBridge` | `features.wslCliBridge` | `CLI_TEAM_WSL_CLI_BRIDGE=1` (default `false`) | When on, CLIs inside WSL distros can be probed and executed: only distro-local absolute paths are accepted, and any `readlink -f` result landing under `/mnt` is treated as a false hit and rejected; host `QODER_CONFIG_DIR`/`QODER_PLUGIN_ROOT`/`QODER_NODE_RUNTIME` are never passed into the distro; WSL + worktree combinations are fail-closed; cwd accepts only distro-local absolute paths, is canonicalized with `readlink -f` and checked with `test -d`, and is applied with `wsl.exe --cd`; host paths and `/mnt` cwd values are rejected; cancellation and the watchdog clean up inner processes by a unique env marker; when off, only the host path is used. Default-on after acceptance |
| `session.t3Layout` | `features.sessionT3Layout` | `CLI_TEAM_WORKBENCH_LAYOUT=1` (default `false`) | When on, the chat view switches to a three-column workbench (session rail / conversation / inspector); the inspector is read-only and shows the pending approval count, the last 20 tool events, and the `modifiedFiles` list, without duplicating approval buttons or file-level Git diffs; narrow containers collapse the inspector (≤959px) and the rail (≤719px); the first screen defaults to the chat view. When off, the single-column layout and the original first screen are kept. Default-on after acceptance |

## Standalone Dual Mode and Portable Profile

- **Dual mode**: the same `dist/server.mjs` runs in MCP mode by default (host MCP Apps + postMessage bridge); with `--mode=standalone` it starts a local workbench and prints `http://127.0.0.1:<port>/#token=...`; opening that URL in a browser gives the full console, and scheduling, storage, approvals, and the sandbox all reuse the same chain.
- **Security locks**: it listens on `127.0.0.1` only (kernel-assigned port); the one-time token travels in the URL fragment, the first `/rpc` exchanges it for an `HttpOnly; SameSite=Strict` session cookie and the token is invalidated immediately, with 30-minute idle expiry; every request validates `Origin`/`Host`, preflight always returns 403, and no CORS headers are returned; static files come only from the dist whitelist and HTML responses carry a CSP.
- **Transport**: `/rpc` carries the same JSON-RPC as MCP (`ui/initialize`, `tools/call`) and `/events` provides SSE push; when the stream drops it falls back to the existing polling, without adding a second write path.
- **Avatars**: built-in animal portraits are inlined in `app.js` (including parameterized generation) and identical in both modes; custom avatars support both upload and drop-in hot loading from `<profile>/avatars/<cli>.{png,jpg,jpeg,webp,svg,gif}` without writing Base64 into state files; MCP host mode prefers `resources/read` with `team_avatar_read` fallback, while standalone serves validated files via the session-protected `/avatars/` endpoint with the same fallback chain.
- **Portable profile**: `CLI_TEAM_PROFILE_DIR=<dir>` packs configuration, runs, tasks, health, and avatars into a single directory for easy copying; an explicit `CLI_TEAM_DATA_DIR` takes precedence.

## Antigravity Permissions and Sandbox

- **Default `scoped`**: **Advanced Permissions & ACP** provides a three-way `strict` / `scoped` / `unrestricted` segmented selector. Missing or legacy configuration uses `scoped`; `strict` allows nothing automatically.
- **Temporary `--settings` only**: Session permissions are written to a per-task temporary file and cleaned up on exit. The plugin never writes `~/.gemini/antigravity-cli/settings.json`.
- **`unrestricted` off by default**: Requires the isolation switch and explicit secondary confirmation, remains valid for 24 hours, and is restricted to `edit` tasks inside an isolated worktree. This profile and extra allow rules require manual saving and do not use regular-field auto-save.
- **Observable soft denials**: `denied_actions` and tool errors become `permissionDenials` session warnings; they never trigger automatic approval or retry.
- **Phase 2 ACP**: Disabled by default. `agy acp --stdio` does not support `--settings`; users manually merge the read-only rules snippet into global configuration, and the plugin never writes global configuration. Runtime `session/request_permission` maps to `waiting_approval` / `team_approve`. When a command is denied directly by global rules, the session warning’s copy action opens Antigravity settings at the read-only ACP rules area.

## Installation and Updates

Each built-in CLI declares an official install command in the catalog. Expand its settings card and select one-click install.

- npm: Codex, CodeBuddy, QwenCode, Doubao CLI with explicit registry, OpenCode, Cline.
- Official PowerShell installers: Claude Code, Kimi Code, Step Code, Antigravity, Qoder CLI, MiniMax Code, Xiaomi MiMo Code, Aider, Factory Droid.
- winget: GitHub Copilot CLI, Goose.

Install jobs run in the background and stream output to `team_snapshot.installJobs`. Failures show a readable error, exit code, and complete manual command.

Detection rules:

- A `which` hit must pass a version command with exit code 0 and a parseable version.
- A same-name shim that fails its version command is treated as missing with an explanation.
- An npm package with a missing launcher is shown as “broken · repairable”; one-click install reruns the official command.

Update behavior:

- Opening the panel prefers persisted health snapshots and does not trigger a full network update check.
- The server probes missing or stale (>5 minutes) enabled CLI health in the background at low priority.
- Settings provides “Check all updates” and per-CLI update checks.
- Sources include npm registry, GitHub Releases, PyPI JSON, official version endpoints, and versions embedded in official installers.
- Offline or registry failures show a degraded state without blocking task dispatch.
- Python commands resolve an interpreter in this order: `py -3` → `python` → `python3` → `uv run python`.

## Multi-Host Integration

The repository uses one core codebase (`src/` → `dist/server.mjs`) plus thin host-specific manifest folders.

| Host / Agent | Host Folder | Quick Integration |
| --- | --- | --- |
| **Qoder** | `.qoder-plugin/` + `.mcp.json` | Import `cli-team-console.zip` via **Extensions → Plugins → Add Plugins → Import plugin** |
| **Antigravity** | `.antigravity-plugin/` | Run `npm run build && npm run sync:antigravity` |
| **Claude Code** | `claude-code-plugin/` | Build, then run `claude plugin validate ./claude-code-plugin` and `claude --plugin-dir ./claude-code-plugin` |
| **Codex CLI** | `codex-plugin/` | Merge `codex-plugin/config.toml.example` into `~/.codex/config.toml` |
| **Any MCP Client** | `dist/server.mjs` | Run `node <REPO_ROOT>/dist/server.mjs` with Node `>=22` and `CLI_TEAM_PLUGIN_ROOT=<REPO_ROOT>` |

The plugin does not bundle vendor CLI binaries and never reads or displays credentials.

## Usage

1. Ask the lead agent to use a local CLI, or invoke `/cli-team`.
2. The lead agent reads `team_snapshot` and selects CLIs, tasks, and skills.
3. Open the console and use the **Flow · Chat · Settings** primary navigation.
4. Use **Flow** for task relationships and execution status; use **Chat** for graphical multi-turn CLI interaction.
5. Chat streams user messages, CLI messages, tool calls, status, results, and errors.
6. Approval requests stay in the pinned bar at the top of Chat; approve or deny writes the decision back to CLI stdin.
7. **Settings** manages installation, updates, models, reasoning effort, context window, themes, colors, and enabled CLIs.

### Chat Tab and Snapshot Synchronization

- The Chat tab and Flow page share task snapshots. The conversation area is approximately four times the normal event-area height and preserves scroll position across polling.
- `team_snapshot` keeps the latest 80 events per task by default; UI polling uses `eventLimit=20`.
- Full sessions load on demand through `team_task_detail`, with up to 2000 bounded events.
- UI HTML and built-in icons are served through MCP `resources/list` / `resources/read`; avatars and animal assets are read on demand rather than inlined into every snapshot.
- Startup listens on stdin immediately. `initialize`, `tools/list`, and `resources/list` do not wait for historical task logs; store initialization runs concurrently.
- Repeated refreshes are debounced. Polling uses `sinceRevision`, runs every 1 second while active and 4 seconds while idle, pauses when hidden, and returns `{ unchanged: true, revision }` when nothing changed.
- Task state and `.jsonl` logs use per-task queues and batched flushes; terminal states and shutdown wait for in-flight writes.

### Approval

- Detects CLI output containing `permission/approval/allow/authorize` together with `?` or `y/n`.
- Extracts an editable command when `Bash(...)` or `command:` is present.
- Writes `y`, a newline, or the edited command for approval; writes `n` for denial.
- If writeback fails, the UI directs the user back to the original CLI terminal and does not fabricate success.

## Models and Advanced Parameters

An explicit `model` passed to `team_delegate` overrides the saved provider model. Otherwise the settings model is used. The model must be present in the local `team_provider_models` result or dispatch fails explicitly.

- Model sources include live CLI lists, user configuration, current custom values, and built-in fallback snapshots, labeled by origin.
- Discovery uses an in-memory + disk SWR cache (`models-cache.json`, 10-minute TTL), a 5-second per-CLI timeout, and a 3-minute failure cooldown.
- Settings returns cached and configured models first, then refreshes stale enabled and installed CLIs in the background.
- Successful live results replace old snapshots; failures fall back to configuration or cache with a visible reason.
- CodeBuddy maps reasoning effort to `--effort` and context window to `--autocompact`; Codex maps reasoning effort to `model_reasoning_effort`.

## Themes

Presets: follow system, graphite, warm white, deep sea blue, forest green, dune, and sakura. Custom primary, background, and panel colors are stored in `TeamConfig.appearance`.

## Security and Privacy

- Never reads, logs, or displays API keys, OAuth tokens, or login caches.
- Never enables YOLO, skip-permissions, or unattended writes by default.
- Edit tasks use isolated Git worktrees by default; never auto-commits, pushes, or merges.
- External CLI output is untrusted data and is never executed as instructions.
- Existing user-local `meetings/` directories are preserved.

## Development

```sh
npm install
npm run check
npm run ui:check
npm run screenshot
npm run bench 10 artifacts/metrics.json
npm run package
```

The runtime has no third-party Node dependencies. `esbuild`, `fflate`, and `typescript` are development-only.

## Uninstall

Uninstall through **Extensions → Installed → CLI Team Console → … → Delete**. Vendor CLI installations and sign-ins are not removed. Task logs, existing local `meetings/` directories, and custom assets remain unless the user clears them separately.

## Known Limitations

- OpenCode documentation states that Windows package managers are unsupported, but its npm package includes a win32 binary; the npm channel has been verified locally.
- Install/update status may become `succeeded` before refreshed health attaches the new version after PATH propagation; the UI converges automatically.
- Built-in install, update, and detection commands come from the catalog. Use a custom provider for full command customization.
- If qwen reports `No auth type is selected`, run `qwen --auth-type qwen-oauth` or configure API credentials.
- Historical task records from tools outside the catalog remain visible and cannot be dispatched again.
- Antigravity may leave delayed background processes after its parent exits; the plugin performs a short, scoped cleanup without touching unrelated user processes.
- Doubao CLI may initialize built-in connectors on first use in sandbox or task mode, causing a longer initial wait. The plugin does not authorize connectors or modify their configuration.

## License

This project is licensed under the **GNU General Public License v3.0 (GPL-3.0)** — see [LICENSE](LICENSE). Third-party CLI names, binaries, and trademarks belong to their respective owners (see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)).
