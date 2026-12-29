/**
 * Lazy module loaders for TaskManager so cold startup does not parse model,
 * ACP or headless runner modules until a task runs. skills/adapters are already
 * part of the eager core graph and are re-exported directly to avoid facade chunks.
 */
import { adapterFor } from "./adapters.js"
import { prepareSkillPlan, resolveSelectedSkills, skillRootsForRequest } from "./skills.js"

export { adapterFor, prepareSkillPlan, resolveSelectedSkills, skillRootsForRequest }

type Mod = Record<string, any>
type Load = () => Promise<Mod>
const memo = (load: Load): Load => {
  let p: Promise<Mod> | undefined
  return () => (p ??= load())
}
const mModels = memo(() => import("./models.js"))
const mAcp = memo(() => import("./task-acp.js"))
const mHead = memo(() => import("./task-headless.js"))
const call = (load: Load, key: string): any => (...args: any[]) => load().then((m) => m[key](...args))

export const assertProviderModelKnown: typeof import("./models.js").assertProviderModelKnown = call(mModels, "assertProviderModelKnown")
export const discoverProviderModels: typeof import("./models.js").discoverProviderModels = call(mModels, "discoverProviderModels")
export const resolveModelSnapshot: typeof import("./models.js").resolveModelSnapshot = call(mModels, "resolveModelSnapshot")
export const buildOpenCodeContextEnv: (...args: Parameters<typeof import("./models.js").buildOpenCodeContextEnv>) => Promise<ReturnType<typeof import("./models.js").buildOpenCodeContextEnv>> = call(mModels, "buildOpenCodeContextEnv")
export const closeWarmAcp: typeof import("./task-acp.js").closeWarmAcp = call(mAcp, "closeWarmAcp")
export const tryRunAntigravityAcp: typeof import("./task-acp.js").tryRunAntigravityAcp = call(mAcp, "tryRunAntigravityAcp")
export const tryRunDoubaoAcp: typeof import("./task-acp.js").tryRunDoubaoAcp = call(mAcp, "tryRunDoubaoAcp")
export const tryRunOpenCodeAcp: typeof import("./task-acp.js").tryRunOpenCodeAcp = call(mAcp, "tryRunOpenCodeAcp")
export const buildAntigravitySession: typeof import("./task-acp.js").buildAntigravitySession = call(mAcp, "buildAntigravitySession")
export const runHeadlessProcess: typeof import("./task-headless.js").runHeadlessProcess = call(mHead, "runHeadlessProcess")
