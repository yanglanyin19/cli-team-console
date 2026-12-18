const fs = require("node:fs")
const path = require("node:path")
const { spawn } = require("node:child_process")
const dir = process.env.PROCESS_TREE_DIR
const grandchildScript = path.join(__dirname, "process-tree-grandchild.cjs")
const child = spawn(process.execPath, [grandchildScript], { stdio: "ignore", env: process.env, windowsHide: true })
fs.writeFileSync(path.join(dir, "child.pid"), String(child.pid))
fs.writeFileSync(path.join(dir, "parent.pid"), String(process.pid))
const deadline = Date.now() + 5000
const timer = setInterval(() => {
  if (fs.existsSync(path.join(dir, "grandchild.pid"))) {
    clearInterval(timer)
    const release = setInterval(() => {
      if (fs.existsSync(path.join(dir, "release"))) {
        clearInterval(release)
        process.exit(17)
      }
    }, 10)
  } else if (Date.now() > deadline) {
    process.exit(18)
  }
}, 10)
