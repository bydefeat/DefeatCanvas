import { DefeatError, defaultNet, guardedFetch, type NetPolicy } from "@bydefeat/defeatscript"

/** Bytes shared by several caches: an entry added to one may evict the oldest entries of the others. */
interface Pool {
  readonly max: number
  used: number
  readonly members: LRU<unknown>[]
}

export class LRU<V> {
  private readonly map = new Map<string, { value: V; size: number; expires: number }>()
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

export const probeSize = (b: Uint8Array): { type: string; width: number; height: number } | undefined => {
  const be16 = (p: number) => ((b[p] as number) << 8) | (b[p + 1] as number)
  const le16 = (p: number) => (b[p] as number) | ((b[p + 1] as number) << 8)
  const be32 = (p: number) => be16(p) * 65536 + be16(p + 2)
  const ascii = (p: number, n: number) => String.fromCharCode(...b.subarray(p, p + n))
  if (b[0] === 0x89 && ascii(1, 3) === "PNG") return { type: "png", width: be32(16), height: be32(20) }
  if (ascii(0, 3) === "GIF") return { type: "gif", width: le16(6), height: le16(8) }
  if (ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") {
    const kind = ascii(12, 4)
    if (kind === "VP8X")
      return {
        type: "webp",
        width: 1 + (le16(24) | ((b[26] as number) << 16)),
        height: 1 + (le16(27) | ((b[29] as number) << 16)),
      }
    if (kind === "VP8L") {
      const bits = (b[21] as number) | ((b[22] as number) << 8) | ((b[23] as number) << 16) | ((b[24] as number) << 24)
      return { type: "webp", width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }
    }
    return { type: "webp", width: le16(26) & 0x3fff, height: le16(28) & 0x3fff }
  }
  if (b[0] === 0xff && b[1] === 0xd8) return jpegSize(b)
  if (ascii(4, 8) === "ftypavif" || ascii(4, 8) === "ftypavis") return { type: "avif", width: 0, height: 0 }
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
