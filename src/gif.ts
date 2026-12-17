import { GifEncoder } from "@napi-rs/canvas"

export interface GifFrame {
  data: Uint8ClampedArray
  delay: number
}

export interface DecodedGif {
  width: number
  height: number
  loops: number
  frames: GifFrame[]
}

const lzw = (bytes: Uint8Array, minSize: number, pixels: number): Uint8Array => {
  const out = new Uint8Array(pixels)
  const clear = 1 << minSize
  const end = clear + 1
  const prefix = new Uint16Array(4096)
  const suffix = new Uint8Array(4096)
  const first = new Uint8Array(4096)
  const stack = new Uint8Array(4097)
  for (let i = 0; i < clear; i++) {
    suffix[i] = i
    first[i] = i
  }
  let size = minSize + 1
  let next = clear + 2
  let prev = -1
  let bits = 0
  let acc = 0
  let o = 0
  for (let i = 0; (i < bytes.length || bits >= size) && o < pixels; ) {
    if (bits < size) {
      acc |= (bytes[i++] as number) << bits
      bits += 8
      continue
    }
    const code = acc & ((1 << size) - 1)
    acc >>>= size
    bits -= size
    if (code === clear) {
      size = minSize + 1
      next = clear + 2
      prev = -1
      continue
    }
    if (code === end || code > next || (prev === -1 && code >= clear)) break
    let c = code
    let sp = 0
    if (prev === -1) {
      out[o++] = suffix[c] as number
      prev = c
      continue
    }
    if (c >= next) {
      stack[sp++] = first[prev] as number
      c = prev
    }
    while (c >= clear) {
      stack[sp++] = suffix[c] as number
      c = prefix[c] as number
    }
    stack[sp++] = c
    if (next < 4096) {
      prefix[next] = prev
      suffix[next] = c
      first[next] = first[prev] as number
      next++
      if (next === 1 << size && size < 12) size++
    }
    while (sp > 0 && o < pixels) out[o++] = stack[--sp] as number
    prev = code
  }
  return out
}

export const decodeGif = (buf: Uint8Array, maxFrames = Number.POSITIVE_INFINITY): DecodedGif => {
  const sig = String.fromCharCode(...buf.subarray(0, 6))
  if (sig !== "GIF87a" && sig !== "GIF89a") throw new Error("Not a GIF")
  const u16 = (p: number) => (buf[p] as number) | ((buf[p + 1] as number) << 8)
  const width = u16(6)
  const height = u16(8)
  const flags = buf[10] as number
  let pos = 13
  const table = (count: number) => {
    const t = buf.subarray(pos, pos + count * 3)
    pos += count * 3
    return t
  }
  const global = flags & 0x80 ? table(2 << (flags & 7)) : undefined
  const canvas = new Uint8ClampedArray(width * height * 4)
  const frames: GifFrame[] = []
  let loops = 1
  let delay = 0
  let transparent = -1
  let disposal = 0
  const blocks = () => {
    const parts: Uint8Array[] = []
    let total = 0
    for (let n = buf[pos++] as number; n; n = buf[pos++] as number) {
      parts.push(buf.subarray(pos, pos + n))
      total += n
      pos += n
    }
    const all = new Uint8Array(total)
    let o = 0
    for (const p of parts) {
      all.set(p, o)
      o += p.length
    }
    return all
  }
  while (pos < buf.length && frames.length < maxFrames) {
    const kind = buf[pos++]
    if (kind === 0x3b) break
    if (kind === 0x21) {
      const label = buf[pos++]
      const data = blocks()
      if (label === 0xf9 && data.length >= 4) {
        disposal = ((data[0] as number) >> 2) & 7
        delay = ((data[1] as number) | ((data[2] as number) << 8)) * 10
        transparent = (data[0] as number) & 1 ? (data[3] as number) : -1
      } else if (label === 0xff && data.length >= 14 && String.fromCharCode(...data.subarray(0, 8)) === "NETSCAPE")
        loops = (data[12] as number) | ((data[13] as number) << 8)
      continue
    }
    if (kind !== 0x2c) throw new Error("Corrupt GIF")
    const left = u16(pos)
    const top = u16(pos + 2)
    const w = u16(pos + 4)
    const h = u16(pos + 6)
    const f = buf[pos + 8] as number
    pos += 9
    const palette = f & 0x80 ? table(2 << (f & 7)) : global
    if (w * h > width * height) throw new Error("Corrupt GIF: frame larger than the image")
    const minSize = buf[pos++] as number
    if (minSize < 1 || minSize > 11) throw new Error(`Corrupt GIF: LZW code size ${minSize}`)
    const indices = lzw(blocks(), minSize, w * h)
    const before = disposal === 3 ? canvas.slice() : undefined
    const rows = Array.from({ length: h }, (_, i) => i)
    const order =
      f & 0x40
        ? [
            ...rows.filter((r) => r % 8 === 0),
            ...rows.filter((r) => r % 8 === 4),
            ...rows.filter((r) => r % 4 === 2),
            ...rows.filter((r) => r % 2 === 1),
          ]
        : rows
    for (let row = 0; row < h; row++) {
      const y = top + (order[row] as number)
      if (y >= height) continue
      for (let x = 0; x < w; x++) {
        const idx = indices[row * w + x] as number
        if (idx === transparent || left + x >= width || !palette) continue
        const o = (y * width + left + x) * 4
        canvas[o] = palette[idx * 3] as number
        canvas[o + 1] = palette[idx * 3 + 1] as number
        canvas[o + 2] = palette[idx * 3 + 2] as number
        canvas[o + 3] = 255
      }
    }
    frames.push({ data: canvas.slice(), delay })
    if (disposal === 2)
      for (let y = top; y < Math.min(top + h, height); y++)
        canvas.fill(0, (y * width + left) * 4, (y * width + Math.min(left + w, width)) * 4)
    else if (before) canvas.set(before)
    delay = 0
    transparent = -1
    disposal = 0
  }
  return { width, height, loops, frames }
}

export interface GifJob {
  width: number
  height: number
  repeat: number
  frames: { data: Uint8Array; delay: number }[]
}

export const encodeGif = ({ width, height, repeat, frames }: GifJob): Uint8Array => {
  const enc = new GifEncoder(width, height, { repeat, quality: 10 })
  for (const f of frames) enc.addFrame(f.data, width, height, { delay: f.delay })
  return enc.finish()
}
