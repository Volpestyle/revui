// One review on screen: its contents, the card being read, and the code or the picture beside it.

import {
  center,
  createImage,
  Dialog,
  drawImage,
  drawLines,
  type Frame,
  type Image,
  inset,
  type Key,
  type Line,
  Listbox,
  paint,
  type Rect,
  ScrollArea,
  scrollIntoView,
  text,
  Textarea,
  truncate,
  widthOf,
  wrap,
} from "tui"
import { type CardLayout, itemMark, layoutCard, type Visual } from "./cards.ts"
import { type DiffLayout, layoutDiff, layoutFiles } from "./diff.ts"
import * as host from "./host.ts"
import { folderBlocks, type MapNode, parseMap, placeBlocks, type Scene } from "./map.ts"
import { createMapState, drawMap, HOME, isHome, type MapState } from "./mapview.ts"
import { type Card, cardKey, cardsOf, countsOf, type Data, hunksOf, type Item, progress } from "./model.ts"
import { decodePng } from "./png.ts"
import { prose } from "./prose.ts"
import { palette, type Tones, tones } from "./theme.ts"

interface Hit {
  rect: Rect
  act: () => void
}

interface Prompt {
  kind: "prompt"
  /** What the text is for: a comment kept with the review, or a question for its agent. */
  purpose: "comment" | "ask"
  title: string
  item: string | null
  /** The note being edited, or -1 for a new one. */
  edit: number
  text: string
}

type Sheet = Prompt | { kind: "help" } | { kind: "publish" }

interface Open {
  dir: string
  data: Data
  cards: Card[]
  at: number
  cardOffset: number
  rightOffset: number
  /** The diff has yet to be scrolled to the line this card is about. */
  anchor: boolean
  /** Whether the contents show; null follows the terminal's width. */
  side: boolean | null
  beside: boolean
  /** What is beside the card: 0 for the code, n for its nth map or picture, -1 for whichever suits the card. */
  showing: number
  note: string
  noteTone: "muted" | "red" | "green"
  busy: string
  sheet: Sheet | null
  resetArmed: boolean
  stamp: string
  /** Where things were drawn last, for the keys and the mouse. */
  drawn: { cardRows: number; cardTotal: number; rightRows: number; rightTotal: number; side: boolean; views: number; inRight: boolean; map: boolean; picture: string | null }
  map: MapState
  /** The repo's folders and how many files each holds, asked for once; null when there is no checkout to count in. */
  tree: { folders: Record<string, number> | null; problem: string } | undefined
  hits: Hit[]
  cache: Map<string, unknown>
  images: Map<string, Image | null>
}

interface Hooks {
  /** Leaves the review: back to the list, or out. */
  back: () => void
  redraw: () => void
}

const SPINNER = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"

function spinner() {
  return SPINNER.charAt(Math.floor(Date.now() / 90) % SPINNER.length)
}

function openReview(dir: string): { open: Open | null; problem: string } {
  const { data, problem } = host.load(dir)
  if (!data) {
    return { open: null, problem }
  }
  const open: Open = {
    dir,
    data,
    cards: cardsOf(data),
    at: 0,
    cardOffset: 0,
    rightOffset: 0,
    anchor: true,
    side: null,
    beside: !data.product,
    showing: -1,
    note: "",
    noteTone: "muted",
    busy: "",
    sheet: null,
    resetArmed: false,
    stamp: host.stamp(dir),
    drawn: { cardRows: 0, cardTotal: 0, rightRows: 0, rightTotal: 0, side: false, views: 0, inRight: false, map: false, picture: null },
    map: createMapState(),
    tree: undefined,
    hits: [],
    cache: new Map(),
    images: new Map(),
  }
  return { open, problem: "" }
}

/** Reads the bundle again and stays on the card the reader was on. */
function reload(open: Open) {
  const { data, problem } = host.load(open.dir)
  open.stamp = host.stamp(open.dir)
  if (!data) {
    say(open, problem, "red")
    return
  }
  const current = open.cards[open.at]
  const key = current ? cardKey(open.data, current) : ""
  open.data = data
  open.cards = cardsOf(data)
  const found = open.cards.findIndex((card) => cardKey(data, card) === key)
  open.at = found >= 0 ? found : Math.min(open.at, open.cards.length - 1)
  open.cache.clear()
}

/** True when the bundle changed on disk and was read again. */
function refresh(open: Open) {
  if (host.stamp(open.dir) === open.stamp) {
    return false
  }
  reload(open)
  return true
}

function say(open: Open, note: string, tone: Open["noteTone"] = "muted") {
  open.note = note
  open.noteTone = tone
}

function cached<T>(open: Open, key: string, make: () => T): T {
  if (!open.cache.has(key)) {
    open.cache.set(key, make())
  }
  return open.cache.get(key) as T
}

function currentItem(open: Open): Item | null {
  const card = open.cards[open.at]
  return card?.kind === "item" ? (open.data.review.items[card.item] ?? null) : null
}

function go(open: Open, at: number) {
  const next = Math.max(0, Math.min(open.cards.length - 1, at))
  if (next === open.at) {
    return false
  }
  open.at = next
  open.cardOffset = 0
  open.rightOffset = 0
  open.anchor = true
  open.showing = -1
  return true
}

function save(open: Open, note: string, tone: Open["noteTone"] = "muted") {
  open.data.state.finished = null
  const ran = host.saveState(open.dir, open.data.state)
  reload(open)
  if (ran.ok) {
    say(open, note, tone)
  } else {
    say(open, ran.problem, "red")
  }
}

function mark(open: Open, verdict: "agree" | "dismiss") {
  const item = currentItem(open)
  if (!item) {
    say(open, "a and x say what you make of a finding. Go to one first.")
    return
  }
  if (item.kind === "good") {
    say(open, "Nothing to decide here: this one is a call the change got right.")
    return
  }
  const { state } = open.data
  const cleared = state.verdicts[item.id] === verdict
  if (cleared) {
    delete state.verdicts[item.id]
  } else {
    state.verdicts[item.id] = verdict
  }
  delete state.quotes[item.id]
  const decision = item.kind === "decision"
  const raised = verdict === (decision ? "dismiss" : "agree")
  save(open, cleared ? `${item.id}: your mark is cleared.` : raised ? `${item.id} goes out when you publish. c adds a comment to it.` : `${item.id} will not be raised.`)
}

function comment(open: Open, general: boolean) {
  const item = general ? null : currentItem(open)
  const own = open.data.state.notes.findIndex((note) => !note.posted && (note.item ?? null) === (item?.id ?? null) && !note.file && !note.reply_to)
  open.sheet = {
    kind: "prompt",
    purpose: "comment",
    title: item ? `Comment on ${item.id}` : "Comment on the merge request",
    item: item?.id ?? null,
    edit: own,
    text: own >= 0 ? (open.data.state.notes[own]?.text ?? "") : "",
  }
}

function submit(open: Open, prompt: Prompt, value: string, hooks: Hooks) {
  open.sheet = null
  const typed = value.trim()
  if (prompt.purpose === "ask") {
    if (typed) {
      agent(open, "ask", prompt.item, typed, hooks)
    }
    return
  }
  const { notes } = open.data.state
  if (prompt.edit >= 0) {
    const note = notes[prompt.edit]
    if (!typed) {
      notes.splice(prompt.edit, 1)
    } else if (note) {
      note.text = typed
    }
  } else if (typed) {
    notes.push({ text: typed, file: null, line: null, item: prompt.item, reply_to: null, posted: false })
  } else {
    return
  }
  save(open, typed ? "Comment kept. It goes out when you publish." : "Comment removed.")
}

/** Tells the review's agent something, in whichever pane the config gives it. */
function agent(open: Open, mode: "ask" | "verify" | "artifact" | "guide", item: string | null, typed: string, hooks: Hooks) {
  const args = ["agent", open.dir, mode]
  if (item) {
    args.push(item)
  } else {
    const card = open.cards[open.at]
    if (card?.kind === "part") {
      args.push(String(card.part + 1))
    }
  }
  open.busy = mode === "guide" ? "Asking for a guide" : "Telling the agent"
  host.runLater(args, typed, (ran) => {
    open.busy = ""
    say(open, ran.ok ? ran.out.trim() || "Sent to the agent." : ran.problem, ran.ok ? "muted" : "red")
    hooks.redraw()
  })
}

function publish(open: Open, choice: number, frame: Frame, hooks: Hooks) {
  open.sheet = null
  const body = open.data.preview
  if (choice >= 3) {
    frame.copy(body)
    say(open, "Copied. Nothing was posted.")
    return
  }
  open.busy = "Publishing"
  host.runLater(["publish", open.dir, String(choice + 1)], body, (ran) => {
    open.busy = ""
    reload(open)
    say(open, ran.ok ? "Published." : ran.problem, ran.ok ? "green" : "red")
    hooks.redraw()
  })
}

function scroll(open: Open, by: number) {
  const { drawn } = open
  if (drawn.inRight) {
    open.rightOffset = Math.max(0, Math.min(Math.max(0, drawn.rightTotal - drawn.rightRows), open.rightOffset + by))
  } else {
    open.cardOffset = Math.max(0, Math.min(Math.max(0, drawn.cardTotal - drawn.cardRows), open.cardOffset + by))
  }
}

function openFile(open: Open, everything: boolean, hooks: Hooks) {
  const item = currentItem(open)
  const card = open.cards[open.at]
  const picture = open.drawn.picture
  if (everything) {
    const paths = [open.data.review.map?.path, ...(item?.evidence.map((evidence) => evidence.path) ?? [])].filter((path): path is string => Boolean(path))
    const wanted = card?.kind === "summary" ? paths.slice(0, 1) : paths.slice(open.data.review.map?.path ? 1 : 0)
    const opened = wanted.filter((path) => host.openOutside(open.dir, path)).length
    say(open, opened ? `Opened ${opened} file${opened === 1 ? "" : "s"}.` : "This card has no files to open.")
    return
  }
  if (picture) {
    say(open, host.openOutside(open.dir, picture) ? `Opened ${picture}.` : `Could not open ${picture}.`)
    return
  }
  const at = item?.at
  if (!at) {
    say(open, "Nothing here names a line to open. O opens this card's files.")
    return
  }
  open.busy = `Opening ${at.file}`
  host.runLater(["open", open.dir, at.file, String(at.line)], null, (ran) => {
    open.busy = ""
    say(open, ran.ok ? `Opened ${at.file}:${at.line}.` : ran.problem, ran.ok ? "muted" : "red")
    hooks.redraw()
  })
}

/** The part of the guide a block's file is in, if any. */
function partOf(open: Open, node: MapNode | undefined) {
  const file = open.data.files.findIndex((one) => one.path === node?.opens)
  return file < 0 ? -1 : open.cards.findIndex((card) => card.kind === "part" && hunksOf(open.data, card).some(([index]) => index === file))
}

function overNode(open: Open): MapNode | undefined {
  const scenes = open.cache.get("scenes") as Scene[] | undefined
  return scenes?.flatMap((scene) => scene.nodes).find((node) => node.id === open.map.over)
}

/** The mouse: a click on anything that says what it does, and the map turned, moved and brought closer. */
function mouseReview(key: Key, open: Open): boolean {
  const mouse = key.mouse
  if (!mouse) {
    return false
  }
  const { map } = open
  const { x, y, action } = mouse
  const rect = map.rect
  const inside = rect !== null && x >= rect.x && x < rect.x + rect.columns && y >= rect.y && y < rect.y + rect.rows
  if (action === "drag" && map.press) {
    const dx = x - map.press.x
    const dy = y - map.press.y
    if (dx !== 0 || dy !== 0) {
      map.press.moved = true
      if (map.press.pan) {
        map.camera.x += dx
        map.camera.y += dy
      } else {
        map.camera.turn -= dx * 0.05
        map.camera.tilt = Math.max(0.2, Math.min(1.35, map.camera.tilt + dy * 0.07))
      }
      map.press.x = x
      map.press.y = y
    }
    return true
  }
  if (action === "release") {
    const press = map.press
    map.press = null
    if (press && !press.moved && map.over !== null) {
      const part = partOf(open, overNode(open))
      if (part >= 0) {
        go(open, part)
      }
    }
    return press !== null
  }
  if (action === "press") {
    const hit = mouse.button === "left" ? open.hits.find((one) => x >= one.rect.x && x < one.rect.x + one.rect.columns && y >= one.rect.y && y < one.rect.y + one.rect.rows) : undefined
    if (hit) {
      hit.act()
      return true
    }
    if (inside) {
      map.press = { x, y, moved: false, pan: mouse.button !== "left" || key.alt }
      return true
    }
    return false
  }
  if ((action === "scroll-up" || action === "scroll-down") && inside && rect) {
    // Closer to what is under the pointer, which stays under it.
    const closer = Math.max(0.4, Math.min(4, map.camera.zoom * (action === "scroll-up" ? 1.12 : 1 / 1.12)))
    const share = 1 - closer / map.camera.zoom
    map.camera.x += (x + 0.5 - rect.x - rect.columns / 2 - map.camera.x) * share
    map.camera.y += (y + 0.5 - rect.y - rect.rows / 2 - map.camera.y) * share
    map.camera.zoom = closer
    return true
  }
  if (action === "move") {
    const was = map.inside
    map.inside = inside
    return inside || was
  }
  return false
}

function keysReview(key: Key, frame: Frame, open: Open, hooks: Hooks): boolean {
  if (key.mouse) {
    return mouseReview(key, open)
  }
  if (key.name === "paste" || key.name === "reply") {
    return false
  }
  const armed = open.resetArmed
  open.resetArmed = false
  open.note = ""
  if (key.ctrl) {
    if (key.base === "c") {
      hooks.back()
      return true
    }
    if (key.base === "d" || key.base === "u") {
      const rows = open.drawn.inRight ? open.drawn.rightRows : open.drawn.cardRows
      scroll(open, (key.base === "d" ? 1 : -1) * Math.max(1, Math.floor(rows / 2)))
      return true
    }
    return false
  }
  if (key.name === "right" || key.name === "left") {
    go(open, open.at + (key.name === "right" ? 1 : -1))
    return true
  }
  if (key.name === "escape") {
    hooks.back()
    return true
  }
  if (key.name !== "char") {
    return false
  }
  const item = currentItem(open)
  switch (key.text) {
    case "l":
    case "n":
      if (!go(open, open.at + 1)) {
        say(open, "That was the last card. p publishes your review.")
      }
      return true
    case "h":
      go(open, open.at - 1)
      return true
    case "j":
      scroll(open, 1)
      return true
    case "k":
      scroll(open, -1)
      return true
    case "u":
      scroll(open, Math.max(1, (open.drawn.inRight ? open.drawn.rightRows : open.drawn.cardRows) - 2))
      return true
    case "U":
      scroll(open, -Math.max(1, (open.drawn.inRight ? open.drawn.rightRows : open.drawn.cardRows) - 2))
      return true
    case "b":
      open.side = !open.drawn.side
      return true
    case "d":
      open.beside = !open.beside
      return true
    case "e":
      if (open.drawn.views === 0) {
        say(open, "This card has no pictures.")
        return true
      }
      open.beside = true
      open.showing = (Math.max(0, open.showing) + 1) % (open.drawn.views + 1)
      open.rightOffset = 0
      open.anchor = open.showing === 0
      return true
    case "a":
      mark(open, "agree")
      return true
    case "x":
      mark(open, "dismiss")
      return true
    case "c":
      comment(open, false)
      return true
    case "C":
      comment(open, true)
      return true
    case "t":
      open.sheet = { kind: "prompt", purpose: "ask", title: item ? `Ask the agent about ${item.id}` : "Ask the review's agent", item: item?.id ?? null, edit: -1, text: "" }
      return true
    case "v":
      agent(open, "verify", item?.id ?? null, "", hooks)
      return true
    case "i":
      agent(open, "artifact", item?.id ?? null, "", hooks)
      return true
    case "g":
      agent(open, "guide", null, "", hooks)
      return true
    case "o":
      openFile(open, false, hooks)
      return true
    case "O":
      openFile(open, true, hooks)
      return true
    case "p":
      open.sheet = { kind: "publish" }
      return true
    case "R": {
      const { state } = open.data
      const drafts = state.notes.filter((note) => !note.posted).length
      const marks = Object.keys(state.verdicts).length
      if (marks + drafts === 0) {
        say(open, "Nothing to reset: no marks and no unpublished comments.")
      } else if (!armed) {
        open.resetArmed = true
        say(open, `R again discards ${marks} mark${marks === 1 ? "" : "s"} and ${drafts} unpublished comment${drafts === 1 ? "" : "s"}. What is published stays.`, "red")
      } else {
        state.verdicts = {}
        state.notes = state.notes.filter((note) => note.posted)
        save(open, "Review reset.")
      }
      return true
    }
    case "?":
      open.sheet = { kind: "help" }
      return true
    case "[":
    case "]":
    case "{":
    case "}":
    case "-":
    case "=":
    case "+":
    case "0":
    case "N":
    case "K": {
      if (!open.drawn.map) {
        return false
      }
      const { map } = open
      const { camera } = map
      if (key.text === "[" || key.text === "]") {
        camera.turn += key.text === "[" ? 0.2 : -0.2
      } else if (key.text === "{" || key.text === "}") {
        camera.tilt = Math.max(0.2, Math.min(1.35, camera.tilt + (key.text === "{" ? -0.12 : 0.12)))
      } else if (key.text === "0") {
        map.camera = { ...HOME }
      } else if (key.text === "N") {
        map.names = !(map.names ?? true)
      } else if (key.text === "K") {
        map.calls = !map.calls
      } else {
        camera.zoom = Math.max(0.4, Math.min(4, camera.zoom * (key.text === "-" ? 1 / 1.2 : 1.2)))
      }
      return true
    }
    case "q":
      hooks.back()
      return true
    default:
      return false
  }
}

const HELP: [string, string][] = [
  ["l  h", "Next card, previous card"],
  ["j  k", "Scroll the pane you are in"],
  ["u  U", "A page down, a page up"],
  ["tab", "Switch between the card and the code"],
  ["b", "Show or hide the contents"],
  ["d", "Show or hide the code"],
  ["e", "The next map or picture this card has, then the code again"],
  ["[ ]  - +", "Turn the map, bring it closer; { } tilt it, 0 puts it back"],
  ["N  K", "On the map: name every block, show who calls whom"],
  ["", ""],
  ["a  x", "Agree or dismiss a finding, accept or push back on a decision"],
  ["c  C", "Comment on this finding, or on the whole merge request"],
  ["p", "Publish your review, after reading what goes out"],
  ["R R", "Discard your marks and unpublished comments"],
  ["", ""],
  ["t", "Ask the review's agent about this"],
  ["v  i", "Have it verify this finding, or draw a diagram of it"],
  ["g", "Have it write the guide, when there is none"],
  ["o  O", "Open the line or the picture, or every file of this card"],
  ["", ""],
  ["q", "Back"],
]

function drawSheet(frame: Frame, open: Open, t: Tones, hooks: Hooks) {
  const { sheet } = open
  if (!sheet) {
    return
  }
  const screen = frame.rect
  const close = (shown: boolean) => {
    if (!shown) {
      open.sheet = null
    }
  }
  if (sheet.kind === "help") {
    const rect = center(screen, Math.min(82, screen.columns - 4), Math.min(HELP.length + 4, screen.rows - 2))
    Dialog.Root(frame, { id: "help", open: true, title: " Keys ", onOpenChange: close }, (root) =>
      Dialog.Content(root, rect, (content) => {
        const inside = inset(content.rect, [1, 2])
        HELP.forEach(([keys, what], index) => {
          if (index < inside.rows) {
            text(frame, inside.x, inside.y + index, keys, t.bold, inside)
            text(frame, inside.x + 11, inside.y + index, what, t.muted, inside)
          }
        })
      }),
    )
    return
  }
  if (sheet.kind === "prompt") {
    const rect = center(screen, Math.min(84, screen.columns - 4), Math.min(11, screen.rows - 2))
    Dialog.Root(frame, { id: "prompt", open: true, title: ` ${sheet.title} `, onOpenChange: close }, (root) =>
      Dialog.Content(root, rect, (content) => {
        const inside = inset(content.rect, [1, 2])
        const field = { ...inside, rows: Math.max(1, inside.rows - 2) }
        Textarea.Root(
          frame,
          {
            id: "prompt-text",
            label: sheet.title,
            defaultValue: sheet.text,
            placeholder: sheet.purpose === "ask" ? "What do you want to know?" : sheet.edit >= 0 ? "Empty removes the comment" : "What you want to say",
            onSubmit: (value) => submit(open, sheet, value, hooks),
          },
          (area) => Textarea.Field(area, field),
        )
        const hint = sheet.purpose === "ask" ? "enter sends it · esc cancels" : "enter keeps it · shift+enter starts a line · esc cancels"
        text(frame, inside.x, inside.y + inside.rows - 1, hint, t.faint, inside)
      }),
    )
    return
  }
  const rect = center(screen, Math.min(104, screen.columns - 4), Math.min(34, screen.rows - 2))
  const points = open.data.outgoing
  const title = points === 0 ? " Publish: no comments yet " : ` Publish: ${points} point${points === 1 ? "" : "s"} `
  Dialog.Root(frame, { id: "publish", open: true, title, onOpenChange: close }, (root) =>
    Dialog.Content(root, rect, (content) => {
      const inside = inset(content.rect, [1, 2])
      const choices = open.data.finish
      const list = { x: inside.x, y: inside.y + inside.rows - choices.length - 1, columns: inside.columns, rows: choices.length }
      const preview = { ...inside, rows: Math.max(1, list.y - inside.y - 1) }
      // The choices are drawn first so they have the keys: enter is what posts.
      Listbox.Root(
        frame,
        {
          id: "finish",
          label: "How to publish",
          items: choices.map((label, index) => ({ value: String(index), label })),
          defaultHighlighted: String(choices.length - 1),
          onValueChange: (value) => publish(open, Number(value), frame, hooks),
        },
        (box) => Listbox.Content(box, list),
      )
      // The text exactly as it is posted, only wrapped.
      const lines = cached(open, `preview:${preview.columns}`, () => open.data.preview.split("\n").flatMap((row) => (row === "" ? [""] : wrap(row, preview.columns - 2))))
      ScrollArea.Root(frame, { id: "preview", label: "What goes out", lines }, (area) => ScrollArea.Viewport(area, preview))
      text(frame, inside.x, inside.y + inside.rows - 1, "enter does it · tab reads the text above · esc cancels", t.faint, inside)
    }),
  )
}

function drawHeader(frame: Frame, open: Open, rect: Rect, t: Tones) {
  const { review, files } = open.data
  const source = review.sources[0]
  const { added, removed } = countsOf(open.data, open.data.groups.flat())
  const where = source ? (source.repo ? `${source.repo} ${source.reference}`.trim() : source.url.replace(/^https?:\/\//, "")) : ""
  const facts = [where, source?.head_sha.slice(0, 8) ?? "", `${files.length} file${files.length === 1 ? "" : "s"}`].filter((fact) => fact !== "")
  const counts = `${added ? ` +${added}` : ""}${removed ? ` −${removed}` : ""}`
  const right = facts.join(" · ")
  const room = rect.columns - 2
  const rightWidth = widthOf(right) + widthOf(counts)
  const showRight = rightWidth + 24 < room
  const title = truncate(review.title, Math.max(10, room - (showRight ? rightWidth + 3 : 0)), "…")
  text(frame, rect.x + 1, rect.y, title, t.bold, rect)
  if (showRight) {
    let x = rect.x + rect.columns - 1 - rightWidth
    x = text(frame, x, rect.y, right, t.muted, rect)
    if (added) {
      x = text(frame, x, rect.y, ` +${added}`, t.green, rect)
    }
    if (removed) {
      text(frame, x, rect.y, ` −${removed}`, t.red, rect)
    }
  }
}

function drawFooter(frame: Frame, open: Open, rect: Rect, t: Tones) {
  const { review, state, outgoing } = open.data
  const keys = "? keys"
  const room = { ...rect, x: rect.x + 1, columns: rect.columns - widthOf(keys) - 4 }
  text(frame, rect.x + rect.columns - 1 - widthOf(keys), rect.y, keys, t.faint, rect)
  if (open.busy) {
    const x = text(frame, room.x, rect.y, `${spinner()} `, t.accent, room)
    text(frame, x, rect.y, open.busy, t.muted, room)
    return
  }
  if (open.note) {
    text(frame, room.x, rect.y, truncate(open.note, room.columns, "…"), open.noteTone === "red" ? t.red : open.noteTone === "green" ? t.green : t.muted, room)
    return
  }
  if (review.working.trim()) {
    const x = text(frame, room.x, rect.y, `${spinner()} `, t.accent, room)
    text(frame, x, rect.y, truncate(`${review.working.trim()} · more may come`, room.columns - 2, "…"), t.muted, room)
    return
  }
  const { decided, total } = progress(open.data)
  const parts: string[] = []
  if (state.finished) {
    parts.push(state.finished.how.charAt(0).toUpperCase() + state.finished.how.slice(1))
  } else {
    if (total > 0) {
      parts.push(`${decided} of ${total} decided`)
    }
    if (outgoing > 0) {
      parts.push(`${outgoing} to publish`)
    }
  }
  text(frame, room.x, rect.y, parts.join(" · "), t.faint, room)
}

/** The contents: every card in reading order, with the one being read marked. */
function drawContents(frame: Frame, open: Open, rect: Rect, t: Tones) {
  const { data } = open
  interface Row {
    card: number
    draw: (y: number, selected: boolean) => void
  }
  const rows: (Row | null)[] = []
  const label = (x: number, y: number, value: string, style: number, selected: boolean) => {
    const room = rect.x + rect.columns - x - 1
    text(frame, x, y, truncate(value, Math.max(1, room), "…"), selected ? frame.styles.style({ bg: palette.selected, bold: true }) : style, rect)
  }
  open.cards.forEach((card, index) => {
    const plain = (value: string, style: number, before: boolean) => {
      if (before && rows.length > 0) {
        rows.push(null)
      }
      rows.push({ card: index, draw: (y, selected) => label(rect.x + 1, y, value, style, selected) })
    }
    if (card.kind === "summary") {
      plain("Summary", 0, false)
    } else if (card.kind === "verify") {
      plain("Sandbox run", 0, false)
    } else if (card.kind === "threads") {
      plain("Conversation", 0, true)
    } else if (card.kind === "loose") {
      plain("No section", t.yellow, true)
    } else if (card.kind === "part") {
      const section = data.review.sections[card.part]
      if (card.part === 0 || data.review.items.some((item) => item.section === card.part - 1)) {
        rows.push(null)
      }
      rows.push({
        card: index,
        draw: (y, selected) => {
          const bg = selected ? { bg: palette.selected } : {}
          const x = text(frame, rect.x + 1, y, `${card.part + 1} `.padStart(3), frame.styles.style({ ...bg, fg: palette.faint }), rect)
          label(x, y, section?.title ?? "", 0, selected)
        },
      })
    } else {
      const item = data.review.items[card.item]
      if (!item) {
        return
      }
      if (item.section === null && !rows.some((row) => row && open.cards[row.card]?.kind === "item" && data.review.items[(open.cards[row.card] as { item: number }).item]?.section === null)) {
        rows.push(null)
      }
      rows.push({
        card: index,
        draw: (y, selected) => {
          const bg = selected ? { bg: palette.selected } : {}
          const mark = itemMark(data, item)
          let x = text(frame, rect.x + 4, y, `${mark.glyph} `, frame.styles.style({ ...bg, fg: mark.color }), rect)
          x = text(frame, x, y, `${item.id} `, frame.styles.style({ ...bg, fg: palette.muted }), rect)
          label(x, y, item.title, data.state.verdicts[item.id] === "dismiss" || item.status === "resolved" ? t.muted : 0, selected)
        },
      })
    }
  })
  const current = rows.findIndex((row) => row?.card === open.at)
  const first = cached(open, "contents:first", () => ({ value: 0 }))
  first.value = scrollIntoView(first.value, Math.max(0, current), rect.rows, rows.length)
  for (let index = 0; index < rect.rows; index++) {
    const row = rows[first.value + index]
    if (!row) {
      continue
    }
    const y = rect.y + index
    const selected = row.card === open.at
    if (selected) {
      paint(frame, { x: rect.x, y, columns: rect.columns, rows: 1 }, t.selected)
    }
    row.draw(y, selected)
    const target = row.card
    open.hits.push({ rect: { x: rect.x, y, columns: rect.columns, rows: 1 }, act: () => go(open, target) })
  }
}

/** The ways of looking at where the change sits, for the summary: the guide's own map, the whole system, the folders. */
function scenesOf(open: Open): Scene[] {
  return cached(open, "scenes", () => {
    const { review, system, files } = open.data
    const changed = files.map((file) => file.path)
    const scenes: Scene[] = []
    // The system map says which folders each part owns: a block holds the changed files under its folders.
    const owns = (system?.text ?? "").split("\n").flatMap((line) => {
      const found = /^\s*%%\s*([^:]+):(.*)$/.exec(line)
      return found ? (found[2] ?? "").split(",").map((folder) => ({ id: (found[1] ?? "").trim(), folder: folder.trim() })).filter((one) => one.folder !== "") : []
    })
    const hold = (nodes: MapNode[]) => {
      for (const node of nodes) {
        node.opens = changed.find((path) => owns.some((one) => one.id === node.id && path.startsWith(one.folder))) ?? null
      }
    }
    const drawn = review.map?.path ? host.asset(open.dir, review.map.path.replace(/\.[^./]+$/, ".mmd")) : null
    if (review.map && drawn) {
      const read = parseMap(drawn.toString("utf8"))
      if (read.nodes.length > 0) {
        hold(read.nodes)
        scenes.push({ label: "This change", ...read, caption: review.map.caption, text: "", at: null })
      }
    }
    if (system) {
      const read = parseMap(system.text)
      for (const node of read.nodes) {
        node.state = system.touched[node.id] === undefined ? null : "changed"
      }
      hold(read.nodes)
      const hit = read.nodes.filter((node) => node.state !== null).map((node) => node.label)
      if (read.nodes.length > 0) {
        scenes.push({ label: "Whole system", ...read, caption: `Touches ${hit.length} of ${read.nodes.length} parts of the system: ${hit.join(", ")}`, text: "", at: null })
      }
    }
    if (open.tree === undefined) {
      const ran = host.run(["tree", open.dir])
      let folders: Record<string, number> | null = null
      try {
        folders = ran.ok ? (JSON.parse(ran.out) as Record<string, number>) : null
      } catch {
        folders = null
      }
      open.tree = { folders, problem: ran.problem }
    }
    if (open.tree.folders) {
      const { nodes, more } = folderBlocks(open.tree.folders, changed)
      const lit = nodes.filter((node) => node.state !== null).length
      scenes.push({ label: "Folders", nodes, edges: [], caption: `The repo's folders, each as tall as it is full. This change touches the ${lit} lit${more === 0 ? "" : ` (${more} smaller folders are left out)`}.`, text: "", at: null })
    } else if (files.length > 0) {
      const { nodes, shared } = placeBlocks(files)
      const rootless = open.tree.problem.includes("not known yet")
      scenes.push({
        label: "Folders",
        nodes,
        edges: [],
        caption: `Only where this change lands${shared === "" ? "" : ` in ${shared}`}, each as tall as its lines changed.`,
        text: rootless ? "To see the rest of the repo around it, tell revui where your code is kept: revui checkout <dir> <the folder your checkouts are under>." : `The rest of the repo is not shown: ${open.tree.problem}.`,
        at: null,
      })
    }
    return scenes
  })
}

function imageOf(open: Open, path: string): Image | null {
  if (!open.images.has(path)) {
    const file = host.asset(open.dir, path)
    const decoded = file ? decodePng(file) : null
    open.images.set(path, decoded ? createImage(decoded.pixels, decoded.width, decoded.height) : null)
  }
  return open.images.get(path) ?? null
}

function rule(frame: Frame, x: number, y: number, rows: number, t: Tones) {
  for (let row = 0; row < rows; row++) {
    text(frame, x, y + row, "│", t.faint)
  }
}

/** The card's text at a width, laid out once for each. */
function cardLayout(frame: Frame, open: Open, card: Card, width: number): CardLayout {
  const key = `card:${open.at}`
  const kept = open.cache.get(key) as { layout: CardLayout; width: number } | undefined
  if (kept && kept.width === width) {
    return kept.layout
  }
  const layout = layoutCard(frame.styles, open.data, card, width)
  open.cache.set(key, { layout, width })
  return layout
}

function viewReview(frame: Frame, open: Open, hooks: Hooks) {
  const t = tones(frame.styles)
  const screen = frame.rect
  open.hits.length = 0
  if (screen.columns < 30 || screen.rows < 8) {
    text(frame, 0, 0, "Too small to read a review in.", t.muted)
    return
  }
  open.at = Math.max(0, Math.min(open.cards.length - 1, open.at))
  const card = open.cards[open.at] ?? { kind: "summary" }
  const header = { x: 0, y: 0, columns: screen.columns, rows: 1 }
  const footer = { x: 0, y: screen.rows - 1, columns: screen.columns, rows: 1 }
  const body = { x: 0, y: 2, columns: screen.columns, rows: screen.rows - 4 }

  const side = open.side ?? screen.columns >= 130
  const sideWidth = side ? Math.max(24, Math.min(34, Math.floor(screen.columns * 0.2))) : 0
  let rest = { x: 1, y: body.y, columns: body.columns - 2, rows: body.rows }
  if (side) {
    rest = { ...rest, x: sideWidth + 3, columns: body.columns - sideWidth - 4 }
  }
  let cardPane = rest
  let rightPane: Rect | null = null
  if (open.beside) {
    if (rest.columns >= 96) {
      const cardWidth = Math.max(44, Math.min(72, Math.floor(rest.columns * 0.4)))
      cardPane = { ...rest, columns: cardWidth }
      rightPane = { ...rest, x: rest.x + cardWidth + 3, columns: rest.columns - cardWidth - 3 }
    } else if (rest.rows >= 14) {
      const cardRows = Math.floor((rest.rows - 1) / 2)
      cardPane = { ...rest, rows: cardRows }
      rightPane = { ...rest, y: rest.y + cardRows + 1, rows: rest.rows - cardRows - 1 }
    }
  } else {
    cardPane = { ...rest, columns: Math.min(rest.columns, 96) }
  }

  // The card: its name, then its text.
  const cardView = { x: cardPane.x, y: cardPane.y + 2, columns: cardPane.columns, rows: cardPane.rows - 2 }
  const cardWidth = cardView.columns - 2
  const layout = cardLayout(frame, open, card, cardWidth)
  // What can show beside the card besides its code: on the summary the maps of where the change sits, then pictures.
  const scenes = card.kind === "summary" ? scenesOf(open) : []
  const drawnMap = scenes.some((scene) => scene.label === "This change")
  const views: ({ label: string; scene: Scene; picture?: undefined } | { label: string; picture: Visual; scene?: undefined })[] = [
    ...scenes.map((scene) => ({ label: scene.label, scene })),
    ...layout.visuals.filter((picture) => !(drawnMap && picture.label === "Map")).map((picture) => ({ label: picture.label, picture })),
  ]
  if (open.showing < 0) {
    const item = currentItem(open)
    open.showing = views.length > 0 && (card.kind === "summary" || card.kind === "verify" || (item !== null && !item.at)) ? 1 : 0
  }
  open.showing = Math.min(open.showing, views.length)
  open.map.rect = null

  const inRight = rightPane !== null && frame.focused.startsWith("right")
  let headX = cardPane.x
  for (const span of layout.head) {
    headX = text(frame, headX, cardPane.y, span.text, span.style, cardPane)
  }
  const position = `${open.at + 1} of ${open.cards.length}`
  if (headX + widthOf(position) + 2 <= cardPane.x + cardPane.columns) {
    text(frame, cardPane.x + cardPane.columns - widthOf(position) - 1, cardPane.y, position, t.faint, cardPane)
  }
  ScrollArea.Root(
    frame,
    {
      id: "card",
      label: layout.name,
      total: layout.lines.length,
      offset: open.cardOffset,
      onOffsetChange: (offset) => {
        open.cardOffset = offset
      },
    },
    (area) =>
      ScrollArea.Viewport(area, cardView, (viewport) => {
        open.drawn.cardRows = viewport.rect.rows
        drawLines(frame, viewport.rect, layout.lines, viewport.api.offset())
      }),
  )
  open.drawn.cardTotal = layout.lines.length

  // Beside it: the code the card is about, or one of its pictures.
  open.drawn.rightTotal = 0
  if (rightPane) {
    const pane = rightPane
    const stacked = pane.y !== cardPane.y
    if (stacked) {
      text(frame, pane.x, pane.y - 1, "─".repeat(pane.columns), t.faint)
    } else {
      rule(frame, pane.x - 2, pane.y, pane.rows, t)
    }
    const hunks = hunksOf(open.data, card)
    const labels = [hunks.length > 0 ? "Code" : "Files", ...views.map((one) => one.label)]
    let x = pane.x
    labels.forEach((label, index) => {
      const selected = index === open.showing
      const from = x
      x = text(frame, x, pane.y, label, selected ? (inRight ? t.bold : frame.styles.style({ fg: palette.muted, bold: true })) : t.faint, pane)
      open.hits.push({
        rect: { x: from, y: pane.y, columns: x - from, rows: 1 },
        act: () => {
          open.showing = index
          open.rightOffset = 0
          open.anchor = index === 0
        },
      })
      x += 3
    })
    const view = { x: pane.x, y: pane.y + 2, columns: pane.columns, rows: pane.rows - 2 }
    const shown = open.showing > 0 ? views[open.showing - 1] : undefined
    const picture = shown?.picture
    open.drawn.picture = picture?.path ?? null
    if (shown?.scene) {
      const scene = shown.scene
      const { map } = open
      // Above the map, at the right: what of it is drawn.
      let end = pane.x + pane.columns
      const toggle = (label: string, on: boolean, act: () => void) => {
        end -= widthOf(label)
        if (end > x) {
          text(frame, end, pane.y, label, on ? t.muted : t.faint, pane)
          open.hits.push({ rect: { x: end, y: pane.y, columns: widthOf(label), rows: 1 }, act })
        }
        end -= 3
      }
      const all = map.names ?? scene.nodes.length <= 24
      toggle(all ? "Names on" : "Names off", all, () => {
        map.names = !all
      })
      if (scene.edges.length > 0) {
        toggle(map.calls ? "Calls on" : "Calls off", map.calls, () => {
          map.calls = !map.calls
        })
      }
      const under = [...prose(frame.styles, scene.caption, view.columns, { base: t.muted }), ...(scene.text ? prose(frame.styles, scene.text, view.columns, { base: t.faint }) : [])].slice(0, 6)
      const room = { ...view, rows: Math.max(4, view.rows - under.length - 2) }
      drawMap(frame, room, scene, map)
      // Under it: what the pointer is on, or how to move it while the pointer is there.
      const status = room.y + room.rows
      const over = scene.nodes.find((node) => node.id === map.over)
      if (over) {
        const goes = partOf(open, over) >= 0 ? " · click goes to its part" : ""
        text(frame, view.x, status, truncate(`${over.label}${over.note ? ` · ${over.note}` : ""}${goes}`, view.columns - 12, "…"), t.muted, view)
      } else if (map.inside) {
        text(frame, view.x, status, "drag turns it · scroll brings it closer", t.faint, view)
      }
      if (!isHome(map.camera)) {
        const reset = "Reset view"
        text(frame, view.x + view.columns - widthOf(reset), status, reset, t.faint, view)
        open.hits.push({
          rect: { x: view.x + view.columns - widthOf(reset), y: status, columns: widthOf(reset), rows: 1 },
          act: () => {
            map.camera = { ...HOME }
          },
        })
      }
      drawLines(frame, { ...view, y: status + 1, rows: under.length }, under)
    } else if (picture) {
      const image = imageOf(open, picture.path)
      const caption = prose(frame.styles, picture.caption, view.columns, { base: t.muted }).slice(0, 3)
      const room = { ...view, rows: Math.max(1, view.rows - caption.length - (caption.length ? 1 : 0)) }
      if (image) {
        // A cell is about twice as tall as it is wide: the rows the picture takes at this width.
        const scale = Math.min(room.columns / image.width, (room.rows * 2) / image.height)
        room.rows = Math.max(1, Math.min(room.rows, Math.ceil((image.height * scale) / 2)))
        drawImage(frame, room, image)
      } else {
        text(frame, view.x, view.y, "This file cannot be drawn here. o opens it.", t.muted, view)
      }
      drawLines(frame, { ...view, y: room.y + room.rows + 1, rows: caption.length }, caption)
    } else {
      const width = view.columns - 1
      const item = currentItem(open)
      const diff = cached(open, `diff:${open.at}:${width}`, (): DiffLayout & { lines: Line[] } => {
        if (hunks.length === 0) {
          return { rows: [], target: -1, lines: layoutFiles(frame.styles, open.data, Math.min(width, 80)) }
        }
        const made = layoutDiff(frame.styles, open.data, hunks, width, item?.at ?? null)
        return { ...made, lines: made.rows.map((row) => row.spans) }
      })
      if (open.anchor) {
        open.anchor = false
        open.rightOffset = diff.target < 0 ? 0 : Math.max(0, Math.min(Math.max(0, diff.lines.length - view.rows), diff.target - Math.floor(view.rows / 3)))
      }
      open.drawn.rightTotal = diff.lines.length
      ScrollArea.Root(
        frame,
        {
          id: "right",
          label: labels[0] ?? "Code",
          total: diff.lines.length,
          offset: open.rightOffset,
          onOffsetChange: (offset) => {
            open.rightOffset = offset
          },
        },
        (area) =>
          ScrollArea.Viewport(area, view, (viewport) => {
            open.drawn.rightRows = viewport.rect.rows
            drawLines(frame, viewport.rect, diff.lines, viewport.api.offset())
          }),
      )
    }
  }

  if (side) {
    drawContents(frame, open, { x: 0, y: body.y, columns: sideWidth + 1, rows: body.rows }, t)
    rule(frame, sideWidth + 1, body.y, body.rows, t)
  }
  drawHeader(frame, open, header, t)
  drawFooter(frame, open, footer, t)
  open.drawn.side = side
  open.drawn.views = views.length
  open.drawn.map = open.map.rect !== null
  open.drawn.inRight = inRight
  drawSheet(frame, open, t, hooks)
}

export { keysReview, type Open, openReview, refresh, viewReview }
