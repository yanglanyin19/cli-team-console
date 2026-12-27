/**
 * Compatibility barrel (0.26.0 Stage 3 Layer 3): provider adapters now live
 * under `src/providers/<id>/` with a central `registry`. This file is a thin
 * forwarder so every existing `./adapters.js` / `../server/adapters.js`
 * import keeps resolving.
 */
export * from "../providers/common.js"
export { adapterFor } from "../providers/registry.js"
