/**
 * Lazy module loaders for TaskManager so cold startup does not parse the CLI
 * adapter, model, skills, ACP or headless runner modules until a task runs.
 */
export async function adapterFor(...args: Parameters<typeof import("./adapters.js").adapterFor>) {
  return (await import("./adapters.js")).adapterFor(...args)
}
export async function assertProviderModelKnown(...args: Parameters<typeof import("./models.js").assertProviderModelKnown>) {
  return (await import("./models.js")).assertProviderModelKnown(...args)
}
export async function discoverProviderModels(...args: Parameters<typeof import("./models.js").discoverProviderModels>) {
  return (await import("./models.js")).discoverProviderModels(...args)
}
export async function prepareSkillPlan(...args: Parameters<typeof import("./skills.js").prepareSkillPlan>) {
  return (await import("./skills.js")).prepareSkillPlan(...args)
}
export async function resolveSelectedSkills(...args: Parameters<typeof import("./skills.js").resolveSelectedSkills>) {
  return (await import("./skills.js")).resolveSelectedSkills(...args)
}
export async function skillRootsForRequest(...args: Parameters<typeof import("./skills.js").skillRootsForRequest>) {
  return (await import("./skills.js")).skillRootsForRequest(...args)
}
export async function closeWarmAcp(...args: Parameters<typeof import("./task-acp.js").closeWarmAcp>) {
  return (await import("./task-acp.js")).closeWarmAcp(...args)
}
export async function tryRunAntigravityAcp(...args: Parameters<typeof import("./task-acp.js").tryRunAntigravityAcp>) {
  return (await import("./task-acp.js")).tryRunAntigravityAcp(...args)
}
export async function tryRunDoubaoAcp(...args: Parameters<typeof import("./task-acp.js").tryRunDoubaoAcp>) {
  return (await import("./task-acp.js")).tryRunDoubaoAcp(...args)
}
export async function buildAntigravitySession(...args: Parameters<typeof import("./task-acp.js").buildAntigravitySession>) {
  return (await import("./task-acp.js")).buildAntigravitySession(...args)
}
export async function runHeadlessProcess(...args: Parameters<typeof import("./task-headless.js").runHeadlessProcess>) {
  return (await import("./task-headless.js")).runHeadlessProcess(...args)
}

export async function resolveModelSnapshot(...args: Parameters<typeof import("./models.js").resolveModelSnapshot>) {
  return (await import("./models.js")).resolveModelSnapshot(...args)
}

export async function buildOpenCodeContextEnv(...args: Parameters<typeof import("./models.js").buildOpenCodeContextEnv>) {
  return (await import("./models.js")).buildOpenCodeContextEnv(...args)
}
