/**
 * Pure speaking-order helpers shared by the server, the UI and the tests.
 * The order table is presentation only: it decides who speaks when and must
 * never carry task ownership or write-back fields.
 */

export type OrderDirection = "up" | "down"

/** Trim, drop empties and duplicates while keeping the first occurrence. */
export function dedupeOrder(ids: readonly unknown[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of ids) {
    const id = typeof raw === "string" ? raw.trim() : ""
    if (!id || seen.has(id)) continue
    seen.add(id)
    result.push(id)
  }
  return result
}

/**
 * Deterministic catalog order used when the `meeting.order` switch is off:
 * the same participant set always yields the same providerId order, so the
 * submitted click order can never influence who speaks first.
 */
export function deterministicCatalogOrder(ids: readonly unknown[]): string[] {
  return dedupeOrder(ids).sort()
}

/** Checking a CLI appends it to the end of the order. */
export function appendSelection(order: readonly string[], id: string): string[] {
  const clean = dedupeOrder(order)
  return clean.includes(id) ? clean : [...clean, id]
}

/** Unchecking removes it; the relative order of the remaining entries is kept. */
export function removeSelection(order: readonly string[], id: string): string[] {
  return dedupeOrder(order).filter((item) => item !== id)
}

/** Move one entry to an absolute index. Clamped, and a no-op when already there. */
export function moveToIndex(order: readonly string[], id: string, index: number): string[] {
  const clean = dedupeOrder(order)
  const from = clean.indexOf(id)
  if (from < 0) return clean
  const target = Math.max(0, Math.min(clean.length - 1, Math.trunc(index)))
  if (target === from) return clean
  const next = [...clean]
  next.splice(from, 1)
  next.splice(target, 0, id)
  return next
}

/** Move one entry by a single step; a no-op at the edges (idempotent). */
export function moveBy(order: readonly string[], id: string, direction: OrderDirection): string[] {
  const clean = dedupeOrder(order)
  const from = clean.indexOf(id)
  if (from < 0) return clean
  return moveToIndex(clean, id, direction === "up" ? from - 1 : from + 1)
}

/**
 * Keys that would turn the meeting order table into a task-ownership writer.
 * Matched case-insensitively on exact key names only.
 */
export const OWNERSHIP_WRITE_KEYS: readonly string[] = [
  "taskid",
  "taskids",
  "owner",
  "ownerid",
  "ownerproviderid",
  "taskowner",
  "taskstatus",
  "taskupdate",
  "updatetask",
  "settaskowner",
  "assignee",
  "assigneeid",
  "writeback",
  "delegate",
]

const OWNERSHIP_KEY_SET = new Set(OWNERSHIP_WRITE_KEYS)
const MAX_SCAN_DEPTH = 4

/** Every ownership/write-back field found in a payload, as `path` strings. */
export function findOwnershipWriteFields(value: unknown, depth = MAX_SCAN_DEPTH, prefix = ""): string[] {
  if (depth < 0) return []
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => findOwnershipWriteFields(item, depth - 1, `${prefix}[${index}]`))
  }
  if (typeof value !== "object" || value === null) return []
  const found: string[] = []
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${key}` : key
    if (OWNERSHIP_KEY_SET.has(key.toLowerCase())) found.push(path)
    found.push(...findOwnershipWriteFields(child, depth - 1, path))
  }
  return found
}
