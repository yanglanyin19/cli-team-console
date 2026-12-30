[中文](CHANGELOG.md) | **English**

# Changelog

All notable user-facing changes to `cli-team-console` are documented in this file. Format follows Keep a Changelog and Semantic Versioning.

## [0.31.0] - 2026-12-30

### Added & Fixed
- **Tool Surface Trimmed to 35 (`appOnlyWrite` 15)**: Removed zero-reference legacy tools (keeping `team_avatar_read` and avatar resource reads) and added `team_session_manage` for console UI use only (requires runtime `sessionNonce`; never callable by models). All 4 user-facing switches remain unchanged.
- **Reversible Session Archive & Restore**: One-click Archive / Restore in the session rail (with a default-collapsed Archived footer group) backed by `runs.deletedIds` tombstones and a crash-recovery intent journal. Thread transcripts are retained and approval audit logs (`approvals.jsonl`) are never deleted; no physical deletion (internal rollback `CLI_TEAM_SESSION_ARCHIVE=0`).
- **Index v2 Snapshot Speedup (Default ON)**: Write-through task index updates, per-file `fileMtimeMs`/`fileSize` validation, lazy terminal-task hydration, and active-only scans. Measured on 100 tasks across 21 samples (with disk snapshot cache cleared): indexed first snapshot P50 `45.04ms` / P95 `51.60ms` (~18% faster than cold scan P50 `55.44ms` / P95 `63.06ms`; internal rollback `CLI_TEAM_INDEX_V2=0`).
- **High-Density Rail & Markdown / Diff Reading Upgrade**: Deduplicated chat header and merged directory boxes; project-grouped collapsible sidebar preserving keyed DOM updates with archive/restore as sibling buttons (never nested in row buttons); structured tool rows and lightweight `+`/`-`/`@@` Diff tinting; single-pass O(n) pure-DOM Markdown adding bold/italic/strikethrough/ordered lists/blockquotes (zero auto-linking) plus in-place streaming tail-block updates.
- **WCAG AA Across All 5 Light-Palette Accents**: Added cyan / amber / emerald / iris contrast overrides for light palettes `crystal` and `alabaster` (alongside cobalt, text >=4.5:1), preserving the full 4 materials x 4 palettes x 5 accents matrix.
- **Reliability & Security Hardening**: Fixed ChildLedger lost updates with a module-level per-path serial queue plus cross-process lock; OrphanReaper driven by real active roots, explicit boot ledger sweep after writer lock, POSIX `ps` process listing, and ACP child registration; fail-closed `assertTaskOwner` on mutating paths; MCP `notifications/progress` emitted only when the client supplies `_meta.progressToken` (`CLI_TEAM_PROGRESS_NOTIFY=0` to disable).

## [0.30.0] - 2026-12-30

### Added & Fixed
- **P0-0 `sweepOrphans` / `OrphanReaper` Protection**: Split `{ rootPids, excludePids }` contract, always skipping self and active whitelists, disabling global `byName` sweeps by default, and rejecting `startedAt <= 0 / NaN` on both `byName` and `byParent`. `OrphanReaper` 30s ticks and task `finally` exits no longer kill live sibling or user-launched `agy.exe` processes.
- **OpenCode 2.6.7 ACP Fixes**: Allow `authMethods: []` and tighten word-bound auth regex; preserve `configOptions.currentValue` and derive mode/model; map `edit` mode to `build` fail-closed (`CLI_TEAM_ACP_OPENCODE_LEGACY_PREFS=1` rollback); skip `session/set_model` when a `model` configOption exists; silence metadata update frames; omit `additionalDirectories`; bound `session/close` to `<=250ms` with re-entry guard.
- **Shutdown Budget, Child Ledger & Parent Watchdog**: Removed `.unref()` from `raceDeadline` and `hardTimeout` with a unified 1700ms dynamic shutdown sub-budget; added `<data>/runtime/children.json` bidirectional ledger (`0o600`, `CLI_TEAM_CHILD_LEDGER=0` rollback) verifying dead/reused owner, `startedAtIso` (±2s), and `exePath`; `killProcessTree` snapshots and verifies Windows descendants; `startParentWatchdog` implements D1 (`2×ESRCH`, `EPERM` alive, one-shot startup sanity check, standalone strictly opt-in via `--watch-ppid`/`CTC_PARENT_PID`).
- **Hot-Path Performance & Dead Code Removal**: Memoized `pluginRoot()` and `recentWorkspaceRoots` (with injectable `{ tmpRoot }`), lowering 15-task `warmSnapshotMedianMs` from 2.61ms to 0.75ms; single-pass `session-store.ts` normalization; deleted dead `src/server/opencode-daemon.ts` and its tests.
- **UI Resilience, Light-Palette AA & Readability**: Upgraded `safeRun`/`render()` to offscreen atomic swap with visible fallback and removed dead `dataset.optics`; separated `--ok-ink`/`--warn-ink`/`--danger-ink` and tuned light-palette `--accent: #4858d6; --accent-ink: #ffffff` for WCAG AA; styled 5 missing live classes and fixed `.optical-degrade-banner` positioning; added pure-DOM GFM pipe tables in `markdown.ts` (zero `innerHTML`, zero auto-linking); added 320px/440px `.topbar` element-level overflow checks.
- **Delivery Trust & Role Independence**: Deduplicated `playbooks.ts` providers, blocked single-CLI self-review/PK, differentiated 3 review perspectives, and enforced `reviewer != author`; surfaced single-source read-only `DONE/UNCERTAIN/FAIL` delivery verdict badges (`computeDeliveryVerdict`); routed `recoveredOnStartup` receipts to `previewTakeover`/`takeoverTask` and relabeled retry as "重新运行"; added concise Antigravity headless `read` MCP guard without silent prompt truncation; added `REAPER_EPOCH` defensive invalidation and non-intrusive `retestPending: true` badge.
- **Gates & Test Hygiene**: Synced `package-lock.json` to `0.29.0` with a `scripts/check.mjs` lock-sync check; updated `APP_CSS_WARN_LIMIT` to `53,000B` (D3; hard cap remains `57,344B`); fixed T3.2/T3.3/T3.4 deterministically and added `tests/v030-roadmap-gates.test.mjs`.

## [0.29.0] - 2026-12-29

### Added & Improved
- **OpenCode ACP Transport (4 Switches Preserved)**: Replaced the detached `opencodeDaemonPool` switch with user-facing `opencodeAcpTransport` (default OFF; reuses `opencode acp` stdio via `AcpHotPool` with explicit headless fallback).
- **Exact Session Concurrency & Drift Guard**: Concurrent follow-ups with distinct non-empty `providerSessionId` stay `native`; headless (including `startup_args` retry) and ACP (including hot reuse) never overwrite the original binding on session ID drift, recording `driftedSessionId`, `session_id_drifted`, and receipt warnings instead.
- **ACP Fail-Closed Red Lines**: Explicit model unavailability/switch failure throws `AcpModelUnavailableError` instead of silently falling back to the default model; `loadSession` failure refuses to silently call `newSession()`.
- **External Model Stability**: OpenCode walks up to the `.git` root for read-only JSONC model overlays (never reading secrets, never polluting the global disk bucket, honoring `skipRealtime`/`cachedOnly`/cooldown); CodeBuddy maps `custom-local:<id>` and unprefixed aliases bidirectionally; validated `customModels` is merged across all realtime CLIs with a Settings input; `OPENCODE_CONFIG_CONTENT` branches plural `providers` (`>=2.5.1`/default) vs singular `provider` (`<2.5.1`).
- **Execution Receipt & Evidence Matrix**: Added `ExecutionReceipt` (persisted via `store-codec.ts` and refreshed on ACP hot reuse) plus `evidenceTier` in `team_doctor`.
- **Antigravity (`agy 1.6.4`) Stability Fixes**: Strips known harmless stderr warnings (including ANSI escapes) to restore OD-11 `--no-server` retry in `read` mode; allows a single 1.2s backoff retry on zero-side-effect `loadCodeAssist: EOF`; enriches MCP denial errors with `extraAllowMcp`/ACP hints.
- **UI & Isolation Upgrades**: Minimal pure-DOM zero-`innerHTML` Markdown renderer (fenced code blocks + dual-path copy with failure feedback, inline code, headings, lists), `content-visibility: auto` on settled turns, `executionReceipt` badge, 6 outer `safeRun` guards, snapshot `degradedModules` banner, attention inbox chips with `↑↓/Enter` and keyed DOM patch, and extended command palette actions.
- **Budget Sync**: Raised single-source limits to `dist <= 798,720B` (780KiB) and `app.js <= 256,000B` (warn `235,520B`); `app.css` remains `<= 57,344B` (warn `51,609B`).

## [0.28.0] - 2026-12-27

### Hotfixes Merged (H1–H4)
- **H1 Full-Chain `workerOverrides` Passthrough for Team Meetings**: Added `getWorkerOverrides()` on the team bar controller, threading member model/effort/context overrides from the composer team bar through the App to `startTeamMeeting` and `team_conductor_meeting`.
- **H2 OpenCode `Unexpected server error` Narrow Gate & Network Exclusions (OD-07/08)**: Allows a single retry stripping `#variant`/`--thinking` only when `providerId === "opencode"`, reasoning effort is set, no HTTP status code is present, and there were zero side effects (with amber notice capsule and full stderr trail). Added network error words (`fetch failed`, `ECONNRESET`, `ETIMEDOUT`, `ENOTFOUND`, `ECONNREFUSED`, `socket hang up`, `network error`) to `NON_RETRYABLE_STARTUP_PATTERNS` so network failures never trigger arg-stripping retries.
- **H3 Cross-Platform `context-budget-ab` Fixture (OD-09)**: Generates `.cmd` on Windows and POSIX `sh` scripts with `chmod 0o755` on other platforms via `process.platform`.
- **H4 Antigravity `--no-server` Single Retry & Terminal Diagnostics (OD-11)**: Zero-side-effect, empty-stderr, no-result exit 1 without permission denials retries once with `--no-server` placed before `-p` (keeping effort/context parameters). Terminal Antigravity failures now surface `lastStepType`, `eventCount`, and denied MCP tool names with a read-only permission hint.

### Obsidian Prism Chat Console Refactor
- **46px Single-Layer Top Bar + 232px Solid Session Rail**: Removed legacy `controlbar`, statusbar, and eyebrow labels; single-row `nowrap` top bar moves sync diagnostics into `title`/`aria-label`. Added a collapsible 232px solid session rail (760px/1100px breakpoints, App-owned delegate-task toggle and session filter).
- **Aurora Pure-Gradient Backdrop & Solid/Reduced Fallback**: Independent `--aurora-*-rgb` tokens and `--aurora-opacity` (`0.45` obsidian, `0.4` warm/crystal/alabaster) render `rgb(var(--aurora-*-rgb) / var(--aurora-opacity))` without `color-mix`. `--aurora-opacity` is forced to `0` under `solid`, reduced-transparency, reduced-effects, and `forced-colors`.
- **Default Chat View Preserving Explicit Flow**: Factory `defaultView` is now `chat` (including cold-start empty snapshots), while an explicitly persisted `flow` choice is fully respected.
- **Frameless Reading Stream & `tool-group` Folding**: Borderless assistant messages (14.5px/1.7) with distinct user bubbles; `buildChatBlocks` folds consecutive tool events into collapsible `tool-group` blocks (errors never grouped) and `openToolGroups` preserves expansion state. Keycap handoff dividers and compact amber-edged approval cards.
- **Unified r=20 Glass Composer Capsule**: Sticky in-flow rounded-20px glass composer with prism rim and transparent textarea, embedding the solid team bar.
- **Removed Top Conductor Bar & Embedded Conductor Dropdown (OD-10)**: Removed the standalone top `createConductorBar`; the team bar embeds a compact conductor dropdown `[data-conductor-provider]` alongside member chips, override popovers, and parallel/roundtable toggle.
- **Singleton Popover Mutex & Lifted Chat State**: Global popovers register close callbacks for mutual exclusion; `teamMode`, `teamMeetingMode`, `selectedWorkerIds`, `workerOverrides`, `draftText`, and `sessionFilter` are lifted into App-memory `chatState` so settings roundtrips never lose drafts or overrides (zero Web Storage).
- **180px Left-Nav Settings & In-Place Antigravity Permissions**: Left 180px vertical ARIA tablist (horizontal segmented pills below `760px`) with search in the settings header; CLI cards collapse to a single line by default (with model chip) and expand to model/parameter controls plus in-place Antigravity permissions (`unrestricted` double confirmation unchanged; safety tab keeps a location note); theme swatch cards in Appearance.

### Single-Source Cross-Module Budget Sync
- **Hard Budgets Aligned with `scripts/check.mjs`**: `dist <= 737,280B`, `app.css <= 57,344B` (warn `51,609B`), `app.js <= 235,520B` (warn `215,040B`), synced across `package.json` bench args, budget gate tests, `architecture.json`, `AGENTS.md`, and `ARCHITECTURE.md`. MCP tools `36`, `appOnlyWrite` `15`, and feature switches `4` are unchanged.

### Fixes (Qoder Preflight)
- **Antigravity Parser & Retry Preflight Fixes**: `parser.ts` no longer writes soft-denial `errorText` prematurely (real result detail takes priority), narrows non-tool `step_update` denial matching to explicit tool/error/denial fields so ordinary thinking text is not misclassified, and only appends denied-tool suffixes to `error` events on confirmed permission denials. `capabilities.ts` mirrors the OD-08 network error exclusions, and `tests/phase0-gates.test.mjs` guards reads of gitignored `docs/agent/architecture.json` with `existsSync`.

## [0.27.0] - 2026-12-27

### Architecture & Reliability (Stages 0–2)
- **Gate Hardening & 5 P0 Fixes**: `scripts/check.mjs` fails closed when `evaluateAppOnlyWritePolicies` markers are missing, enforces `<= 500` lines on all `src/server/core/*.ts`, adds `evaluateCssNoDataImage`, and tightens hard budgets to `dist <= 696,320B` (680KB) / `app.css <= 53,248B` (52KB); `task-acp.ts` enforces strict `typeof existing?.taskId === "string" && existing.taskId === task.id`; `TaskManager.shutdown()` flushes before tree-kill (`<= 800ms`), races `deadline(1200)`, and records `shutdown_unverified` on timeout; extracted pure `task-headless-retry.ts` keeping all 4 safety fences plus OpenCode 1.19.6 patterns; moved `v026-release-gates.test.mjs` fixture into repo `.ctc-roots-*`.
- **Hotspot Splits & Thread/Turn Bridge**: Split `session-store.ts` (499→412 lines) into `tasks-index.ts` & `frozen-fragment.ts`, `dispatch.ts` into `dispatch-meeting.ts` & `dispatch-wait.ts`, `task-headless.ts` into `task-headless-retry.ts` & `task-headless-doubao.ts`, and moved finalizers into `runtime/task-finalizer.ts`; added `core/thread-store.ts` (`<data>/threads/<id>.jsonl`, `0o600`, 256KB cap, truncated tail tolerance, read-only never rewrites, 16 lossless recent turns + collapsed older tool outputs); added optional `providerId` on `team_send` for in-place CLI switching; expanded `team-context.ts` to 16 turns with tiered budgets; reused 80% watermark for optional checkpoint button (zero implicit LLM calls).
- **Event-Driven `wait()`, ACP Hot Pool, Circuit Breaker & Scheduler**: `wait()` subscribes to `onRevision` before reading memory state; added `runtime/acp-pool.ts` (`<= 2` per provider, `<= 4` global, 5min unref'd idle TTL, `opencodeDaemonPool` stays detached), `runtime/orphan-reaper.ts` (single-flight 30s unref'd), and `runtime/circuit-breaker.ts` (60s window, 5 attributable failures, 30s–10min cooldown, `half-open` single probe, never silently swaps providers); `team_conductor_meeting` supports per-worker overrides and skip-and-continue on upstream failure; `pump()` uses per-provider ready queues + critical-path priority; `buildUpstreamContextBlocks()` gives 60% budget to recent 2 hops; detached dead `opencode-daemon.ts` import from `task-execution.ts`.

### 4D Orthogonal Optical UI & Performance (Stage 3)
- **10-Field `config.appearance` & `theme.ts`**: Whitelisted and validated `material`/`palette`/`accentPreset`/`customAccentHex`/`glassBlur`/`prismIntensity` without flattening legacy glass/prism names; lowered luminance threshold `0.45 → 0.18`; writes `data-material`/`data-palette`/`data-accent` alongside `data-theme` alias.
- **Materials, Contrast & Strict CSP**: Default `obsidian-prism` + 4 palettes + 5 accents + 2 sliders; full WCAG `>= 4.5:1` contrast (`obsidian #8790A4` / `warm #969187` / `crystal #56657C` / `alabaster #666057`); converted brand icon to inline `<svg>` DOM for strict `img-src 'self'`; `frosted-glass` uses CSS dual repeating gradients (zero `data:image`); glass quota `solid === 0`, optical visible `<= 4`, no nesting.
- **Zero-Reflow Chat, Optical Guard & Drawer**: Cached blocks and `nearBottom` in `chat.ts`, silenced pipeline status noise into pulse dots & micro-capsules (`acp_hot_reused` 600ms flash / `startup_arg_retry` amber capsule), rendered `provider_switch` `role="separator"` dividers and 80% checkpoint button; single/team composer switch with `⚙` override amber dot; `flow.ts` collapsible right drawer (44px drawer rail / 320px expanded; top bar height was 44px in 0.27.0 and upgrades to 46px in 0.28.0); added session-memory-only `optical-guard.ts` (zero `localStorage`); pruned dead legacy CSS.

## [0.26.0] - 2026-12-26

### Architecture & Slimming
- **Four-Layer Decoupling**: Split into Layer 1 `src/shared/types/*`, Layer 2 `src/server/core/*` (<500 lines each), Layer 3 `src/providers/<id>/*` + `registry.ts` (zero cross-provider imports), and Layer 4 `src/server/runtime/*`; enforced import matrix in `scripts/check.mjs` and enabled UTF-8 charset on server esbuild output.
- **Full WSL & Built-in Worktree Removal**: Removed WSL, worktree, diff-drawer, playbooks drawer, and `tools/review.ts` (keeping a single silent config strip for legacy `wsl`/`wslCliBridge`); moved approval handlers into `tools/dispatch.ts`; MCP tools 41→36, `appOnlyWrite` 17→15, switches 6→4; added hierarchical `WorkspaceEditQueue` to serialize overlapping `edit` cwds.
- **Tighter Hard Budgets**: `dist` `1,000,745 B → 715,437 B` (≤720 KiB), `app.js` `357,806 B → 228,037 B` (≤230 KiB), `app.css` `103,434 B → 43,003 B` (≤60 KiB), `settings.ts` `3,333 → ~300` lines.

### Fixes & Reliability
- **OpenCode 2.6.7 Error Whitelist & Retry Fence**: Whitelisted `error.name` and `error.data.{message,ref<=64,statusCode,isRetryable}`; 5xx classified as non-retryable `unknown`; blocked arg retries on 401/403/429/5xx and added `CLI_TEAM_ERROR_RETRY=0` rollback plus real redacted 2.6.7 fixture.
- **DirWatcher & 10MB JSONL Guard**: Integrated `DirWatcher` (`CLI_TEAM_STORE_WATCH=poll` fallback), capped `LineSplitter` at 256KB with zero-concat overflow discard, and hardened `store-task-log.ts`.
- **Named-Pipe Writer Lock & Self-Healing Exit**: Replaced slow PID polling with per-dataDir named-pipe/Unix-socket exclusive lock (kernel-released on `SIGKILL`, `CLI_TEAM_LOCK_BACKEND=legacy` fallback); added 2s stdio `ppid` watch and 1800ms hard `shutdown()` timeout.

### UI & Standalone
- **3+System Solid Themes & Two-Column Workbench**: Removed 8 legacy themes and all `backdrop-filter`/glass/glow; kept `graphite`, `paper`, `mist`, and `system` (with legacy migration and `forced-colors` support); split CSS into 5 layered files and rewrote Settings into 3 minimal ARIA APG groups.
- **Standalone Caching & SSE Replay**: Added content-hashed immutable assets, `ETag`/`304`, in-memory `br`/`gzip`, `CLI_TEAM_STANDALONE_CACHE=off` rollback, SSE `Last-Event-ID` 256-entry replay, 15s heartbeat (no idle extension), and `BroadcastChannel` tab sync.

## [0.25.0] - 2026-12-26

### Added
- **Conductor Shell & 1-Click Team Meetings (`conductor.ts` / `conductor-bar.ts` / `team_conductor_meeting`)**: Added a Conductor Bar in Chat with persisted `conductorProviderId` to launch parallel or roundtable multi-CLI meetings. Total MCP tools are now 41, with `team_conductor_meeting` marked `appOnlyWrite: true` (17 total, requiring runtime `sessionNonce`), strict boolean `readOnly`, max 8 workers, recursion guard, and Windows/WSL isolation.
- **Real Upstream Summary Injection**: Added `buildUpstreamContextBlocks()` in `task-scheduler.ts` (decoupled from `memberView`) so roundtable workers (depending on all prior workers) and the Conductor synthesis task receive redacted, angle-escaped, budgeted `<team-readonly-context scope="upstream_summary">` blocks.
- **Standalone Readiness Endpoint & `npm start`**: Added `npm start` and `/api/health` (`GET`/`HEAD`, `200`/`503` based on core store readiness, returning `version`/`uptimeMs`/`mode`, never exposing `sessionActive`, and intentionally not refreshing idle session timeout).

### Fixed & Hardened
- **PTY Misdetection & `standaloneMode` Split**: Kept explicit `--mode=standalone` and rejected invalid `--mode=*` flags (no `process.stdin.isTTY` guessing); injected `standalone` directly via `RequestContext`/`core.ts` and removed `argv` fallback in `tools/shared.ts`; refused implicit plugin-root fallback in `resolveDelegateContext`.
- **OpenCode Daemon Pool Stopgap & Decoupling**: Kept ref'd `delay()` in `opencode-daemon.ts` with early exit/error wakeup; guarded busy slots (`inUse > 0`) in `ensureSlot()` so probe timeouts fall back instead of killing active tasks; switched Windows exit cleanup to `spawnSync` (2s timeout); decoupled production `acquire()` in v0.25.0 pending v0.26 OpenCode 2.6.6 auth/TOCTOU rework.
- **Store Composite Signature**: Upgraded `storeIdleSkipScan` to require both matching directory `mtimeMs` and identical sorted `.json` filename set, pruning externally deleted task entries on refresh.
- **Updater Preflight Hardening**: Added POSIX `X_OK` check, `whichCache` generation counter, and synced `clearShimCache()` in `process.ts`; failed fast with guidance for WSL updates, reused `buildSpawnSpec` with one PATH-refresh retry on non-WSL updates, cleared probe backoff only on `succeeded`, and stopped caching failed `null` in `pythonPromise`.
- **Settings Single-Panel Tabs, ARIA & Theme Perf**: Switched Settings to single-panel rendering with full ARIA APG `tablist/tab/tabpanel` (arrow/Home/End keys, `data-focus-key`, search-vs-tab coordination, cached search text); removed global `activeHubSection` and dead code; removed `background-attachment: fixed`, deleted dead T3 CSS, and added `.settings-hub-nav` to all three reduced-transparency/effects/motion fallback blocks.
- **Conductor Bar UX & A11y**: Read `snapshot.standaloneMode`, preserve topic/drawer on error, guard Enter against IME composition, defensively guard `sync()` and prune disabled workers, add `aria-pressed`/`role="status"`/`aria-controls`, focus the synthesis task after launch, and toast async install/update failures.

### Flag Convergence & Gates
- **26+1 → 6 switches**: Removed `legacy020CompatEnabled()` (`schemas.ts` and `watchdog.ts`), moved multi-signal mode to `WatchdogConfig.multiSignalMode` (`off | shadow | enforce`), folded 16 ON switches and 1 OFF (`sessionProcessReuse`), removed `sessionT3Layout` and dead env `CLI_TEAM_WATCHDOG_MULTI_SIGNAL`, and deleted the emptied Expert Overrides fold. Only 5 user-facing switches plus 1 internal env-only `opencodeDaemonPool` remain.
- **Gate Enhancements**: Added an `app.css` 90% warning threshold and optional `--release` / `CLI_TEAM_RELEASE_CHECK=1` clean-tree check in `scripts/check.mjs`, plus `entryParseBytes` and `initializeP95Ms` in `scripts/bench.mjs`.

## [0.24.0] - 2026-12-22

### Added
- **Unified Settings Center (Master-Detail)**: The settings page is rebuilt as a single page with section navigation (CLI & models / Appearance & themes / Execution & concurrency / Safety & approvals / Watchdog & runtime / Environment & diagnostics) plus cross-section instant search, replacing the old Common/Intermediate/Advanced tiers; the first screen focuses on installed and enabled CLIs.
- **Four new material themes**: Added Liquid Glass, Frosted Glass, Parchment, and Prism. Body and secondary text (including `--text-3` / `--text-4`) all meet ≥ 4.5:1 contrast, and gracefully degrade to high-opacity solid surfaces under `prefers-reduced-motion` / `prefers-reduced-transparency` / `data-reduced-effects`.
- **Command palette & redacted export**: Added a `Ctrl/Cmd+K` command palette (fuzzy switch views and all 11 themes, open settings sections, refresh, open the active task Diff, run Doctor) and one-click redacted session/run export (Markdown/JSON, entirely client-side Blob download, zero server calls, second-pass redaction and byte-cap truncation).
- **Chat & task enhancements**: Event-category filtering, per-file collapsible Diff, and a context water-level bar; plus a standalone side-effect-free Git checkpoint reserve module `checkpoints.ts` (not yet wired into MCP tools or UI).

### Performance & Storage
- **Hard budgets +20%**: Source lines/bytes, `app.js`, `app.css`, `server.mjs`, server chunks, core chunk, and total dist are all raised by 20% (`1.15 × 1.2 = 1.38`), synced across `scripts/check.mjs` and `docs/agent/architecture.json`.
- **Hotspot module split**: Added `store-audit.ts`, `store-codec.ts`, `src/server/tools/*`, `opencode-daemon.ts`, `worktree-pool.ts`, `checkpoints.ts`, and `src/shared/export-bundle.ts`, `command-palette.ts`, `styles-hub.css`, `styles-features.css`; the switch registry now totals 26 (new internal `opencodeDaemonPool`, default off).
- **Cold start & hot paths**: Compact single-line task JSON (legacy pretty JSON still readable), a `tasks-index.json` index, revision-frozen snapshot fragment cache, the `opencodeDaemonPool` daemon pool, and a reserved `WorktreeWarmPool` warm worktree pool (`warm()` is not yet called automatically, deterministically falling back to `prepareExecutionWorktree`); the entrypoint keeps `setTimeout(..., 60)` before loading `core.js` to protect the cold `emptySnapshot <= 15ms` fast path.

### Fixed
- **Contradictory degraded-retry errors**: Fixed degraded-parameter retries still emitting a contradictory "will not auto-retry / CLI invoke failed" error event; the first error is now flushed via try/finally even when `waitForProcess` throws.
- **`_appNonce` compatibility patch**: When the host strips `_meta`, `_appNonce` is retried per tool allowlist while keeping constant-time validation and fail-closed behavior; read-only / non-appOnlyWrite tools never receive it.
- **Cross-platform test fixtures**: Fixed 9 cross-platform (Windows / Linux / macOS) test fixtures.
- **Provider update flow fixes**: `health.ts` `commandArgv()` deduplicates a leading token matching `provider.executable` or the custom executable path (fixing self-updating CLIs like `qodercli qodercli update` treating the subcommand as a prompt); `checkAllUpdates()` now calls `team_provider_probe({ checkUpdate: true, allProviders: true })` instead of the deprecated/host-disabled `team_provider_check_updates`; added `buildNpmNoUserconfigRetryArgs()` to retry `npm` once without userconfig on `is not a legal HTTP header value` errors.

## [0.23.0] - 2026-12-21

### Security & Protocol Fixes
- **Fail-closed ACP approvals & fallback guards**: Single `allow` now matches only exact `allow_once` (never upgrades to `allow_always` or fuzzy substring matching) and fails closed instead of emitting hardcoded strings. `doubao` ACP uses its actual provider profile for effort degradation and login hints. `AcpAuthError` fails directly instead of silently falling back to potentially broader headless permissions. `permission_denials` are now collected across all providers.
- **OpenCode retry & manifest alignment**: Fallback retries reuse the single computed `opencodeContextInjected` / `opencodeInjectedEnv`; aligned `doubao` to no-resume across both `provider-manifest.ts` and `capabilities.ts`.
- **Context truncation & protocol drift baseline**: Truncation entity guard now preserves decimal/hex numeric entities (`&#123;` / `&#x1F;`). Added `capabilityVerified` (`captured` / `documented` / `unverified`) to `provider-manifest.ts`, forcing uncaptured providers to `usage: "unreported"`. Added read-only `protocolDrift` hints in `health.ts` (never mutating CLI flags) and honestly labeled synthesized NDJSON fixtures (`claude` / `codex` / `antigravity`).
- **Takeover relay preview & session isolation**: Added pure `buildTakeoverRelay` (strict order: redact → `escapeDataAngles` → entity-safe truncate → wrap closing tag → `contextDigest`), persisted atomically with mode `0o600` (recording stripped env key names only). `team_task_detail` exposes read-only `takeoverPreview` (no `sessionNonce` required, allowed in `readOnlyMode`), and `team_task_takeover` verifies `contextDigest` against TOCTOU. `team_snapshot` defaults to same-session bodies plus lightweight `crossSessionSlots` counts (`includeCrossSession: true` tags foreign tasks `hostIsolated: true`). Standalone rejects host-owned tasks with clear isolation copy.
- **Tool contracts & static gates**: Frozen at 40 MCP tools with explicit `appOnlyWrite: true` on all 16 appOnly write tools in both `_meta` and `TOOL_POLICIES`; fixed `team_provider_models` / `team_provider_check_updates` to `READ_POLICY`, deprecated 4 overlapping tools, and compressed verbose descriptions. Added single-source `SKILL.md` parity, server-chunk total (`<= 540,000 B`) and `core-*.js` (`<= 170,000 B`) caps, and non-fatal `store.ts` / `tools.ts` line-count warnings in `scripts/check.mjs`.

### Performance, Storage & Cross-Platform
- **Store cache & crash-flush fixes**: Kept `listCache` active with `evictedIds.size > 0` to avoid O(N) synchronous reloads; fixed inverted `flushAllSync()` check and cleaned `persistQueues` / `lastDeferSignalAt` so settled tasks are not rewritten to `.crash2.tmp` on exit.
- **Audit log rotation & tail reads**: `approvals.jsonl` and `merges.jsonl` now rotate serially at 4 MB (keeping `.1.jsonl`) and read a 256 KB tail while staying fail-closed on I/O errors.
- **macOS process identity & path warnings**: Added `darwin` `resolveProcessStartTime` via `ps -o lstart=` (with pure parser unit tests); `paths.ts` keeps `~/.qoder-cn` fallback with an explicit stderr warning; host configs and `sync-antigravity.mjs` preserve explicit `CLI_TEAM_DATA_DIR`.
- **Dead-code cleanup & switch governance**: Removed unused `chunkBodies` (`ui.ts`), `UI_CHUNK_PATH_RE` (`standalone.ts`), duplicate ACP close in `tasks.ts`, duplicate auth checks in `tools.ts`, and redundant 500ms interval in `settings.ts`. Kept 25-switch backward compatibility in `features.ts` while adding a 5-switch user-facing subset and `resolveWatchdogMultiSignalMode()` (`off|shadow|enforce`). Added `--evict` (`taskCount=250`) to `scripts/bench.mjs`.

### UI Copy & Lightweight Loops
- **Plain-language receipt bar**: Added pure dictionary `src/shared/receipt-copy.ts` and a collapsible receipt bar in Chat / Task Detail (raw enums and drift hints stay inside collapsed details). Fixed duplicate `估算 tokens`, wrong WSL dir hint, and raw `mergeWorktreeReview` copy (now plain Chinese + jump-to-Settings button; default remains OFF). Added layer-1 banned-term regression checks in `scripts/ui-check.mjs`.
- **Draft safety & recovery**: Per-session draft isolation, submit anti-double-click with draft preservation on failure (no auto-retry), clean `session_expired` input lock, `cancelled` / rate-limit retry & switch-CLI actions, reused `openWorktreeDiff` button in Chat, and read-only takeover relay preview bound to `contextDigest`.
- **Single-IIFE budget discipline**: Dropped `src/shared/features.ts` from the browser bundle; `dist/app.js` is `320,913 B` (`+4,327 B`), `dist/app.css` is `90,217 B` (`+1,283 B`), combined net delta `+5,610 B` (`<= 6,144 B` limit).

## [0.22.1] - 2026-12-21

### Fixed
- **Fixed the 0.22.0 snapshot sync failure**: `team_snapshot` is no longer rejected wholesale when the shared task store contains historical tasks bound to other host sessions; it only rejects when `args.sessionId` disagrees with the request context session, while per-task reads and writes keep task-ownership checks.
- **Fixed false cwd-range rejections in chat dispatch**: when the host reports the plugin install directory as a workspace root, the server no longer treats it as the default working directory or a cwd allowlist entry; dispatch falls back to the task's own `cwd` while keeping existence, directory and realpath validation.
- **Fixed OpenCode `#variant` unavailable not triggering fallback retry**: widened startup-arg retry patterns to match `variant unavailable/not available/not supported/unsupported`, allowing a single `stripOptionalParams` retry before side effects and recording stripped `reasoningEffort`/`contextWindow` in `degradedParams` and the retry event.
- **Fixed Linux / macOS treating `/` paths as WSL**: `isWslCommand`, `tasks.ts`, `resolveProviderEnv`, `task-recovery.ts`, `chooseAutoProvider`, and `health.ts` now infer WSL from `/` only on Windows hosts.
- **Fixed Linux zombie processes reported as alive**: `isPidAlive` in `watchdog.ts` and `concurrency-guard.ts` checks `/proc/<pid>/stat` on Linux and treats `Z`/`X` states as dead.
- **Fixed duplicate identical `error` events on failure**: `task-headless.ts` deduplicates the exit error event against the last appended `error` event.
- **Unified `cwd` fallback between `team_playbook_run` and `team_delegate`**: both fall back to explicit task `cwd` when the host provides no valid root while keeping existence, directory, and realpath checks.
- **Improved cross-platform gates and artifact budgets**: `scripts/smoke.mjs` waits for child exit and retries temp cleanup; `scripts/ui-check.mjs` supports `CHROME_PATH` plus macOS/Linux browser paths; updated budgets to `app.js <= 336 KiB` (`344,064 B`) and `dist <= 960,000 B`; precisely skipped Windows-only tests and non-Git `check-ignore` checks.

## [Unreleased / 0.22.0] - 2026-12-18

### Added & Improved
- **Lightweight plain-text Token HUD**: the chat header status chip and task detail show `cache-read(hit) / input(new + cache-write detail) / output` plus the cache hit rate (`cacheHitRate`). Follows the `verified` / `partial` (live, not terminal) / `unreported` three-state contract; legacy tasks or unreported usage show "未上报" and never an estimate.
- **Read-only write protection**: when the disk is read-only (`readOnlyMode`), new dispatch, send, approve, cancel, merge and "save permission policy" are disabled with permanent readable hints in the chat and settings views.
- **Standalone session-expired guidance (V17)**: standalone now refreshes activity only on real task-output events or explicit user actions, so a bare SSE heartbeat no longer keeps an idle session alive forever. Before clearing an expired session the server pushes a `session_expired` event; the page immediately stops auto-reconnect and polling and shows "会话已过期，请从终端重新打开控制台链接".
- **UI size & architecture closure**: provider-specific startup-arg error patterns are inlined into `capabilities.ts` and its dependency on `provider-manifest.ts` is dropped (≈5KB reclaimed from the browser bundle); settings imports the shared `antigravity-policy` and the `UI -> server` transition allowlist is removed (zero exception); the `tasks.ts` decoupling target tightens to `<= 800` lines.
- **Cold-start `emptySnapshot` fast path (S3-1)**: an empty data directory answers with an O(1) provisional empty snapshot before the full core initializes (marked `cached/loading`, preserving a valid V29 `defaultView` and the real process epoch; skipped when tasks exist, a disk snapshot cache is present, or for incremental/conditional requests or when `snapshotDiskCache` is disabled). Core loading and `which` / Windows `.cmd` shim prewarm run asynchronously after the handshake. Measured `initialize -> emptySnapshot` P50 ≈1.7ms and ≈7ms server overhead after subtracting the bare Node spawn baseline.
- **Dispatch speedups & observability (S3-1)**: realtime model discovery is single-flight per `provider + cacheFile` with persisted failure cooldowns; WSL discovery/path resolution shares a 5-minute TTL single-flight cache; `metrics.jsonl` adds `dispatch_stages` sub-stage timings (validate/modelCheck/skills/worktree/spawn/first event). After startup prewarm, `dispatch -> spawn` P50 drops from 110ms to 36ms (-67.3%).

### Fixed
- Fixed standalone idle sessions never expiring because a bare SSE connection alone kept them alive.
- Fixed `team_provider_models(cachedOnly: true)` still possibly spawning a background model-discovery CLI when no cache exists; it now returns local/builtin models or an empty result without spawning.

## [0.21.0] - 2026-12-16

### Added & Improved
- **Notify-only watchdog by default**: the 120s idle auto-kill is removed by default. At the configurable threshold the watchdog records a signal snapshot (last output time, child process, CPU, mtime, output delta) and prompts Continue / Extend / Terminate (new appOnly tool `team_watchdog_decision`); the auto hard cap (`autoKillAfterMs`) is off unless explicitly configured; the ACP 5-minute warm-session idle joins the unified signal log. Multi-signal liveness runs in shadow mode first (enforcement switch off by default). Terminated tasks keep full logs and scene; no checkpoint/resume is promised.
- **Adaptive chat & slash palette**: the parameter bar shows only active chips (model/context/mode/effort/skills) with the rest folded into More Options; model and context are merged and grouped (free / custom / other); typing `/` opens a grouped slash palette (console built-ins, pass-through CLI native commands, skill attach) with fuzzy filter, arrow/Tab/Enter/Esc and IME guard; paths like `/usr/...` are not intercepted, unmatched input is sent raw, and Enter only selects while the palette is open.
- **OpenCode model metadata & context tiers**: `ProviderModelOption` gains `billing` (free/paid/unknown, never guessed, with verifiable source), `contextMax` and `contextSource`. Free and custom models are separated; custom models can pick context tiers with precedence user override > `limit.context` > unknown; dispatch freezes a task-level model snapshot without changing defaults; standalone sessions inject merged context through `OPENCODE_CONFIG_CONTENT` (verified; never modifies `opencode.json`), falling back to display + manual input otherwise.
- **Three-tier Settings with search**: Common / Intermediate / Advanced tabs plus search, debug switch row removed, duplicate send-key control removed, avatar entries merged, destructive actions confirmed, empty-state guidance, and lossless legacy config migration.
- **First-screen & runtime performance**: tiny entry `index.ts` + lazy `core.ts`, disk snapshot cache served first with background refresh, incremental `team_snapshot` delta with full-reconcile fallback, SSE event-driven standalone refresh with polling fallback, rAF stream coalescing, crash-safe synchronous flush, legacy task JSON compatibility.
- **Stability & rollback switches**: 9 new feature switches (snapshot cache, incremental snapshot, event-driven refresh, UI frame coalesce, crash flush, watchdog shadow/enforce, session process reuse, OpenCode context injection), session/process reuse default off with no cross-task/cross-model reuse; added watchdog false-kill probe, A/B benchmark, soak and fault-injection tests.

### Fixed (0.21.0 hidden defects, no version bump)
- **Snapshot cache vs incremental collision**: snapshots carry a process `epoch` (pid+startTime); `unchanged` now requires both revision and epoch. Loading disk tasks bumps revision and realigns every task. Cached first-screen/local snapshots strip approvals and watchdog prompts and never feed `sinceRevision`; delta merge checks epoch and rejects cached baselines, falling back to an immediate full reconcile on mismatch.
- **Batch approval digest**: snapshots and `team_approve_batch` compute `batchDigest` over all pending requests and accept either the subset or full digest, fixing the "digest mismatch" error when several tasks await approval.
- **Watchdog**: clears stale prompts on output resume, cancel/interrupt/fail/finish, and drops terminal-task prompts on reload; fixes the 1ms re-arm busy loop under enforce+shadow; ACP active-turn idle now records a signal instead of killing; cross-session watchdog prompts are surfaced in a top strip.
- **OpenCode**: follow-up turns refresh the model snapshot; `OPENCODE_CONFIG_CONTENT` deep-merges the user's existing env (degrades instead of clobbering) and propagates into WSL; `opencodeContextInjected` reflects the actual injection; context precedence is single-turn choice > provider override; selecting the default model clears the task-level model.
- **Slash palette**: mid-line slashes like `ls /` no longer select/clear on Enter; navigation ignores Ctrl/Cmd/Alt; selection is remapped by id after filtering; replacement range uses the token end; the overlay closes on submit.
- **Settings**: search term persists across the 1s rebuild; matching collapsed cards auto-expand; dangerous confirmations focus Cancel; "restore default avatar" is confirmed; new watchdog threshold and feature-switch entries persist to `TeamConfig.featureOverrides` (env still wins).
- **Performance & consistency**: SSE disconnect now truly falls back to polling; event-driven refresh gains a 500ms cap plus in-flight replay to avoid starvation; crash flush writes in-flight persists; `snapshotDiskCache` off clears the stale cache file.
- **Acceptance report**: `artifacts/reports/0.21.0/REPORT.md` numbers corrected to match `bench-0210.json` (dispatch→first output is +3.4% slower), noting thresholds were post-hoc and that "first-screen interactive" only checks a DOM marker and "startup" means server-ready.
- **Multi-CLI review remediation**: raised realtime model discovery timeout to 15s (configurable) and updated built-in Antigravity catalog; fixed watchdog shadow liveness isolating host CPU proxy and advancing output baseline on `touch()`, required active prompt for `team_watchdog_decision`, surfaced cleanup errors without false `watchdogTerminated`, enforced `autoKillAfterMs > idleTimeoutMs`, and corrected `watchdogMultiSignalEnforce` description; synchronized `batchDigest` across all pending tasks on incremental snapshots and task details plus full `flowDiagnostics` scope; fixed clearing default model to preserve `modelSnapshot` and `modelContextOverrides` precedence and guarded `OPENCODE_CONFIG_CONTENT` against nested non-object overwrites; refreshed cross-session watchdog top strip in `scheduleChatPatch`/`handleToolResult`, focused real context selector on chip click, and unified dangerous confirmations onto `confirmAction`; enforced Windows/WSL isolation in `takeover` and fail-closed read-only/retry guards in `index.ts`/`core.ts`/`store.ts`; updated `ARCHITECTURE.md` to 25 switches and included bilingual docs in `scripts/package.mjs`.

## [0.20.0] - 2026-12-14

### Added & Improved
- **Worktree Diff Review & Safe Local Merge Loop**: Added `team_review_changes` (`git merge-base` diff covering committed + untracked changes) and `team_merge_preview` (`git merge-tree --write-tree` + temp `GIT_INDEX_FILE` conflict and dirty-tree preflight) plus a Unified Diff drawer. When `mergeWorktreeReview` is enabled, `team_merge_apply` / `team_merge_undo` provide a guarded `--no-ff` merge loop with 5-minute single-use `confirmToken` bound to `treeOid` (TOCTOU guard), per-repo merge locking, dirty-workspace refusal (never auto-stashes), `refs/cli-team-backup/<taskId>` backup ref, write-ahead `<data>/audit/merges.jsonl` audit logging, 24h `git revert -m 1` undo, and double-confirmed worktree cleanup.
- **Execution Trust, Instant Approval Wakeup, Qoder Auth & Capability Polish**: Fixed Qoder CLI `status` login probing with strict PII/token sanitization (verified via probe, 3 consecutive live `team_delegate` calls, and `team_doctor`); updated `team_wait` to wake immediately on un-escalated `waiting_approval` with inline approval details; fixed false approval prompts on closed-stdin `stream-json` streams and global `empty_output_exit_zero`; collapsed Doubao `[cli-chat]` internal noise; retained 512 KB results with UTF-8-safe paginated `team_task_detail`; split Settings into **Basic / Advanced** tabs with `400K`/`1M` Qoder labels, OpenCode `#variant` / `--thinking` / `--standalone`, hidden/annotated unsupported params, and provider-scoped autosave notices.
- **Runtime Nonce Auth & Boundary Hardening**: Bound all `appOnly` write actions (approvals, retry/takeover, merge apply/undo) to a strict per-process 256-bit runtime `sessionNonce` and `sessionId` task-owner verification, enforced `realpath` boundary checks against symlink/junction escapes on `cwd` and worktrees, and introduced a clean Chat 3-chip bar (CLI / mode / cwd) with a first-time edit confirmation prompt (`once` / `session` / `always`).
- **Playbooks, Generalized ACP & Diagnostics**: Added `team_playbook_list` / `team_playbook_run` (`code-review-panel`, `plan-pk`, `pipeline`) with a live-updating Conclusion Card drawer, generalized ACP for `doubao acp serve` (`doubaoAcpTransport` off by default), and redacted `team_doctor` diagnostics in MCP + Settings Advanced.
- **Microkernel Split & CSP-Safe Budgets**: Split `src/server/tasks.ts` into 5 focused modules (`<= 1,200` lines), enabled server ESM code splitting (`<= 350 KiB`) while keeping CSP-safe single-file IIFE UI inlining (`<= 310 KiB`), converged 5 hot-path flags to default ON, and removed `startupSnapshotPrebuild`.

## [0.19.5] - 2026-12-13

### Added & Improved
- **Strict Windows & WSL Isolation (Plan A)**: Settings splits active CLIs into **Windows Host** and **WSL** groups and adds a `WSL Default Working Directory` field (rejecting Windows paths and `/mnt` mounts). Chat groups the CLI selector with `<optgroup>`, remembers and switches host vs. WSL working directories automatically, and shows a guard banner while disabling send on cross-environment path mismatches. Backend `chooseAutoProvider` filters candidates by working directory environment, and `team_delegate` rejects cross-environment paths in both directions.

## [0.19.4] - 2026-12-13

### Added & Improved
- **Minimal Settings & Visual WSL Bridge**: The main Settings list shows only installed and enabled CLIs; inactive/uninstalled CLIs, custom CLI forms, team members, and skill trust boundaries are collapsed by default. The "Other CLI Tools" selector shows tool names only. Added a right-side **WSL Bridge** card (toggle, distro, `team_wsl_discover` scan & collapsible list, persisted in `TeamConfig.wsl` with env-var precedence).
- **Clean Streaming Chat UI**: Chat focuses on direct chat sessions by default with an optional toggle to include delegated MCP tasks. Consecutive streaming `assistant` chunks merge cleanly, duplicate `result` events are suppressed, and repetitive system/tool logs collapse into compact status lines/capsules. Slimmed top bar with a "More Options" drawer and fixed bottom composer clipping.
- **Configurable Send Shortcut (Default `Enter`)**: Chat sends on `Enter` and inserts a newline on `Shift+Enter` by default (with IME composition guard), switchable to `Ctrl/Cmd+Enter` from either the composer or Settings (`TeamConfig.chatSendKey`).
- **Bundle Size Optimization**: Parameterized and inlined remaining built-in cat SVG templates in `src/ui/assets.ts` to keep `dist` under the hard budget.

## [0.19.3] - 2026-12-13

### Added & Improved
- **WSL Symlink Discovery & Watchdog Inner Cleanup**: `wsl.ts` uses `find -L` to discover symlinked CLIs while still rejecting `/mnt` targets via `readlink -f`; `watchdog.ts` cleans up WSL inner tagged processes before `taskkill`; Settings displays `WSL · <distro>` badges.
- **Portable Avatar Hot-Reload, GIF Support & Standalone `/avatars/`**: Added PNG/JPEG/WebP/SVG/GIF validation and `profile/avatars/<cli>.<ext>` hot-reload without storing Base64 in state files; added session-protected `GET /avatars/<file>` in standalone mode and stripped `#token=` after cookie exchange.
- **t3 Workbench & Recovery UI**: Marked the right inspector explicitly as tool/change events (not file-level diff), collapsed tool/long status events into capsules, added `@cli` / `/model` shortcuts, and added in-place retry / takeover actions when `task.watchdog` is enabled.
- **Build & Gate Hardening**: Inlined 10 template animal SVGs, added hard line-count gates (`tasks.ts <= 2,944`, `wsl.ts <= 250`) in `scripts/check.mjs`, and parallelized `Store.init()` reads.

## [0.19.2] - 2026-12-13

### Fixed & Polished
- Added MCP `resources/read` primary channel and `team_avatar_read` fallback for custom avatars; kept entry icons for host tool metadata.
- Completed WSL `cwd` fork (`readlink -f` + `test -d` + `wsl.exe --cd`), `CLI_TEAM_WSL_TASK` inner orphan cleanup, `health.source: host`, and module-graph chunk gate.

## [0.19.1] - 2026-12-11

### Improved
- Replaced 272 paired `document.createElement` + `className` calls with `el()`, reducing `app.js` by 9.3 KB.
- Added standalone single-directory sandbox (`CLI_TEAM_STANDALONE_ROOT`) matching MCP `validateCwd` boundaries.

## [0.19.0] - 2026-12-11

### Added
- **Standalone Mode (`--mode=standalone`)**: Loopback HTTP workbench (`127.0.0.1`, one-time fragment token exchanged for `HttpOnly; SameSite=Strict` session cookie, Origin/Host checks, no CORS, 30-min idle expiry, strict CSP).
- **HTTP Transport Bridge**: `HostBridge` switches to `fetch /rpc` + `EventSource /events` in standalone mode with polling fallback.
- **Portable Profile**: `CLI_TEAM_PROFILE_DIR` consolidates state into one directory (`CLI_TEAM_DATA_DIR` takes precedence).
- Enabled esbuild `splitting` for server bundles to reduce main `server.mjs` size.

## [0.18.0] - 2026-12-11

### Added
- **Three-Column Chat Workbench (Opt-In)**: Added `session.t3Layout` (`CLI_TEAM_WORKBENCH_LAYOUT`) with a read-only right inspector and narrow-screen collapse.
- **Incremental Chat Stream Diffing**: `syncStream()` performs prefix signature diffing so completed messages remain frozen in DOM.

## [0.15.0] - 2026-12-08

### Added
- **Single-Session ACP Warm Reuse**: Generation-based `AcpSessionRunner` with deterministic rebuild on baseline changes and cleanup on close.
- **Dedicated Chat Tab & 3-Tab Navigation**: Added Flow · Chat · Settings navigation reusing the single underlying task/approval pipeline.
- **Dual-Source Opt-In Skills & Read-Only MCP Discovery**: Strict `<skills-root>/<single-subdir>/SKILL.md` boundary and zero-credential redacted MCP summaries.

## [0.14.0] - 2026-12-07

### Added
- **MCP Cancellation (`notifications/cancelled`)** for in-flight `team_wait`, health probes, and update checks.
- **Capability Matrix & Two-Stage Explicit Fallback**: Unified `reasoningEfforts` and `contextWindows` with explicit `degradedParams`.
- **Workspace Scoped Edit & Tiered Approvals**: Fail-closed risk classification, independent `<data>/audit/approvals.jsonl` write-ahead audit log, unbypassable high-risk fence, and sticky approval bar.
- **Controlled Same-CLI Concurrency**: Global limit 1–32, per-CLI limit 1–16 (default 2), `writer.lock.json` single-writer guard, and `scopePaths` / `crossModifiedFiles` overlap warnings.

## [0.13.0] - 2026-12-07

### Changed & Optimized
- Removed built-in meeting UI/state machine in favor of host-led multi-round discussion in `skills/cli-team/SKILL.md` (preserving existing local `meetings/` directories).
- Upgraded UI theme contrast (WCAG AA), tabular numerals, unified autosave, and non-blocking MCP startup with `sinceRevision` conditional polling.
- Added streaming adapters for `qoder` and `doubao` and fixed prompt flag ordering.

## [0.12.1] - 2026-12-07

### Added & Fixed
- Added GPL-3.0 `LICENSE`, lazy `.jsonl` log loading, SWR model cache, and stripped `QODER_CONFIG_DIR` for `qodercli`.

## [0.12.0] - 2026-12-06

### Added
- Multi-host support (Qoder, Antigravity, Claude Code, Codex), Antigravity Phase 1 scoped headless & Phase 2 ACP real-time approval, and bilingual documentation.

[0.15.0]: https://github.com/yanglanyin19/cli-team-console/compare/v0.14.0...v0.15.0
[0.14.0]: https://github.com/yanglanyin19/cli-team-console/compare/v0.13.0...v0.14.0
[0.13.0]: https://github.com/yanglanyin19/cli-team-console/compare/v0.12.1...v0.13.0
[0.12.1]: https://github.com/yanglanyin19/cli-team-console/compare/v0.12.0...v0.12.1
[0.12.0]: https://github.com/yanglanyin19/cli-team-console/releases/tag/v0.12.0
