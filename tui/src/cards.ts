// What each card says, laid out to a width, and the pictures it carries.

import { type Line, type Span, type Styles, widthOf } from "tui"
import { type Card, countsOf, type Data, type Evidence, hunksOf, type Item, itemLabel, provenanceLabel, statusLabel, tierLabel } from "./model.ts"
import { line, prose } from "./prose.ts"
import { palette } from "./theme.ts"

/** A picture a card can show where the code is: the map, a screenshot, a diagram. */
interface Visual {
  label: string
  caption: string
  path: string
}

interface CardLayout {
  /** What the pane is called, for an agent and for a test: "Blocker B1", "Part 2 of 4". */
  name: string
  /** The same, as it is drawn above the card. */
  head: Span[]
  lines: Line[]
  visuals: Visual[]
}

const IMAGE = /\.png$/i

function provenanceTone(provenance: Evidence["provenance"]) {
  return provenance === "observed" ? palette.green : provenance === "checked" ? palette.accent : palette.yellow
}

/** The mark an item wears in a list: what kind it is, and what the reader made of it. */
function itemMark(data: Data, item: Item): { glyph: string; color: `#${string}` } {
  const made = data.state.verdicts[item.id]
  if (item.status === "resolved") {
    return { glyph: "✓", color: palette.faint }
  }
  if (made === "agree") {
    return { glyph: "✓", color: palette.green }
  }
  if (made === "dismiss") {
    return { glyph: "✕", color: palette.faint }
  }
  return { glyph: item.kind === "good" ? "○" : "●", color: palette[itemLabel(item).tone] }
}

function layoutCard(styles: Styles, data: Data, card: Card, width: number): CardLayout {
  const { review } = data
  const bold = styles.style({ bold: true })
  const muted = styles.style({ fg: palette.muted })
  const faint = styles.style({ fg: palette.faint })
  const lines: Line[] = []
  const visuals: Visual[] = []
  const gap = () => {
    if (lines.length > 0 && (lines[lines.length - 1]?.length ?? 0) > 0) {
      lines.push([])
    }
  }
  const heading = (value: string) => {
    gap()
    lines.push(line(value, bold))
  }
  const text = (value: string, options: Parameters<typeof prose>[3] = {}) => {
    lines.push(...prose(styles, value, width, options))
  }
  const picture = (label: string, evidence: { path?: string | null; caption?: string }) => {
    if (evidence.path && IMAGE.test(evidence.path)) {
      visuals.push({ label, caption: evidence.caption ?? "", path: evidence.path })
      return true
    }
    return false
  }
  const named = (name: string, style = bold): CardLayout => ({ name, head: [{ text: name, style }], lines, visuals })

  if (card.kind === "summary") {
    if (review.sections.length === 0 && !review.summary.trim()) {
      text("No guide for this merge request yet. Press g to ask the review's agent to write one. Until then this is its plain diff, in the last card.", { base: muted })
    }
    if (data.product && review.plain.trim()) {
      text(review.plain)
      heading("In detail")
    }
    text(review.summary)
    if (review.map) {
      heading("Where it sits")
      const shown = picture("Map", review.map)
      lines.push([
        { text: provenanceLabel(review.map.provenance), style: styles.style({ fg: provenanceTone(review.map.provenance) }) },
        { text: !shown && review.map.path ? `  ${review.map.path}` : "", style: faint },
      ])
      text(review.map.caption, { base: bold })
      if (review.map.text) {
        text(review.map.text)
      }
    }
    if (review.sections.length > 0) {
      heading("Read in this order")
      review.sections.forEach((section, part) => {
        const number = `${part + 1}`.padStart(2)
        const ids = review.items.filter((item) => item.section === part).map((item) => item.id)
        lines.push(...prose(styles, `${number}  ${section.title}`, width))
        const under = [tierLabel(section.tier), ...ids].filter((piece) => piece !== "").join(" · ")
        if (under) {
          lines.push(line(`    ${under}`, muted))
        }
      })
      if (data.groups.length > review.sections.length) {
        gap()
        text("Then the hunks the guide put in no section.", { base: muted })
      }
    }
    return named("Summary")
  }

  if (card.kind === "verify") {
    const run = data.verify ?? {}
    text("The change was started in a throwaway copy of the stack. This is what that run did.", { base: muted })
    heading("Steps")
    for (const step of run.steps ?? []) {
      const ok = step.ok !== false
      lines.push([
        { text: ok ? "✓ " : "✕ ", style: styles.style({ fg: ok ? palette.green : palette.red }) },
        { text: step.step, style: 0 },
        { text: step.seconds === undefined ? "" : `  ${step.seconds}s`, style: faint },
      ])
    }
    if (run.checks?.length) {
      heading("Checks")
      for (const check of run.checks) {
        const ok = check.ok ?? check.status === "200"
        lines.push([
          { text: ok ? "✓ " : "✕ ", style: styles.style({ fg: ok ? palette.green : palette.red }) },
          { text: check.name, style: 0 },
        ])
        if (check.detail) {
          text(check.detail, { base: muted, indent: 2 })
        }
      }
    }
    if (run.scope) {
      heading("What this shows")
      text(run.scope)
    }
    if (run.untested?.length) {
      heading("Not tested")
      for (const one of run.untested) {
        text(`- ${one}`)
      }
    }
    run.media?.forEach((media, index) => picture(`Run ${index + 1}`, media))
    return named("Sandbox run")
  }

  if (card.kind === "part" || card.kind === "loose") {
    const section = card.kind === "part" ? review.sections[card.part] : undefined
    const hunks = hunksOf(data, card)
    const files = new Set(hunks.map(([file]) => file)).size
    const { added, removed } = countsOf(data, hunks)
    const facts: Span[] = []
    if (section && section.tier) {
      facts.push({ text: `${tierLabel(section.tier)} · `, style: muted })
    }
    facts.push({ text: `${files} file${files === 1 ? "" : "s"}`, style: muted })
    if (added) {
      facts.push({ text: `  +${added}`, style: styles.style({ fg: palette.green }) })
    }
    if (removed) {
      facts.push({ text: `  −${removed}`, style: styles.style({ fg: palette.red }) })
    }
    lines.push(...prose(styles, section?.title ?? "Hunks in no section", width, { base: bold }))
    lines.push(facts)
    gap()
    text(section?.why ?? "These hunks are in the diff, but the guide put them in no section. Nothing vouches for them: read them.")
    if (card.kind === "part") {
      const items = review.items.filter((item) => item.section === card.part)
      if (items.length === 0) {
        gap()
        text("Nothing raised here.", { base: muted })
      } else {
        heading("Raised here")
        for (const item of items) {
          const mark = itemMark(data, item)
          const label = itemLabel(item)
          const lead = `${mark.glyph} ${item.id}  `
          const under = " ".repeat(widthOf(lead))
          prose(styles, item.title, width - widthOf(lead)).forEach((row, index) => {
            lines.push(
              index === 0
                ? [{ text: `${mark.glyph} `, style: styles.style({ fg: mark.color }) }, { text: `${item.id}  `, style: muted }, ...row]
                : [{ text: under, style: 0 }, ...row],
            )
          })
          lines.push(line(`${under}${label.label}`, styles.style({ fg: palette[label.tone] })))
        }
      }
      return named(`Part ${card.part + 1} of ${review.sections.length}`)
    }
    return named("No section", styles.style({ fg: palette.yellow, bold: true }))
  }

  if (card.kind === "threads") {
    text("What is already said on the merge request itself: not part of the guide.", { base: muted })
    for (const thread of data.threads) {
      gap()
      const place = thread.file ? `${thread.file}${thread.line ? `:${thread.line}` : ""}` : "On the merge request"
      lines.push([
        { text: place, style: styles.style({ fg: palette.accent }) },
        { text: thread.resolved ? "  resolved" : "", style: faint },
      ])
      for (const [who, when, said] of thread.notes) {
        lines.push([
          { text: who, style: bold },
          { text: when ? `  ${when}` : "", style: faint },
        ])
        text(said, { indent: 2 })
      }
    }
    return named("Conversation")
  }

  const item = review.items[card.item]
  if (!item) {
    return { name: "", head: [], lines, visuals }
  }
  const label = itemLabel(item)
  const status = statusLabel(item.status)
  const head: Span[] = [
    { text: label.label, style: styles.style({ fg: palette[label.tone], bold: true }) },
    { text: `  ${item.id}`, style: muted },
    { text: status ? `  ${status}` : "", style: styles.style({ fg: item.status === "unreproduced" ? palette.yellow : palette.green }) },
  ]
  lines.push(...prose(styles, item.title, width, { base: bold }))
  if (item.at) {
    lines.push(line(`${item.at.file}:${item.at.line}`, styles.style({ fg: palette.accent })))
  }
  gap()
  if (data.product && item.plain.trim()) {
    text(item.plain)
    heading("In detail")
  }
  text(item.body, { headings: true })

  if (item.evidence.length > 0) {
    heading("Evidence")
    item.evidence.forEach((evidence, index) => {
      if (index > 0) {
        gap()
      }
      const shown = picture(`Evidence ${index + 1}`, evidence)
      lines.push([
        { text: `${index + 1}  `, style: faint },
        { text: provenanceLabel(evidence.provenance), style: styles.style({ fg: provenanceTone(evidence.provenance) }) },
        { text: !shown && evidence.path ? `  ${evidence.path}` : "", style: faint },
      ])
      text(evidence.caption, { base: bold, indent: 3 })
      if (evidence.text) {
        text(evidence.text, { indent: 3 })
      }
      if (evidence.repro) {
        text(`$ ${evidence.repro}`, { base: muted, indent: 3 })
      }
    })
  }

  const made = data.state.verdicts[item.id]
  const decision = item.kind === "decision"
  if (item.kind !== "good") {
    gap()
    if (data.state.published.includes(item.id)) {
      lines.push(line("Published with your review.", muted))
    } else if (made === "agree") {
      lines.push([
        { text: decision ? "✓ Accepted" : "✓ You agree", style: styles.style({ fg: palette.green, bold: true }) },
        { text: decision ? "  It will not be raised." : "  It goes out when you publish.", style: muted },
      ])
    } else if (made === "dismiss") {
      lines.push([
        { text: decision ? "✕ You push back" : "✕ Dismissed", style: styles.style({ fg: decision ? palette.orange : palette.muted, bold: true }) },
        { text: decision ? "  It goes out when you publish." : "  It will not be raised.", style: muted },
      ])
    } else {
      lines.push([
        { text: "a", style: bold },
        { text: decision ? " accept   " : " agree   ", style: muted },
        { text: "x", style: bold },
        { text: decision ? " push back   " : " dismiss   ", style: muted },
        { text: "c", style: bold },
        { text: " comment", style: muted },
      ])
    }
  }

  const notes = data.state.notes.filter((note) => note.item === item.id)
  if (notes.length > 0) {
    heading(notes.length === 1 ? "Your comment" : "Your comments")
    notes.forEach((note, index) => {
      if (index > 0) {
        gap()
      }
      text(note.text)
      if (note.posted) {
        lines.push(line("posted", faint))
      }
    })
  }
  return { name: `${label.label} ${item.id}`, head, lines, visuals }
}

export { type CardLayout, itemMark, layoutCard, type Visual }
