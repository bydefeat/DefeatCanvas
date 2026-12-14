import { DefeatError, defaultNet, guardedFetch, type NetPolicy } from "@bydefeat/defeatscript"

export class LRU<V> {
  private readonly map = new Map<string, { value: V; size: number; expires: number }>()
  private total = 0
  readonly maxSize: number
  readonly ttl: number

  constructor(maxSize: number, ttl: number) {
    this.maxSize = maxSize
    this.ttl = ttl
  }

  get(key: string): V | undefined {
    const e = this.map.get(key)
    if (!e) return undefined
    this.map.delete(key)
    if (e.expires <= Date.now()) {
      this.total -= e.size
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
    for (const [k, e] of this.map) {
      if (this.total <= this.maxSize) break
      this.map.delete(k)
      this.total -= e.size
    }
  }

  delete(key: string): boolean {
    const e = this.map.get(key)
    if (e) this.total -= e.size
    return this.map.delete(key)
  }

  clear(): void {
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
  if (b[0] === 0xff && b[1] === 0xd8) {
    for (let p = 2; p + 9 < b.length; ) {
      if (b[p] !== 0xff) return undefined
      const marker = b[p + 1] as number
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc)
        return { type: "jpeg", width: be16(p + 7), height: be16(p + 5) }
      p += 2 + be16(p + 2)
    }
    return undefined
  }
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
