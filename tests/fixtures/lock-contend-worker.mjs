/**
 * Stage-1 helper: contend for the StoreWriterLock for N rounds and perform an
 * exclusive read-increment-write critical section each round.
 *
 * argv: <storeWriterLockBundle> <lockFile> <seqFile> <logFile> <rounds> <id>
 * Each successful round appends "<id> <readSeq> <writeSeq>" to <logFile>.
 * If the lock ever admits two holders at once, two workers read the same seq
 * value and the parent's zero-double-write assertion fails.
 */
import { appendFile, readFile, writeFile } from "node:fs/promises"
import { pathToFileURL } from "node:url"

const [, , bundlePath, lockFile, seqFile, logFile, roundsArg, id] = process.argv
const rounds = Number(roundsArg)
const mod = await import(pathToFileURL(bundlePath).href)
const lock = new mod.StoreWriterLock(lockFile)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const deadline = Date.now() + 90_000
let done = 0
while (done < rounds) {
  if (Date.now() > deadline) process.exit(4)
  const result = await lock.acquire()
  if (result.readOnly || !lock.holdsWriterLock) {
    await sleep(3 + Math.floor(Math.random() * 9))
    continue
  }
  try {
    const raw = await readFile(seqFile, "utf8").catch(() => "0")
    const current = Number(raw.trim() || "0")
    // Widen the critical-section window a little so an overlap would be observable.
    let spin = 0
    for (let i = 0; i < 4000; i += 1) spin = (spin + i) % 97
    await writeFile(seqFile, String(current + 1), "utf8")
    await appendFile(logFile, `${id} ${current} ${current + 1}\n`, "utf8")
  } finally {
    await lock.release()
  }
  done += 1
  // Yield to the other worker so neither starves under the named-pipe lock.
  await sleep(Math.floor(Math.random() * 6))
}
process.exit(0)
