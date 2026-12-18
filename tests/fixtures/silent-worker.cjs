// "Silent but working" fixture: emits one line, stays silent for <ms> while
// doing CPU work, then emits a final line and exits. Used by watchdog probes
// and soak tests to prove the notify-only watchdog does not false-kill.
const ms = Number(process.argv[2] || 2400)
process.stdout.write("silent-worker-start\n")
const deadline = Date.now() + ms
let sink = 0
while (Date.now() < deadline) {
  // Busy CPU work, deliberately silent on stdout/stderr.
  for (let i = 0; i < 20000; i += 1) sink += Math.sqrt(i + 1)
}
process.stdout.write(`silent-worker-done ${sink > 0 ? "ok" : "no"}\n`)
