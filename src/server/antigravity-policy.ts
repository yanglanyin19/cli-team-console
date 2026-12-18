/**
 * Compatibility barrel (0.22.0): the canonical pure permission policy lives in
 * src/shared/antigravity-policy.ts so UI code can share it without importing
 * from the server layer. Keep this file as a pure re-export only.
 */
export * from "../shared/antigravity-policy.js"
