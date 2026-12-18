const fs = require("node:fs")
const args = process.argv.slice(2)
if (args[0] === "view") {
  process.stdout.write(fs.readFileSync(process.env.FAKE_NPM_LATEST_FILE, "utf8").trim() + "\n")
  process.exit(0)
}
process.exit(1)
