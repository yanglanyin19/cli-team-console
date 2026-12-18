/**
 * Compatibility barrel (0.22.0): provider adapters are split by vendor under
 * src/server/adapters/*. Existing callers and tests keep importing this file.
 */
export * from "./adapters/common.js"
export { adapterFor } from "./adapters/catalog.js"
