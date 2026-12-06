import { spawn, type ChildProcess } from "node:child_process"
import { constants } from "node:fs"
import { access, readdir, readFile, realpath, stat } from "node:fs/promises"
import path from "node:path"
import type {
  CliInvocationError,
  Meeting,
  MeetingChairDecisionStatus,
  MeetingDecisionStatus,
  MeetingDissentRecord,
  MeetingFinalDecision,
  MeetingHistoryEntry,
  MeetingHumanReview,
  MeetingOrderSnapshot,
  MeetingOrigin,
  MeetingParticipant,
  MeetingPhase,
  MeetingQuorumConfig,
  MeetingRejectedDissent,
  MeetingSlotState,
  MeetingStatus,
  MeetingSummaryStatus,
  MeetingUtterance,
  ProviderConfig,
} from "../shared/types.js"
import { parseAdjudicationText } from "../shared/meeting-adjudication.js"
import { providerCatalogEntry } from "../shared/providers.js"
import { dedupeOrder, deterministicCatalogOrder, findOwnershipWriteFields } from "../shared/meeting-order.js"
import { buildMeetingAdr } from "../shared/meeting-governance.js"
import { adapterFor, createParseState, type ParseState } from "./adapters.js"
import { buildMeetingSessionSettings } from "./antigravity-policy.js"
import { providerSpawnEnv } from "./cli-env.js"
import { normalizeCliInvocationError } from "../shared/cli-error.js"
import { featureEnabled } from "./features.js"
import type { HealthService } from "./health.js"
import {
  acquireLease,
  attachMeetingToLease,
  ensureLeaseHeartbeat,
  isLeaseExpired,
  leaseBlocksOthers,
  leaseHolderState,
  readLease,
  releaseLease,
  type LeaseRecord,
} from "./meeting-lease.js"
import { dataDirInfo } from "./paths.js"
import { buildSpawnSpec, killProcessTree, LineSplitter, sweepOrphans } from "./process.js"
import { isThisProcess, serverIdentity } from "./process-identity.js"
import type { WorkspaceRoot } from "./roots.js"
import type { Store } from "./store.js"
import {
  assertPlainText,
  atomicWriteJson,
  atomicWriteText,
  formatError,
  isRecord,
  ensureDir,
  nowIso,
  randomId,
  truncateBytes,
} from "./util.js"

const MAX_TOPIC_BYTES = 2 * 1024
const MAX_ROUNDS = 6
const MAX_PARTICIPANTS = 6
const MAX_UTTERANCE_BYTES = 32 * 1024
/** Hard display/record cap for a single meeting utterance (characters). */
const MAX_UTTERANCE_CHARS = 4000
/**
 * Independent character cap for the raw chair final text. It must NOT share the
 * 4000-char utterance display cap: the chair adjudication body is preserved in
 * full (sanitized) up to this bound. The bound is measured in JS string length
 * (UTF-16 code units / characters), NOT bytes — multi-byte CJK text is counted
 * per character.
 */
const MAX_CHAIR_FINAL_CHARS = 32 * 1024
/** Upper bound for the untruncated per-utterance capture buffer (chair final), in characters. */
const MAX_RAW_CAPTURE_CHARS = 64 * 1024
/**
 * Prompt budget. Windows argv limits a single argument to roughly 32K chars
 * including all arguments, and process.ts refuses args above 20000 chars. Cap
 * the whole meeting prompt well below that so argv-based CLIs never fail.
 */
const MAX_TRANSCRIPT_BYTES = 12 * 1024
const MAX_MEETING_PROMPT_BYTES = 16 * 1024
const MAX_SUMMARY_BYTES = 32 * 1024
/** Test hook: shorten the per-utterance timeout (defaults to 5 minutes). */
const UTTERANCE_TIMEOUT_MS = Math.max(
  1_000,
  Number(process.env.CLI_TEAM_MEETING_UTTERANCE_TIMEOUT_MS) || 5 * 60_000,
)
const SUMMARY_TIMEOUT_MS = 6 * 60_000
const MAX_HISTORY = 100
/**
 * How often an already-running Server re-checks the on-disk lease so a meeting
 * left `running` by a dead holder converges once the lease TTL lapses. Purely
 * a read until every guard in recoverExpiredLeaseIfNeeded() passes.
 */
const RECOVERY_INTERVAL_MS = 5000
/** Share of participants that must produce a valid ordinary utterance. */
const DEFAULT_QUORUM_RATIO = 0.5

export interface CreateMeetingInput {
  topic: string
  /**
   * Explicit speaking order. `undefined` (legacy callers that send no order at
   * all) falls back to the deterministic providerId order; an explicit array
   * means exactly these CLIs take part — unchecked CLIs never join.
   */
  participantIds?: string[]
  rounds?: number
  summarizerProviderId?: string
  /** Optional chair; must be one of the participants. Ignored when `meeting.chairGovernance` is off. */
  chairProviderId?: string
  /** Optimistic-lock version of the submitted order (>= 1). */
  orderVersion?: number
  /** Explicit minutes directory (meeting form / tool argument). */
  cwd?: string
}

/** Human sign-off on a governance outcome. Meeting-only: no task/config write. */
export interface HumanDecisionInput {
  action: "approved" | "override"
  note?: string
  /** Only used by `override`: the human final decision content. */
  adoptedPoints?: string[]
  rejectedDissents?: Array<{ providerId?: string; point: string; reason: string }>
  openRisks?: string[]
}

export interface MeetingAdr {
  meetingId: string
  markdown: string
  generatedAt: string
}

const MAX_HUMAN_ITEMS = 12
const MAX_HUMAN_ITEM_CHARS = 500
const MAX_HUMAN_NOTE_CHARS = 1000

/**
 * Governance is read-only: the meeting order table may never carry task
 * ownership or write-back fields. Rejections are audited on stderr.
 */
export function assertNoOwnershipWrite(payload: unknown, label: string): void {
  const illegal = findOwnershipWriteFields(payload)
  if (!illegal.length) return
  process.stderr.write(
    `cli-team-console: audit: meeting payload rejected (${label}) ownership write fields: ${illegal.join(", ")}\n`,
  )
  throw new Error(`会议顺序表禁止携带任务归属或回写字段：${illegal.join("、")}`)
}

function defaultQuorum(total: number): MeetingQuorumConfig {
  return {
    minValidSpeakers: Math.max(1, Math.ceil(total * DEFAULT_QUORUM_RATIO)),
    minRatio: DEFAULT_QUORUM_RATIO,
  }
}

/** Refusal text always names the other process: PID and data directory. */
function foreignLeaseMessage(lease: LeaseRecord): string {
  const dir = lease.dataDir || dataDirInfo().dir
  return `另一个 Server 进程（PID ${lease.pid}，数据目录 ${dir}）正在主持会议，他进程租约存活，请稍后重试`
}

/** Extract the non-empty lines of a `【heading】` section (adjudication output). */
function sectionLines(text: string, heading: string): string[] {
  const lines: string[] = []
  let active = false
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    const head = /^【(.+?)】/.exec(line)
    if (head) {
      active = head[1] === heading
      continue
    }
    if (active) lines.push(line.replace(/^[-*•\d.)、\s]+/, "").trim())
  }
  return lines.filter(Boolean).slice(0, 8)
}

interface SpeakOutcome {
  state: MeetingSlotState
  error?: string
  cliError?: CliInvocationError
  text: string
  /**
   * Untruncated (still sanitized only at the end) capture of the streamed body.
   * Only populated for the chair final phase, where the 4000-char display cap
   * must not destroy the adjudication text.
   */
  rawText?: string
  /** True when the untruncated capture hit `MAX_RAW_CAPTURE_CHARS` and was cut. */
  rawCaptureTruncated?: boolean
}

/**
 * Merge a streamed chunk into accumulated text without duplicating content.
 * NDJSON CLIs commonly emit both a full `assistant` message and a `result`
 * payload containing the same text; some also stream deltas before the full
 * message. Rules:
 * - identical / already-suffixed chunks are ignored;
 * - a chunk that starts with everything we already have replaces it;
 * - otherwise the chunk is appended (delta streaming).
 */
export function mergeStreamText(current: string, chunk: string): string {
  if (!chunk) return current
  // Preserve whitespace-only chunks (paragraph breaks, indentation) once we
  // already have content; only drop them at the very start.
  if (!chunk.trim()) return current.trim() ? current + chunk : current
  if (!current.trim()) return chunk
  const normalize = (value: string): string => value.replace(/\s+/g, "")
  const flatCurrent = normalize(current)
  const flatChunk = normalize(chunk)
  // Exact duplicate (e.g. a `result` payload repeating the streamed message).
  if (flatCurrent && flatChunk && flatCurrent === flatChunk) return current
  // A longer payload that starts with everything we streamed replaces it
  // (delta stream -> full message/result). Never dedupe by suffix, which would
  // swallow legitimate repeated sentences or trailing punctuation.
  if (flatCurrent && flatChunk && flatChunk.length > flatCurrent.length && flatChunk.startsWith(flatCurrent)) {
    return chunk
  }
  return current + chunk
}

const TRUNCATION_MARK = "\n…[已截断至 4000 字符]"

export function capMeetingText(text: string): string {
  if (text.length <= MAX_UTTERANCE_CHARS) return text
  return text.slice(0, MAX_UTTERANCE_CHARS) + TRUNCATION_MARK
}

/**
 * Output hygiene: meetings are discussion-only. Strip ANSI and replace outputs
 * that are clearly a JSON/config/transcript dump (the failure mode that filled
 * a real meeting with a 28K directory dump).
 *
 * A line that is exactly a section title (`【采纳】`, `[未采纳异议]`, `## **[残余风险]**：`)
 * is legitimate meeting text, not a dump. The title body may not contain JSON
 * punctuation (`{ } [ ] " ,`), so `[1, 2]` and `[{ "a": 1 }]` stay dumps.
 */
const SECTION_TITLE_LINE =
  /^[ \t]*(?:#{1,6}[ \t]*)?(?:\*{2})?[【\[]([^{}\[\]",\r\n]{1,40})[】\]][】\]]?(?:\*{2})?[：:]?[ \t]*$/
/** Opening half of an ASCII title broken by a hard wrap (`[未采纳`). */
const ASCII_TITLE_OPEN_FRAGMENT =
  /^[ \t]*(?:#{1,6}[ \t]*)?(?:\*{2})?\[([^{}\[\]",\r\n]{1,40})$/
/** Closing half of an ASCII title broken by a hard wrap (`异议]`). */
const ASCII_TITLE_CLOSE_FRAGMENT =
  /^[ \t]*([^{}\[\]",\r\n]{1,40})[】\]][】\]]?(?:\*{2})?[：:]?[ \t]*$/
/** A middle segment of a title split over several hard-wrapped lines (`纳异`). */
const ASCII_TITLE_MIDDLE_FRAGMENT = /^[ \t]*[^{}\[\]",\r\n]{1,40}$/
/** A bullet/list line — never absorbed as a title segment. */
const ASCII_LIST_LINE = /^[ \t]*[-*•][ \t]/
/** A rejoined ASCII title may span at most 8 hard-wrapped segments. */
const MAX_ASCII_TITLE_SEGMENTS = 8

/** Only the three canonical chair adjudication titles may be rejoined across hard wraps. */
const KNOWN_ASCII_SECTION_TITLES = new Set(["采纳", "未采纳异议", "残余风险"])
/** A bracketed text line without JSON punctuation or nested brackets is a candidate/fragmented heading, not a dump. */
const POTENTIAL_TEXT_BRACKET_LINE =
  /^[ \t]*(?:#{1,6}[ \t]*)?(?:\*{1,2})?[【\[][^{}\[\]",\r\n]*[\p{L}\p{Script=Han}][^{}\[\]",\r\n]*[】\]\r\n]*$/u

function isSectionTitleLine(line: string): boolean {
  return SECTION_TITLE_LINE.test(line)
}

function isPotentialTextBracketLine(line: string): boolean {
  return POTENTIAL_TEXT_BRACKET_LINE.test(line)
}

/**
 * Rejoin an ASCII section title split across hard wraps.
 *
 * Only when the opening, optional middle lines, and closing line assemble into
 * one of the three known canonical titles (`采纳` / `未采纳异议` / `残余风险`)
 * are the source lines replaced. Unclosed fragments (single-line `[未采`,
 * blank-line interrupted `[未采\n\n纳异`, or overlong/invalid closures) are left
 * verbatim so `chairFinalText` never gets rewritten into a fabricated heading
 * and the adjudication parser isolates them instead of appending them to the
 * previous section.
 */
function rejoinSplitAsciiTitles(text: string): string {
  if (!text.includes("\n")) return text
  const lines = text.split(/\r?\n/)
  const out: string[] = []
  for (let i = 0; i < lines.length; i += 1) {
    const open = ASCII_TITLE_OPEN_FRAGMENT.exec(lines[i])?.[1]
    if (open === undefined) {
      out.push(lines[i])
      continue
    }

    const middles: string[] = []
    let closeIndex = -1
    let closeValue = ""
    for (let j = i + 1; j < lines.length && j - i < MAX_ASCII_TITLE_SEGMENTS; j += 1) {
      const close = ASCII_TITLE_CLOSE_FRAGMENT.exec(lines[j])?.[1]
      if (close !== undefined) {
        closeIndex = j
        closeValue = close
        break
      }
      if (!ASCII_TITLE_MIDDLE_FRAGMENT.test(lines[j]) || ASCII_LIST_LINE.test(lines[j])) break
      middles.push(lines[j].trim())
    }

    if (closeIndex >= 0) {
      const compactTitle = `${open}${middles.join("")}${closeValue}`.replace(/\s+/g, "")
      const combined = `[${compactTitle}]`
      if (KNOWN_ASCII_SECTION_TITLES.has(compactTitle) && isSectionTitleLine(combined)) {
        out.push(combined)
        i = closeIndex
        continue
      }
    }

    // Anything that cannot reliably rejoin into a known section title stays verbatim.
    out.push(lines[i])
  }
  return out.join("\n")
}

function isDumpLine(line: string): boolean {
  const withoutCatN = line.replace(/^\s*\d+\s*(?:→|\t)\s*/, "")
  // Valid or fragmented bracketed text headings (never JSON punctuation `{ } [ ] " ,`)
  // stay verbatim for the parser to isolate/warn on; JSON/number arrays stay dumps.
  if (
    /^\s*[\{\[]/.test(withoutCatN) &&
    !isSectionTitleLine(withoutCatN) &&
    !isPotentialTextBracketLine(withoutCatN)
  ) {
    return true
  }
  if (/"(?:participants|utterances|meetingId|meeting_id|summary|transcript|apiKey|api_key|token|secret|authorization|password)"\s*:/i.test(withoutCatN)) return true
  if (/^\s*(?:drwx|[-d][rwx-]{9}|<DIR>|d-----)\s+/i.test(withoutCatN)) return true
  if (/^\s*(?:Directory of|Mode\s+LastWriteTime\s+Length\s+Name|Last Write Time\s+Length\s+Name)/i.test(withoutCatN)) return true
  return false
}

export interface SanitizedMeetingBody {
  /** Cleaned text without any cap applied. */
  text: string
  /** Number of input lines dropped as suspected raw dumps. */
  removedLines: number
  /** True when every line was dropped (text is the fallback notice). */
  allRemoved: boolean
}

/**
 * Pure output hygiene (no truncation): strip ANSI and drop lines that are
 * clearly a JSON/config/transcript dump. Callers that need a cap apply it
 * themselves so the chair final text can use its own 32KB bound.
 */
export function sanitizeMeetingBody(text: string, label = "输出"): SanitizedMeetingBody {
  const stripped = text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
  if (!stripped.trim()) return { text: "", removedLines: 0, allRemoved: false }
  const lines = rejoinSplitAsciiTitles(stripped).split(/\r?\n/)
  const kept = lines.filter((line) => !isDumpLine(line))
  const removed = lines.length - kept.length
  const cleaned = kept.join("\n").trim()
  if (!cleaned) {
    return {
      text: `（已移除疑似原始 JSON/日志/目录${label}；会议只允许观点文本，请查看提示词约束）`,
      removedLines: removed,
      allRemoved: true,
    }
  }
  return { text: cleaned, removedLines: removed, allRemoved: false }
}

export function sanitizeMeetingText(text: string, label = "输出"): string {
  const body = sanitizeMeetingBody(text, label)
  if (body.allRemoved) return body.text
  if (!body.text) return ""
  const withNote = body.removedLines ? `${body.text}\n（已过滤 ${body.removedLines} 行疑似原始转储）` : body.text
  return capMeetingText(withNote)
}

/** Flags an extra meeting setting must never duplicate; the meeting's own value wins. */
const MEETING_VALUE_FLAGS = ["--mode", "--settings"] as const
const MEETING_BARE_FLAGS = ["--sandbox"] as const

/** Remove the first occurrence of each exclusive flag (and its value) from `args`. */
function stripExclusiveMeetingFlags(args: string[]): string[] {
  const output = [...args]
  for (const flag of MEETING_VALUE_FLAGS) {
    const index = output.indexOf(flag)
    if (index < 0) continue
    output.splice(index, 1)
    if (index < output.length && !output[index].startsWith("-")) output.splice(index, 1)
  }
  for (const flag of MEETING_BARE_FLAGS) {
    const index = output.indexOf(flag)
    if (index >= 0) output.splice(index, 1)
  }
  return output
}

/** Insert meeting-only flags (deduplicated) without breaking CLIs whose -p consumes a prompt. */
export function withMeetingArgs(args: string[], prompt: string, extra: string[]): string[] {
  if (!extra.length) return args
  const output = stripExclusiveMeetingFlags(args)
  const printIndex = output.findIndex((arg) => arg === "-p" || arg === "--print" || arg === "--prompt")
  if (printIndex >= 0) {
    output.splice(printIndex, 0, ...extra)
  } else if (output.length && output[output.length - 1] === prompt) {
    output.splice(output.length - 1, 0, ...extra)
  } else {
    output.push(...extra)
  }
  return output
}

/**
 * Validate a directory for minutes output: it must exist, be a directory and be
 * writable. The path is realpath-resolved first so a symlink cannot redirect
 * the write to an unexpected target.
 */
export async function usableDirectory(candidate?: string): Promise<string | undefined> {
  if (!candidate?.trim()) return undefined
  try {
    const real = await realpath(path.resolve(candidate))
    const info = await stat(real)
    if (!info.isDirectory()) return undefined
    await access(real, constants.W_OK)
    return real
  } catch {
    return undefined
  }
}

export interface WorkspaceResolution {
  dir: string
  source: "explicit" | "roots" | "data"
}

/** CLIs known to re-parent background processes after the child exits. */
function orphanImagesFor(provider: ProviderConfig): string[] {
  if (provider.orphanImages?.length) return provider.orphanImages
  if (provider.id === "antigravity") return ["agy.exe", "agy"]
  return []
}

function safeTopicForFile(topic: string): string {
  return topic
    .replace(/[\\/:*?"<>|\r\n\t]+/g, " ")
    .replace(/\s+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "meeting"
}

export function minutesFileName(meeting: Meeting): string {
  const stamp = meeting.createdAt.replace(/[-:]/g, "").replace("T", "-").slice(0, 15)
  return `meeting-${stamp}-${safeTopicForFile(meeting.topic)}-${meeting.id}.md`
}

interface Runtime {
  child?: ChildProcess
  stopRequested: boolean
  stopReason?: string
  /** Wall-clock ms when the current child was spawned (orphan sweep bound). */
  spawnedAt?: number
  /** PID of the spawned child; late direct children of it are swept. */
  spawnedPid?: number
  /** Image names that may leave late orphans (e.g. agy.exe). */
  sweepImages?: string[]
}

function isMeetingStatus(value: unknown): value is MeetingStatus {
  return value === "created" || value === "running" || value === "stopping" || value === "stopped" || value === "finished" || value === "failed"
}

function normalizeUtterance(raw: unknown, meetingId: string): MeetingUtterance | null {
  if (!isRecord(raw)) return null
  if (typeof raw.id !== "string" || typeof raw.providerId !== "string") return null
  const status = raw.status === "speaking" || raw.status === "done" || raw.status === "failed" || raw.status === "skipped"
    ? raw.status
    : "waiting"
  return {
    id: raw.id,
    meetingId,
    round: typeof raw.round === "number" ? raw.round : 1,
    providerId: raw.providerId,
    providerName: typeof raw.providerName === "string" ? raw.providerName : raw.providerId,
    status,
    phase: raw.phase === "chair_opening" || raw.phase === "round" || raw.phase === "final" ? raw.phase : undefined,
    startedAt: typeof raw.startedAt === "string" ? raw.startedAt : undefined,
    finishedAt: typeof raw.finishedAt === "string" ? raw.finishedAt : undefined,
    text: typeof raw.text === "string" ? raw.text : "",
    error: typeof raw.error === "string" ? raw.error : undefined,
    cliError: normalizeCliInvocationError(raw.cliError),
    exitCode: typeof raw.exitCode === "number" ? raw.exitCode : raw.exitCode === null ? null : undefined,
    seq: typeof raw.seq === "number" ? raw.seq : 0,
  }
}

const SLOT_STATES: MeetingSlotState[] = ["pending", "speaking", "done", "failed", "timeout", "cancelled"]
const DECISION_STATUSES: MeetingDecisionStatus[] = [
  "decided",
  "partial_quorum",
  "insufficient_quorum",
  "unavailable",
  "human_override",
]
const SUMMARY_STATUSES: MeetingSummaryStatus[] = ["ok", "degraded", "failed", "skipped"]
const CHAIR_DECISION_STATUSES: MeetingChairDecisionStatus[] = ["ok", "failed", "skipped", "not_configured"]

function normalizeOrderSnapshot(raw: unknown): MeetingOrderSnapshot | undefined {
  if (!isRecord(raw)) return undefined
  const ordered = Array.isArray(raw.orderedParticipantIds)
    ? raw.orderedParticipantIds.filter((item): item is string => typeof item === "string")
    : []
  if (!ordered.length) return undefined
  const slotStates: Record<string, MeetingSlotState> = {}
  if (isRecord(raw.slotStates)) {
    for (const [id, state] of Object.entries(raw.slotStates)) {
      if (SLOT_STATES.includes(state as MeetingSlotState)) slotStates[id] = state as MeetingSlotState
    }
  }
  return {
    orderVersion: typeof raw.orderVersion === "number" && Number.isInteger(raw.orderVersion) && raw.orderVersion >= 1 ? raw.orderVersion : 1,
    orderedParticipantIds: ordered,
    frozenAt: typeof raw.frozenAt === "string" ? raw.frozenAt : nowIso(),
    slotStates,
  }
}

interface NormalizedFinalDecision {
  decision: MeetingFinalDecision
  /** Rejected dissents dropped because point or reason was blank. */
  droppedDissents: number
}

/**
 * Read-model normalization of a persisted final decision. A rejected dissent
 * must carry a non-empty point AND reason; an entry missing either is dropped
 * (never given a placeholder reason) and counted so the caller can surface a
 * readable warning. Other fields keep their existing semantics.
 */
function normalizeFinalDecision(raw: unknown): NormalizedFinalDecision | undefined {
  if (!isRecord(raw)) return undefined
  const strings = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.trim().length > 0) : []
  let droppedDissents = 0
  const rejectedDissents: MeetingRejectedDissent[] = Array.isArray(raw.rejectedDissents)
    ? raw.rejectedDissents.flatMap((item) => {
        if (!isRecord(item) || typeof item.point !== "string" || typeof item.reason !== "string") {
          droppedDissents += 1
          return []
        }
        if (!item.point.trim() || !item.reason.trim()) {
          droppedDissents += 1
          return []
        }
        return [{
          providerId: typeof item.providerId === "string" ? item.providerId : undefined,
          point: item.point,
          reason: item.reason,
        }]
      })
    : []
  return {
    decision: {
      adoptedPoints: strings(raw.adoptedPoints),
      rejectedDissents,
      openRisks: strings(raw.openRisks),
      requiresHumanApproval: raw.requiresHumanApproval !== false,
    },
    droppedDissents,
  }
}

function normalizeDissentRecords(raw: unknown): MeetingDissentRecord[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const records = raw.filter(isRecord).flatMap((item) => {
    if (typeof item.providerId !== "string" || typeof item.reason !== "string") return []
    return [{
      providerId: item.providerId,
      providerName: typeof item.providerName === "string" ? item.providerName : undefined,
      reason: item.reason,
      cliError: normalizeCliInvocationError(item.cliError),
    }]
  })
  return records.length ? records : undefined
}

function normalizeHumanReview(raw: unknown): MeetingHumanReview | undefined {
  if (!isRecord(raw)) return undefined
  if (raw.action !== "approved" && raw.action !== "override") return undefined
  if (typeof raw.at !== "string") return undefined
  return {
    action: raw.action,
    note: typeof raw.note === "string" ? raw.note : undefined,
    at: raw.at,
  }
}

/**
 * Origin of a meeting record. Older records have no `origin` at all and are
 * never rejected because of it — a missing or malformed origin is simply
 * `undefined`.
 */
function normalizeOrigin(raw: unknown): MeetingOrigin | undefined {
  if (!isRecord(raw)) return undefined
  if (typeof raw.pid !== "number" || !Number.isInteger(raw.pid)) return undefined
  if (typeof raw.pidStartTime !== "string" || !raw.pidStartTime) return undefined
  if (typeof raw.dataDir !== "string" || !raw.dataDir) return undefined
  if (typeof raw.pluginRoot !== "string" || !raw.pluginRoot) return undefined
  if (raw.createdBy !== "server") return undefined
  return {
    pid: raw.pid,
    pidStartTime: raw.pidStartTime,
    dataDir: raw.dataDir,
    pluginRoot: raw.pluginRoot,
    createdBy: "server",
  }
}

function normalizeMeeting(raw: unknown): Meeting | null {
  if (!isRecord(raw)) return null
  if (typeof raw.id !== "string" || typeof raw.topic !== "string") return null
  const participants: MeetingParticipant[] = Array.isArray(raw.participants)
    ? raw.participants.filter(isRecord).flatMap((item) => {
        if (typeof item.providerId !== "string") return []
        return [{
          providerId: item.providerId,
          providerName: typeof item.providerName === "string" ? item.providerName : item.providerId,
          color: typeof item.color === "string" ? item.color : undefined,
          isSummarizer: item.isSummarizer === true,
        }]
      })
    : []
  const utterances = Array.isArray(raw.utterances)
    ? raw.utterances.map((item) => normalizeUtterance(item, raw.id as string)).filter((item): item is MeetingUtterance => !!item)
    : []
  const summary = isRecord(raw.summary) && typeof raw.summary.text === "string"
    ? {
        text: raw.summary.text,
        byCli: raw.summary.byCli === true,
        providerId: typeof raw.summary.providerId === "string" ? raw.summary.providerId : undefined,
        providerName: typeof raw.summary.providerName === "string" ? raw.summary.providerName : undefined,
        createdAt: typeof raw.summary.createdAt === "string" ? raw.summary.createdAt : nowIso(),
        error: typeof raw.summary.error === "string" ? raw.summary.error : undefined,
        filePath: typeof raw.summary.filePath === "string" ? raw.summary.filePath : undefined,
        fileError: typeof raw.summary.fileError === "string" ? raw.summary.fileError : undefined,
      }
    : undefined
  // Three-state stage fields. A missing or invalid value is derived from the
  // recorded facts so legacy records never surface `undefined`:
  // - summaryStatus <- summary.byCli (true -> ok, false -> degraded, none -> skipped)
  // - chairDecisionStatus <- a done phase:"final" utterance (present -> ok, none -> skipped)
  const summaryStatus: MeetingSummaryStatus = SUMMARY_STATUSES.includes(raw.summaryStatus as MeetingSummaryStatus)
    ? (raw.summaryStatus as MeetingSummaryStatus)
    : !summary
      ? "skipped"
      : summary.byCli
        ? "ok"
        : "degraded"
  const chairDecisionStatus: MeetingChairDecisionStatus = CHAIR_DECISION_STATUSES.includes(raw.chairDecisionStatus as MeetingChairDecisionStatus)
    ? (raw.chairDecisionStatus as MeetingChairDecisionStatus)
    : utterances.some((utterance) => utterance.phase === "final" && utterance.status === "done")
      ? "ok"
      : "skipped"
  const chairFinalText = typeof raw.chairFinalText === "string" ? raw.chairFinalText : undefined
  const normalizedDecision = normalizeFinalDecision(raw.finalDecision)
  const parseWarnings = Array.isArray(raw.parseWarnings)
    ? raw.parseWarnings.filter((item): item is string => typeof item === "string")
    : []
  if (normalizedDecision?.droppedDissents) {
    parseWarnings.push(
      `历史裁决中有 ${normalizedDecision.droppedDissents} 条无效未采纳异议（缺 point 或 reason），已忽略`,
    )
  }
  const mergedParseWarnings = [...new Set(parseWarnings)]
  return {
    id: raw.id,
    topic: raw.topic,
    participants,
    summarizerProviderId: typeof raw.summarizerProviderId === "string" ? raw.summarizerProviderId : participants[0]?.providerId ?? "",
    rounds: typeof raw.rounds === "number" ? raw.rounds : 2,
    status: isMeetingStatus(raw.status) ? raw.status : "stopped",
    createdAt: typeof raw.createdAt === "string" ? raw.createdAt : nowIso(),
    startedAt: typeof raw.startedAt === "string" ? raw.startedAt : undefined,
    finishedAt: typeof raw.finishedAt === "string" ? raw.finishedAt : undefined,
    currentRound: typeof raw.currentRound === "number" ? raw.currentRound : undefined,
    currentProviderId: typeof raw.currentProviderId === "string" ? raw.currentProviderId : undefined,
    utterances,
    summary,
    error: typeof raw.error === "string" ? raw.error : undefined,
    sessionId: typeof raw.sessionId === "string" ? raw.sessionId : undefined,
    workspaceDir: typeof raw.workspaceDir === "string" ? raw.workspaceDir : undefined,
    workspaceSource: raw.workspaceSource === "explicit" || raw.workspaceSource === "roots" || raw.workspaceSource === "data" ? raw.workspaceSource : undefined,
    notes: Array.isArray(raw.notes) ? raw.notes.filter((item): item is string => typeof item === "string").slice(-50) : undefined,
    orderSnapshot: normalizeOrderSnapshot(raw.orderSnapshot),
    chairProviderId: typeof raw.chairProviderId === "string" ? raw.chairProviderId : undefined,
    quorumConfig: isRecord(raw.quorumConfig)
      ? {
          minValidSpeakers: typeof raw.quorumConfig.minValidSpeakers === "number" ? raw.quorumConfig.minValidSpeakers : 1,
          minRatio: typeof raw.quorumConfig.minRatio === "number" ? raw.quorumConfig.minRatio : DEFAULT_QUORUM_RATIO,
        }
      : undefined,
    decisionStatus: DECISION_STATUSES.includes(raw.decisionStatus as MeetingDecisionStatus)
      ? (raw.decisionStatus as MeetingDecisionStatus)
      : undefined,
    finalDecision: normalizedDecision?.decision,
    dissentRecords: normalizeDissentRecords(raw.dissentRecords),
    humanReview: normalizeHumanReview(raw.humanReview),
    origin: normalizeOrigin(raw.origin),
    summaryStatus,
    chairDecisionStatus,
    chairFinalText,
    parseWarnings: mergedParseWarnings.length ? mergedParseWarnings : undefined,
    minutesFile: isRecord(raw.minutesFile)
      ? {
          path: typeof raw.minutesFile.path === "string" ? raw.minutesFile.path : undefined,
          error: typeof raw.minutesFile.error === "string" ? raw.minutesFile.error : undefined,
          status: isMeetingStatus(raw.minutesFile.status) ? raw.minutesFile.status : undefined,
        }
      : undefined,
    revision: typeof raw.revision === "number" ? raw.revision : 1,
  }
}

/** Detect a summarizer that dumped JSON/meeting records instead of minutes. */
export function isInvalidSummary(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return true
  if (trimmed.length > 8000) return true
  if (!trimmed.includes("【各方观点】") || !trimmed.includes("【最终方案】")) return true
  const lines = trimmed.split(/\r?\n/)
  const suspicious = lines.filter(isDumpLine).length
  if (suspicious >= 3 || (lines.length > 0 && suspicious / lines.length > 0.3)) return true
  if (/"(?:participants|utterances|meetingId|meeting_id|summary|transcript)"\s*:/i.test(trimmed)) return true
  return false
}

export class MeetingManager {
  private store: Store
  private health: HealthService
  private meetingsDir: string
  private meetings = new Map<string, Meeting>()
  private runtimes = new Map<string, Runtime>()
  private activeId: string | null = null
  private loaded = false
  private stamps = new Map<string, number>()
  /** Revision last written to (or read back from) disk for each meeting. */
  private persistedRevisions = new Map<string, number>()
  /** Serialized write queue per meeting: an older snapshot never lands last. */
  private persistQueues = new Map<string, Promise<void>>()
  /** Fire-and-forget orphan sweeps that may still add notes to a meeting. */
  private pendingSweeps = new Map<string, Set<Promise<void>>>()
  private shuttingDown = false
  /** Periodic dead-holder recovery for an already-running Server. */
  private recoveryTimer?: ReturnType<typeof setInterval>
  private recoveryInFlight = false
  private createLock: Promise<unknown> = Promise.resolve()
  private rootsProvider?: () => Promise<WorkspaceRoot[]>

  constructor(store: Store, health: HealthService, meetingsDir: string) {
    this.store = store
    this.health = health
    this.meetingsDir = meetingsDir
  }

  /** Injected by the MCP server bootstrap: asks the client for workspace roots. */
  setRootsProvider(provider: () => Promise<WorkspaceRoot[]>): void {
    this.rootsProvider = provider
  }

  /**
   * Resolve the minutes directory. Only two real sources are trusted:
   * 1. an explicit directory chosen by the user (meeting form / tool arg);
   * 2. MCP roots/list returned by the host (first existing, writable file: root).
   * Otherwise we fall back to the plugin data dir and flag the downgrade in the
   * UI — arbitrary process cwd values are never treated as a session workspace.
   */
  async resolveWorkspace(explicit?: string): Promise<WorkspaceResolution> {
    const explicitDir = await usableDirectory(explicit)
    if (explicitDir) return { dir: explicitDir, source: "explicit" }

    if (this.rootsProvider) {
      let roots: WorkspaceRoot[] = []
      try {
        roots = await this.rootsProvider()
      } catch {
        roots = []
      }
      for (const root of roots) {
        const dir = await usableDirectory(root.path)
        if (dir) return { dir, source: "roots" }
      }
    }
    return { dir: this.store.paths.data, source: "data" }
  }

  /** Resolve the current minutes directory for the meeting form preview. */
  async previewWorkspace(): Promise<WorkspaceResolution> {
    return await this.resolveWorkspace()
  }

  async init(): Promise<void> {
    if (this.loaded) return
    await this.loadFromDisk()
    this.loaded = true
    if (featureEnabled("meetingCrossProcess")) {
      // Cross-process: a meeting this process holds no valid lease for belongs
      // to another Server (or to a holder that has not been taken over yet) and
      // must never be rewritten here. Only a meeting this process still owns
      // may be converged into the "restart interrupted" terminal state.
      const lease = await readLease()
      const owned = !!lease && isThisProcess(lease.pid, lease.pidStartTime) && !isLeaseExpired(lease)
      if (owned) {
        if (lease?.meetingId) {
          const meeting = this.meetings.get(lease.meetingId)
          if (meeting) await this.interruptMeeting(meeting, "MCP Server 重启，会议中断（不会自动恢复）")
        }
      } else if (lease && !leaseBlocksOthers(lease) && leaseHolderState(lease) !== "alive") {
        // Startup recovery: an already-expired on-disk lease may be taken over.
        // A lease inside its TTL, or one whose holder is still alive, is left
        // completely untouched.
        await this.recoverExpiredLease(lease)
      }
      // Startup-only recovery cannot converge a lease that expires later while
      // this Server keeps running, so a periodic read-only re-check is started
      // here. It never writes unless every guard in recoverExpiredLeaseIfNeeded
      // passes.
      this.startRecoveryLoop()
      return
    }
    // Any meeting left "running" from a previous process is interrupted.
    for (const meeting of this.meetings.values()) {
      if (meeting.status === "running" || meeting.status === "stopping" || meeting.status === "created") {
        await this.interruptMeeting(meeting, "MCP Server 重启，会议中断（不会自动恢复）")
      }
    }
  }

  /** Start the periodic dead-holder recovery exactly once for this process. */
  private startRecoveryLoop(): void {
    if (this.recoveryTimer) return
    const timer = setInterval(() => {
      void this.recoverExpiredLeaseIfNeeded()
    }, RECOVERY_INTERVAL_MS)
    timer.unref()
    this.recoveryTimer = timer
  }

  private stopRecoveryLoop(): void {
    if (!this.recoveryTimer) return
    clearInterval(this.recoveryTimer)
    this.recoveryTimer = undefined
  }

  /**
   * Periodic dead-holder recovery. It only acts when this process is idle
   * (hosts no meeting and holds no valid lease) and the on-disk lease has
   * expired and its holder is not alive. Everything else is left untouched, so
   * no meeting inside its TTL or owned by a live holder is ever rewritten.
   * Failures are reported to stderr and never thrown.
   */
  private async recoverExpiredLeaseIfNeeded(): Promise<void> {
    if (this.shuttingDown || this.recoveryInFlight) return
    if (this.runtimes.size > 0) return
    this.recoveryInFlight = true
    try {
      const lease = await readLease()
      // This process already holds a valid lease: never recover from under it.
      if (lease && isThisProcess(lease.pid, lease.pidStartTime) && !isLeaseExpired(lease)) return
      // Only an existing, expired lease whose holder is not alive is actionable.
      if (!lease) return
      if (leaseBlocksOthers(lease)) return
      if (leaseHolderState(lease) === "alive") return
      await this.recoverExpiredLease(lease)
    } catch (error) {
      process.stderr.write(`cli-team-console: meeting recovery failed: ${formatError(error)}\n`)
    } finally {
      this.recoveryInFlight = false
    }
  }

  /**
   * Recovery of a dead holder's meetings, used both by startup and by the
   * periodic recovery loop. The takeover is the normal acquireLease() path
   * (takeover lock + token/heartbeat validation), so two processes still cannot
   * both reclaim; the lease is released afterwards because this process does
   * not host a meeting.
   */
  private async recoverExpiredLease(observed: LeaseRecord): Promise<void> {
    try {
      const acquired = await acquireLease()
      if (!acquired.ok) return
      try {
        await this.reclaimDeadHolderMeetings(acquired.tookOver ?? observed)
      } finally {
        await releaseLease().catch(() => undefined)
      }
    } catch (error) {
      process.stderr.write(`cli-team-console: meeting recovery failed: ${formatError(error)}\n`)
    }
  }

  /** Converge an in-flight meeting into an explicit terminal state. */
  private async interruptMeeting(meeting: Meeting, reason: string): Promise<void> {
    meeting.status = "stopped"
    meeting.error = meeting.error ?? reason
    meeting.finishedAt = meeting.finishedAt ?? nowIso()
    meeting.currentProviderId = undefined
    meeting.revision += 1
    for (const utterance of meeting.utterances) {
      if (utterance.status === "speaking") {
        utterance.status = "failed"
        utterance.error = "会议被服务重启中断"
        utterance.finishedAt = nowIso()
      }
    }
    await this.persist(meeting)
  }

  private async loadFromDisk(): Promise<void> {
    let entries: string[] = []
    try {
      entries = await readdir(this.meetingsDir)
    } catch {
      return
    }
    const jsonEntries = entries.filter((entry) => entry.endsWith(".json") && !entry.startsWith("."))
    const BATCH_SIZE = 12
    for (let index = 0; index < jsonEntries.length; index += BATCH_SIZE) {
      const batch = jsonEntries.slice(index, index + BATCH_SIZE)
      const results = await Promise.all(
        batch.map(async (entry) => {
          const file = path.join(this.meetingsDir, entry)
          try {
            const [content, info] = await Promise.all([readFile(file, "utf8"), stat(file)])
            const meeting = normalizeMeeting(JSON.parse(content))
            return meeting ? { entry, meeting, stamp: info.mtimeMs } : null
          } catch {
            return null
          }
        }),
      )
      for (const item of results) {
        if (!item) continue
        this.meetings.set(item.meeting.id, item.meeting)
        this.stamps.set(item.entry, item.stamp)
        this.persistedRevisions.set(item.meeting.id, item.meeting.revision)
      }
    }
  }

  /** Re-read meetings written by another server process (UI vs agent). */
  async refreshFromDisk(): Promise<void> {
    if (!this.loaded) return
    let entries: string[] = []
    try {
      entries = await readdir(this.meetingsDir)
    } catch {
      return
    }
    const crossProcess = featureEnabled("meetingCrossProcess")
    const jsonEntries = entries.filter((entry) => entry.endsWith(".json") && !entry.startsWith("."))
    const onDisk = new Set(jsonEntries)

    if (crossProcess) {
      // ① Set difference: a meeting whose file is gone must leave memory too.
      // A transient missing file (e.g. the Windows unlink/rename window) must
      // not erase a local record that still has unpersisted state or is being
      // actively hosted by this process.
      for (const id of [...this.meetings.keys()]) {
        if (onDisk.has(`${id}.json`)) continue
        const local = this.meetings.get(id)
        if (local && (this.hasUnpersistedState(local) || this.isActiveLocalMeeting(local))) continue
        this.meetings.delete(id)
        this.persistedRevisions.delete(id)
        this.stamps.delete(`${id}.json`)
        this.store.bumpRevision()
      }
      for (const entry of [...this.stamps.keys()]) {
        if (!onDisk.has(entry)) this.stamps.delete(entry)
      }
    }

    const BATCH_SIZE = 12
    for (let index = 0; index < jsonEntries.length; index += BATCH_SIZE) {
      const batch = jsonEntries.slice(index, index + BATCH_SIZE)
      const loaded = await Promise.all(
        batch.map(async (entry) => {
          const file = path.join(this.meetingsDir, entry)
          let stamp = 0
          try {
            stamp = (await stat(file)).mtimeMs
          } catch {
            return null
          }
          // Same-millisecond rewrites must not be missed: with the cross-process
          // switch on we always re-read and compare revision/status instead of
          // trusting the mtime alone.
          if (!crossProcess && stamp <= (this.stamps.get(entry) ?? 0)) return null
          this.stamps.set(entry, stamp)
          try {
            const meeting = normalizeMeeting(JSON.parse(await readFile(file, "utf8")))
            return meeting
          } catch {
            return null
          }
        }),
      )
      for (const meeting of loaded) {
        if (!meeting) continue
        const local = this.meetings.get(meeting.id)
        // Do not clobber an in-flight local meeting with a stale file.
        if (local && local.revision >= meeting.revision && (local.status === "running" || local.status === "stopping")) continue
        // ② Revision rollback and terminal-state changes coming from another
        // process must be visible to this process's revision counter.
        //
        // A local record that is ahead of what this process last wrote carries
        // un-persisted in-memory state (e.g. an audit note), so disk is behind by
        // construction and must never overwrite it. Only a record whose memory
        // copy equals the last persisted revision can be compared with disk.
        if (local && local.revision !== (this.persistedRevisions.get(meeting.id) ?? local.revision)) continue
        const changed = !local || local.revision !== meeting.revision || local.status !== meeting.status
        if (!changed) continue
        this.meetings.set(meeting.id, meeting)
        this.persistedRevisions.set(meeting.id, meeting.revision)
        if (crossProcess) this.store.bumpRevision()
      }
    }
  }

  /** True when memory carries state that has not reached disk yet. */
  private hasUnpersistedState(meeting: Meeting): boolean {
    return meeting.revision !== (this.persistedRevisions.get(meeting.id) ?? meeting.revision)
  }

  /** True when this process is actively hosting the meeting. */
  private isActiveLocalMeeting(meeting: Meeting): boolean {
    return meeting.status === "running" || meeting.status === "stopping" || this.runtimes.has(meeting.id)
  }

  /**
   * Persist an immutable snapshot taken at CALL time, serialized per meeting.
   *
   * The snapshot's revision (not the live object's) is what becomes
   * `persistedRevisions`, so a note added while the write is in flight leaves
   * the local record dirty and protected from a stale refresh. The per-id
   * queue guarantees that a write started later can never finish earlier.
   */
  private persist(meeting: Meeting): Promise<void> {
    const id = meeting.id
    const snapshot = structuredClone(meeting)
    const revision = snapshot.revision
    const file = path.join(this.meetingsDir, `${id}.json`)
    const write = async (): Promise<void> => {
      try {
        await atomicWriteJson(file, snapshot)
        this.stamps.set(`${id}.json`, (await stat(file)).mtimeMs)
        this.persistedRevisions.set(id, revision)
      } catch (error) {
        process.stderr.write(`cli-team-console: cannot persist meeting ${id}: ${formatError(error)}\n`)
      }
    }
    const previous = this.persistQueues.get(id) ?? Promise.resolve()
    const next = previous.then(write, write)
    this.persistQueues.set(id, next)
    const clear = (): void => {
      if (this.persistQueues.get(id) === next) this.persistQueues.delete(id)
    }
    void next.then(clear, clear)
    return next
  }

  /** Track a fire-and-forget orphan sweep until it settles. */
  private trackSweep(meetingId: string, sweep: Promise<void>): Promise<void> {
    const active = this.pendingSweeps.get(meetingId) ?? new Set<Promise<void>>()
    active.add(sweep)
    this.pendingSweeps.set(meetingId, active)
    return sweep
      .catch(() => undefined)
      .finally(() => {
        active.delete(sweep)
        if (active.size === 0 && this.pendingSweeps.get(meetingId) === active) {
          this.pendingSweeps.delete(meetingId)
        }
      })
  }

  /** Wait until every sweep for a meeting has added its notes to memory. */
  private async waitForSweeps(meetingId: string): Promise<void> {
    while (true) {
      const active = this.pendingSweeps.get(meetingId)
      if (!active || active.size === 0) return
      await Promise.all([...active].map((sweep) => sweep.catch(() => undefined)))
    }
  }

  list(): Meeting[] {
    return [...this.meetings.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, MAX_HISTORY)
  }

  activeMeetingId(): string | undefined {
    return this.activeId ?? undefined
  }

  /**
   * Read-only view that separates "the meeting this process is hosting" from
   * "the meeting another process is hosting". `activeMeetingId()` keeps its
   * original meaning because the UI still depends on it.
   */
  async activeMeetingInfo(): Promise<{
    local?: string
    foreign?: { meetingId: string; pid: number; dataDir: string }
  }> {
    const info: { local?: string; foreign?: { meetingId: string; pid: number; dataDir: string } } = {}
    if (this.activeId) info.local = this.activeId
    const lease = await readLease()
    if (lease && !isThisProcess(lease.pid, lease.pidStartTime) && leaseBlocksOthers(lease) && lease.meetingId) {
      info.foreign = { meetingId: lease.meetingId, pid: lease.pid, dataDir: lease.dataDir }
    }
    return info
  }

  get(id: string): Meeting | undefined {
    return this.meetings.get(id)
  }

  history(): MeetingHistoryEntry[] {
    return this.list().map((meeting) => ({
      id: meeting.id,
      topic: meeting.topic,
      status: meeting.status,
      createdAt: meeting.createdAt,
      finishedAt: meeting.finishedAt,
      rounds: meeting.rounds,
      participantCount: meeting.participants.length,
      utteranceCount: meeting.utterances.filter((item) => item.status === "done").length,
      hasSummary: !!meeting.summary,
    }))
  }

  /** Guard used by install/update: refuse while the provider is in a running meeting. */
  installGuard(providerId: string): string | null {
    if (!this.activeId) return null
    const meeting = this.meetings.get(this.activeId)
    if (!meeting) return null
    if (meeting.status !== "running" && meeting.status !== "stopping") return null
    if (meeting.participants.some((participant) => participant.providerId === providerId)) {
      return `会议「${meeting.topic}」正在进行且包含该 CLI，会议结束前不能安装或更新`
    }
    return null
  }

  /** True when the provider supports non-interactive single-turn runs for meetings. */
  headlessSupport(providerId: string): { ok: boolean; reason?: string } {
    const provider = this.store.config.providers[providerId]
    if (!provider) return { ok: false, reason: `未知 provider: ${providerId}` }
    if (provider.custom) return { ok: true }
    const entry = providerCatalogEntry(providerId)
    if (!entry) return { ok: false, reason: `${provider.name} 不在内置目录中，无法确认非交互支持` }
    if (entry.headless === false) return { ok: false, reason: `${provider.name} 未确认支持非交互单轮调用，不能作为会议参与者` }
    return { ok: true }
  }

  /** Deterministic fallback order for legacy callers that send no order at all. */
  private defaultOrder(): string[] {
    return Object.values(this.store.config.providers)
      .filter((provider) => provider.enabled && this.headlessSupport(provider.id).ok)
      .map((provider) => provider.id)
      .sort()
      .slice(0, MAX_PARTICIPANTS)
  }

  async create(input: CreateMeetingInput, sessionId?: string): Promise<Meeting> {
    if (this.shuttingDown) throw new Error("服务正在停止，无法创建会议")
    assertNoOwnershipWrite(input, "meeting.create")
    const crossProcess = featureEnabled("meetingCrossProcess")
    const identity = serverIdentity()
    // The cross-process lease is taken before the in-process active check, so
    // two Server processes can never both host a meeting for one data dir.
    // `leaseHeld` is only true when this very call acquired the lease: a call
    // that fails must never release a lease an earlier meeting still owns.
    let leaseHeld = false
    if (crossProcess) {
      leaseHeld = await this.acquireMeetingLease()
    }
    // Serialize creation so two concurrent calls cannot both pass the active check.
    const previous = this.createLock
    let release: () => void = () => undefined
    this.createLock = new Promise<void>((resolve) => {
      release = resolve
    })
    try {
      await previous.catch(() => undefined)
      if (this.activeId) {
        const active = this.meetings.get(this.activeId)
        if (active && (active.status === "running" || active.status === "stopping" || active.status === "created")) {
          throw new Error(`已有会议在进行：${active.topic}。请先停止或等待其结束`)
        }
      }
      const topic = assertPlainText(input.topic, "topic", MAX_TOPIC_BYTES).trim()
      if (!topic) throw new Error("会议主题不能为空")
      const governanceEnabled = featureEnabled("chairGovernance")
      const orderEnabled = featureEnabled("meetingOrder")
      // An explicit array is the whole participant list: unchecked CLIs never
      // join. Only a completely absent array falls back to the default order.
      const submitted = input.participantIds === undefined ? this.defaultOrder() : dedupeOrder(input.participantIds)
      // Switch off: the submitted click order is ignored and the deterministic
      // providerId catalog order is used. The participant set is unchanged.
      const ids = orderEnabled ? submitted : deterministicCatalogOrder(submitted)
      if (ids.length < 2) throw new Error("会议至少需要 2 个参与者")
      if (ids.length > MAX_PARTICIPANTS) throw new Error(`会议最多 ${MAX_PARTICIPANTS} 个参与者`)
      const orderVersion = input.orderVersion === undefined ? 1 : Number(input.orderVersion)
      if (!Number.isInteger(orderVersion) || orderVersion < 1) throw new Error("orderVersion 必须是 ≥1 的整数")
      const rounds = Math.min(MAX_ROUNDS, Math.max(1, Math.round(input.rounds ?? 2)))
      if (input.cwd?.trim()) {
        const explicitDir = await usableDirectory(input.cwd)
        if (!explicitDir) {
          throw new Error(`纪要目录不可用（不存在或不可写）：${input.cwd}`)
        }
      }
      const participants: MeetingParticipant[] = []
      // Verify installation/auth state for real instead of trusting a possibly
      // stale or missing cached health entry. probeProvider is cached for 15s,
      // so this is cheap when the UI just probed.
      const probes = await Promise.allSettled(
        ids.map((id) => this.health.probeProvider(id, { force: false })),
      )
      for (const [index, id] of ids.entries()) {
        const provider = this.store.config.providers[id]
        if (!provider) throw new Error(`未知 provider: ${id}`)
        if (!provider.enabled) throw new Error(`${provider.name} 已停用，不能加入会议`)
        const support = this.headlessSupport(id)
        if (!support.ok) throw new Error(support.reason ?? `${id} 不可用于会议`)
        if (this.health.isInstalling(id)) throw new Error(`${provider.name} 正在安装或更新，暂不能加入会议`)
        const probe = probes[index]
        if (probe.status === "rejected") {
          throw new Error(`${provider.name} 检测失败：${formatError(probe.reason)}`)
        }
        const health = probe.value
        if (health.installState === "broken") {
          throw new Error(`${provider.name} 启动器损坏，请先一键安装修复后再加入会议`)
        }
        if (!health.installed) {
          throw new Error(`${provider.name} 未安装，无法加入会议`)
        }
        if (health.auth === "logged_out") {
          throw new Error(`${provider.name} 未登录，请先完成 CLI 登录后再创建会议`)
        }
        participants.push({ providerId: id, providerName: provider.name, color: provider.color })
      }
      const summarizerId = input.summarizerProviderId?.trim() || ids[0]
      if (!participants.some((participant) => participant.providerId === summarizerId)) {
        throw new Error("总结者必须是会议参与者之一")
      }
      for (const participant of participants) {
        if (participant.providerId === summarizerId) participant.isSummarizer = true
      }
      const chairId = governanceEnabled ? input.chairProviderId?.trim() || undefined : undefined
      if (chairId && !participants.some((participant) => participant.providerId === chairId)) {
        throw new Error("主席必须是会议参与者之一")
      }
      const workspace = await this.resolveWorkspace(input.cwd)
      // The order is frozen here: later edits can only affect the next meeting.
      const orderSnapshot: MeetingOrderSnapshot = {
        orderVersion,
        orderedParticipantIds: [...ids],
        frozenAt: nowIso(),
        slotStates: Object.fromEntries(ids.map((id) => [id, "pending" as MeetingSlotState])),
      }
      const notes: string[] = []
      if (!orderEnabled && input.participantIds !== undefined) {
        notes.push(`${nowIso()} 会议顺序开关已关闭：忽略提交顺序，回退 providerId 目录序`)
      }
      if (!governanceEnabled && input.chairProviderId?.trim()) {
        notes.push(`${nowIso()} 主席治理开关已关闭：忽略主席参数，退化为普通顺序讨论`)
      }
      const meeting: Meeting = {
        id: randomId("meeting"),
        topic,
        participants,
        summarizerProviderId: summarizerId,
        rounds,
        status: "created",
        createdAt: nowIso(),
        utterances: [],
        sessionId,
        workspaceDir: workspace.dir,
        workspaceSource: workspace.source,
        orderSnapshot,
        chairProviderId: chairId,
        quorumConfig: governanceEnabled ? defaultQuorum(ids.length) : undefined,
        notes: notes.length ? notes : undefined,
        // Read-only diagnostic: written even when the cross-process switch is off.
        origin: {
          pid: identity.pid,
          pidStartTime: identity.pidStartTime,
          dataDir: identity.dataDir,
          pluginRoot: identity.pluginRoot,
          createdBy: "server",
        },
        revision: 1,
      }
      this.meetings.set(meeting.id, meeting)
      this.activeId = meeting.id
      this.runtimes.set(meeting.id, { stopRequested: false })
      await this.persist(meeting)
      if (crossProcess) await attachMeetingToLease(meeting.id)
      this.store.bumpRevision()
      void this.run(meeting).catch((error) => {
        process.stderr.write(`cli-team-console: meeting ${meeting.id} crashed: ${formatError(error)}\n`)
      })
      // run() owns the lease from here on and releases it in its finally block.
      leaseHeld = false
      return meeting
    } finally {
      if (leaseHeld) await releaseLease()
      release()
    }
  }

  /**
   * Take the cross-process lease, refusing when another process still holds it
   * and reclaiming the meetings of a holder whose lease has expired.
   * Returns true only when this call actually acquired the lease.
   */
  private async acquireMeetingLease(): Promise<boolean> {
    const existing = await readLease()
    if (existing && leaseBlocksOthers(existing)) {
      // Already ours: the in-process active-meeting check decides, but the
      // heartbeat must keep running for as long as we hold the lease.
      if (isThisProcess(existing.pid, existing.pidStartTime)) {
        ensureLeaseHeartbeat()
        return false
      }
      throw new Error(foreignLeaseMessage(existing))
    }
    const acquired = await acquireLease()
    if (!acquired.ok) {
      const holder = acquired.holder
      if (holder && leaseBlocksOthers(holder)) {
        if (isThisProcess(holder.pid, holder.pidStartTime)) {
          ensureLeaseHeartbeat()
          return false
        }
        throw new Error(foreignLeaseMessage(holder))
      }
      throw new Error("无法获取会议租约（租约文件被其他进程占用），请稍后重试")
    }
    if (acquired.tookOver) await this.reclaimDeadHolderMeetings(acquired.tookOver)
    return true
  }

  /**
   * Lease takeover recovery. It runs only after this process actually acquired
   * the lease (a new create, or the startup recovery path for an already
   * expired lease), so a meeting left behind by a dead holder is rewritten only
   * by the process that owns the lease now.
   */
  private async reclaimDeadHolderMeetings(previous: LeaseRecord): Promise<void> {
    await this.refreshFromDisk()
    const reason = `持有进程已退出（租约过期），会议被标记为中断（原持有进程 PID ${previous.pid}）`
    const belongsToDeadHolder = (meeting: Meeting): boolean => {
      // A lease that names its meeting is the tightest possible scope: it may
      // only ever reclaim that one meeting.
      if (previous.meetingId && meeting.id !== previous.meetingId) return false
      if (!meeting.origin) return true
      // PID reuse is real: the origin must match both the PID and the recorded
      // start time before it is treated as the same (dead) process.
      if (meeting.origin.pid !== previous.pid) return false
      return meeting.origin.pidStartTime === previous.pidStartTime
    }
    for (const meeting of this.meetings.values()) {
      if (meeting.status !== "running" && meeting.status !== "stopping" && meeting.status !== "created") continue
      if (meeting.origin && isThisProcess(meeting.origin.pid, meeting.origin.pidStartTime)) continue
      if (!belongsToDeadHolder(meeting)) continue
      meeting.status = "stopped"
      meeting.error = reason
      meeting.finishedAt = meeting.finishedAt ?? nowIso()
      meeting.currentProviderId = undefined
      meeting.revision += 1
      for (const utterance of meeting.utterances) {
        if (utterance.status === "speaking") {
          utterance.status = "failed"
          utterance.error = "持有进程已退出，发言被中断"
          utterance.finishedAt = nowIso()
        }
      }
      await this.persist(meeting)
      this.store.bumpRevision()
    }
  }

  async stop(id: string, reason = "用户停止会议"): Promise<Meeting> {
    const meeting = this.meetings.get(id)
    if (!meeting) throw new Error(`会议不存在: ${id}`)
    if (meeting.status === "finished" || meeting.status === "stopped" || meeting.status === "failed") return meeting
    if (featureEnabled("meetingCrossProcess")) {
      // Cross-process stop is only allowed for a meeting this very process is
      // hosting: a local runtime to kill AND an unexpired lease bound to it.
      // Nothing is written and no local state changes when either is missing.
      const runtime = this.runtimes.get(id)
      const lease = await readLease()
      const holdsLease =
        !!lease &&
        isThisProcess(lease.pid, lease.pidStartTime) &&
        !isLeaseExpired(lease) &&
        lease.meetingId === id
      if (!runtime || !holdsLease) {
        if (lease && !isThisProcess(lease.pid, lease.pidStartTime)) {
          throw new Error(`该会议由其他进程主持（PID ${lease.pid}），本进程无法停止`)
        }
        if (lease?.meetingId && lease.meetingId !== id) {
          throw new Error(`会议租约当前绑定其他会议（${lease.meetingId}），本进程无法停止`)
        }
        throw new Error("本进程未持有该会议的有效租约，无法停止（可能由其他进程主持）")
      }
    }
    const runtime = this.runtimes.get(id) ?? { stopRequested: false }
    runtime.stopRequested = true
    runtime.stopReason = reason
    this.runtimes.set(id, runtime)
    meeting.status = "stopping"
    meeting.revision += 1
    await this.persist(meeting)
    this.store.bumpRevision()
    if (runtime.child) await killProcessTree(runtime.child, 6000)
    return meeting
  }

  /**
   * Human confirmation / override of a governance outcome.
   *
   * Meeting-only write: it never touches tasks, config, ownership or the
   * frozen speaking order, and the ownership guard still rejects any payload
   * that tries to smuggle such fields in.
   */
  async applyHumanDecision(id: string, input: HumanDecisionInput): Promise<Meeting> {
    const meeting = this.meetings.get(id)
    if (!meeting) throw new Error(`会议不存在: ${id}`)
    assertNoOwnershipWrite(input, "meeting.humanDecision")
    if (!featureEnabled("chairGovernance")) {
      throw new Error("主席治理开关已关闭：历史治理字段只读展示")
    }
    const hasGovernance =
      !!meeting.decisionStatus ||
      !!meeting.finalDecision ||
      !!meeting.chairProviderId ||
      (meeting.dissentRecords?.length ?? 0) > 0
    if (!hasGovernance) throw new Error("该会议没有治理裁决记录")
    if (meeting.status !== "finished" && meeting.status !== "stopped" && meeting.status !== "failed") {
      throw new Error("会议结束后才能确认或覆写裁决")
    }
    const action = input.action
    if (action !== "approved" && action !== "override") {
      throw new Error("action 必须是 approved 或 override")
    }
    const note = typeof input.note === "string" && input.note.trim()
      ? assertPlainText(input.note, "note", MAX_HUMAN_NOTE_CHARS).trim()
      : undefined
    const at = nowIso()

    if (action === "approved") {
      meeting.humanReview = { action, note, at }
      if (meeting.finalDecision) meeting.finalDecision.requiresHumanApproval = false
    } else {
      const lines = (value: unknown, label: string): string[] => {
        if (value === undefined || value === null) return []
        if (!Array.isArray(value)) throw new Error(`${label} 必须是字符串数组`)
        return value
          .slice(0, MAX_HUMAN_ITEMS)
          .flatMap((item, index) => {
            if (typeof item !== "string") throw new Error(`${label}[${index}] 必须是字符串`)
            const text = assertPlainText(item, `${label}[${index}]`, MAX_HUMAN_ITEM_CHARS).trim()
            return text ? [text] : []
          })
      }
      const adoptedPoints = lines(input.adoptedPoints, "adoptedPoints")
      const openRisks = lines(input.openRisks, "openRisks")
      const rejectedDissents: MeetingRejectedDissent[] = Array.isArray(input.rejectedDissents)
        ? input.rejectedDissents.slice(0, MAX_HUMAN_ITEMS).flatMap((item, index) => {
            if (!item || typeof item !== "object") return []
            const record = item as Record<string, unknown>
            if (typeof record.point !== "string" || typeof record.reason !== "string") {
              throw new Error(`rejectedDissents[${index}] 需要 point 与 reason 字符串`)
            }
            const point = assertPlainText(record.point, `rejectedDissents[${index}].point`, MAX_HUMAN_ITEM_CHARS).trim()
            const reason = assertPlainText(record.reason, `rejectedDissents[${index}].reason`, MAX_HUMAN_ITEM_CHARS).trim()
            // A rejected dissent must carry BOTH a point and a reason. Never
            // invent a placeholder reason for an empty entry.
            if (!point) throw new Error(`rejectedDissents[${index}] 的 point 不能为空`)
            if (!reason) throw new Error(`rejectedDissents[${index}] 的 reason 不能为空`)
            return [{
              providerId: typeof record.providerId === "string" ? record.providerId : undefined,
              point,
              reason,
            }]
          })
        : []
      meeting.decisionStatus = "human_override"
      meeting.finalDecision = {
        adoptedPoints,
        rejectedDissents,
        openRisks,
        requiresHumanApproval: false,
      }
      meeting.humanReview = { action, note, at }
    }

    this.addMeetingNote(meeting, action === "approved" ? "人工确认裁决" : "人工覆写裁决")
    meeting.revision += 1
    this.store.bumpRevision()
    await this.persist(meeting)
    return meeting
  }

  /** Read-only ADR export: the same meeting facts always yield the same document. */
  exportAdr(id: string): MeetingAdr {
    const meeting = this.meetings.get(id)
    if (!meeting) throw new Error(`会议不存在: ${id}`)
    const generatedAt = nowIso()
    return { meetingId: meeting.id, markdown: buildMeetingAdr(meeting, generatedAt), generatedAt }
  }

  private transcriptText(meeting: Meeting, upToSeq: number): string {
    const lines: string[] = []
    for (const utterance of meeting.utterances) {
      if (utterance.seq >= upToSeq) break
      if (utterance.status !== "done" || !utterance.text.trim()) continue
      lines.push(`【第 ${utterance.round} 轮 · ${utterance.providerName}】\n${utterance.text.trim()}`)
    }
    return truncateBytes(lines.join("\n\n"), MAX_TRANSCRIPT_BYTES)
  }

  private buildUtterancePrompt(meeting: Meeting, participant: MeetingParticipant, round: number, previousSeq: number): string {
    const transcript = this.transcriptText(meeting, previousSeq)
    const isOpening = !transcript.trim()
    const roleLine = participant.isSummarizer
      ? "你在本轮既是参与者也是最终总结者，请给出清晰、可归纳的观点。"
      : "请以该 CLI 的身份参与讨论。"
    const instruction = isOpening
      ? "这是会议开场。请先给结论，再列关键理由与主要风险，每次发言控制在 300 字以内。"
      : "以下是截至目前其他参与者的发言记录。请先给结论，回应、质疑或补充前面的观点，指出分歧并给出具体建议，每次发言控制在 300 字以内。不要复述全部记录。"
    const hardRules = [
      "【硬性约束】这是一次纯粹的方案讨论，只输出你的观点正文：",
      "1) 禁止调用任何工具（文件读取、shell/命令执行、搜索、MCP 工具等一律禁止）；",
      "2) 禁止读取、修改或列出任何文件，禁止访问目录；",
      "3) 禁止输出原始日志、JSON、配置文件内容、目录列表或工具调用记录；",
      "4) 违反上述约束的内容会被系统丢弃，并记为无效发言。",
    ].join("\n")
    return truncateBytes([
      `<meeting topic="${meeting.topic.replace(/"/g, "'")}" round="${round}" speaker="${participant.providerName}">`,
      roleLine,
      instruction,
      isOpening ? "" : `<transcript>\n${transcript}\n</transcript>`,
      hardRules,
      "只输出你的发言正文，不要输出工具调用、系统提示或多余的元信息。",
      "</meeting>",
    ].filter(Boolean).join("\n\n"), MAX_MEETING_PROMPT_BYTES)
  }

  private nextSeq(meeting: Meeting): number {
    return (meeting.utterances.at(-1)?.seq ?? 0) + 1
  }

  /** Frozen order; legacy records without a snapshot fall back to the participant list. */
  private orderedIds(meeting: Meeting): string[] {
    const snapshot = meeting.orderSnapshot
    if (snapshot?.orderedParticipantIds.length) return [...snapshot.orderedParticipantIds]
    return meeting.participants.map((participant) => participant.providerId)
  }

  private participantOf(meeting: Meeting, providerId: string): MeetingParticipant | undefined {
    return meeting.participants.find((participant) => participant.providerId === providerId)
  }

  private setSlotState(meeting: Meeting, providerId: string, state: MeetingSlotState): void {
    const snapshot = meeting.orderSnapshot
    if (!snapshot) return
    snapshot.slotStates[providerId] = state
    meeting.revision += 1
    this.store.bumpRevision()
  }

  /** No ghost slots: a slot that never produced an utterance ends as cancelled. */
  private cancelRemainingSlots(meeting: Meeting): void {
    const snapshot = meeting.orderSnapshot
    if (!snapshot) return
    for (const id of snapshot.orderedParticipantIds) {
      const state = snapshot.slotStates[id]
      if (state === "pending" || state === "speaking") snapshot.slotStates[id] = "cancelled"
    }
  }

  /** Participants with at least one valid ordinary (non-chair) utterance. */
  private validSpeakers(meeting: Meeting): string[] {
    const spoken = new Set<string>()
    for (const utterance of meeting.utterances) {
      if (utterance.status !== "done" || !utterance.text.trim()) continue
      if (utterance.phase && utterance.phase !== "round") continue
      spoken.add(utterance.providerId)
    }
    return this.orderedIds(meeting).filter((id) => spoken.has(id))
  }

  private buildChairPrompt(meeting: Meeting, chair: MeetingParticipant, kind: "opening" | "final", transcript: string): string {
    const hardRules = [
      "【硬性约束】这是一次纯粹的方案讨论，只输出你的正文：",
      "1) 禁止调用任何工具（文件读取、shell/命令执行、搜索、MCP 工具等一律禁止）；",
      "2) 禁止读取、修改或列出任何文件，禁止访问目录；",
      "3) 禁止输出原始日志、JSON、配置文件内容、目录列表或工具调用记录；",
      "4) 禁止给出任何任务归属、负责人指派或代码/配置修改指令。",
    ].join("\n")
    const instruction = kind === "opening"
      ? "你是本次会议的主席。请做开场：界定议题边界、说明发言顺序与本场要回答的问题，控制在 200 字以内。"
      : [
          "你是本次会议的主席，请基于记录做最终裁决，只输出以下三节中文内容：",
          "【采纳】逐条列出被采纳的要点；",
          "【未采纳异议】逐条写「异议：未采纳理由」；",
          "【残余风险】列出仍需人工确认的风险。",
        ].join("\n")
    return truncateBytes([
      `<meeting-chair topic="${meeting.topic.replace(/"/g, "'")}" chair="${chair.providerName}" kind="${kind}">`,
      instruction,
      transcript.trim() ? `<transcript>\n${transcript}\n</transcript>` : "",
      hardRules,
      "只输出正文，不要输出工具调用、系统提示或多余的元信息。",
      "</meeting-chair>",
    ].filter(Boolean).join("\n\n"), MAX_MEETING_PROMPT_BYTES)
  }

  private async run(meeting: Meeting): Promise<void> {
    const runtime = this.runtimes.get(meeting.id) ?? { stopRequested: false }
    this.runtimes.set(meeting.id, runtime)
    meeting.status = "running"
    meeting.startedAt = nowIso()
    meeting.revision += 1
    await this.persist(meeting)
    this.store.bumpRevision()

    try {
      const order = this.orderedIds(meeting)
      let chairFailure: string | undefined

      // Phase 0: optional chair opening. A failing chair is never replaced.
      if (meeting.chairProviderId && featureEnabled("chairGovernance") && !runtime.stopRequested) {
        const chair = this.participantOf(meeting, meeting.chairProviderId)
        if (!chair) {
          chairFailure = "主席不在参会名单中"
        } else {
          meeting.currentProviderId = chair.providerId
          await this.persist(meeting)
          const outcome = await this.speak(
            meeting,
            chair,
            0,
            this.buildChairPrompt(meeting, chair, "opening", ""),
            runtime,
            "chair_opening",
          )
          if (outcome.state !== "done") chairFailure = outcome.error ?? "主席开场失败"
        }
      }

      // Ordinary rounds strictly follow the frozen order; a failed or timed-out
      // slot is recorded and the next slot still runs.
      for (let round = 1; round <= meeting.rounds; round += 1) {
        if (runtime.stopRequested) break
        meeting.currentRound = round
        for (const id of order) {
          if (runtime.stopRequested) break
          const participant = this.participantOf(meeting, id)
          if (!participant) continue
          if (this.health.isInstalling(id)) {
            this.recordSkipped(meeting, participant, round, "该 CLI 正在安装或更新，本轮跳过")
            this.setSlotState(meeting, id, "failed")
            continue
          }
          meeting.currentProviderId = id
          meeting.revision += 1
          this.store.bumpRevision()
          await this.persist(meeting)
          this.setSlotState(meeting, id, "speaking")
          const prompt = this.buildUtterancePrompt(meeting, participant, round, this.nextSeq(meeting))
          const outcome = await this.speak(meeting, participant, round, prompt, runtime, "round")
          this.setSlotState(meeting, id, outcome.state)
        }
      }

      if (runtime.stopRequested) {
        await this.finish(meeting, "stopped", runtime.stopReason ?? "会议被用户停止")
        return
      }

      // Final: quorum check + chair/summarizer adjudication (read-only).
      await this.adjudicate(meeting, runtime, chairFailure)
      if (runtime.stopRequested) {
        await this.finish(meeting, "stopped", runtime.stopReason ?? "会议被用户停止")
      } else {
        await this.finish(meeting, "finished")
      }
    } catch (error) {
      await this.finish(meeting, "failed", formatError(error))
    } finally {
      this.activeId = null
      this.runtimes.delete(meeting.id)
      // The meeting is over: this process no longer hosts one for this data dir.
      if (featureEnabled("meetingCrossProcess")) await releaseLease()
    }
  }

  /**
   * Final phase. Governance stays read-only: it never writes tasks, config or
   * ownership. A chair failure or a non-zero summarizer exit is recorded as
   * `unavailable` — no other CLI is ever promoted to chair.
   */
  private async adjudicate(meeting: Meeting, runtime: Runtime, chairFailure?: string): Promise<void> {
    // Switch off: no chair adjudication, no quorum and no governance fields.
    // The meeting degrades to a plain sequential discussion with minutes only.
    if (!featureEnabled("chairGovernance")) {
      await this.summarize(meeting, runtime)
      // Stage status is written regardless of the switch so old and new records
      // never mix. No chair is configured when governance is off.
      meeting.summaryStatus = this.summaryStatusOf(meeting)
      meeting.chairDecisionStatus = "not_configured"
      meeting.currentProviderId = undefined
      meeting.revision += 1
      this.store.bumpRevision()
      await this.persist(meeting)
      return
    }
    const valid = this.validSpeakers(meeting)
    const quorum = meeting.quorumConfig ?? defaultQuorum(this.orderedIds(meeting).length)
    const parsingEnabled = featureEnabled("meetingAdjudicationParsing")
    let chairError = chairFailure
    let chairRawText = ""
    let chairSpoke = false
    let chairRawTruncated = false

    // Minutes first, so the chair adjudication is not fed back into the minutes.
    await this.summarize(meeting, runtime)

    // Summary stage status is stored regardless of the switch so old and new
    // records never mix. Whether a degraded summary also makes the *decision*
    // unavailable depends on the parsing switch (see below).
    meeting.summaryStatus = this.summaryStatusOf(meeting)

    if (meeting.chairProviderId && !chairError && !runtime.stopRequested) {
      const chair = this.participantOf(meeting, meeting.chairProviderId)
      if (!chair) {
        chairError = "主席不在参会名单中"
      } else {
        const transcript = this.transcriptText(meeting, Number.MAX_SAFE_INTEGER)
        meeting.currentProviderId = chair.providerId
        const outcome = await this.speak(
          meeting,
          chair,
          meeting.rounds + 1,
          this.buildChairPrompt(meeting, chair, "final", transcript),
          runtime,
          "final",
        )
        if (outcome.state === "done") {
          chairSpoke = true
          chairRawText = outcome.rawText ?? outcome.text
          chairRawTruncated = outcome.rawCaptureTruncated === true
        } else {
          chairError = outcome.error ?? "主席裁决失败"
        }
      }
    }

    // Chair stage status: not_configured / ok / failed / skipped.
    meeting.chairDecisionStatus = this.chairDecisionStatusOf(meeting, chairSpoke, chairError, runtime.stopRequested)

    // Chair final body: sanitize WITHOUT the 4000-char display cap, then apply
    // its own independent 32KB bound. Filtered dump lines become parse warnings.
    // The 64KB capture truncation is a separate, honest signal.
    const sanitizeWarnings: string[] = []
    let chairFinalText = ""
    if (chairSpoke && chairRawText.trim()) {
      if (chairRawTruncated) sanitizeWarnings.push("主席终裁原始捕获超过 64KB，已截断")
      const body = sanitizeMeetingBody(chairRawText, "主席终裁")
      if (body.removedLines > 0) {
        sanitizeWarnings.push(`主席终裁已过滤 ${body.removedLines} 行疑似原始转储`)
      }
      chairFinalText = body.text
      if (chairFinalText.length > MAX_CHAIR_FINAL_CHARS) {
        chairFinalText = `${chairFinalText.slice(0, MAX_CHAIR_FINAL_CHARS)}\n…[主席终裁已截断至 32KB]`
        sanitizeWarnings.push("主席终裁超过 32KB，已按上限截断")
      }
      meeting.chairFinalText = chairFinalText
    } else {
      meeting.chairFinalText = undefined
    }

    // Parsing switch ON: decisionStatus is decided ONLY by the chair outcome +
    // quorum; a degraded summary never makes the decision itself unavailable.
    // Parsing switch OFF: restore the legacy strict degradation, where a
    // degraded/failed summary also makes the decision unavailable.
    const summaryFailed = !!meeting.summary && meeting.summary.byCli !== true
    const unavailableReason =
      chairError ??
      (parsingEnabled
        ? undefined
        : summaryFailed
          ? meeting.summary?.error ?? "总结者未产出有效纪要"
          : undefined)

    let status: MeetingDecisionStatus
    if (valid.length === 0) status = "insufficient_quorum"
    else if (unavailableReason) status = "unavailable"
    else if (valid.length < quorum.minValidSpeakers) status = "partial_quorum"
    else status = "decided"

    meeting.decisionStatus = status
    meeting.dissentRecords = this.buildDissentRecords(meeting, valid)
    meeting.finalDecision = this.buildFinalDecision(
      meeting,
      status,
      chairFinalText,
      sanitizeWarnings,
      unavailableReason,
      valid.length,
      quorum,
    )
    meeting.currentProviderId = undefined
    meeting.revision += 1
    this.store.bumpRevision()
    await this.persist(meeting)
  }

  private summaryStatusOf(meeting: Meeting): MeetingSummaryStatus {
    if (!meeting.summary) return "skipped"
    return meeting.summary.byCli === true ? "ok" : "degraded"
  }

  private chairDecisionStatusOf(
    meeting: Meeting,
    chairSpoke: boolean,
    chairError: string | undefined,
    stopRequested: boolean,
  ): MeetingChairDecisionStatus {
    if (!meeting.chairProviderId) return "not_configured"
    if (chairSpoke) return "ok"
    if (stopRequested) return "skipped"
    if (chairError) return "failed"
    return "skipped"
  }

  private buildDissentRecords(meeting: Meeting, valid: string[]): MeetingDissentRecord[] {
    const records: MeetingDissentRecord[] = []
    for (const id of this.orderedIds(meeting)) {
      if (valid.includes(id)) continue
      const participant = this.participantOf(meeting, id)
      const failed = [...meeting.utterances]
        .reverse()
        .find((utterance) => utterance.providerId === id && utterance.status !== "done" && (utterance.error || utterance.cliError))
      records.push({
        providerId: id,
        providerName: participant?.providerName,
        reason: failed?.error ?? "未产生有效发言",
        cliError: failed?.cliError,
      })
    }
    return records
  }

  private buildFinalDecision(
    meeting: Meeting,
    status: MeetingDecisionStatus,
    chairText: string,
    sanitizeWarnings: string[],
    unavailableReason: string | undefined,
    validCount: number,
    quorum: MeetingQuorumConfig,
  ): MeetingFinalDecision {
    const parsingEnabled = featureEnabled("meetingAdjudicationParsing")
    const warnings: string[] = [...sanitizeWarnings]
    let adopted: string[] = []
    let rejectedDissents: MeetingRejectedDissent[] = []
    let openRisks: string[] = []
    let parseNeedsConfirmation = false
    // Strict degradation (switch off / parser threw): no structured decision.
    let strictDegrade = false

    if (!parsingEnabled) {
      strictDegrade = true
      warnings.push("裁决解析开关已关闭（meetingAdjudicationParsing）：仅展示主席原始正文，不生成结构化裁决")
    } else if (chairText.trim()) {
      let parsed: ReturnType<typeof parseAdjudicationText> | undefined
      try {
        parsed = parseAdjudicationText(chairText)
      } catch {
        parsed = undefined
      }
      if (!parsed) {
        strictDegrade = true
        warnings.push("主席终裁解析异常：仅展示原始正文，不生成结构化裁决，需人工确认")
      } else {
        warnings.push(...parsed.parseWarnings)
        parseNeedsConfirmation = parsed.parseStatus !== "ok"
        // Adopted points may fall back to the minutes' final plan, but rejected
        // dissents come ONLY from successfully parsed body entries — never from
        // dissentRecords and never with a fabricated fallback reason.
        adopted = parsed.adoptedPoints.length
          ? parsed.adoptedPoints
          : sectionLines(meeting.summary?.text ?? "", "最终方案")
        rejectedDissents = parsed.rejectedDissents.map((item) => ({
          providerId: item.providerId,
          point: item.point,
          reason: item.reason,
        }))
        openRisks = [...parsed.openRisks]
      }
    } else {
      // No chair final body: fall back to the minutes' final plan (legacy).
      adopted = sectionLines(meeting.summary?.text ?? "", "最终方案")
      if (meeting.chairProviderId) {
        parseNeedsConfirmation = true
        warnings.push("主席已配置但终裁正文为空，未生成结构化裁决，需人工确认")
      }
    }

    if (status === "unavailable" && unavailableReason) {
      openRisks.push(`裁决不可用：${unavailableReason}（需人工收口）`)
    }
    if (status === "partial_quorum") {
      openRisks.push(`有效发言方 ${validCount} 个，低于法定人数 ${quorum.minValidSpeakers} 个`)
    }
    if (status === "insufficient_quorum") {
      openRisks.push("没有任何有效发言，无法形成结论")
    }

    meeting.parseWarnings = warnings.length ? warnings : undefined

    if (strictDegrade) {
      return { adoptedPoints: [], rejectedDissents: [], openRisks, requiresHumanApproval: true }
    }

    const adjudicated = status === "decided" || status === "partial_quorum"
    // Fail-closed: a degraded (or non-ok) summary and any parse warning still
    // require a human sign-off, even when the decision itself is "decided".
    const requiresHumanApproval =
      status !== "decided" || meeting.summaryStatus !== "ok" || parseNeedsConfirmation
    return {
      adoptedPoints: adjudicated ? adopted : [],
      rejectedDissents: adjudicated ? rejectedDissents : [],
      openRisks,
      requiresHumanApproval,
    }
  }

  /**
   * Single exit path: finalize first (so the file header carries the real
   * status and end time), then write the minutes Markdown for every ending —
   * finished, stopped and failed. Write failures degrade into minutesFile.error.
   */
  private async finish(meeting: Meeting, status: MeetingStatus, error?: string): Promise<void> {
    // Late orphan sweeps may still add audit notes. Wait for them so the final
    // snapshot contains those notes instead of leaving them memory-only.
    await this.waitForSweeps(meeting.id)
    // Write the file before exposing the terminal status, so a snapshot that
    // reports finished/stopped always has minutesFile set (or an explicit error).
    const finishedAt = nowIso()
    await this.writeSummaryFile(meeting, status, finishedAt, error)
    this.finalize(meeting, status, error, finishedAt)
    await this.persist(meeting)
    this.store.bumpRevision()
  }

  private finalize(meeting: Meeting, status: MeetingStatus, error?: string, finishedAt?: string): void {
    meeting.status = status
    meeting.finishedAt = finishedAt ?? nowIso()
    meeting.currentProviderId = undefined
    if (error) meeting.error = error
    for (const utterance of meeting.utterances) {
      if (utterance.status === "speaking") {
        utterance.status = "failed"
        utterance.error = utterance.error ?? "会议结束前发言未完成"
        utterance.finishedAt = nowIso()
      }
    }
    this.cancelRemainingSlots(meeting)
    meeting.revision += 1
  }

  private recordSkipped(meeting: Meeting, participant: MeetingParticipant, round: number, reason: string): void {
    const utterance: MeetingUtterance = {
      id: randomId("utt"),
      meetingId: meeting.id,
      round,
      providerId: participant.providerId,
      providerName: participant.providerName,
      status: "skipped",
      phase: "round",
      text: "",
      error: reason,
      seq: this.nextSeq(meeting),
    }
    meeting.utterances.push(utterance)
    meeting.revision += 1
    this.store.bumpRevision()
  }

  private async speak(
    meeting: Meeting,
    participant: MeetingParticipant,
    round: number,
    prompt: string,
    runtime: Runtime,
    phase: MeetingPhase = "round",
  ): Promise<SpeakOutcome> {
    const provider = this.store.config.providers[participant.providerId]
    if (!provider) {
      this.recordSkipped(meeting, participant, round, "provider 配置不存在")
      return { state: "failed", error: "provider 配置不存在", text: "" }
    }
    const utterance: MeetingUtterance = {
      id: randomId("utt"),
      meetingId: meeting.id,
      round,
      providerId: participant.providerId,
      providerName: participant.providerName,
      status: "speaking",
      phase,
      text: "",
      startedAt: nowIso(),
      seq: this.nextSeq(meeting),
    }
    meeting.utterances.push(utterance)
    meeting.revision += 1
    this.store.bumpRevision()

    let adapter
    try {
      adapter = adapterFor(provider)
    } catch (error) {
      utterance.status = "failed"
      utterance.error = formatError(error)
      utterance.finishedAt = nowIso()
      meeting.revision += 1
      this.store.bumpRevision()
      await this.persist(meeting)
      return { state: "failed", error: utterance.error, text: utterance.text }
    }

    const invocation = adapter.build({
      provider: provider,
      prompt,
      mode: "read",
      model: provider.model || "",
      addDirs: [],
      pluginDirs: [],
    })
    // Meeting calls must stay discussion-only: insert the provider's declared
    // no-tool/plan flags before the print flag (or trailing prompt) when present.
    // `--settings` is Antigravity-only; other CLIs would reject the unknown flag.
    invocation.args = withMeetingArgs(invocation.args, prompt, [
      ...(provider.commands.meetingArgs ?? []),
      ...(provider.id === "antigravity" ? ["--settings", buildMeetingSessionSettings()] : []),
    ])

    let spec
    try {
      spec = await buildSpawnSpec(invocation.command, invocation.args)
    } catch (error) {
      utterance.status = "failed"
      utterance.error = `无法启动 ${provider.name}: ${formatError(error)}`
      utterance.finishedAt = nowIso()
      meeting.revision += 1
      this.store.bumpRevision()
      await this.persist(meeting)
      return { state: "failed", error: utterance.error, text: utterance.text }
    }

    const state: ParseState = createParseState()
    const splitter = new LineSplitter(4 * 1024 * 1024)
    let stderrTail = ""
    let timedOut = false
    let dirty = false
    // The chair final adjudication must keep its full body; every other phase
    // only ever needs the 4000-char display cap, so raw capture is gated here.
    const captureRaw = phase === "final"
    let rawText = ""
    let rawCaptureTruncated = false
    const flushSoon = (): void => {
      if (dirty) return
      dirty = true
      setTimeout(() => {
        dirty = false
        meeting.revision += 1
        this.store.bumpRevision()
      }, 400)
    }

    /**
     * Apply one streamed chunk. A chunk that already ends with a newline keeps
     * its own line break: appending another one would insert blank lines and
     * make the chair final body diverge from the CLI's verbatim output.
     */
    const applyText = (chunk: string): void => {
      if (!chunk.trim()) return
      const piece = /[\r\n]$/.test(chunk) ? chunk : `${chunk}\n`
      if (captureRaw) {
        rawText = mergeStreamText(rawText, piece)
        if (rawText.length > MAX_RAW_CAPTURE_CHARS) {
          rawText = rawText.slice(0, MAX_RAW_CAPTURE_CHARS)
          rawCaptureTruncated = true
        }
        utterance.text = capMeetingText(rawText)
      } else {
        utterance.text = capMeetingText(mergeStreamText(utterance.text, piece))
      }
      flushSoon()
    }

    const handleLine = (line: string): void => {
      if (!line.trim()) return
      let events
      try {
        events = adapter.parseLine(line, state)
      } catch {
        applyText(line)
        return
      }
      for (const event of events) {
        // Prefer streamed assistant messages; `result` usually repeats the same
        // text (NDJSON CLIs emit both) and mergeStreamText drops duplicates.
        if (event.type === "message" && event.role !== "user") applyText(event.text)
        else if (event.type === "result") applyText(event.text)
      }
    }

    const child = spawn(spec.file, spec.args, {
      // Discussion-only runs must not see meeting JSON or workspace files.
      cwd: this.store.paths.tmp,
      env: { ...providerSpawnEnv(participant.providerId), NO_COLOR: "1", CLI_TEAM_MEETING_ID: meeting.id, CLI_TEAM_SPEAKER: participant.providerId },
      shell: false,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    })
    runtime.child = child
    runtime.spawnedAt = Date.now()
    runtime.spawnedPid = child.pid
    runtime.sweepImages = orphanImagesFor(provider)
    child.stdin?.on("error", () => undefined)
    child.stdout?.setEncoding("utf8")
    child.stderr?.setEncoding("utf8")
    child.stdout?.on("data", (chunk: string) => {
      for (const line of splitter.push(chunk)) handleLine(line)
    })
    child.stderr?.on("data", (chunk: string) => {
      stderrTail = truncateBytes(stderrTail + chunk, 16 * 1024)
    })

    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null; spawnError?: string }>((resolve) => {
      let settled = false
      child.on("error", (error) => {
        if (settled) return
        settled = true
        resolve({ code: null, signal: null, spawnError: formatError(error) })
      })
      child.on("close", (code, signal) => {
        if (settled) return
        settled = true
        resolve({ code, signal })
      })
    })

    const timer = setTimeout(() => {
      timedOut = true
      void killProcessTree(child, 5000)
    }, UTTERANCE_TIMEOUT_MS)
    timer.unref()

    if (invocation.stdin !== undefined) child.stdin?.end(invocation.stdin, "utf8")
    else child.stdin?.end()

    const outcome = await closed
    clearTimeout(timer)
    runtime.child = undefined
    for (const line of splitter.flush()) handleLine(line)
    // Text-only CLIs (no structured result) write the whole body to outputText.
    if (!utterance.text.trim() && state.outputText.length) {
      applyText(state.outputText.join("\n"))
    }
    if (!utterance.text.trim() && state.resultText) applyText(state.resultText)

    if (runtime.stopRequested || timedOut) {
      await this.trackSweep(meeting.id, this.sweepLateOrphans(meeting, participant.providerId, runtime))
    } else if (provider.orphanSweep) {
      // Fire-and-forget for normal endings so the next speaker is not delayed.
      // finish() waits for the tracked sweep before its final persist.
      void this.trackSweep(meeting.id, this.sweepLateOrphans(meeting, participant.providerId, runtime))
    }
    utterance.text = sanitizeMeetingText(utterance.text)
    utterance.finishedAt = nowIso()
    utterance.exitCode = outcome.code
    // A structured failure (e.g. HTTP 429 free-quota exhaustion) is recorded as
    // is: the meeting never retries it and never switches the configured model.
    utterance.cliError = state.cliError
    if (runtime.stopRequested) {
      utterance.status = "failed"
      utterance.error = runtime.stopReason ?? "会议被停止"
    } else if (outcome.spawnError) {
      utterance.status = "failed"
      utterance.error = outcome.spawnError
    } else if (state.errorText) {
      utterance.status = "failed"
      utterance.error = truncateBytes(state.errorText, 2000)
    } else if (timedOut) {
      // A timeout kill leaves partial text; do not present it as a finished turn.
      utterance.status = "failed"
      utterance.error = `发言超时（>${Math.round(UTTERANCE_TIMEOUT_MS / 1000)}s），已终止；${utterance.text.trim() ? "部分文本已保留" : "无有效输出"}`
    } else if (outcome.code !== 0) {
      utterance.status = "failed"
      utterance.error = `CLI 退出码 ${outcome.code ?? "null"}${utterance.text.trim() ? "（部分文本已保留）" : stderrTail.trim() ? `：${truncateBytes(stderrTail.trim(), 1500)}` : ""}`
    } else {
      utterance.status = "done"
    }
    meeting.revision += 1
    this.store.bumpRevision()
    await this.persist(meeting)
    const slotState: MeetingSlotState = runtime.stopRequested
      ? "cancelled"
      : utterance.status === "done"
        ? "done"
        : timedOut
          ? "timeout"
          : "failed"
    return {
      state: slotState,
      error: utterance.error,
      cliError: utterance.cliError,
      text: utterance.text,
      rawText: captureRaw ? rawText : undefined,
      rawCaptureTruncated: captureRaw ? rawCaptureTruncated : undefined,
    }
  }

  private addMeetingNote(meeting: Meeting, note: string): void {
    const text = truncateBytes(note, 500)
    const list = meeting.notes ?? []
    list.push(`${nowIso()} ${text}`)
    meeting.notes = list.slice(-50)
    meeting.revision += 1
    this.store.bumpRevision()
  }

  /** Kill processes a CLI re-parented after exit; only for known-leaky CLIs. */
  private async sweepLateOrphans(meeting: Meeting, providerId: string, runtime: Runtime): Promise<void> {
    const images = runtime.sweepImages ?? []
    const pid = runtime.spawnedPid
    if (!pid || !runtime.spawnedAt) return
    process.stderr.write(`cli-team-console: meeting ${meeting.id} orphan sweep start pid=${pid}
`)
    const killed = await sweepOrphans({
      parentPids: [pid],
      imageNames: images.length ? images : undefined,
      since: runtime.spawnedAt,
      windowMs: 6000,
      intervalMs: 1000,
      onLog: (message) => {
        process.stderr.write(`cli-team-console: meeting ${meeting.id} orphan sweep: ${message}
`)
        this.addMeetingNote(meeting, message)
      },
    })
    if (killed.length) {
      this.addMeetingNote(meeting, `已清理 ${killed.length} 个延迟残留进程（${providerId}）：${killed.join(", ")}`)
    }
  }

  private async summarize(meeting: Meeting, runtime: Runtime): Promise<void> {
    const spoken = meeting.utterances.filter((utterance) => utterance.status === "done" && utterance.text.trim())
    if (!spoken.length) {
      meeting.summary = {
        text: "会议没有产生有效发言，无法生成纪要。",
        byCli: false,
        createdAt: nowIso(),
        error: "没有可用发言",
      }
      return
    }
    const summarizerId = meeting.summarizerProviderId
    const summarizer = this.store.config.providers[summarizerId]
    const transcript = this.transcriptText(meeting, Number.MAX_SAFE_INTEGER)
    if (!summarizer || runtime.stopRequested) {
      meeting.summary = this.fallbackSummary(meeting, transcript, "总结者不可用")
      return
    }
    const prompt = truncateBytes([
      `<meeting-minutes topic="${meeting.topic.replace(/"/g, "'")}">`,
      "你是本次会议的总结者。只输出两节中文内容，结论先行，总字数不超过 240 字：",
      "【各方观点】只写一行，最多列 3 个参与者，格式：姓名：要点；",
      "【最终方案】只写 1-2 句话，给出可执行结论；有关键分歧时用一句话注明。",
      "硬性约束：禁止调用任何工具；禁止读取或列出文件；禁止输出会议 JSON、元信息、原始 transcript 或工具记录；只依据记录中的观点，不编造。",
      `<transcript>\n${transcript}\n</transcript>`,
      "</meeting-minutes>",
    ].join("\n\n"), MAX_MEETING_PROMPT_BYTES)

    let adapter
    try {
      adapter = adapterFor(summarizer)
    } catch (error) {
      meeting.summary = this.fallbackSummary(meeting, transcript, formatError(error))
      return
    }
    const invocation = adapter.build({
      provider: summarizer,
      prompt,
      mode: "read",
      model: summarizer.model || "",
      addDirs: [],
      pluginDirs: [],
    })
    // Meeting calls must stay discussion-only: insert the provider's declared
    // no-tool/plan flags before the print flag (or trailing prompt) when present.
    // `--settings` is Antigravity-only; other CLIs would reject the unknown flag.
    invocation.args = withMeetingArgs(invocation.args, prompt, [
      ...(summarizer.commands.meetingArgs ?? []),
      ...(summarizer.id === "antigravity" ? ["--settings", buildMeetingSessionSettings()] : []),
    ])
    let spec
    try {
      spec = await buildSpawnSpec(invocation.command, invocation.args)
    } catch (error) {
      meeting.summary = this.fallbackSummary(meeting, transcript, `无法启动总结者：${formatError(error)}`)
      return
    }

    const state: ParseState = createParseState()
    const splitter = new LineSplitter(4 * 1024 * 1024)
    let text = ""
    const handleLine = (line: string): void => {
      if (!line.trim()) return
      let events
      try {
        events = adapter.parseLine(line, state)
      } catch {
        text = truncateBytes(mergeStreamText(text, `${line}\n`), MAX_SUMMARY_BYTES)
        return
      }
      for (const event of events) {
        if ((event.type === "message" && event.role !== "user") || event.type === "result") {
          text = truncateBytes(mergeStreamText(text, `${event.text}\n`), MAX_SUMMARY_BYTES)
        }
      }
    }

    const child = spawn(spec.file, spec.args, {
      // Discussion-only runs must not see meeting JSON or workspace files.
      cwd: this.store.paths.tmp,
      env: { ...providerSpawnEnv(summarizer.id), NO_COLOR: "1", CLI_TEAM_MEETING_ID: meeting.id },
      shell: false,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    })
    runtime.child = child
    child.stdin?.on("error", () => undefined)
    child.stdout?.setEncoding("utf8")
    child.stderr?.setEncoding("utf8")
    child.stdout?.on("data", (chunk: string) => {
      for (const line of splitter.push(chunk)) handleLine(line)
    })
    child.stderr?.on("data", () => undefined)

    const closed = new Promise<{ code: number | null; spawnError?: string }>((resolve) => {
      let settled = false
      child.on("error", (error) => {
        if (settled) return
        settled = true
        resolve({ code: null, spawnError: formatError(error) })
      })
      child.on("close", (code) => {
        if (settled) return
        settled = true
        resolve({ code })
      })
    })
    const timer = setTimeout(() => void killProcessTree(child, 5000), SUMMARY_TIMEOUT_MS)
    timer.unref()
    if (invocation.stdin !== undefined) child.stdin?.end(invocation.stdin, "utf8")
    else child.stdin?.end()
    const outcome = await closed
    clearTimeout(timer)
    runtime.child = undefined
    for (const line of splitter.flush()) handleLine(line)
    if (!text.trim() && state.outputText.length) text = truncateBytes(state.outputText.join("\n"), MAX_TRANSCRIPT_BYTES)
    if (!text.trim() && state.resultText) text = truncateBytes(state.resultText, MAX_SUMMARY_BYTES)

    if (outcome.spawnError || outcome.code !== 0 || !text.trim()) {
      const reason = outcome.spawnError || `总结者退出码 ${outcome.code ?? "null"}`
      meeting.summary = this.fallbackSummary(meeting, transcript, reason)
      return
    }
    const rawSummary = text.trim()
    if (isInvalidSummary(rawSummary)) {
      meeting.summary = this.fallbackSummary(
        meeting,
        transcript,
        "总结者输出异常（疑似 JSON/原始记录），已使用本地结构化摘要",
      )
      return
    }
    meeting.summary = {
      text: sanitizeMeetingText(rawSummary),
      byCli: true,
      providerId: summarizerId,
      providerName: summarizer.name,
      createdAt: nowIso(),
    }
  }

  /**
   * Write the minutes Markdown. Called from finish() after finalize, so the
   * header carries the real final status and end time. Runs for finished,
   * stopped and failed endings; a meeting without any summary still gets a
   * transcript-only file so the ending is auditable.
   */
  private async writeSummaryFile(meeting: Meeting, status: MeetingStatus, finishedAt: string, error?: string): Promise<void> {
    const workspaceDir = meeting.workspaceDir ?? this.store.paths.data
    const dir = path.join(workspaceDir, "meetings")
    const filePath = path.join(dir, minutesFileName(meeting))
    const summary = meeting.summary
    const statusLabel: Record<MeetingStatus, string> = {
      created: "已创建",
      running: "进行中",
      stopping: "停止中",
      stopped: "已停止",
      finished: "已结束",
      failed: "失败",
    }
    const lines = [
      `# 会议纪要：${meeting.topic}`,
      "",
      `- 会议 ID：${meeting.id}`,
      `- 状态：${statusLabel[status] ?? status}`,
      `- 时间：${meeting.createdAt} → ${finishedAt}`,
      `- 参与者：${meeting.participants.map((item) => item.providerName).join("、")}`,
      summary
        ? `- 总结者：${summary.providerName ?? meeting.summarizerProviderId}（${summary.byCli ? "CLI 生成" : "自动摘要，未经 CLI 总结"}）`
        : "- 总结者：（未生成结论）",
      `- 轮次：${meeting.rounds}`,
      status === "stopped" ? "- 说明：会议被停止，以下为已产生内容。" : "",
      status === "failed" && (meeting.error ?? error) ? `- 错误：${meeting.error ?? error}` : "",
      "",
      summary?.text ?? "（本次会议未生成结论）",
    ]
    try {
      await ensureDir(dir)
      await atomicWriteText(filePath, `${lines.join("\n").trimEnd()}\n`)
      meeting.minutesFile = { path: filePath, status }
      if (summary) {
        summary.filePath = filePath
        summary.fileError = undefined
      }
    } catch (error) {
      meeting.minutesFile = { error: `纪要文件写入失败：${formatError(error)}`, status }
      if (summary) {
        summary.filePath = undefined
        summary.fileError = `纪要文件写入失败：${formatError(error)}`
      }
    }
  }

  private fallbackSummary(meeting: Meeting, transcript: string, reason: string): Meeting["summary"] {
    const viewpoints = meeting.participants
      .map((participant) => {
        const utterances = meeting.utterances.filter((u) => u.providerId === participant.providerId && u.status === "done" && u.text.trim())
        const latest = utterances.at(-1)
        return latest
          ? `- ${participant.providerName}：${truncateBytes(latest.text.trim(), 160)}`
          : `- ${participant.providerName}：未产生有效发言`
      })
      .join("\n")
    const text = [
      "【各方观点】",
      viewpoints || "（无有效发言）",
      "",
      "【最终方案】",
      `本地结构化摘要：CLI 总结未成功（${reason}）。以上为各方最后一次发言要点，完整记录见会议回看；请人工确认结论。`,
    ].join("\n")
    void transcript
    return {
      text,
      byCli: false,
      createdAt: nowIso(),
      error: reason,
    }
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true
    this.stopRecoveryLoop()
    const children: ChildProcess[] = []
    for (const runtime of this.runtimes.values()) {
      runtime.stopRequested = true
      runtime.stopReason = "MCP Server 已停止，会议中断"
      if (runtime.child) children.push(runtime.child)
    }
    await Promise.all(children.map((child) => killProcessTree(child, 6000).catch(() => undefined)))
    // A graceful shutdown must not leave a lease that blocks the next process.
    await releaseLease().catch(() => undefined)
  }
}

export type { Meeting }
