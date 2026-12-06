import { runApp } from "tui"
import { createApp } from "./app.ts"
import * as host from "./host.ts"

const args = process.argv.slice(2)
const named = args.find((arg) => !arg.startsWith("-")) ?? null

if (args.includes("--help") || args.includes("-h")) {
  console.log(
    [
      "revui-tui                 your reviews; paste a link to start one",
      "revui-tui <dir>           open a bundle",
      "revui-tui <mr or pr url>  fetch that merge request and open its review",
      "",
      "It reads and writes through the revui binary on your PATH (REVUI_BIN names another).",
      "REVUI_THEME=light or dark picks the tints when the terminal does not say.",
    ].join("\n"),
  )
  process.exit(0)
}

let target = named
if (named !== null && /^https?:\/\//.test(named)) {
  const fetched = host.run(["fetch", named])
  if (!fetched.ok) {
    console.error(fetched.problem)
    process.exit(1)
  }
  target = fetched.out.trim().split("\n").pop() ?? null
}

const app = createApp(target)
const running = runApp(app.options)
const timer = setInterval(app.tick, 150)
app.attach({
  redraw: running.redraw,
  exit: (code = 0) => {
    clearInterval(timer)
    running.exit(code)
  },
})
