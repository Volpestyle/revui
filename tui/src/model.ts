// The review as `revui json` prints it, and the order its cards are read in.

interface Evidence {
  provenance: "observed" | "checked" | "inferred"
  caption: string
  path: string | null
  text: string | null
  repro: string | null
}

interface Item {
  id: string
  kind: "finding" | "decision" | "good"
  severity: string
  section: number | null
  title: string
  body: string
  plain: string
  at: { file: string; line: number } | null
  status: "confirmed" | "unreproduced" | "resolved" | null
  evidence: Evidence[]
}

interface Section {
  title: string
  tier: string
  why: string
}

interface Source {
  id: string
  head_sha: string
  url: string
  reference: string
  repo: string
  author: string
  branch: string
  target: string
}

interface Hunk {
  header: string
  old_start: number
  new_start: number
  lines: string[]
}

interface FileDiff {
  source: string
  path: string
  hunks: Hunk[]
}

interface Note {
  text: string
  file: string | null
  line: number | null
  start?: number | null
  old?: boolean
  item: string | null
  reply_to: string | null
  posted?: boolean
}

interface State {
  verdicts: Record<string, string>
  notes: Note[]
  finished: { how: string; posted: boolean } | null
  published: string[]
  quotes: Record<string, boolean>
  inherited?: boolean
}

interface Thread {
  id: string
  anchor: string
  file: string | null
  line: number | null
  resolved: boolean
  /** Who, when, what. */
  notes: [string, string, string][]
}

interface Verify {
  steps?: { step: string; ok?: boolean; seconds?: number }[]
  checks?: { name: string; status?: string; ok?: boolean; detail?: string }[]
  scope?: string
  untested?: string[]
  media?: { path: string; caption?: string }[]
}

interface Data {
  dir: string
  review: {
    title: string
    summary: string
    plain: string
    working: string
    map: Evidence | null
    sources: Source[]
    sections: Section[]
    items: Item[]
  }
  files: FileDiff[]
  /** Per section, the hunks it cites as [file, hunk]; after the sections, one group per file of hunks in none. */
  groups: [number, number][][]
  state: State
  quoted: Record<string, boolean>
  preview: string
  outgoing: number
  finish: string[]
  threads: Thread[]
  verify: Verify | null
  /** The repo's system map, a flowchart, and how many of this change's files land in each of its parts. */
  system: { text: string; touched: Record<string, number> } | null
  product: boolean
  check: { ok: boolean; report: string }
}

interface Listed {
  dir: string
  title: string
  url: string
  repo: string
  reference: string
  author: string
  when: string
  working: string
  items: number
  marked: number
  drafts: number
  done: string | null
}

type Card =
  | { kind: "summary" }
  | { kind: "verify" }
  | { kind: "part"; part: number }
  | { kind: "item"; item: number }
  | { kind: "threads" }
  | { kind: "loose" }

/** The cards in reading order: the summary, each part with its findings, then what belongs to no part. */
function cardsOf(data: Data): Card[] {
  const { sections, items } = data.review
  const cards: Card[] = [{ kind: "summary" }]
  if (data.verify) {
    cards.push({ kind: "verify" })
  }
  sections.forEach((_, part) => {
    cards.push({ kind: "part", part })
    items.forEach((item, index) => {
      if (item.section === part) {
        cards.push({ kind: "item", item: index })
      }
    })
  })
  items.forEach((item, index) => {
    if (item.section === null || item.section >= sections.length) {
      cards.push({ kind: "item", item: index })
    }
  })
  if (data.threads.length > 0) {
    cards.push({ kind: "threads" })
  }
  if (data.groups.length > sections.length) {
    cards.push({ kind: "loose" })
  }
  return cards
}

/** What a card is called across reloads, so the reader stays on it while the guide is written. */
function cardKey(data: Data, card: Card) {
  if (card.kind === "item") {
    return `item:${data.review.items[card.item]?.id ?? card.item}`
  }
  return card.kind === "part" ? `part:${card.part}` : card.kind
}

/** The hunks a card shows beside it. */
function hunksOf(data: Data, card: Card): [number, number][] {
  const sections = data.review.sections.length
  if (card.kind === "part") {
    return data.groups[card.part] ?? []
  }
  if (card.kind === "loose") {
    return data.groups.slice(sections).flat()
  }
  if (card.kind === "item") {
    const item = data.review.items[card.item]
    if (item && item.section !== null && item.section < sections) {
      return data.groups[item.section] ?? []
    }
    const at = item?.at
    if (at) {
      return data.groups.flat().filter(([file]) => data.files[file]?.path === at.file)
    }
  }
  return []
}

function itemLabel(item: Item): { label: string; tone: "red" | "orange" | "yellow" | "magenta" | "blue" | "green" } {
  if (item.kind === "decision") {
    return { label: "Decision", tone: "blue" }
  }
  if (item.kind === "good") {
    return { label: "Good call", tone: "green" }
  }
  switch (item.severity) {
    case "blocker":
      return { label: "Blocker", tone: "red" }
    case "fix":
    case "should fix":
      return { label: "Should fix", tone: "orange" }
    case "suggestion":
      return { label: "Suggestion", tone: "yellow" }
    case "question":
      return { label: "Question", tone: "magenta" }
    default:
      return { label: item.severity ? item.severity.charAt(0).toUpperCase() + item.severity.slice(1) : "Finding", tone: "red" }
  }
}

function tierLabel(tier: string) {
  switch (tier) {
    case "core":
      return "The core change"
    case "supporting":
      return "Supporting code"
    case "low":
      return "Low signal, skim it"
    default:
      return tier
  }
}

function provenanceLabel(provenance: Evidence["provenance"]) {
  return provenance === "observed" ? "observed" : provenance === "checked" ? "verified" : "reasoned"
}

function statusLabel(status: Item["status"]) {
  switch (status) {
    case "confirmed":
      return "confirmed by a run"
    case "unreproduced":
      return "checked, did not reproduce"
    case "resolved":
      return "fixed at this head"
    default:
      return ""
  }
}

/** Added and removed lines of some hunks. */
function countsOf(data: Data, hunks: [number, number][]) {
  let added = 0
  let removed = 0
  for (const [file, hunk] of hunks) {
    for (const line of data.files[file]?.hunks[hunk]?.lines ?? []) {
      if (line.startsWith("+")) {
        added++
      } else if (line.startsWith("-")) {
        removed++
      }
    }
  }
  return { added, removed }
}

/** Items a verdict can be given on that have none yet, and how many there are in all. */
function progress(data: Data) {
  const open = data.review.items.filter((item) => item.kind !== "good" && item.status !== "resolved")
  return { decided: open.filter((item) => data.state.verdicts[item.id]).length, total: open.length }
}

export {
  type Card,
  cardKey,
  cardsOf,
  countsOf,
  type Data,
  type Evidence,
  type FileDiff,
  hunksOf,
  type Item,
  itemLabel,
  type Listed,
  type Note,
  progress,
  provenanceLabel,
  type State,
  statusLabel,
  type Thread,
  tierLabel,
  type Verify,
}
