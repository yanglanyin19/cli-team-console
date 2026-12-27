/**
 * Stage-1 helper: acquire the StoreWriterLock and hold it until SIGKILLed.
 *
 * argv: <storeWriterLockBundle> <lockFile> <readyFile>
 * Writes its PID to <readyFile> once it owns the lock, then keeps the event
 * loop alive so the named-pipe / legacy lock stays held.
 */
import { writeFile } from "node:fs/promises"
import { pathToFileURL } from "node:url"

const [, , bundlePath, lockFile, readyFile] = process.argv
const mod = await import(pathToFileURL(bundlePath).href)
const lock = new mod.StoreWriterLock(lockFile)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

let held = false
for (let attempt = 0; attempt < 600; attempt += 1) {
  const result = await lock.acquire()
  if (!result.readOnly && lock.holdsWriterLock) {
    held = true
    break
  }
  await sleep(20)
}
if (!held) process.exit(3)

await writeFile(readyFile, String(process.pid), "utf8")
// Keep the lock (pipe server) alive until killed.
setInterval(() => {}, 1000)
process.on("SIGTERM", () => process.exit(0))
