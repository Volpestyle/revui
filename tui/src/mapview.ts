// The map as blocks you can turn. One drawing, two surfaces. Where the terminal shows pictures (kitty, Ghostty)
// it is painted in pixels and sent as one. Everywhere else it is painted in cells: faces in quarter blocks, two
// colors to a cell, and calls in braille dots over them. Names are the terminal's own text on top of either.

import { createImage, drawImage, type Frame, type Image, type Rect, setCell, text, truncate, widthOf } from "tui"
import { HALF, type MapEdge, type MapNode, rise, type Scene, type Spot, stand } from "./map.ts"
import { palette } from "./theme.ts"

/** Where the map is seen from: turned about its middle, tilted, brought closer and moved. */
interface Camera {
  /** How far it is turned from where it starts. */
  turn: number
  tilt: number
  zoom: number
  /** How far it is moved, in cells. */
  x: number
  y: number
}

const HOME: Camera = { turn: 0, tilt: 0.98, zoom: 1, x: 0, y: 0 }

interface MapState {
  camera: Camera
  calls: boolean
  /** Whether every block is named; null names them all while there are few. */
  names: boolean | null
  /** The block under the pointer. */
  over: string | null
  /** Where the map was drawn last, in cells, or null when it was not. */
  rect: Rect | null
  /** A press that may become a drag: where the pointer was last, and whether it moves the map or turns it. */
  press: { x: number; y: number; moved: boolean; pan: boolean } | null
  /** Whether the pointer was over the map at its last move. */
  inside: boolean
  /** The picture the terminal has of it, and what it was painted from. */
  image: Image | null
  painted: string
}

function createMapState(): MapState {
  return { camera: { ...HOME }, calls: true, names: null, over: null, rect: null, press: null, inside: false, image: null, painted: "" }
}

function isHome(camera: Camera) {
  return camera.turn === HOME.turn && camera.tilt === HOME.tilt && camera.zoom === HOME.zoom && camera.x === 0 && camera.y === 0
}

const EMPTY = -1

function hex(color: string) {
  return Number.parseInt(color.slice(1), 16)
}

/** `share` of one color and the rest of another. */
function mix(a: number, b: number, share: number) {
  const channel = (shift: number) => Math.round(((a >> shift) & 0xff) * share + ((b >> shift) & 0xff) * (1 - share)) << shift
  return channel(16) | channel(8) | channel(0)
}

/** What a map is painted on. Places are in its own units, from the top left. */
interface Surface {
  /** A filled shape, covering what stands behind it; its outline too, where there is room for one. */
  shape(points: readonly Spot[], color: number, outline: number): void
  /** A line over what is there. `fine` ones are left out where there is no room for them. */
  stroke(from: Spot, to: Spot, color: number, fine: boolean): void
}

/** Each row of dots a shape covers, from its leftmost to its rightmost. */
function spans(points: readonly Spot[], height: number, put: (y: number, left: number, right: number) => void) {
  let top = Number.POSITIVE_INFINITY
  let bottom = Number.NEGATIVE_INFINITY
  for (const point of points) {
    top = Math.min(top, point.y)
    bottom = Math.max(bottom, point.y)
  }
  const last = Math.min(height - 1, Math.floor(bottom))
  for (let y = Math.max(0, Math.ceil(top)); y <= last; y++) {
    let left = Number.POSITIVE_INFINITY
    let right = Number.NEGATIVE_INFINITY
    for (let n = 0; n < points.length; n++) {
      const a = points[n]
      const b = points[(n + 1) % points.length]
      if (!a || !b || (a.y < y && b.y < y) || (a.y > y && b.y > y)) {
        continue
      }
      if (a.y === b.y) {
        left = Math.min(left, a.x, b.x)
        right = Math.max(right, a.x, b.x)
      } else {
        const x = a.x + ((y - a.y) / (b.y - a.y)) * (b.x - a.x)
        left = Math.min(left, x)
        right = Math.max(right, x)
      }
    }
    if (left <= right) {
      put(y, left, right)
    }
  }
}

// In cells: a grid of dots, 2 by 4 to a cell, for the faces, and one for the lines over them.
let dotsWide = 0
let dotsHigh = 0
let fill = new Int32Array(0)
let ink = new Int32Array(0)

function cellSurface(columns: number, rows: number): Surface {
  dotsWide = columns * 2
  dotsHigh = rows * 4
  if (fill.length !== dotsWide * dotsHigh) {
    fill = new Int32Array(dotsWide * dotsHigh)
    ink = new Int32Array(dotsWide * dotsHigh)
  }
  fill.fill(EMPTY)
  ink.fill(EMPTY)
  return {
    shape: (points, color) => {
      spans(points, dotsHigh, (y, left, right) => {
        const from = Math.max(0, Math.round(left))
        const to = Math.min(dotsWide - 1, Math.round(right))
        if (from <= to) {
          fill.fill(color, y * dotsWide + from, y * dotsWide + to + 1)
          ink.fill(EMPTY, y * dotsWide + from, y * dotsWide + to + 1)
        }
      })
    },
    stroke: (from, to, color, fine) => {
      if (fine) {
        return
      }
      const spanX = to.x - from.x
      const spanY = to.y - from.y
      const steps = Math.min(4000, Math.ceil(Math.max(Math.abs(spanX), Math.abs(spanY))))
      for (let step = 0; step <= steps; step++) {
        const share = steps === 0 ? 0 : step / steps
        const x = Math.round(from.x + spanX * share)
        const y = Math.round(from.y + spanY * share)
        if (x >= 0 && y >= 0 && x < dotsWide && y < dotsHigh) {
          ink[y * dotsWide + x] = color
        }
      }
    },
  }
}

const BRAILLE = 0x2800
// The dot of each place in a braille cell, by row then column.
const DOTS = [0x01, 0x08, 0x02, 0x10, 0x04, 0x20, 0x40, 0x80]
// The character with each set of a cell's quarters filled: top left 1, top right 2, bottom left 4, bottom right 8.
const QUARTERS = [0x20, 0x2598, 0x259d, 0x2580, 0x2596, 0x258c, 0x259e, 0x259b, 0x2597, 0x259a, 0x2590, 0x259c, 0x2584, 0x2599, 0x259f, 0x2588]

/** How far apart two colors are, with nothing drawn taken as the background. */
function apart(a: number, b: number, base: number) {
  const one = a === EMPTY ? base : a
  const other = b === EMPTY ? base : b
  return Math.abs((one >> 16) - (other >> 16)) + Math.abs(((one >> 8) & 0xff) - ((other >> 8) & 0xff)) + Math.abs((one & 0xff) - (other & 0xff))
}

/** Puts the grids of dots on the screen. */
function compose(frame: Frame, rect: Rect, base: number) {
  const styles = frame.styles
  const quarter = [EMPTY, EMPTY, EMPTY, EMPTY]
  const count = (color: number) => Number(quarter[0] === color) + Number(quarter[1] === color) + Number(quarter[2] === color) + Number(quarter[3] === color)
  for (let row = 0; row < rect.rows; row++) {
    for (let column = 0; column < rect.columns; column++) {
      const at = (dx: number, dy: number) => (row * 4 + dy) * dotsWide + column * 2 + dx
      let dots = 0
      let line = EMPTY
      for (let dot = 0; dot < 8; dot++) {
        const value = ink[at(dot & 1, dot >> 1)] ?? EMPTY
        if (value !== EMPTY) {
          dots |= DOTS[dot] ?? 0
          line = line === EMPTY ? value : line
        }
      }
      // A quarter is two dots tall: the one nearer the cell's middle speaks for it.
      quarter[0] = fill[at(0, 1)] ?? EMPTY
      quarter[1] = fill[at(1, 1)] ?? EMPTY
      quarter[2] = fill[at(0, 2)] ?? EMPTY
      quarter[3] = fill[at(1, 2)] ?? EMPTY
      // The two colors most of the cell has. A third goes to whichever of them it is nearer.
      let first = quarter[0] ?? EMPTY
      let most = 0
      for (const color of quarter) {
        if (count(color) > most) {
          most = count(color)
          first = color
        }
      }
      let second = first
      most = 0
      for (const color of quarter) {
        if (color !== first && count(color) > most) {
          most = count(color)
          second = color
        }
      }
      const x = rect.x + column
      const y = rect.y + row
      // A line shows where the cell is all one face or all ground: at a face's edge the edge is kept whole.
      if (dots && second === first) {
        setCell(frame.cells, x, y, BRAILLE + dots, styles.colors(line, first))
        continue
      }
      if (second === first) {
        if (first !== EMPTY) {
          setCell(frame.cells, x, y, 0x20, styles.colors(EMPTY, first))
        }
        continue
      }
      // What is not drawn stays the terminal's own background, whatever color that is.
      const front = first === EMPTY ? second : first
      const back = first === EMPTY ? first : second
      let filled = 0
      for (let n = 0; n < 4; n++) {
        const color = quarter[n] ?? EMPTY
        if (color === front || (color !== back && apart(color, front, base) <= apart(color, back, base))) {
          filled |= 1 << n
        }
      }
      setCell(frame.cells, x, y, QUARTERS[filled] ?? 0x20, styles.colors(front, back))
    }
  }
}

// In pixels: painted at twice the size it is sent at, so edges come out smooth.
const OVER = 2
let paintWide = 0
let paintHigh = 0
let paintGrid = new Int32Array(0)

function pixelSurface(columns: number, rows: number, per: number): Surface {
  paintWide = columns * per * OVER
  paintHigh = rows * per * 2 * OVER
  if (paintGrid.length !== paintWide * paintHigh) {
    paintGrid = new Int32Array(paintWide * paintHigh)
  }
  paintGrid.fill(EMPTY)
  const cover = (points: readonly Spot[], color: number) => {
    spans(points, paintHigh, (y, left, right) => {
      const from = Math.max(0, Math.round(left))
      const to = Math.min(paintWide - 1, Math.round(right))
      if (from <= to) {
        paintGrid.fill(color, y * paintWide + from, y * paintWide + to + 1)
      }
    })
  }
  const stroke = (from: Spot, to: Spot, color: number, fine: boolean) => {
    const half = (fine ? 0.05 : 0.085) * per * OVER
    const spanX = (to.x - from.x) * OVER
    const spanY = (to.y - from.y) * OVER
    const length = Math.hypot(spanX, spanY) || 1
    const along = { x: (spanX / length) * half, y: (spanY / length) * half }
    const a = { x: from.x * OVER - along.x, y: from.y * OVER - along.y }
    const b = { x: to.x * OVER + along.x, y: to.y * OVER + along.y }
    cover(
      [
        { x: a.x - along.y, y: a.y + along.x },
        { x: b.x - along.y, y: b.y + along.x },
        { x: b.x + along.y, y: b.y - along.x },
        { x: a.x + along.y, y: a.y - along.x },
      ],
      color,
    )
  }
  return {
    shape: (points, color, outline) => {
      cover(
        points.map((point) => ({ x: point.x * OVER, y: point.y * OVER })),
        color,
      )
      if (outline !== EMPTY) {
        points.forEach((point, n) => {
          const next = points[(n + 1) % points.length]
          if (next) {
            stroke(point, next, outline, true)
          }
        })
      }
    },
    stroke,
  }
}

/** What was painted last, at the size it is sent at: red, green, blue and how much of the pixel is covered. */
function painting() {
  const width = paintWide / OVER
  const height = paintHigh / OVER
  const pixels = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let red = 0
      let green = 0
      let blue = 0
      let count = 0
      for (let dy = 0; dy < OVER; dy++) {
        for (let dx = 0; dx < OVER; dx++) {
          const color = paintGrid[(y * OVER + dy) * paintWide + x * OVER + dx] ?? EMPTY
          if (color !== EMPTY) {
            red += color >> 16
            green += (color >> 8) & 0xff
            blue += color & 0xff
            count++
          }
        }
      }
      if (count > 0) {
        const at = (y * width + x) * 4
        pixels[at] = Math.round(red / count)
        pixels[at + 1] = Math.round(green / count)
        pixels[at + 2] = Math.round(blue / count)
        pixels[at + 3] = Math.round((count * 255) / (OVER * OVER))
      }
    }
  }
  return { pixels, width, height }
}

/** A point of the ground, `up` above it, as the eye sees it: across, down the screen, and how near. */
function sees(camera: Camera, at: Spot, up: number) {
  const sin = Math.sin(camera.turn)
  const cos = Math.cos(camera.turn)
  const near = at.x * sin + at.y * cos
  return { x: at.x * cos - at.y * sin, y: near * Math.sin(camera.tilt) - up * Math.cos(camera.tilt), near }
}

const LIT = { changed: 0xd9a23f, added: 0x3fa864, removed: 0xd0555c }

/** Whether this terminal gets the map as a picture. REVUI_MAP=cells keeps it in cells where it would. */
function inPixels(frame: Frame) {
  return frame.graphics && process.env["REVUI_MAP"] !== "cells"
}

/**
 * Draws a scene in `rect` and notes the block under the pointer. What is new, changed or removed is lit; with a
 * block pointed at, it and what it talks to stay as they are and everything else falls back.
 */
function drawMap(frame: Frame, rect: Rect, scene: Scene, state: MapState) {
  state.rect = rect
  if (rect.columns < 8 || rect.rows < 4 || scene.nodes.length === 0) {
    return
  }
  const { nodes, edges } = scene
  scene.at = scene.at ?? stand(nodes, edges)
  const spots = scene.at
  const spotOf = (id: string): Spot => spots.get(id) ?? { x: 0, y: 0 }
  const pixels = inPixels(frame)
  // A picture starts a little turned, as the window has it. In cells a slanted edge is a staircase, so there
  // the map starts square on, where every edge is straight.
  const home = { ...HOME, turn: pixels ? 0.3 : 0 }
  const camera = { ...state.camera, turn: home.turn + state.camera.turn }
  // A picture is sent whole each time it changes: while it is being dragged, a smaller one keeps up.
  const per = state.press?.moved ? 6 : 12
  const unit: Spot = pixels ? { x: per, y: per * 2 } : { x: 2, y: 4 }
  const width = rect.columns * unit.x
  const height = rect.rows * unit.y
  // In cells a side drawn to scale is too thin to see, so blocks stand taller there.
  const lift = pixels ? 1 : 1.7
  const tall = (node: MapNode) => rise(node) * lift

  // The blocks as they stand at home decide the size, so turning does not make the map breathe.
  let left = Number.POSITIVE_INFINITY
  let right = Number.NEGATIVE_INFINITY
  let high = Number.POSITIVE_INFINITY
  let low = Number.NEGATIVE_INFINITY
  for (const spot of spots.values()) {
    const seen = sees(home, spot, 0)
    left = Math.min(left, seen.x)
    right = Math.max(right, seen.x)
    high = Math.min(high, seen.y)
    low = Math.max(low, seen.y)
  }
  // Both surfaces have about square dots, and a cell is two of the smaller across.
  const dot = unit.x / 2
  const fit = Math.min(width / (right - left + 130), height / (low - high + 190), 1.15 * dot)
  const scale = fit * camera.zoom
  const centre = {
    x: width / 2 + camera.x * unit.x - ((left + right) / 2) * scale,
    y: height / 2 + 26 * fit + camera.y * unit.y - ((high + low) / 2) * scale,
  }
  const place = (spot: Spot, up: number): Spot => {
    const seen = sees(camera, spot, up)
    return { x: centre.x + seen.x * scale, y: centre.y + seen.y * scale }
  }

  const pointer = frame.pointer
  const pointed = !state.press?.moved && pointer.x >= rect.x && pointer.x < rect.x + rect.columns && pointer.y >= rect.y && pointer.y < rect.y + rect.rows
  let over: MapNode | null = null
  if (pointed) {
    const px = (pointer.x - rect.x + 0.5) * unit.x
    const py = (pointer.y - rect.y + 0.5) * unit.y
    let nearest = 46 * scale
    for (const node of nodes) {
      const middle = place(spotOf(node.id), tall(node) / 2)
      const away = Math.hypot(middle.x - px, middle.y - py)
      if (away < nearest) {
        nearest = away
        over = node
      }
    }
  }
  state.over = over?.id ?? null

  let surface: Surface
  if (pixels) {
    const painted = [scene.label, nodes.length, rect.columns, rect.rows, per, camera.turn, camera.tilt, camera.zoom, camera.x, camera.y, state.over, state.calls].join(" ")
    if (state.image !== null && state.painted === painted) {
      // The picture the terminal has is still right.
      surface = { shape: () => {}, stroke: () => {} }
    } else {
      if (state.image) {
        // The terminal can let go of the one this replaces.
        frame.graphicsOut.push(`\x1b_Ga=d,d=I,i=${state.image.id},q=2\x1b\\`)
        state.image = null
      }
      surface = pixelSurface(rect.columns, rect.rows, per)
    }
    state.painted = painted
  } else {
    surface = cellSurface(rect.columns, rect.rows)
  }

  const base = hex(palette.base)
  const raised = hex(palette.code)
  const top = hex(palette.mapTop)
  const side = hex(palette.mapSide)
  const edgeInk = hex(palette.faint)
  const textInk = hex(palette.strong)
  const joins = (edge: MapEdge, id: string) => edge.from === id || edge.to === id
  const near = (id: string) => over === null || over.id === id || edges.some((edge) => joins(edge, over.id) && joins(edge, id))
  const fade = (color: number, on: boolean) => (on ? color : mix(color, base, 0.24))
  const sin = Math.sin(camera.turn)
  const cos = Math.cos(camera.turn)
  const squash = Math.sin(camera.tilt)
  const order = [...nodes].sort((a, b) => sees(camera, spotOf(a.id), 0).near - sees(camera, spotOf(b.id), 0).near)
  for (const node of order) {
    const spot = spotOf(node.id)
    const up = tall(node)
    const on = near(node.id)
    const lit = node.state ? LIT[node.state] : null
    const face = fade(lit === null ? top : mix(lit, raised, 0.86), on)
    const flank = fade(lit === null ? side : mix(lit, raised, 0.56), on)
    const line = fade(lit === null ? mix(edgeInk, top, 0.6) : mix(lit, textInk, 0.75), on)
    if (node.form === "store") {
      const ground = place(spot, 0)
      const lid = place(spot, up)
      const rx = HALF * 1.05 * scale
      const ry = rx * squash
      const round = (middle: Spot) => Array.from({ length: 48 }, (_, n) => ({ x: middle.x + Math.cos((n / 48) * Math.PI * 2) * rx, y: middle.y + Math.sin((n / 48) * Math.PI * 2) * ry }))
      surface.shape(round(ground), flank, line)
      surface.shape([{ x: lid.x - rx, y: lid.y }, { x: lid.x + rx, y: lid.y }, { x: lid.x + rx, y: ground.y }, { x: lid.x - rx, y: ground.y }], flank, EMPTY)
      surface.stroke({ x: lid.x - rx, y: lid.y }, { x: lid.x - rx, y: ground.y }, line, true)
      surface.stroke({ x: lid.x + rx, y: lid.y }, { x: lid.x + rx, y: ground.y }, line, true)
      surface.shape(round(lid), face, line)
      continue
    }
    const corners: Spot[] = [
      { x: spot.x - HALF, y: spot.y - HALF },
      { x: spot.x + HALF, y: spot.y - HALF },
      { x: spot.x + HALF, y: spot.y + HALF },
      { x: spot.x - HALF, y: spot.y + HALF },
    ]
    const outs: Spot[] = [
      { x: 0, y: -1 },
      { x: 1, y: 0 },
      { x: 0, y: 1 },
      { x: -1, y: 0 },
    ]
    outs.forEach((out, n) => {
      // A side seen edge-on is a sliver: leave it out until it has some width.
      if (out.x * sin + out.y * cos <= 0.03) {
        return
      }
      const a = corners[n]
      const b = corners[(n + 1) % 4]
      if (!a || !b) {
        return
      }
      // The side turned away from the light is the darker of the two that show.
      const shade = out.x * cos - out.y * sin < 0 ? mix(flank, base, 0.62) : flank
      surface.shape([place(a, up), place(b, up), place(b, 0), place(a, 0)], shade, line)
      if (node.form === "queue") {
        surface.stroke(place(a, up / 2), place(b, up / 2), line, false)
      }
    })
    surface.shape(
      corners.map((corner) => place(corner, up)),
      face,
      line,
    )
  }

  // A call is an arc from one block's top to the next, lifted so it passes over what stands between them. They
  // stay quiet until a block is pointed at: then its own are drawn full, with what they carry.
  const said: { at: Spot; label: string; color: number }[] = []
  for (const edge of state.calls ? edges : []) {
    const source = nodes.find((node) => node.id === edge.from)
    const target = nodes.find((node) => node.id === edge.to)
    if (!source || !target) {
      continue
    }
    const from = spotOf(source.id)
    const to = spotOf(target.id)
    const way = { x: to.x - from.x, y: to.y - from.y }
    const length = Math.hypot(way.x, way.y) || 1
    const clear = Math.min(HALF * 0.9, length * 0.45)
    const arch = Math.min(length * 0.16, 70) * lift
    const own = over !== null && joins(edge, over.id)
    const touched = source.state !== null || target.state !== null
    const strength = own ? 1 : over !== null ? 0.14 : edge.fresh ? 0.95 : touched ? 0.7 : 0.45
    const color = mix(edge.fresh ? LIT.added : own ? textInk : mix(textInk, edgeInk, 0.35), base, strength)
    const arc: Spot[] = []
    for (let n = 0; n <= 18; n++) {
      const t = n / 18
      const along = clear + (length - clear * 2) * t
      arc.push(place({ x: from.x + (way.x / length) * along, y: from.y + (way.y / length) * along }, tall(source) + (tall(target) - tall(source)) * t + arch * 4 * t * (1 - t)))
    }
    for (let n = 0; n < 18; n++) {
      const a = arc[n]
      const b = arc[n + 1]
      if (a && b) {
        surface.stroke(a, b, color, false)
      }
    }
    const end = arc[18]
    const before = arc[17]
    if (end && before) {
      const span = Math.hypot(end.x - before.x, end.y - before.y) || 1
      const along = { x: ((end.x - before.x) / span) * 3.4 * dot, y: ((end.y - before.y) / span) * 3.4 * dot }
      surface.stroke(end, { x: end.x - along.x - along.y * 0.7, y: end.y - along.y + along.x * 0.7 }, color, false)
      surface.stroke(end, { x: end.x - along.x + along.y * 0.7, y: end.y - along.y - along.x * 0.7 }, color, false)
    }
    const middle = arc[9]
    if (middle && edge.label !== "" && (own || (edge.fresh && over === null))) {
      said.push({ at: middle, label: edge.label, color })
    }
  }
  if (pixels) {
    if (!state.image) {
      const made = painting()
      state.image = createImage(made.pixels, made.width, made.height)
    }
    drawImage(frame, rect, state.image)
  } else {
    compose(frame, rect, base)
  }

  // Names go on last, the ones that matter first, and one that would sit on another is left for a closer look.
  const all = state.names ?? nodes.length <= 24
  const named = nodes
    .filter((node) => all || node.state !== null || over?.id === node.id)
    .sort((a, b) => Number(over?.id !== a.id) - Number(over?.id !== b.id) || Number(!near(a.id)) - Number(!near(b.id)) || Number(a.state === null) - Number(b.state === null))
  const taken: Rect[] = []
  const free = (spot: Rect) => !taken.some((other) => spot.x < other.x + other.columns + 1 && other.x < spot.x + spot.columns + 1 && spot.y === other.y)
  const write = (middle: number, row: number, value: string, style: Parameters<typeof text>[4], always: boolean) => {
    const label = truncate(value, Math.min(24, rect.columns), "…")
    const wide = widthOf(label)
    const x = Math.max(rect.x, Math.min(rect.x + rect.columns - wide, Math.round(middle - wide / 2)))
    const spot = { x, y: row, columns: wide, rows: 1 }
    if (row < rect.y || row >= rect.y + rect.rows || (!always && !free(spot))) {
      return
    }
    taken.push(spot)
    text(frame, x, row, label, style, rect)
  }
  for (const node of named) {
    const on = near(node.id)
    const here = over?.id === node.id
    const head = place(spotOf(node.id), tall(node))
    // How far above its middle a top reaches on the screen: a square's far corner, a store's rim.
    const reach = (node.form === "store" ? HALF * 1.05 : HALF * (Math.abs(sin) + Math.abs(cos))) * squash * scale
    const row = rect.y + Math.floor((head.y - reach) / unit.y) - 1
    const strong = here || node.state !== null
    write(rect.x + head.x / unit.x, row, node.label, { fg: on ? (strong ? palette.strong : palette.muted) : palette.faint, bold: strong && on }, here)
  }
  for (const one of said) {
    write(rect.x + one.at.x / unit.x, rect.y + Math.floor(one.at.y / unit.y) - 1, one.label, { fg: `#${one.color.toString(16).padStart(6, "0")}`, italic: true }, false)
  }
}

export { type Camera, createMapState, drawMap, HOME, inPixels, isHome, type MapState, painting }
