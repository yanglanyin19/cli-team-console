const fs = require("node:fs")
const path = require("node:path")
const dir = process.env.PROCESS_TREE_DIR
fs.writeFileSync(path.join(dir, "grandchild.pid"), String(process.pid))
setInterval(() => {}, 1000)
