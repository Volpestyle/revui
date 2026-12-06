// Draws a screen with no terminal and prints it, for a look at a change without running the app:
//   node scripts/shot.ts <bundle dir | -> <columns> <rows> [--html out.html] [keys...]
// A key is a shortcut ("l", "tab", "enter", "shift+tab") or `type:some text`. `-` opens your reviews.

import { writeFileSync } from "node:fs"
import { crc32, deflateSync } from "node:zlib"
import { createTestApp } from "tui"
import { createApp } from "../src/app.ts"
import { painting } from "../src/mapview.ts"

const args = process.argv.slice(2)
const htmlAt = args.indexOf("--html")
const html = htmlAt >= 0 ? args.splice(htmlAt, 2)[1] : undefined
// As a terminal that shows pictures would get it: the map is painted in pixels, and laid over the page.
const graphicsAt = args.indexOf("--graphics")
const graphics = graphicsAt >= 0 && args.splice(graphicsAt, 1).length > 0
const [dir = "-", columns = "140", rows = "40", ...keys] = args
const app = createApp(dir === "-" ? null : dir)
const test = createTestApp({ ...app.options, columns: Number(columns), rows: Number(rows), graphics })
app.attach({ redraw: () => test.settle(), exit: () => console.log("[exit]") })
for (const key of keys) {
  if (key.startsWith("type:")) {
    test.type(key.slice(5))
  } else if (key.startsWith("click:")) {
    const at = test.find(key.slice(6))
    if (at) {
      test.click(at.x, at.y)
    }
  } else {
    test.press(key)
  }
}
test.settle()

if (html) {
  const light = process.env["REVUI_THEME"] === "light"
  const ansi = light
    ? ["#000", "#c00", "#080", "#860", "#04c", "#808", "#088", "#666"]
    : ["#000", "#f55", "#5c5", "#cc5", "#59f", "#c5c", "#5cc", "#ccc"]
  const color = (value: unknown, fallback: string) => (typeof value === "string" && value.startsWith("#") ? value : typeof value === "number" ? (ansi[value % 8] ?? fallback) : fallback)
  const [bg, fg] = light ? ["#ffffff", "#1c1e22"] : ["#0e1014", "#d6dae2"]
  const QUARTERS = [0x20, 0x2598, 0x259d, 0x2580, 0x2596, 0x258c, 0x259e, 0x259b, 0x2597, 0x259a, 0x2590, 0x259c, 0x2584, 0x2599, 0x259f, 0x2588]
  let picture = ""
  const map = graphics ? (app.state().open?.map.rect ?? null) : null
  if (map) {
    const { pixels, width, height } = painting()
    const chunk = (type: string, data: Buffer) => {
      const body = Buffer.concat([Buffer.from(type), data])
      const out = Buffer.alloc(body.length + 8)
      out.writeUInt32BE(data.length, 0)
      body.copy(out, 4)
      out.writeUInt32BE(crc32(body), body.length + 4)
      return out
    }
    const head = Buffer.alloc(13)
    head.writeUInt32BE(width, 0)
    head.writeUInt32BE(height, 4)
    head.set([8, 6, 0, 0, 0], 8)
    const lines = Buffer.alloc((width * 4 + 1) * height)
    for (let y = 0; y < height; y++) {
      lines.set(pixels.subarray(y * width * 4, (y + 1) * width * 4), y * (width * 4 + 1) + 1)
    }
    const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", deflateSync(lines)), chunk("IEND", Buffer.alloc(0))])
    picture = `<img src="data:image/png;base64,${png.toString("base64")}" style="position:absolute;z-index:-1;left:${16 + map.x * 8.43}px;top:${14 + map.y * 19}px;width:${map.columns * 8.43}px;height:${map.rows * 19}px">`
  }
  let out = ""
  for (let y = 0; y < Number(rows); y++) {
    for (let x = 0; x < Number(columns); x++) {
      const cell = test.cell(x, y)
      if (cell.text === "") {
        continue
      }
      const front = cell.inverse ? color(cell.bg, bg) : color(cell.fg, fg)
      const back = cell.inverse ? color(cell.fg, fg) : color(cell.bg, "transparent")
      // Block characters as the shapes a terminal draws for them, edge to edge, not as a font has them.
      const quarters = QUARTERS.indexOf(cell.text.codePointAt(0) ?? 0)
      if (quarters > 0) {
        const layers = [0, 1, 2, 3].filter((n) => quarters & (1 << n)).map((n) => `linear-gradient(${front},${front}) ${n % 2 ? "100%" : "0"} ${n > 1 ? "100%" : "0"}/52% 52% no-repeat`)
        out += `<span style="background:${[...layers, back].join(",")}"> </span>`
        continue
      }
      if ((cell.text.codePointAt(0) ?? 0) >= 0x10eeee) {
        out += "<span> </span>"
        continue
      }
      const escaped = cell.text.replace(/&/g, "&amp;").replace(/</g, "&lt;")
      const style = `color:${front};background:${back};${cell.bold ? "font-weight:700;" : ""}${cell.dim ? "opacity:.55;" : ""}${cell.italic ? "font-style:italic;" : ""}${cell.underline ? "text-decoration:underline;" : ""}`
      out += `<span style="${style}">${escaped === " " ? "&nbsp;" : escaped}</span>`
    }
    out += "</div><div>"
  }
  writeFileSync(
    html,
    `<!doctype html><meta charset="utf-8"><style>div{height:19px;white-space:pre}span{display:inline-block;height:19px;width:8.43px;overflow:visible;vertical-align:top}</style><body style="margin:0;background:${bg}">${picture}<div style="position:relative;z-index:0;height:auto;padding:14px 16px;font:14px/19px Menlo,monospace;color:${fg};display:inline-block"><div>${out}</div></div>`,
  )
}
console.log(test.screen().join("\n"))
console.log("focused:", test.focused())
