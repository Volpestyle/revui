// Reads a PNG into the pixels `createImage` takes, so a screenshot or a diagram shows beside the code.
// Anything it cannot read (another format, an interlaced file) is left to the `o` key.

import { inflateSync } from "node:zlib"

interface Pixels {
  pixels: Uint8Array
  width: number
  height: number
}

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
/** The widest an image is kept: wider ones are scaled down before the terminal gets them. */
const WIDEST = 1400

function paeth(a: number, b: number, c: number) {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c
}

function decodePng(file: Uint8Array): Pixels | null {
  if (file.length < 33 || SIGNATURE.some((byte, index) => file[index] !== byte)) {
    return null
  }
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength)
  let width = 0
  let height = 0
  let depth = 0
  let type = 0
  let interlace = 0
  let palette: Uint8Array | null = null
  let alphas: Uint8Array | null = null
  const data: Uint8Array[] = []
  for (let at = 8; at + 12 <= file.length; ) {
    const size = view.getUint32(at)
    const name = String.fromCharCode(file[at + 4] ?? 0, file[at + 5] ?? 0, file[at + 6] ?? 0, file[at + 7] ?? 0)
    const body = file.subarray(at + 8, at + 8 + size)
    if (name === "IHDR") {
      width = view.getUint32(at + 8)
      height = view.getUint32(at + 12)
      depth = body[8] ?? 0
      type = body[9] ?? 0
      interlace = body[12] ?? 0
    } else if (name === "PLTE") {
      palette = body
    } else if (name === "tRNS") {
      alphas = body
    } else if (name === "IDAT") {
      data.push(body)
    } else if (name === "IEND") {
      break
    }
    at += 12 + size
  }
  const channels = [1, 0, 3, 1, 2, 0, 4][type] ?? 0
  if (!width || !height || !channels || interlace !== 0 || width * height > 64_000_000) {
    return null
  }
  if (depth !== 8 && depth !== 16 && !(depth < 8 && (type === 0 || type === 3))) {
    return null
  }
  let raw: Uint8Array
  try {
    raw = inflateSync(Buffer.concat(data))
  } catch {
    return null
  }
  const bitsPerPixel = channels * depth
  const bytesPerPixel = Math.max(1, bitsPerPixel >> 3)
  const stride = Math.ceil((width * bitsPerPixel) / 8)
  if (raw.length < (stride + 1) * height) {
    return null
  }
  // Undo each row's filter in place.
  const rows = new Uint8Array(stride * height)
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)] ?? 0
    const from = y * (stride + 1) + 1
    const to = y * stride
    for (let x = 0; x < stride; x++) {
      const left = x >= bytesPerPixel ? (rows[to + x - bytesPerPixel] ?? 0) : 0
      const up = y > 0 ? (rows[to + x - stride] ?? 0) : 0
      const corner = y > 0 && x >= bytesPerPixel ? (rows[to + x - stride - bytesPerPixel] ?? 0) : 0
      const value = raw[from + x] ?? 0
      const predicted = filter === 1 ? left : filter === 2 ? up : filter === 3 ? (left + up) >> 1 : filter === 4 ? paeth(left, up, corner) : 0
      rows[to + x] = (value + predicted) & 0xff
    }
  }
  // Scale down by a whole factor while reading, so a 4K screenshot is not sent whole.
  const factor = Math.max(1, Math.ceil(width / WIDEST))
  const outWidth = Math.floor(width / factor)
  const outHeight = Math.floor(height / factor)
  if (!outWidth || !outHeight) {
    return null
  }
  const pixels = new Uint8Array(outWidth * outHeight * 4)
  const step = depth === 16 ? 2 : 1
  const sample = (x: number, y: number, into: number[]) => {
    const row = y * stride
    if (depth < 8) {
      const bit = x * depth
      const value = ((rows[row + (bit >> 3)] ?? 0) >> (8 - depth - (bit & 7))) & ((1 << depth) - 1)
      if (type === 3) {
        into[0] = palette?.[value * 3] ?? 0
        into[1] = palette?.[value * 3 + 1] ?? 0
        into[2] = palette?.[value * 3 + 2] ?? 0
        into[3] = alphas?.[value] ?? 255
      } else {
        const grey = Math.round((value * 255) / ((1 << depth) - 1))
        into[0] = into[1] = into[2] = grey
        into[3] = 255
      }
      return
    }
    const at = row + x * channels * step
    const channel = (index: number) => rows[at + index * step] ?? 0
    if (type === 3) {
      const value = channel(0)
      into[0] = palette?.[value * 3] ?? 0
      into[1] = palette?.[value * 3 + 1] ?? 0
      into[2] = palette?.[value * 3 + 2] ?? 0
      into[3] = alphas?.[value] ?? 255
    } else if (type === 0 || type === 4) {
      into[0] = into[1] = into[2] = channel(0)
      into[3] = type === 4 ? channel(1) : 255
    } else {
      into[0] = channel(0)
      into[1] = channel(1)
      into[2] = channel(2)
      into[3] = type === 6 ? channel(3) : 255
    }
  }
  const one = [0, 0, 0, 0]
  for (let y = 0; y < outHeight; y++) {
    for (let x = 0; x < outWidth; x++) {
      let red = 0
      let green = 0
      let blue = 0
      let alpha = 0
      for (let dy = 0; dy < factor; dy++) {
        for (let dx = 0; dx < factor; dx++) {
          sample(x * factor + dx, y * factor + dy, one)
          red += one[0] ?? 0
          green += one[1] ?? 0
          blue += one[2] ?? 0
          alpha += one[3] ?? 0
        }
      }
      const count = factor * factor
      const at = (y * outWidth + x) * 4
      pixels[at] = red / count
      pixels[at + 1] = green / count
      pixels[at + 2] = blue / count
      pixels[at + 3] = alpha / count
    }
  }
  return { pixels, width: outWidth, height: outHeight }
}

export { decodePng, type Pixels }
