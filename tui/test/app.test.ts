// Drives the app with no terminal, against a copy of the demo bundle, through the revui binary on PATH.

import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { cpSync, mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { createStyles, createTestApp } from "tui"
import { createApp } from "../src/app.ts"
import { APART, folderBlocks, parseMap, stand } from "../src/map.ts"
import { decodePng } from "../src/png.ts"
import { prose } from "../src/prose.ts"

const demo = join(import.meta.dirname, "../../examples/demo")
const hasRevui = spawnSync(process.env["REVUI_BIN"] ?? "revui", ["format"]).status === 0
const needsRevui = { skip: hasRevui ? false : "the revui binary is not on PATH" }

function start(columns = 150, rows = 36) {
  const dir = mkdtempSync(join(tmpdir(), "revui-tui-"))
  cpSync(demo, dir, { recursive: true })
  const app = createApp(dir)
  const screen = createTestApp({ ...app.options, columns, rows })
  app.attach({ redraw: () => screen.settle(), exit: () => {} })
  const state = () => JSON.parse(readFileSync(join(dir, "state.json"), "utf8")) as { verdicts: Record<string, string>; notes: { text: string; item: string | null }[] }
  const shows = (text: string) => screen.screen().some((row) => row.includes(text))
  return { dir, screen, state, shows }
}

test("opens on the summary, with the contents and the map beside it", needsRevui, () => {
  const { shows } = start()
  assert.ok(shows("Retry order submission"))
  assert.ok(shows("Read in this order"))
  assert.ok(shows("B1 A retry can create"))
  assert.ok(shows("This change"))
  assert.ok(shows("Backoff delay"))
})

test("the map turns, comes back, and a click on a block goes to its part of the guide", needsRevui, () => {
  const { screen, shows } = start()
  assert.ok(!shows("Reset view"))
  screen.press("]")
  assert.ok(shows("Reset view"))
  screen.press("0")
  assert.ok(!shows("Reset view"))
  screen.press("N")
  assert.ok(shows("Names off") && shows("Order submit") && !shows("Checkout page"))
  const folders = screen.find("Folders")
  assert.ok(folders)
  screen.click(folders.x, folders.y)
  const block = screen.find("sleep.ts")
  assert.ok(block)
  screen.click(block.x + 3, block.y + 3)
  assert.ok(shows("Part 2 of 2") && shows("5 of 7"))
})

test("a terminal that shows pictures gets the map as one, and lets go of it when it turns", needsRevui, () => {
  const dir = mkdtempSync(join(tmpdir(), "revui-tui-"))
  cpSync(demo, dir, { recursive: true })
  const app = createApp(dir)
  const screen = createTestApp({ ...app.options, columns: 150, rows: 36, graphics: true })
  const first = /a=t,f=32,s=(\d+),v=(\d+),i=(\d+)/.exec(screen.graphics())
  assert.ok(first && Number(first[1]) > 400 && Number(first[2]) > 300)
  screen.settle()
  assert.equal(screen.graphics(), "")
  screen.press("]")
  const next = screen.graphics()
  assert.ok(next.includes(`a=d,d=I,i=${first[3]},`) && /a=t,f=32/.test(next))
})

test("reads the flowchart the guide writes", () => {
  const { nodes, edges } = parseMap("flowchart LR\n  web[Customer web] --> api[Orders API]\n  api --> db[(Orders table)]\n  api -. new .-> queue[[Retry queue]]\n  classDef changed stroke:#e8a33d\n  class api changed\n  class queue added\n%% api: src/")
  const found = (id: string) => nodes.find((node) => node.id === id)
  assert.equal(nodes.length, 4)
  assert.deepEqual([found("api")?.label, found("api")?.state], ["Orders API", "changed"])
  assert.deepEqual([found("db")?.form, found("queue")?.form, found("queue")?.state], ["store", "queue", "added"])
  assert.equal(edges.length, 3)
  assert.deepEqual(edges[2], { from: "api", to: "queue", label: "new", fresh: true })
})

test("a loop of calls does not push its members out", () => {
  const { nodes, edges } = parseMap("flowchart LR\n  web --> api\n  api --> pmc\n  pmc --> events\n  events --> pmc\n  stripe --> api\n  api --> stripe\n  pmc --> google")
  const at = stand(nodes, edges)
  const column = (id: string) => Math.round(((at.get(id)?.x ?? 0) - (at.get("web")?.x ?? 0)) / APART.x)
  assert.deepEqual(["web", "api", "pmc", "stripe", "events", "google"].map(column), [0, 1, 2, 2, 3, 3])
  assert.equal(new Set([...at.values()].map((spot) => `${Math.round(spot.x)} ${Math.round(spot.y)}`)).size, nodes.length)
})

test("a repo becomes blocks with the touched folders lit", () => {
  const { nodes, more } = folderBlocks({ ".": 3, src: 2, "src/ui": 40, "docs/guide": 9 }, ["src/ui/button.tsx", "src/ui/deep/card.tsx", "README.md", "tools/new/run.sh"])
  const found = (id: string) => nodes.find((node) => node.id === id)
  assert.deepEqual([nodes.length, more], [5, 0])
  assert.deepEqual([found("src/ui")?.state, found("src/ui")?.note], ["changed", "40 files, 2 changed here"])
  assert.deepEqual([found(".")?.state, found("tools/new")?.state, found("src")?.state, found("docs/guide")?.state], ["changed", "changed", null, null])
  assert.ok((found("src/ui")?.tall ?? 0) > (found("src")?.tall ?? 0))
  assert.deepEqual([found("src/ui")?.opens, found("src")?.opens], ["src/ui/button.tsx", null])
})

test("a finding shows its code with the line it is about marked", needsRevui, () => {
  const { screen, shows } = start()
  screen.press("l")
  assert.ok(shows("Part 1 of 2"))
  screen.press("l")
  assert.ok(shows("Blocker"))
  assert.ok(shows("11 ●   for (let attempt = 0"))
  assert.ok(shows("Evidence 2"))
})

test("x pushes back on a decision and writes it to state.json; x again clears it", needsRevui, () => {
  const { screen, state, shows } = start()
  for (const key of ["l", "l", "l"]) {
    screen.press(key)
  }
  assert.ok(shows("Decision"))
  screen.press("x")
  assert.equal(state().verdicts["D1"], "dismiss")
  assert.ok(shows("You push back"))
  screen.press("x")
  assert.equal(state().verdicts["D1"], undefined)
})

test("c keeps a comment on the finding", needsRevui, () => {
  const { screen, state, shows } = start()
  for (const key of ["l", "l", "l", "c"]) {
    screen.press(key)
  }
  screen.type("Retry only on 5xx.")
  screen.press("enter")
  assert.deepEqual(
    state().notes.map((note) => [note.item, note.text]),
    [["D1", "Retry only on 5xx."]],
  )
  assert.ok(shows("Your comment"))
})

test("the publish sheet shows what goes out, and its last choice only copies", needsRevui, () => {
  const { screen, shows } = start()
  screen.press("p")
  assert.ok(shows("Publish: 1 point"))
  assert.ok(shows("Reviewed at"))
  screen.press("enter")
  assert.equal(screen.copied().length, 1)
  assert.match(screen.copied()[0] ?? "", /A retry can create the order twice/)
  assert.ok(shows("Nothing was posted"))
})

test("a narrow terminal drops the contents and puts the code under the card", needsRevui, () => {
  const { screen, shows } = start(84, 34)
  screen.press("l")
  assert.ok(!shows("Summary"))
  const rows = screen.screen()
  assert.ok(rows.findIndex((row) => row.includes("Code")) > rows.findIndex((row) => row.includes("Raised here")))
})

test("prose keeps a numbered line a block and draws a fence as code", () => {
  const rows = prose(createStyles(), "1. one two three four five six\n\n```\n  kept  as is\n```", 16).map((row) => row.map((span) => span.text).join(""))
  assert.deepEqual(rows.slice(0, 2), ["1. one two three", "   four five six"])
  assert.ok(rows.some((row) => row.startsWith("   kept  as is")))
})

test("reads the demo's map as pixels", () => {
  const decoded = decodePng(readFileSync(join(demo, "assets/map.png")))
  assert.ok(decoded && decoded.width > 0 && decoded.pixels.length === decoded.width * decoded.height * 4)
})
