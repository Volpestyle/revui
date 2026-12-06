// The map of where a change sits, as the window draws it: the flowchart the guide writes read into
// blocks and calls, and where each block stands. Ported from gpu/src/map.rs, so both read one map alike.

import type { FileDiff } from "./model.ts"

type Form = "block" | "store" | "queue"
type Lit = "changed" | "added" | "removed"

interface MapNode {
  id: string
  label: string
  form: Form
  state: Lit | null
  /** How tall it stands, or 0 for the height of its form. */
  tall: number
  /** What pointing at it adds to its name. */
  note: string
  /** A changed file it holds: a click goes to the part of the guide that file is in. */
  opens: string | null
}

interface MapEdge {
  from: string
  to: string
  label: string
  fresh: boolean
}

interface Spot {
  x: number
  y: number
}

/** One way of looking at where the change sits: its blocks, who calls whom, and what to say under it. */
interface Scene {
  label: string
  nodes: MapNode[]
  edges: MapEdge[]
  caption: string
  text: string
  /** Where each block stands, worked out once. */
  at: Map<string, Spot> | null
}

const NODE = /^([\w-]+)(\[\[(.+?)\]\]|\[\((.+?)\)\]|\(\((.+?)\)\)|\[(.+?)\]|\((.+?)\)|\{(.+?)\})?(?::::([\w-]+))?$/
const LINK = /\s*(?:-\.\s*([^.>]*?)\s*\.->|--\s+([^->|]+?)\s+-->|[-=]{2,}>\s*\|(.*?)\||[-=]{2,}>|-{3,})\s*/g
const CLASS = /^class\s+([\w,\s-]+?)\s+([\w-]+)$/
const SKIP = /^(flowchart|graph|classDef|subgraph|end\b|linkStyle|style|direction|%%)/

function litOf(name: string): Lit | null {
  if (name === "changed") {
    return "changed"
  }
  if (name === "added" || name === "new") {
    return "added"
  }
  return name === "removed" ? "removed" : null
}

/** Reads the flowchart the guide writes for the map: nodes, who calls whom, and what the change does to each. */
function parseMap(source: string): { nodes: MapNode[]; edges: MapEdge[] } {
  const nodes: MapNode[] = []
  const edges: MapEdge[] = []
  const touch = (raw: string): string | null => {
    const found = NODE.exec(raw.trim())
    const id = found?.[1]
    if (!found || !id) {
      return null
    }
    const written = found[3] ?? found[4] ?? found[5] ?? found[6] ?? found[7] ?? found[8]
    const label = written?.replace(/^"+|"+$/g, "").replace(/<br\/?>/g, " ")
    const form: Form = found[3] !== undefined ? "queue" : found[4] !== undefined ? "store" : "block"
    const marked = found[9] ? litOf(found[9]) : null
    const known = nodes.find((node) => node.id === id)
    if (known) {
      if (label !== undefined) {
        known.label = label
        known.form = form
      }
      known.state = marked ?? known.state
    } else {
      nodes.push({ id, label: label ?? id, form, state: marked, tall: 0, note: "", opens: null })
    }
    return id
  }
  for (const raw of source.split("\n")) {
    const line = raw.trim().replace(/;+$/, "")
    if (line === "" || SKIP.test(line)) {
      continue
    }
    const classed = CLASS.exec(line)
    if (classed) {
      for (const id of (classed[1] ?? "").split(",").map((one) => one.trim())) {
        touch(id)
        const known = nodes.find((node) => node.id === id)
        if (known) {
          known.state = litOf(classed[2] ?? "")
        }
      }
      continue
    }
    const links = [...line.matchAll(LINK)]
    const ends: string[] = []
    let from = 0
    for (const found of links) {
      ends.push(line.slice(from, found.index))
      from = found.index + found[0].length
    }
    ends.push(line.slice(from))
    const groups = ends.map((group) => group.split("&").map(touch).filter((id): id is string => id !== null))
    links.forEach((found, n) => {
      const label = (found[1] ?? found[2] ?? found[3] ?? "").trim()
      for (const source of groups[n] ?? []) {
        for (const target of groups[n + 1] ?? []) {
          edges.push({ from: source, to: target, label, fresh: found[0].includes(".") })
        }
      }
    })
  }
  return { nodes, edges }
}

/**
 * Half the side of a block, and the gaps between two. They stand closer than in the window: a terminal has few
 * dots to spend on the ground between blocks, and names here are text of the terminal's own size.
 */
const HALF = 40
const APART: Spot = { x: 160, y: 150 }

function rise(node: MapNode) {
  return node.tall > 0 ? node.tall : node.form === "store" ? 35 : 21
}

/**
 * Where each block stands. Columns go by how far a component sits from the entry points, so calls read left to
 * right; a call that leads back to something already on the way does not count, or a loop would push its members
 * out without end. Within a column, a block sits near what it talks to, so fewer calls cross. With no calls to go
 * by, the blocks stand in a square.
 */
function stand(nodes: readonly MapNode[], edges: readonly MapEdge[]): Map<string, Spot> {
  const count = nodes.length
  const index = new Map(nodes.map((node, n) => [node.id, n] as const))
  const calls: [number, number][] = []
  for (const edge of edges) {
    const from = index.get(edge.from)
    const to = index.get(edge.to)
    if (from !== undefined && to !== undefined && from !== to) {
      calls.push([from, to])
    }
  }
  const out = (from: number) => calls.filter((call) => call[0] === from).map((call) => call[1])
  const seen = new Array<number>(count).fill(0)
  const back = new Set<string>()
  for (let root = 0; root < count; root++) {
    if (seen[root] !== 0) {
      continue
    }
    seen[root] = 1
    const walk = [{ from: root, ahead: out(root) }]
    while (walk.length > 0) {
      const top = walk[walk.length - 1]
      if (!top) {
        break
      }
      const to = top.ahead.pop()
      if (to === undefined) {
        seen[top.from] = 2
        walk.pop()
      } else if (seen[to] === 0) {
        seen[to] = 1
        walk.push({ from: to, ahead: out(to) })
      } else if (seen[to] === 1) {
        back.add(`${top.from}>${to}`)
      }
    }
  }
  const depth = new Array<number>(count).fill(0)
  for (let pass = 0; pass < count; pass++) {
    for (const [from, to] of calls) {
      if (!back.has(`${from}>${to}`)) {
        depth[to] = Math.max(depth[to] ?? 0, (depth[from] ?? 0) + 1)
      }
    }
  }
  const wide = Math.max(1, Math.ceil(Math.sqrt(count)))
  const byColumn = new Map<number, number[]>()
  for (let n = 0; n < count; n++) {
    const key = calls.length === 0 ? Math.floor(n / wide) : (depth[n] ?? 0)
    byColumn.set(key, [...(byColumn.get(key) ?? []), n])
  }
  const columns = [...byColumn.entries()].sort((a, b) => a[0] - b[0]).map((entry) => entry[1])
  const tallest = Math.max(1, ...columns.map((column) => column.length))
  const row = new Array<number>(count).fill(0)
  const settle = (column: readonly number[]) => {
    column.forEach((node, n) => {
      row[node] = n + (tallest - column.length) / 2
    })
  }
  columns.forEach(settle)
  for (let sweep = 0; sweep < 6; sweep++) {
    for (let step = 0; step < columns.length; step++) {
      const at = sweep % 2 === 0 ? step : columns.length - 1 - step
      const pull = (node: number) => {
        let sum = 0
        let near = 0
        for (const [from, to] of calls) {
          if (from === node) {
            sum += row[to] ?? 0
            near++
          } else if (to === node) {
            sum += row[from] ?? 0
            near++
          }
        }
        return near === 0 ? (row[node] ?? 0) : sum / near
      }
      const pulled = (columns[at] ?? []).map((node) => ({ node, to: pull(node) }))
      pulled.sort((a, b) => a.to - b.to)
      columns[at] = pulled.map((one) => one.node)
      settle(columns[at] ?? [])
    }
  }
  const middle = { x: (columns.length - 1) / 2, y: (tallest - 1) / 2 }
  const spots = new Map<string, Spot>()
  columns.forEach((members, column) => {
    for (const node of members) {
      const id = nodes[node]?.id
      if (id !== undefined) {
        spots.set(id, { x: (column - middle.x) * APART.x, y: ((row[node] ?? 0) - middle.y) * APART.y })
      }
    }
  })
  return spots
}

/**
 * The repo as blocks: a folder each, as tall as it is full, the ones this change touches lit. `tree` is what
 * `revui tree` lists, folders two deep; one deep when that is too many to read. Says how many were left out.
 */
function folderBlocks(tree: Record<string, number>, changed: readonly string[]): { nodes: MapNode[]; more: number } {
  const deep = Object.keys(tree).length <= 36
  const name = (path: string, file: boolean) => {
    const parts = path.split("/")
    const folders = parts.length - (file ? 1 : 0)
    return folders === 0 ? "." : parts.slice(0, Math.min(folders, deep ? 2 : 1)).join("/")
  }
  const holds = new Map<string, number>()
  for (const [folder, files] of Object.entries(tree)) {
    const key = name(folder, folder === ".")
    holds.set(key, (holds.get(key) ?? 0) + files)
  }
  const touched = new Map<string, number>()
  for (const path of changed) {
    const key = name(path, true)
    touched.set(key, (touched.get(key) ?? 0) + 1)
  }
  for (const folder of touched.keys()) {
    if (!holds.has(folder)) {
      holds.set(folder, 1)
    }
  }
  const kept = [...holds.keys()].sort((a, b) => Number(!touched.has(a)) - Number(!touched.has(b)) || (holds.get(b) ?? 0) - (holds.get(a) ?? 0))
  const more = Math.max(0, kept.length - 36)
  const shown = kept.slice(0, 36).sort()
  const nodes = shown.map((folder): MapNode => {
    const files = holds.get(folder) ?? 0
    const here = touched.has(folder) ? `, ${touched.get(folder)} changed here` : ""
    return {
      id: folder,
      label: folder === "." ? "top level" : folder,
      form: "block",
      state: touched.has(folder) ? "changed" : null,
      tall: 10 + 9 * Math.log(1 + files),
      note: `${files} files${here}`,
      opens: changed.find((path) => name(path, true) === folder) ?? null,
    }
  })
  return { nodes, more }
}

/** With no checkout to count folders in: only where this change lands, each as tall as its lines changed. */
function placeBlocks(files: readonly FileDiff[]): { nodes: MapNode[]; shared: string } {
  const paths = files.map((file) => file.path.split("/"))
  let shared = 0
  while (paths.length > 0 && paths.every((parts) => parts.length > shared + 1 && parts[shared] === paths[0]?.[shared])) {
    shared++
  }
  const places = new Map<string, { lines: number; opens: string }>()
  files.forEach((file, n) => {
    const place = paths[n]?.[shared] ?? file.path
    let lines = 0
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        lines += line.startsWith("+") || line.startsWith("-") ? 1 : 0
      }
    }
    const known = places.get(place)
    places.set(place, { lines: (known?.lines ?? 0) + lines, opens: known?.opens ?? file.path })
  })
  const nodes = [...places.entries()]
    .sort((a, b) => b[1].lines - a[1].lines)
    .slice(0, 36)
    .map(([place, { lines, opens }]): MapNode => ({ id: place, label: place, form: "block", state: "changed", tall: 10 + 9 * Math.log(1 + lines), note: `${lines} lines changed`, opens }))
  return { nodes, shared: (paths[0] ?? []).slice(0, shared).join("/") }
}

export { APART, folderBlocks, type Form, HALF, type Lit, type MapEdge, type MapNode, parseMap, placeBlocks, rise, type Scene, type Spot, stand }
