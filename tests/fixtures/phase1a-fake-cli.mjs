import fs from "node:fs"
import path from "node:path"

const mode = process.argv[2]
const timingDir = process.env.PHASE1A_FAKE_TIMING_DIR
if (timingDir) fs.writeFileSync(path.join(timingDir, `${mode}.start`), String(Date.now()))
await new Promise((resolve) => setTimeout(resolve, 40))
if (mode === "version") console.log("1.2.3")
else console.log("logged in")
