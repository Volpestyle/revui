// The hunks a card cites, laid out to a width: a file's name, then its lines with their numbers.
// A line longer than the pane goes on over the next rows, under its code, so nothing runs off the side.

import { type Line, type Span, type Styles, widthOf } from "tui"
import type { Data } from "./model.ts"
import { codeRows, highlight } from "./prose.ts"
import { palette } from "./theme.ts"

interface DiffRow {
  spans: Line
  /** The file and the line of the new version this row shows, for a mark and for opening it. */
  file: string
  line: number
}

interface DiffLayout {
  rows: DiffRow[]
  /** The row of the line a finding points at, or -1. */
  target: number
}

const GUTTER = 6

/** Lays out hunks, given as [file, hunk], with the line a finding is about marked. */
function layoutDiff(styles: Styles, data: Data, hunks: readonly [number, number][], width: number, at: { file: string; line: number } | null): DiffLayout {
  const rows: DiffRow[] = []
  const room = Math.max(10, width - GUTTER - 2)
  const faint = styles.style({ fg: palette.faint })
  const muted = styles.style({ fg: palette.muted })
  let target = -1
  let shown = -1
  const pad = (spans: Span[], bg: `#${string}` | null) => {
    if (!bg) {
      return spans
    }
    let used = 0
    for (const span of spans) {
      used += widthOf(span.text)
    }
    return [...spans, { text: " ".repeat(Math.max(0, width - used)), style: styles.style({ bg }) }]
  }
  for (const [fileIndex, hunkIndex] of hunks) {
    const file = data.files[fileIndex]
    const hunk = file?.hunks[hunkIndex]
    if (!file || !hunk) {
      continue
    }
    if (fileIndex !== shown) {
      if (rows.length > 0) {
        rows.push({ spans: [], file: file.path, line: 0 })
      }
      const slash = file.path.lastIndexOf("/") + 1
      rows.push({
        spans: [
          { text: file.path.slice(0, slash), style: muted },
          { text: file.path.slice(slash), style: styles.style({ bold: true }) },
        ],
        file: file.path,
        line: hunk.new_start,
      })
      shown = fileIndex
    } else {
      rows.push({ spans: [{ text: `${" ".repeat(GUTTER - 2)}⋯`, style: faint }], file: file.path, line: hunk.new_start })
    }
    // What the hunk sits in: the function or block git names after the second @@.
    const context = /^@@[^@]*@@\s*(.+)$/.exec(hunk.header)?.[1]
    if (hunk.lines.length === 0) {
      rows.push({ spans: [{ text: hunk.header, style: muted }], file: file.path, line: 0 })
    } else if (context) {
      rows.push({ spans: [{ text: `${" ".repeat(GUTTER)}${context}`, style: faint }], file: file.path, line: hunk.new_start })
    }
    let oldLine = hunk.old_start
    let newLine = hunk.new_start
    for (const raw of hunk.lines) {
      const sign = raw.charAt(0)
      if (sign === "\\") {
        continue
      }
      const added = sign === "+"
      const removed = sign === "-"
      const number = removed ? oldLine : newLine
      const here = !removed && at !== null && at.file === file.path && at.line === newLine
      const bg = here ? palette.target : added ? palette.added : removed ? palette.removed : null
      const tint = bg ? { bg } : {}
      const code = raw.slice(1).replace(/\t/g, "  ")
      const pieces = codeRows(code, room)
      pieces.forEach((piece, index) => {
        const gutter =
          index === 0
            ? `${String(number).padStart(GUTTER - 2)} ${here ? "●" : added ? "+" : removed ? "−" : " "} `
            : " ".repeat(GUTTER + 1)
        const gutterStyle = styles.style({ ...tint, fg: here ? palette.yellow : added ? palette.green : removed ? palette.red : palette.faint })
        const body = removed ? [{ text: piece, style: styles.style({ ...tint, fg: palette.muted }) }] : highlight(styles, piece, tint)
        rows.push({ spans: pad([{ text: gutter, style: gutterStyle }, ...body], bg), file: file.path, line: removed ? 0 : newLine })
      })
      if (here && target < 0) {
        target = rows.length - pieces.length
      }
      if (!added) {
        oldLine++
      }
      if (!removed) {
        newLine++
      }
    }
  }
  return { rows, target }
}

/** Every file of the change with what it adds and removes: what the summary shows where a diff would be. */
function layoutFiles(styles: Styles, data: Data, width: number): Line[] {
  const muted = styles.style({ fg: palette.muted })
  const rows: Line[] = []
  for (const file of data.files) {
    let added = 0
    let removed = 0
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        added += line.startsWith("+") ? 1 : 0
        removed += line.startsWith("-") ? 1 : 0
      }
    }
    const counts = `${added ? `+${added}` : ""}${added && removed ? " " : ""}${removed ? `−${removed}` : ""}`
    const slash = file.path.lastIndexOf("/") + 1
    const room = Math.max(8, width - widthOf(counts) - 2)
    const path = widthOf(file.path) > room ? `…${file.path.slice(file.path.length - room + 1)}` : file.path
    const cut = Math.max(0, slash - (file.path.length - path.length))
    const row: Line = [
      { text: path.slice(0, cut), style: muted },
      { text: path.slice(cut), style: 0 },
      { text: " ".repeat(Math.max(2, width - widthOf(path) - widthOf(counts))), style: 0 },
    ]
    if (added) {
      row.push({ text: `+${added}`, style: styles.style({ fg: palette.green }) })
    }
    if (added && removed) {
      row.push({ text: " ", style: 0 })
    }
    if (removed) {
      row.push({ text: `−${removed}`, style: styles.style({ fg: palette.red }) })
    }
    rows.push(row)
  }
  return rows
}

export { type DiffLayout, type DiffRow, layoutDiff, layoutFiles }
