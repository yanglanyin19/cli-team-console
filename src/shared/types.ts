/**
 * Compatibility barrel (0.26.0): the type contracts were split into
 * `src/shared/types/{ui,provider,session,config,index}.ts`. This file stays a
 * one-line re-export so every existing `./types.js` / `../shared/types.js`
 * import keeps resolving.
 */
export * from "./types/index.js"
