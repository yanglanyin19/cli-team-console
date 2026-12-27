/**
 * Claude parser — Claude Code emits the `claude-compatible` NDJSON stream, so
 * parsing is delegated to the shared strategy (providerId = "claude").
 */
export { claudeParse } from "../common.js"
