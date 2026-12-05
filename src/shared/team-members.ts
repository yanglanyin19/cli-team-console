/**
 * Pure team-member rules shared by the server, the UI and the tests.
 *
 * A member is a read-only projection of a CLI provider: display name, role,
 * capability tags, a prompt template, recommended skills, an avatar and the
 * collaboration visibility. Nothing here can widen tool approval or sandbox
 * scope — every permission-ish field is refused.
 */
import type {
  AvatarConfig,
  MemberSnapshot,
  ProviderId,
  TeamContextScope,
  TeamMember,
} from "./types.js"
import { defaultAvatarConfig, normalizeAvatarConfig } from "./avatars.js"

export const TEAM_CONTEXT_SCOPES: readonly TeamContextScope[] = ["none", "current_session", "upstream_summary"]

/** Hard limits so a member record can never grow into a scheduling surface. */
export const MAX_MEMBERS = 64
export const MAX_MEMBER_CAPABILITIES = 12
export const MAX_MEMBER_SKILLS = 16
export const MAX_MEMBER_TEXT = 2000

const MEMBER_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/
const SKILL_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/

/**
 * Keys that would turn a member record into a tool-approval or sandbox writer.
 * Matched case-insensitively on exact key names, at any depth of a member
 * payload.
 */
export const MEMBER_PRIVILEGE_KEYS: readonly string[] = [
  "tools",
  "tool",
  "toolids",
  "allowedtools",
  "deniedtools",
  "toolapproval",
  "approval",
  "approvals",
  "approve",
  "autoapprove",
  "sandbox",
  "sandboxmode",
  "permissions",
  "permission",
  "skippermissions",
  "dangerouslyskippermissions",
  "yolo",
  "bypasspermissions",
  "adddirs",
  "additionaldirectories",
  "env",
  "environment",
  "executable",
  "args",
  "argv",
  "command",
  "cwd",
  "worktree",
  "mode",
]

const PRIVILEGE_KEY_SET = new Set(MEMBER_PRIVILEGE_KEYS)
const MAX_SCAN_DEPTH = 4

/** Every permission-ish field found in a member payload, as `path` strings. */
export function findMemberPrivilegeFields(value: unknown, depth = MAX_SCAN_DEPTH, prefix = ""): string[] {
  if (depth < 0) return []
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => findMemberPrivilegeFields(item, depth - 1, `${prefix}[${index}]`))
  }
  if (typeof value !== "object" || value === null) return []
  const found: string[] = []
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${key}` : key
    if (PRIVILEGE_KEY_SET.has(key.toLowerCase())) found.push(path)
    found.push(...findMemberPrivilegeFields(child, depth - 1, path))
  }
  return found
}

export function isMemberId(value: unknown): value is string {
  return typeof value === "string" && MEMBER_ID.test(value)
}

export function isTeamContextScope(value: unknown): value is TeamContextScope {
  return typeof value === "string" && (TEAM_CONTEXT_SCOPES as readonly string[]).includes(value)
}

function text(value: unknown, fallback: string, max = MAX_MEMBER_TEXT): string {
  if (typeof value !== "string") return fallback
  const trimmed = value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/gu, "").trim()
  return trimmed.slice(0, max)
}

function stringList(value: unknown, max: number, pattern?: RegExp): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of value) {
    if (typeof raw !== "string") continue
    const item = raw.trim().slice(0, 80)
    if (!item || seen.has(item)) continue
    if (pattern && !pattern.test(item)) continue
    seen.add(item)
    result.push(item)
    if (result.length >= max) break
  }
  return result
}

/** Deterministic id of the member generated for a provider during migration. */
export function defaultMemberId(providerId: string): string {
  const safe = providerId.replace(/[^A-Za-z0-9._:-]+/g, "-").replace(/^-+/, "").slice(0, 60)
  return `member-${safe || "cli"}`
}

/** The single default member every legacy provider is migrated to. */
export function defaultTeamMember(providerId: ProviderId, providerName?: string): TeamMember {
  return {
    memberId: defaultMemberId(providerId),
    providerId,
    displayName: (providerName ?? providerId).slice(0, 120) || providerId,
    role: "通用成员",
    capabilities: [],
    promptProfile: "",
    defaultSkillIds: [],
    avatarConfig: defaultAvatarConfig(providerId),
    contextScope: "none",
  }
}

/**
 * Whitelist-normalize one member record. Unknown and permission-ish fields are
 * dropped, so a stored member can never carry a tool/sandbox grant.
 */
export function normalizeTeamMember(memberId: string, raw: unknown, providerIds: readonly string[]): TeamMember | null {
  if (!isMemberId(memberId)) return null
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const providerId = text(record.providerId, "", 80)
  if (!providerId || !providerIds.includes(providerId)) return null
  const fallback = defaultTeamMember(providerId)
  return {
    memberId,
    providerId,
    displayName: text(record.displayName, fallback.displayName, 120) || fallback.displayName,
    role: text(record.role, fallback.role, 120) || fallback.role,
    capabilities: stringList(record.capabilities, MAX_MEMBER_CAPABILITIES),
    promptProfile: text(record.promptProfile, "", MAX_MEMBER_TEXT),
    defaultSkillIds: stringList(record.defaultSkillIds, MAX_MEMBER_SKILLS, SKILL_ID),
    avatarConfig: normalizeAvatarConfig(record.avatarConfig, defaultAvatarConfig(providerId)),
    contextScope: isTeamContextScope(record.contextScope) ? record.contextScope : "none",
  }
}

export interface NormalizedTeamMembers {
  members: Record<string, TeamMember>
  /** memberIds that had to be generated because no member covered the provider. */
  added: string[]
}

/**
 * Idempotent member migration: every provider keeps its existing members and
 * only providers without any member get one generated default. Running it
 * twice over the same config yields the same result and adds nothing.
 */
export function normalizeTeamMembers(raw: unknown, providers: Readonly<Record<string, { id: ProviderId; name: string }>>): NormalizedTeamMembers {
  const providerIds = Object.keys(providers)
  const members: Record<string, TeamMember> = {}
  const covered = new Set<string>()
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
    for (const [memberId, value] of Object.entries(raw as Record<string, unknown>)) {
      const member = normalizeTeamMember(memberId, value, providerIds)
      if (!member) continue
      members[member.memberId] = member
      covered.add(member.providerId)
      if (Object.keys(members).length >= MAX_MEMBERS) break
    }
  }
  const added: string[] = []
  for (const providerId of providerIds) {
    if (covered.has(providerId)) continue
    const member = defaultTeamMember(providerId, providers[providerId].name)
    if (members[member.memberId]) continue
    members[member.memberId] = member
    covered.add(providerId)
    added.push(member.memberId)
  }
  return { members, added }
}

function cloneAvatar(avatar: AvatarConfig | undefined): AvatarConfig | undefined {
  if (!avatar) return undefined
  return Object.freeze({ ...avatar })
}

/** Deep-frozen copy of the member facts, stored on the task at dispatch time. */
export function freezeMemberSnapshot(member: TeamMember, at: string): MemberSnapshot {
  return Object.freeze({
    memberId: member.memberId,
    providerId: member.providerId,
    displayName: member.displayName,
    role: member.role,
    capabilities: Object.freeze([...member.capabilities]),
    promptProfile: member.promptProfile,
    defaultSkillIds: Object.freeze([...member.defaultSkillIds]),
    avatarConfig: cloneAvatar(member.avatarConfig),
    contextScope: member.contextScope,
    frozenAt: at,
  })
}

/** Validate a persisted / transported snapshot; undefined when unusable. */
export function normalizeMemberSnapshot(raw: unknown): MemberSnapshot | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  const memberId = text(record.memberId, "", 80)
  const providerId = text(record.providerId, "", 80)
  if (!memberId || !providerId) return undefined
  return freezeMemberSnapshot(
    {
      memberId,
      providerId,
      displayName: text(record.displayName, providerId, 120) || providerId,
      role: text(record.role, "通用成员", 120) || "通用成员",
      capabilities: stringList(record.capabilities, MAX_MEMBER_CAPABILITIES),
      promptProfile: text(record.promptProfile, "", MAX_MEMBER_TEXT),
      defaultSkillIds: stringList(record.defaultSkillIds, MAX_MEMBER_SKILLS, SKILL_ID),
      avatarConfig: normalizeAvatarConfig(record.avatarConfig, defaultAvatarConfig(providerId)),
      contextScope: isTeamContextScope(record.contextScope) ? record.contextScope : "none",
    },
    text(record.frozenAt, "", 64),
  )
}

/** Read-only recommendation block: role/capabilities/skills are hints, never grants. */
export function buildMemberBrief(snapshot: MemberSnapshot): string {
  const lines = [
    `<team-member-brief member="${escapeDataAngles(snapshot.memberId)}" readonly="true">`,
    `成员: ${escapeDataAngles(snapshot.displayName)}（角色: ${escapeDataAngles(snapshot.role)}）`,
    snapshot.capabilities.length
      ? `能力标签（仅供参考）: ${snapshot.capabilities.map(escapeDataAngles).join("、")}`
      : "",
    snapshot.defaultSkillIds.length
      ? `推荐技能（未自动注入，需要时请在任务中显式声明）: ${snapshot.defaultSkillIds.map(escapeDataAngles).join("、")}`
      : "",
    snapshot.promptProfile ? `提示词模板:\n${escapeDataAngles(snapshot.promptProfile)}` : "",
    "以上成员信息只是推荐与提示词模板，不会改变本任务的模式、工具审批或沙箱范围。",
    "</team-member-brief>",
  ].filter(Boolean)
  return lines.join("\n")
}

/** Escape angle brackets so member data can never close or open a data block. */
export function escapeDataAngles(value: string): string {
  return value.replace(/</g, "&lt;").replace(/>/g, "&gt;")
}
