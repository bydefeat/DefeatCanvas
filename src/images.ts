import { DefeatError, defaultNet, guardedFetch, type NetPolicy } from "@bydefeat/defeatscript"

/** Bytes shared by several caches: an entry added to one may evict the oldest entries of the others. */
interface Pool {
  readonly max: number
  used: number
  readonly members: LRU<unknown>[]
}

export class LRU<V> {
  /** `owners`: who loaded the entry (see own), so one of them can drop it without taking it from the others. */
  private readonly map = new Map<string, { value: V; size: number; expires: number; owners?: Set<string> }>()
  private total = 0
  private readonly pool: Pool
  readonly maxSize: number
  readonly ttl: number

  /** `share`: another cache whose byte budget this one shares, so both together stay under its maxSize. */
  constructor(maxSize: number, ttl: number, share?: LRU<unknown>) {
    this.pool = share ? share.pool : { max: maxSize, used: 0, members: [] }
    this.pool.members.push(this as LRU<unknown>)
    this.maxSize = this.pool.max
    this.ttl = ttl
  }

  get(key: string): V | undefined {
    const e = this.map.get(key)
    if (!e) return undefined
    this.map.delete(key)
    if (e.expires <= Date.now()) {
      this.total -= e.size
      this.pool.used -= e.size
      return undefined
    }
    this.map.set(key, e)
    return e.value
  }

  set(key: string, value: V, size = 1): void {
    this.delete(key)
    if (size > this.maxSize) return
    this.map.set(key, { value, size, expires: Date.now() + this.ttl })
    this.total += size
    this.pool.used += size
    // the oldest entries of this cache go first, then those of the caches sharing its budget
    for (const c of [this as LRU<unknown>, ...this.pool.members.filter((m) => m !== this)])
      while (this.pool.used > this.pool.max && c.evict(c === this ? key : undefined));
  }

  /** Drops the oldest entry other than `keep`; false when there is none. */
  private evict(keep?: string): boolean {
    for (const [k, e] of this.map) {
      if (k === keep) continue
      this.map.delete(k)
      this.total -= e.size
      this.pool.used -= e.size
      return true
    }
    return false
  }

  delete(key: string): boolean {
    const e = this.map.get(key)
    if (e) {
      this.total -= e.size
      this.pool.used -= e.size
    }
    return this.map.delete(key)
  }

  /** Records that `owner` loaded or used the entry under `key` (if there is one). */
  own(key: string, owner: string): void {
    const e = this.map.get(key)
    if (!e) return
    e.owners ??= new Set()
    e.owners.add(owner)
  }

  /**
   * Drops `owner`'s hold on an entry: the entry itself goes once no one else loaded it. True when `owner`
   * held it. An entry no one owns (made without own) is kept: it is not `owner`'s to drop.
   */
  disown(key: string, owner: string): boolean {
    const e = this.map.get(key)
    if (!e?.owners?.delete(owner)) return false
    if (!e.owners.size) this.delete(key)
    return true
  }

  /** disown for every entry `owner` holds. */
  disownAll(owner: string): void {
    for (const [key, e] of [...this.map]) if (e.owners?.has(owner)) this.disown(key, owner)
  }

  clear(): void {
    this.pool.used -= this.total
    this.map.clear()
    this.total = 0
  }

  get size(): number {
    return this.total
  }

  get count(): number {
    return this.map.size
  }
}

/**
 * The size of a JPEG, read the way libjpeg (Skia's decoder) reads its markers: fill bytes, markers without
 * a length (TEM, RST), segments skipped by their length and the entropy-coded data after each SOS. Anything
 * libjpeg would read differently (bytes where a marker belongs, a second SOI, no SOF before the first SOS)
 * is refused, and so is a file with more than one SOF: the size checked must be the size decoded.
 */
const jpegSize = (b: Uint8Array): { type: string; width: number; height: number } | undefined => {
  const be16 = (p: number) => ((b[p] as number) << 8) | (b[p + 1] as number)
  let size: { width: number; height: number } | undefined
  let p = 2
  while (p < b.length) {
    if (b[p] !== 0xff) return undefined
    while (b[p] === 0xff) p++
    const marker = b[p++]
    if (marker === undefined) break
    // TEM and RSTn stand alone
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
    // a stuffed zero outside entropy-coded data, or a second SOI
    if (marker === 0x00 || marker === 0xd8) return undefined
    if (marker === 0xd9) break
    if (p + 2 > b.length) break
    const length = be16(p)
    if (length < 2) return undefined
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xcc) {
      if (size || length < 8 || p + 7 > b.length) return undefined
      size = { height: be16(p + 3), width: be16(p + 5) }
      // a height of 0 is given later (DNL): the size cannot be known from the header
      if (!size.width || !size.height) return undefined
    }
    p += length
    if (marker !== 0xda) continue
    if (!size) return undefined
    // entropy-coded data runs to the next marker: FF 00 is a data byte and RSTn sits inside the data
    for (;;) {
      const q = b.indexOf(0xff, p)
      if (q < 0 || q + 1 >= b.length) {
        p = b.length
        break
      }
      const next = b[q + 1] as number
      if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) p = q + 2
      else if (next === 0xff) p = q + 1
      else {
        p = q
        break
      }
    }
  }
  return size && { type: "jpeg", ...size }
}

type Box = { type: string; body: number; end: number }

/**
 * The boxes of an ISO BMFF (HEIF, AVIF) file between `start` and `end`; undefined when one runs past its
 * parent, is shorter than its header or leaves bytes that are not a box: a file read differently here and
 * by the decoder could hide a box from us. A size of 0 (to the end of the file) is for top-level boxes.
 */
const boxes = (b: Uint8Array, start: number, end: number, top = false): Box[] | undefined => {
  const be32 = (p: number) => new DataView(b.buffer, b.byteOffset).getUint32(p)
  const out: Box[] = []
  for (let p = start; p < end; ) {
    if (p + 8 > end) return undefined
    let size = be32(p)
    let head = 8
    if (size === 1) {
      if (p + 16 > end) return undefined
      size = be32(p + 8) * 2 ** 32 + be32(p + 12)
      head = 16
    } else if (size === 0) {
      if (!top) return undefined
      size = end - p
    }
    if (size < head || p + size > end) return undefined
    out.push({ type: String.fromCharCode(...b.subarray(p + 4, p + 8)), body: p + head, end: p + size })
    p += size
  }
  return out
}

/**
 * The size of an AVIF file, from the brands of its `ftyp` box: undefined when it is not one. The decoder
 * sizes an image from its `ispe` property (meta > iprp > ipco > ispe) and an image sequence from its track's
 * sample entry (moov > trak > mdia > minf > stbl > stsd > av01), so every one of them is read and the largest
 * width and height are the size: a small `ispe` cannot hide a larger image, a thumbnail or a track. A file
 * with none of them, a zero size or boxes that do not nest is given a size of 0, which decode refuses.
 */
const avifSize = (b: Uint8Array): { type: string; width: number; height: number } | undefined => {
  const be16 = (p: number) => ((b[p] as number) << 8) | (b[p + 1] as number)
  const be32 = (p: number) => be16(p) * 65536 + be16(p + 2)
  const ascii = (p: number, n: number) => String.fromCharCode(...b.subarray(p, p + n))
  if (ascii(4, 4) !== "ftyp") return undefined
  const top = boxes(b, 0, b.length, true)
  const ftyp = top?.[0]
  // without a box structure, the brands are read from the header's own length
  const end = ftyp?.type === "ftyp" ? ftyp.end : Math.min(b.length, be32(0))
  const brands: string[] = []
  // the major brand, then (after the minor version) the compatible ones
  for (let p = 8; p + 4 <= end; p += p === 8 ? 8 : 4) brands.push(ascii(p, 4))
  if (!brands.some((x) => x === "avif" || x === "avis")) return undefined
  const none = { type: "avif", width: 0, height: 0 }
  if (!top || ftyp?.type !== "ftyp") return none
  let width = 0
  let height = 0
  let bad = false
  const take = (w: number, h: number) => {
    if (!w || !h) bad = true
    width = Math.max(width, w)
    height = Math.max(height, h)
  }
  const inside = (box: Box, skip = 0) => {
    const kids = box.body + skip <= box.end ? boxes(b, box.body + skip, box.end) : undefined
    if (!kids) bad = true
    return kids ?? []
  }
  const named = (list: Box[], type: string) => list.filter((x) => x.type === type)
  // meta and stsd are full boxes: a version and flags (and stsd an entry count) come before their boxes
  for (const meta of named(top, "meta"))
    for (const iprp of named(inside(meta, 4), "iprp"))
      for (const ipco of named(inside(iprp), "ipco"))
        for (const ispe of named(inside(ipco), "ispe")) {
          if (ispe.end - ispe.body < 12) bad = true
          else take(be32(ispe.body + 4), be32(ispe.body + 8))
        }
  for (const moov of named(top, "moov"))
    for (const trak of named(inside(moov), "trak"))
      for (const mdia of named(inside(trak), "mdia"))
        for (const minf of named(inside(mdia), "minf"))
          for (const stbl of named(inside(minf), "stbl"))
            for (const stsd of named(inside(stbl), "stsd"))
              for (const entry of named(inside(stsd, 8), "av01")) {
                if (entry.end - entry.body < 28) bad = true
                else take(be16(entry.body + 24), be16(entry.body + 26))
              }
  return bad || !width ? none : { type: "avif", width, height }
}

export const probeSize = (b: Uint8Array): { type: string; width: number; height: number } | undefined => {
  const be16 = (p: number) => ((b[p] as number) << 8) | (b[p + 1] as number)
  const le16 = (p: number) => (b[p] as number) | ((b[p + 1] as number) << 8)
  const be32 = (p: number) => be16(p) * 65536 + be16(p + 2)
  const ascii = (p: number, n: number) => String.fromCharCode(...b.subarray(p, p + n))
  // a format, or a WebP chunk, whose size is not read here is refused (or given a size of 0, which decode
  // refuses) rather than handed to a decoder that would size it on its own: BMP and ICO, which Skia
  // decodes, are not supported for that reason
  if (b[0] === 0x89 && ascii(1, 3) === "PNG")
    return {
      type: "png",
      ...(ascii(12, 4) === "IHDR" ? { width: be32(16), height: be32(20) } : { width: 0, height: 0 }),
    }
  if (ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a") return { type: "gif", width: le16(6), height: le16(8) }
  if (ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") {
    const kind = ascii(12, 4)
    if (kind === "VP8X")
      return {
        type: "webp",
        width: 1 + (le16(24) | ((b[26] as number) << 16)),
        height: 1 + (le16(27) | ((b[29] as number) << 16)),
      }
    if (kind === "VP8L" && b[20] === 0x2f) {
      const bits = (b[21] as number) | ((b[22] as number) << 8) | ((b[23] as number) << 16) | ((b[24] as number) << 24)
      return { type: "webp", width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }
    }
    // a lossy key frame: its start code, then the size
    if (kind === "VP8 " && b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a)
      return { type: "webp", width: le16(26) & 0x3fff, height: le16(28) & 0x3fff }
    return { type: "webp", width: 0, height: 0 }
  }
  if (b[0] === 0xff && b[1] === 0xd8) return jpegSize(b)
  const avif = avifSize(b)
  if (avif) return avif
  const head = new TextDecoder().decode(b.subarray(0, 512)).trimStart()
  if (head.startsWith("<svg") || (head.startsWith("<?xml") && head.includes("<svg")))
    return { type: "svg", width: 0, height: 0 }
  return undefined
}

export interface FetchLimits {
  timeout: number
  maxBytes: number
}

/**
 * Fetches an image or font through DefeatScript's network policy: private and local addresses are refused
 * (unless the client allows them), and every redirect hop is checked again, so a script cannot use the
 * canvas to reach the bot's own network.
 */
export const fetchBytes = async (
  url: string,
  limits: FetchLimits,
  accept?: (type: string) => boolean,
  net: NetPolicy = defaultNet,
): Promise<Uint8Array> => {
  if (!/^https?:\/\//i.test(url)) throw new DefeatError(`Only http(s) URLs can be fetched, got "${url}"`)
  const res = await guardedFetch(url, {}, { ...net, timeout: limits.timeout }).catch((e: Error) => {
    if (e instanceof DefeatError) throw e
    throw new DefeatError(
      e.name === "TimeoutError" ? `Fetching ${url} timed out` : `Could not fetch ${url}: ${e.message}`,
    )
  })
  if (!res.ok) throw new DefeatError(`Fetching ${url} failed with status ${res.status}`)
  const type = res.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? ""
  if (accept && type && !accept(type)) {
    await res.body?.cancel()
    throw new DefeatError(`${url} is not an image (content-type ${type})`)
  }
  const length = Number(res.headers.get("content-length") ?? 0)
  if (length > limits.maxBytes) {
    await res.body?.cancel()
    throw new DefeatError(`${url} is larger than ${limits.maxBytes} bytes`)
  }
  const chunks: Uint8Array[] = []
  let total = 0
  const reader = res.body?.getReader()
  while (reader) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.length
    if (total > limits.maxBytes) {
      await reader.cancel()
      throw new DefeatError(`${url} is larger than ${limits.maxBytes} bytes`)
    }
    chunks.push(value)
  }
  const out = new Uint8Array(total)
  let o = 0
  for (const c of chunks) {
    out.set(c, o)
    o += c.length
  }
  return out
}
