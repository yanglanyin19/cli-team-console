/**
 * Compatibility barrel: the redacted session export bundle implementation now
 * lives in `src/shared/export-bundle.ts` so the browser UI can reuse it without
 * importing a server module (UI → server architecture gate). The server keeps
 * importing from this stable path; no MCP tool is added (D4 frozen 40 tools).
 */
export * from "../shared/export-bundle.js"
