/**
 * Layer 1 contracts barrel (0.26.0).
 *
 * The former monolithic `src/shared/types.ts` was split into domain modules
 * under `src/shared/types/`. This barrel re-exports them so existing
 * `import type { … } from "…/types.js"` call sites keep working unchanged.
 *
 * Domain split (strict DAG, zero cycles):
 * - `ui.ts`       — presentation primitives (themes, avatars, watchdog, flags)
 * - `provider.ts` — provider/CLI config & health (imports `ui`)
 * - `session.ts`  — tasks, runs, approvals, DAG projection (imports `ui`+`provider`)
 * - `config.ts`   — team config & snapshot envelope (imports all above)
 */
export * from "./ui.js"
export * from "./provider.js"
export * from "./session.js"
export * from "./config.js"
