// Your reviews: every link you pasted, the latest first, with where you left off.

import { type Frame, type Key, paint, type Rect, scrollIntoView, text, truncate, widthOf } from "tui"
import * as host from "./host.ts"
import type { Listed } from "./model.ts"
import { tones } from "./theme.ts"

interface Reviews {
  rows: Listed[]
  at: number
  first: number
  note: string
  busy: string
  hits: { rect: Rect; act: () => void }[]
}

interface ListHooks {
  open: (dir: string) => void
  quit: () => void
  redraw: () => void
}

function openList(): Reviews {
  return { rows: host.list(), at: 0, first: 0, note: "", busy: "", hits: [] }
}

function refreshList(reviews: Reviews) {
  const dir = reviews.rows[reviews.at]?.dir
  reviews.rows = host.list()
  const found = reviews.rows.findIndex((row) => row.dir === dir)
  reviews.at = found >= 0 ? found : Math.min(reviews.at, Math.max(0, reviews.rows.length - 1))
}

/** A pasted link starts, or picks up, the review of that merge request. */
function fetch(reviews: Reviews, link: string, hooks: ListHooks) {
  reviews.busy = "Fetching the merge request"
  host.runLater(["fetch", link.trim()], null, (ran) => {
    reviews.busy = ""
    const dir = ran.out.trim().split("\n").pop() ?? ""
    if (ran.ok && dir) {
      hooks.open(dir)
    } else {
      reviews.note = ran.problem || "That is not a link revui can fetch."
    }
    hooks.redraw()
  })
}

function keysList(key: Key, reviews: Reviews, hooks: ListHooks): boolean {
  if (key.mouse) {
    if (key.mouse.action === "scroll-down" || key.mouse.action === "scroll-up") {
      reviews.at = Math.max(0, Math.min(reviews.rows.length - 1, reviews.at + (key.mouse.action === "scroll-down" ? 1 : -1)))
      return true
    }
    if (key.mouse.action !== "press" || key.mouse.button !== "left") {
      return false
    }
    const { x, y } = key.mouse
    const hit = reviews.hits.find(({ rect }) => x >= rect.x && x < rect.x + rect.columns && y >= rect.y && y < rect.y + rect.rows)
    hit?.act()
    return Boolean(hit)
  }
  reviews.note = ""
  if (key.name === "paste") {
    if (/^https?:\/\/\S+$/.test(key.text.trim())) {
      fetch(reviews, key.text, hooks)
    } else {
      reviews.note = "Paste the link of a merge request or a pull request."
    }
    return true
  }
  const move = (by: number) => {
    reviews.at = Math.max(0, Math.min(reviews.rows.length - 1, reviews.at + by))
    return true
  }
  if (key.name === "down" || (key.name === "char" && key.text === "j")) {
    return move(1)
  }
  if (key.name === "up" || (key.name === "char" && key.text === "k")) {
    return move(-1)
  }
  if (key.name === "home") {
    return move(-reviews.rows.length)
  }
  if (key.name === "end") {
    return move(reviews.rows.length)
  }
  if (key.name === "enter" || key.name === "right" || (key.name === "char" && key.text === "l")) {
    const row = reviews.rows[reviews.at]
    if (row) {
      hooks.open(row.dir)
    }
    return true
  }
  if (key.name === "escape" || (key.name === "char" && key.text === "q") || (key.ctrl && key.base === "c")) {
    hooks.quit()
    return true
  }
  return false
}

const ROW = 3

function viewList(frame: Frame, reviews: Reviews) {
  const t = tones(frame.styles)
  const screen = frame.rect
  reviews.hits.length = 0
  const wide = Math.min(screen.columns - 2, 110)
  const left = Math.max(1, Math.floor((screen.columns - wide) / 2))
  const pane = { x: left, y: 0, columns: wide, rows: screen.rows }
  text(frame, pane.x + 1, 0, "Your reviews", t.bold, pane)
  const footer = screen.rows - 1
  if (reviews.busy) {
    text(frame, pane.x + 1, footer, reviews.busy, t.muted, pane)
  } else if (reviews.note) {
    text(frame, pane.x + 1, footer, truncate(reviews.note, pane.columns - 2, "…"), t.red, pane)
  } else {
    text(frame, pane.x + 1, footer, "Paste a link to start a review", t.faint, pane)
  }
  if (reviews.rows.length === 0) {
    text(frame, pane.x + 1, 2, "No reviews yet.", t.muted, pane)
    return
  }
  const room = Math.max(1, Math.floor((screen.rows - 4) / ROW))
  reviews.first = scrollIntoView(reviews.first, reviews.at, room, reviews.rows.length)
  for (let index = 0; index < room; index++) {
    const at = reviews.first + index
    const row = reviews.rows[at]
    if (!row) {
      break
    }
    const y = 2 + index * ROW
    const selected = at === reviews.at
    const rect = { x: pane.x, y, columns: pane.columns, rows: 2 }
    if (selected) {
      paint(frame, rect, t.selected)
    }
    const bg = selected ? t.selectedBold : t.bold
    const dim = selected ? t.selectedMuted : t.muted
    const when = row.when
    const titleRoom = pane.columns - widthOf(when) - 5
    text(frame, pane.x + 1, y, truncate(row.title || row.url, titleRoom, "…"), bg, pane)
    text(frame, pane.x + pane.columns - 1 - widthOf(when), y, when, dim, pane)
    const facts = [`${row.repo} ${row.reference}`.trim(), row.author]
    if (row.working.trim()) {
      facts.push(row.working.trim())
    } else if (row.done) {
      facts.push(row.done)
    } else if (row.items > 0) {
      facts.push(`${row.marked} of ${row.items} decided`)
    } else {
      facts.push("no guide yet")
    }
    if (row.drafts > 0) {
      facts.push(`${row.drafts} comment${row.drafts === 1 ? "" : "s"} to publish`)
    }
    text(frame, pane.x + 1, y + 1, truncate(facts.filter((fact) => fact !== "").join(" · "), pane.columns - 2, "…"), dim, pane)
    reviews.hits.push({
      rect,
      act: () => {
        reviews.at = at
      },
    })
  }
}

export { keysList, type ListHooks, openList, refreshList, type Reviews, viewList }
