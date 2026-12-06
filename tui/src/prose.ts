// Text of the guide laid out to a width. The format is plain text with two exceptions: a `# ` line in
// a body is a sub-heading, and a fenced block keeps its indentation and is drawn as code.

import { clusterAt, clusterEnd, clusterWidth, type Line, type Span, type Styles, widthOf } from "tui"
import { palette } from "./theme.ts"

const KEYWORDS = new Set(
  (
    "as async await break case catch class const continue def default defer do else enum export extends false fn " +
    "finally for from func function if impl import in interface let match mod new nil None null of package pub " +
    "return self static struct super switch this throw trait true True False try type undefined use var void " +
    "where while with yield"
  ).split(" "),
)

const TOKEN = /(\/\/.*$|#(?![\w[!]).*$)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)|(\b\d[\w.]*\b)|([A-Za-z_$][\w$]*)/g

/** One line of code as spans: comments, strings, numbers and keywords tinted, the rest left alone. */
function highlight(styles: Styles, code: string, base: { bg?: `#${string}` } = {}): Span[] {
  const spans: Span[] = []
  const plain = styles.style(base)
  let last = 0
  TOKEN.lastIndex = 0
  for (let match = TOKEN.exec(code); match; match = TOKEN.exec(code)) {
    const [whole, comment, string, number, word] = match
    let style = plain
    if (comment !== undefined) {
      style = styles.style({ ...base, fg: palette.faint, italic: true })
    } else if (string !== undefined) {
      style = styles.style({ ...base, fg: palette.green })
    } else if (number !== undefined) {
      style = styles.style({ ...base, fg: palette.orange })
    } else if (word !== undefined && KEYWORDS.has(word)) {
      style = styles.style({ ...base, fg: palette.magenta })
    } else {
      continue
    }
    if (match.index > last) {
      spans.push({ text: code.slice(last, match.index), style: plain })
    }
    spans.push({ text: whole, style })
    last = match.index + whole.length
  }
  if (last < code.length) {
    spans.push({ text: code.slice(last), style: plain })
  }
  return spans
}

/** Cuts text into pieces of at most `width` columns, never inside a character. */
function chunks(text: string, width: number): string[] {
  const out: string[] = []
  let start = 0
  let used = 0
  let index = 0
  while (index < text.length) {
    const cluster = clusterAt(text, index)
    const wide = clusterWidth(cluster)
    if (used + wide > width && used > 0) {
      out.push(text.slice(start, index))
      start = index
      used = 0
    }
    used += wide
    index = clusterEnd(cluster)
  }
  out.push(text.slice(start))
  return out
}

/** Code in rows of at most `width`: cut at a space when one is near the edge, inside a word when not. */
function codeRows(text: string, width: number): string[] {
  const out: string[] = []
  let rest = text
  while (widthOf(rest) > width) {
    const [head = ""] = chunks(rest, width)
    const space = head.lastIndexOf(" ")
    const cut = space > head.length * 0.6 ? space + 1 : head.length
    if (cut === 0) {
      break
    }
    out.push(rest.slice(0, cut))
    rest = rest.slice(cut)
  }
  out.push(rest)
  return out
}

/**
 * Spans in rows of at most `width`, broken at spaces. The leading spaces of the text are kept and the
 * rows after the first start under its first word, so a numbered line stays a block.
 */
function wrapSpans(spans: readonly Span[], width: number): Line[] {
  const room = Math.max(8, width)
  const whole = spans.map((span) => span.text).join("")
  const lead = Math.min(whole.length - whole.trimStart().length, Math.floor(room / 2))
  const hang = lead + (/^\s*(\d+\.|[-*•])\s/.exec(whole)?.[0].trimStart().length ?? 0)
  const indent = hang < room / 2 ? hang : lead
  const rows: Line[] = [[]]
  let used = 0
  const push = (text: string, style: number) => {
    const row = rows[rows.length - 1]
    const before = row?.[row.length - 1]
    if (before && before.style === style) {
      before.text += text
    } else {
      row?.push({ text, style })
    }
    used += widthOf(text)
  }
  const breakRow = () => {
    rows.push(indent > 0 ? [{ text: " ".repeat(indent), style: 0 }] : [])
    used = indent
  }
  for (const span of spans) {
    for (const piece of span.text.split(/(\s+)/)) {
      if (piece === "") {
        continue
      }
      const wide = widthOf(piece)
      if (/^\s+$/.test(piece)) {
        const leading = rows.length === 1 && used === 0
        if (leading) {
          push(" ".repeat(lead), span.style)
        } else if ((rows.length === 1 || used > indent) && used + wide <= room) {
          push(piece.replace(/\t/g, " "), span.style)
        }
        continue
      }
      if (used + wide <= room) {
        push(piece, span.style)
        continue
      }
      if (wide <= room - indent) {
        // Drop the space the row would end on.
        const row = rows[rows.length - 1]
        const tail = row?.[row.length - 1]
        if (tail && /^\s+$/.test(tail.text) && row && row.length > 1) {
          row.pop()
        } else if (tail) {
          tail.text = tail.text.trimEnd()
        }
        breakRow()
        push(piece, span.style)
        continue
      }
      // A word longer than a row goes on as far as it fits, then carries over.
      let rest = piece
      while (rest !== "") {
        if (room - used < 2) {
          breakRow()
        }
        const [head = ""] = chunks(rest, room - used)
        push(head, span.style)
        rest = rest.slice(head.length)
      }
    }
  }
  return rows
}

const INLINE = /`([^`\n]+)`|((?:[\w@.-]+\/)+[\w@.-]+\.\w+(?::\d+(?:-\d+)?)?|\b[\w-]+\.(?:ts|tsx|js|jsx|rs|py|go|rb|swift|kt|java|c|h|cpp|css|html|json|toml|yml|yaml|md|sql|sh)(?::\d+(?:-\d+)?)?\b)|(https?:\/\/[^\s)>\]]+)/g

/** A line of prose as spans: code in backticks, file names and links are set apart. */
function inline(styles: Styles, text: string, base: number): Span[] {
  const spans: Span[] = []
  let last = 0
  INLINE.lastIndex = 0
  for (let match = INLINE.exec(text); match; match = INLINE.exec(text)) {
    const [whole, code, file, link] = match
    if (match.index > last) {
      spans.push({ text: text.slice(last, match.index), style: base })
    }
    if (code !== undefined) {
      spans.push({ text: code, style: styles.style({ fg: palette.accent }) })
    } else if (file !== undefined) {
      spans.push({ text: file, style: styles.style({ fg: palette.accent }) })
    } else if (link !== undefined) {
      spans.push({ text: link, style: styles.style({ fg: palette.accent, underline: true, link }) })
    }
    last = match.index + whole.length
  }
  if (last < text.length) {
    spans.push({ text: text.slice(last), style: base })
  }
  return spans
}

interface ProseOptions {
  /** The style of ordinary text. */
  base?: number
  /** Cells every row starts after. */
  indent?: number
  /** Whether a `# ` line is a sub-heading: an item's body. */
  headings?: boolean
}

/** Lays out a text field of the guide: paragraphs wrapped, sub-headings and fenced blocks drawn as such. */
function prose(styles: Styles, text: string, width: number, options: ProseOptions = {}): Line[] {
  const base = options.base ?? 0
  const pad = " ".repeat(options.indent ?? 0)
  const room = Math.max(12, width - pad.length)
  const out: Line[] = []
  const add = (line: Line) => out.push(pad ? [{ text: pad, style: 0 }, ...line] : line)
  const source = text.replace(/\r/g, "").replace(/\s+$/, "").split("\n")
  let fence: string | null = null
  for (const raw of source) {
    const trimmed = raw.trim()
    if (fence !== null) {
      if (trimmed === "```") {
        fence = null
        continue
      }
      const code = raw.replace(/\t/g, "  ")
      const bg = palette.code
      const tint =
        fence === "diff" && code.startsWith("+")
          ? { fg: palette.green, bg }
          : fence === "diff" && code.startsWith("-")
            ? { fg: palette.red, bg }
            : null
      for (const piece of chunks(` ${code}`, room - 1)) {
        const spans = tint ? [{ text: piece, style: styles.style(tint) }] : fence === "" ? [{ text: piece, style: styles.style({ bg }) }] : highlight(styles, piece, { bg })
        const used = widthOf(piece)
        add([...spans, { text: " ".repeat(Math.max(0, room - used)), style: styles.style({ bg }) }])
      }
      continue
    }
    const opened = /^```([\w+-]*)$/.exec(trimmed)
    if (opened) {
      fence = opened[1] ?? ""
      continue
    }
    if (options.headings && raw.startsWith("# ")) {
      if (out.length > 0 && (out[out.length - 1]?.length ?? 0) > 0) {
        out.push([])
      }
      add([{ text: raw.slice(2), style: styles.style({ bold: true }) }])
      continue
    }
    if (trimmed === "") {
      out.push([])
      continue
    }
    for (const row of wrapSpans(inline(styles, raw.replace(/\t/g, "  "), base), room)) {
      add(row)
    }
  }
  return out
}

/** One row of text in one style. */
function line(text: string, style = 0): Line {
  return [{ text, style }]
}

function lineWidth(row: Line) {
  let wide = 0
  for (const span of row) {
    wide += widthOf(span.text)
  }
  return wide
}

export { chunks, codeRows, highlight, inline, line, lineWidth, prose, wrapSpans }
