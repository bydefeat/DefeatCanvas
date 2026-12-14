import { Buffer } from "node:buffer"
import { createHash } from "node:crypto"
import { readFile, writeFile } from "node:fs/promises"
import { isAbsolute, relative, resolve } from "node:path"
import {
  arg,
  type Ctx,
  contextUser,
  currentTenant,
  DefeatError,
  defaultNet,
  defineExtension,
  defineFunction,
  discord,
  type Extension,
  type FunctionDef,
  type MaybePromise,
  type NetPolicy,
  tenantKey,
  then,
  type Value,
} from "@bydefeat/defeatscript"
import {
  type Canvas,
  createCanvas,
  DOMMatrix,
  GifEncoder,
  GlobalFonts,
  Image,
  LottieAnimation,
  Path2D,
  type SKRSContext2D,
} from "@napi-rs/canvas"
import { COLOR_FORMATS, formatColor, isColor, parseColor } from "@/color"
import { type DecodedGif, decodeGif } from "@/gif"
import { fetchBytes, LRU, probeSize } from "@/images"
import { escapeRich, fontString, type Layout, layout, parseRich } from "@/text"

export { formatColor, isColor, parseColor, toRGBA } from "@/color"
export { decodeGif } from "@/gif"
export { LRU, probeSize } from "@/images"
export { emojiCode, escapeRich, layout, parseRich } from "@/text"

export interface CanvasOptions {
  maxSize?: number
  maxFrames?: number
  maxImageBytes?: number
  maxImagePixels?: number
  fetchTimeout?: number
  cacheBytes?: number
  cacheTTL?: number
  keep?: number
  keepBytes?: number
  maxRunBytes?: number
  maxFonts?: number
  assets?: string
  emoji?: string | false
  cdn?: string
}

type Drawable = Image | Canvas
type Style = string | CanvasGradient | CanvasPattern
type Box = { x: number; y: number; w: number; h: number }

export interface Board {
  name: string
  canvas: Canvas
  ctx: SKRSContext2D
  frames: { data: Uint8Array; delay: number; width: number; height: number }[]
  loops: number
  /** Its key in CanvasEngine.kept while it is kept. */
  keptAs?: string
}

interface RunState {
  boards: Map<string, Board>
  current?: Board
  boxes: Map<string, Box>
  aliases: Map<string, string>
}

const MODES = ["fill", "stroke", "clear"] as const
const FORMATS = ["png", "jpeg", "jpg", "webp", "avif", "gif"] as const
type Format = (typeof FORMATS)[number]
const BLEND = [
  "source-over",
  "source-in",
  "source-out",
  "source-atop",
  "destination-over",
  "destination-in",
  "destination-out",
  "destination-atop",
  "lighter",
  "copy",
  "xor",
  "multiply",
  "screen",
  "overlay",
  "darken",
  "lighten",
  "color-dodge",
  "color-burn",
  "hard-light",
  "soft-light",
  "difference",
  "exclusion",
  "hue",
  "saturation",
  "color",
  "luminosity",
] as const
const RULES = ["nonzero", "evenodd"] as const
const ALIGN = ["left", "center", "right", "start", "end"] as const
const BASELINE = ["top", "hanging", "middle", "alphabetic", "ideographic", "bottom"] as const
const FITS = ["fill", "cover", "contain"] as const
const STATUS: { [k: string]: string } = { online: "#23a55a", idle: "#f0b232", dnd: "#f23f43", offline: "#80848e" }
/** DefeatScript's cap on array items: a pixel list longer than this could not be used anyway. */
const MAX_ITEMS = 1_000_000
/** Longest text $textBox, $drawText and $measureText take: layout and measuring cost grow with it. */
const MAX_TEXT = 20_000
/** Longest $textBox ellipsis: it is measured and drawn on the last line. */
const MAX_ELLIPSIS = 32
/** Largest $textBox font size in px. */
const MAX_FONT_SIZE = 2048
/** Distinct emoji images one $textBox loads; any more are drawn with fonts. */
const MAX_EMOJI = 64
/** How long an emoji image that failed to load is not tried again (ms). */
const EMOJI_RETRY = 60_000
/**
 * SVG that Skia would take seconds to draw: each <use> draws its target again, so a few levels of them
 * multiply into millions of shapes (and entity declarations could hide the <use> elements from this check).
 */
const SVG_REFUSED = /<(?:[\w.-]+:)?use[\s/>]|<!ENTITY/i
/**
 * Who registered each font family with $registerFont (lower case), across every engine of the process:
 * fonts are process-wide, so a family one bot's guild registered is hidden from the guilds of another.
 */
const fontOwners = new Map<string, string>()

/** A family name as fonts are matched: case and runs of whitespace do not count. */
const familyKey = (family: string) => family.replace(/\s+/g, " ").trim().toLowerCase()

/**
 * The families of a font string as Skia reads it back (fontOf): "bold 30px \"A B\", serif" gives A B and
 * serif. Skia has already resolved escapes, comments and spacing, and quotes every name with a space in it.
 */
const parsedFamilies = new Map<string, string[]>()
const cssFamilies = (font: string): string[] => {
  const cached = parsedFamilies.get(font)
  if (cached) return cached
  const list = /^[^"',]*?[\d.]+px\s+([\s\S]*)$/.exec(font)?.[1] ?? font
  const out: string[] = []
  for (const m of list.matchAll(/\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^,]+))\s*(?:,|$)/g)) {
    const name = m[1] ?? m[2] ?? m[3] ?? ""
    if (name.trim()) out.push(name.replace(/\\(.)/g, "$1").trim())
  }
  // measure asks for every word of a text box
  if (parsedFamilies.size > 10_000) parsedFamilies.clear()
  parsedFamilies.set(font, out)
  return out
}

/**
 * The text of an SVG that draws text, as its CSS reads it: CDATA markers dropped, character references and
 * CSS escapes decoded, comments made spaces, lower case and single spaces. A family named anywhere in it
 * (font-family, font, a <style> rule) can be found as a whole word; undefined for an SVG without text.
 */
const svgFontText = (svg: string): string | undefined => {
  if (!/<(?:[\w.-]+:)?(?:text|tspan|textpath)[\s/>]/i.test(svg)) return undefined
  const named: { [k: string]: string } = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }
  const char = (code: number) => (code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : " ")
  return svg
    .replace(/<!\[CDATA\[|\]\]>/g, "")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/&(?:#x([0-9a-f]+)|#(\d+)|(amp|lt|gt|quot|apos));/gi, (_, hex, dec, name) =>
      name ? (named[name.toLowerCase()] ?? " ") : char(hex ? Number.parseInt(hex, 16) : Number(dec)),
    )
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\\([0-9a-f]{1,6})\s?|\\([\s\S])/gi, (_, hex, c) => (hex ? char(Number.parseInt(hex, 16)) : c))
    .toLowerCase()
    .replace(/\s+/g, " ")
}

/** SVG images that draw text, with their svgFontText: checked again on each load, cached or not. */
const svgText = new WeakMap<object, string>()

/**
 * Generic CSS families and common system fonts: registering a font under one would change the text of every
 * script that uses it (installed families are refused too, see fontAllowed).
 */
const RESERVED_FONTS = new Set([
  "arial",
  "helvetica",
  "times",
  "times new roman",
  "courier",
  "courier new",
  "verdana",
  "georgia",
  "segoe ui",
  "roboto",
  "noto sans",
  "noto color emoji",
  "apple color emoji",
  "serif",
  "sans-serif",
  "monospace",
  "cursive",
  "fantasy",
  "system-ui",
  "ui-serif",
  "ui-sans-serif",
  "ui-monospace",
  "ui-rounded",
  "emoji",
  "math",
  "fangsong",
])
const TWEMOJI = "https://cdn.jsdelivr.net/gh/jdecked/twemoji@latest/assets/72x72/{code}.png"
const rad = (deg: number) => (deg * Math.PI) / 180
const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 })

const alias = (fn: FunctionDef, ...names: string[]): FunctionDef[] => [fn, ...names.map((name) => ({ ...fn, name }))]

const all = <T>(items: MaybePromise<T>[]): MaybePromise<T[]> =>
  items.some((i) => i instanceof Promise) ? Promise.all(items) : (items as T[])

const seq = (steps: (() => unknown)[], i = 0): MaybePromise<void> => {
  for (; i < steps.length; i++) {
    const r = (steps[i] as () => unknown)()
    if (r instanceof Promise) return r.then(() => seq(steps, i + 1))
  }
}

const settle = <T>(f: () => MaybePromise<T>): MaybePromise<T | undefined> => {
  try {
    const r = f()
    return r instanceof Promise ? r.catch(() => undefined) : r
  } catch {
    return undefined
  }
}

const named = (fn: string, list: readonly string[], allowed: readonly string[]): { [k: string]: string } => {
  const out: { [k: string]: string } = {}
  for (const item of list) {
    if (!item.trim()) continue
    const i = item.indexOf("=")
    const key = item.slice(0, i).trim()
    if (i < 1) throw new DefeatError(`${fn} expects key=value options, got "${item}"`)
    if (!allowed.includes(key))
      throw new DefeatError(`${fn}: unknown option "${key}", expected one of ${allowed.join(", ")}`)
    out[key] = item.slice(i + 1).trim()
  }
  return out
}

const numOpt = (fn: string, o: { [k: string]: string }, key: string, fallback: number): number => {
  const v = o[key]
  if (v === undefined || v === "") return fallback
  const n = Number(v)
  if (!Number.isFinite(n)) throw new DefeatError(`${fn}: option ${key} must be a number, got "${v}"`)
  return n
}

const radii = (v: string | number | undefined): number | number[] => {
  if (v === undefined || v === "") return 0
  // a negative radius is an error in roundRect, a negative size is not: treat both as no rounding
  if (typeof v === "number") return Math.max(0, v)
  const parts = v.split(/[\s,]+/).map(Number)
  if (parts.some((n) => !Number.isFinite(n))) throw new DefeatError(`Invalid radius "${v}"`)
  return parts.length === 1 ? Math.max(0, parts[0] as number) : parts.map((n) => Math.max(0, n))
}

const textLimit = (fn: string, text: string): string => {
  if (text.length > MAX_TEXT)
    throw new DefeatError(`${fn}: text is ${text.length} characters, the limit is ${MAX_TEXT}`)
  return text
}

/** The bytes of a data URI; %XX in a non-base64 one is a raw byte, as in a URL, not part of UTF-8 text. */
const dataURI = (src: string): Buffer => {
  const comma = src.indexOf(",")
  const body = src.slice(comma + 1)
  if (/;base64$/i.test(src.slice(0, comma))) return Buffer.from(body, "base64")
  return Buffer.concat(
    body
      .split(/(%[0-9a-f]{2})/i)
      .map((part, i) => (i % 2 ? Buffer.from([Number.parseInt(part.slice(1), 16)]) : Buffer.from(part))),
  )
}

const splitTop = (s: string) => {
  const out: string[] = []
  let depth = 0
  let cur = ""
  for (const ch of s) {
    if (ch === "(") depth++
    if (ch === ")") depth--
    if (ch === "," && depth === 0) {
      out.push(cur.trim())
      cur = ""
    } else cur += ch
  }
  if (cur.trim()) out.push(cur.trim())
  return out
}

const angle = (s: string): number | undefined => {
  const sides: { [k: string]: number } = {
    "to top": 0,
    "to right": 90,
    "to bottom": 180,
    "to left": 270,
    "to top right": 45,
    "to right top": 45,
    "to bottom right": 135,
    "to right bottom": 135,
    "to bottom left": 225,
    "to left bottom": 225,
    "to top left": 315,
    "to left top": 315,
  }
  const side = sides[s.toLowerCase().replace(/\s+/g, " ")]
  if (side !== undefined) return side
  const m = /^(-?[\d.]+)(deg|turn|rad)?$/.exec(s)
  if (!m) return undefined
  const n = Number(m[1])
  return m[2] === "turn" ? n * 360 : m[2] === "rad" ? (n * 180) / Math.PI : n
}

export const gradient = (c: SKRSContext2D, input: string, box: Box): CanvasGradient => {
  const kind = input.slice(0, input.indexOf("-gradient(")).toLowerCase()
  const parts = splitTop(input.slice(input.indexOf("(") + 1, input.lastIndexOf(")")))
  const cx = box.x + box.w / 2
  const cy = box.y + box.h / 2
  let g: CanvasGradient
  let first = parts[0] ?? ""
  if (kind === "linear") {
    const a = angle(first)
    if (a !== undefined) parts.shift()
    const t = rad(a ?? 180)
    const half = (Math.abs(box.w * Math.sin(t)) + Math.abs(box.h * Math.cos(t))) / 2
    const dx = Math.sin(t) * half
    const dy = -Math.cos(t) * half
    g = c.createLinearGradient(cx - dx, cy - dy, cx + dx, cy + dy)
  } else if (kind === "radial") {
    if (/^(circle|ellipse|closest|farthest)/i.test(first)) parts.shift()
    g = c.createRadialGradient(cx, cy, 0, cx, cy, Math.hypot(box.w, box.h) / 2)
  } else if (kind === "conic") {
    const m = /^from\s+(.+)$/i.exec(first)
    if (m) parts.shift()
    g = c.createConicGradient(rad((angle(m?.[1] ?? "0") ?? 0) - 90), cx, cy)
  } else throw new DefeatError(`Unknown gradient "${input}"`)
  if (parts.length < 2) throw new DefeatError(`A gradient needs at least two colours: "${input}"`)
  parts.forEach((p, i) => {
    const m = /^(.*?)(?:\s+(-?[\d.]+)%?)?$/.exec(p) as RegExpExecArray
    first = m[1] ?? p
    const at = m[2] !== undefined ? Number(m[2]) / 100 : i / (parts.length - 1)
    g.addColorStop(Math.min(1, Math.max(0, at)), parseColor(first))
  })
  return g
}

/**
 * A colour as $textBox markup takes it (#hex or rgba(...)): Discord ints and bare hex are not tags, and a
 * gradient or pattern is not a colour, so it gives its first colour stop or the fallback.
 */
const markupColor = (style: string, fallback: string): string => {
  const s = style.trim()
  if (isColor(s)) return parseColor(s)
  const g = /^(?:linear|radial|conic)-gradient\(([\s\S]*)\)$/i.exec(s)
  for (const part of g ? splitTop(g[1] as string) : []) {
    const c = /^(.*?)(?:\s+-?[\d.]+%?)?$/.exec(part)?.[1] ?? part
    if (isColor(c)) return parseColor(c)
  }
  return fallback
}

const isStyle = (s: string) => /^(linear|radial|conic)-gradient\(|^pattern\(/i.test(s.trim()) || isColor(s)

export class CanvasEngine {
  readonly options: Required<Omit<CanvasOptions, "assets">> & { assets?: string }
  readonly images: LRU<Drawable>
  readonly gifs: LRU<DecodedGif>
  /** Kept canvases by keptKey: under a sandbox each guild has its own names. */
  readonly kept = new Map<string, Board>()
  /**
   * Families $registerFont registered through this engine, lower case, each with who registered it (its
   * guild under a sandbox): no one else may register a font under it.
   */
  readonly fonts = new Map<string, string>()
  /** Fonts this engine registered, each one held by the process for good. */
  private registered = 0
  private readonly inflight = new Map<string, Promise<unknown>>()
  /** Keyed by the run's network policy object, which DefeatScript makes for each run and its forks share. */
  private readonly runs = new WeakMap<object, RunState>()
  private readonly measurer = createCanvas(1, 1).getContext("2d")
  private readonly widths = new Map<string, number>()
  /** Font strings as the measuring context reads them back (an invalid one: undefined). */
  private readonly effective = new Map<string, string | undefined>()
  /** Emoji images that failed to load, not tried again for a while. */
  private readonly failedEmoji: LRU<true>

  constructor(options: CanvasOptions = {}) {
    this.options = {
      maxSize: 4096,
      maxFrames: 300,
      maxImageBytes: 10 * 1024 * 1024,
      maxImagePixels: 4096 * 4096,
      fetchTimeout: 10_000,
      cacheBytes: 256 * 1024 * 1024,
      cacheTTL: 10 * 60_000,
      keep: 32,
      keepBytes: 256 * 1024 * 1024,
      maxRunBytes: 512 * 1024 * 1024,
      maxFonts: 64,
      emoji: TWEMOJI,
      cdn: "https://cdn.discordapp.com",
      ...options,
      assets: options.assets ? resolve(options.assets) : undefined,
    }
    // decoded images and GIFs share one budget of cacheBytes
    this.images = new LRU(this.options.cacheBytes, this.options.cacheTTL)
    this.gifs = new LRU<DecodedGif>(this.options.cacheBytes, this.options.cacheTTL, this.images as LRU<unknown>)
    this.failedEmoji = new LRU(10_000, EMOJI_RETRY)
  }

  /**
   * The canvases, boxes and image names of a run. Code a run starts and does not wait for ($async, timers,
   * collectors, socket events) runs in a forked context: it shares the run's state and its byte budget,
   * or a loop of $async could hold maxRunBytes for each fork. Forks share the run's network policy
   * object (each run gets its own); a context with the process-wide default has no run to share with.
   */
  run(ctx: Ctx): RunState {
    const key: object = ctx.env.net && ctx.env.net !== defaultNet ? ctx.env.net : ctx
    let s = this.runs.get(key)
    if (!s) {
      s = { boards: new Map(), boxes: new Map(), aliases: new Map() }
      this.runs.set(key, s)
    }
    return s
  }

  /** The name a kept canvas is stored under: under a sandbox, prefixed by the guild (or DM) of the run. */
  keptKey(name: string): string {
    const tenant = currentTenant()
    return tenant ? `${tenantKey(tenant)}\u0000${name}` : name
  }

  board(ctx: Ctx, name?: string): Board {
    const s = this.run(ctx)
    let b = name ? s.boards.get(name) : s.current
    if (!b && name) {
      b = this.kept.get(this.keptKey(name))
      // a kept canvas this run touches counts in its byte budget, as one it created would
      if (b) {
        this.budget(ctx, CanvasEngine.bytes(b))
        s.boards.set(name, b)
      }
    }
    if (!b) throw new DefeatError(name ? `No canvas named "${name}"` : "No canvas yet, call $createCanvas first")
    return b
  }

  size(w: number, h: number): void {
    const max = this.options.maxSize
    if (!Number.isInteger(w) || !Number.isInteger(h) || w < 1 || h < 1 || w > max || h > max)
      throw new DefeatError(`Canvas size must be whole numbers between 1 and ${max}, got ${w}x${h}`)
  }

  /** Bytes a canvas holds: its pixels and its GIF frames. */
  static bytes(b: Board): number {
    return b.canvas.width * b.canvas.height * 4 + b.frames.reduce((a, f) => a + f.data.length, 0)
  }

  /**
   * Refuses to allocate `extra` bytes when the run's canvases (pixels and frames) would exceed maxRunBytes,
   * so one script cannot take gigabytes with a loop of large canvases or frames.
   */
  budget(ctx: Ctx, extra: number, replacing?: Board): void {
    let used = extra
    for (const b of this.run(ctx).boards.values()) if (b !== replacing) used += CanvasEngine.bytes(b)
    if (used > this.options.maxRunBytes)
      throw new DefeatError(
        `Canvases of this run would use ${Math.ceil(used / 1048576)} MB, the limit is ${Math.floor(this.options.maxRunBytes / 1048576)} MB`,
      )
  }

  /** Keeps a canvas for later runs, dropping the oldest ones over the count and byte limits. */
  keep(b: Board): void {
    if (CanvasEngine.bytes(b) > this.options.keepBytes)
      throw new DefeatError(`Canvas "${b.name}" is too large to keep (limit ${this.options.keepBytes} bytes)`)
    const key = b.keptAs ?? this.keptKey(b.name)
    const old = this.kept.get(key)
    if (old && old !== b) old.keptAs = undefined
    this.kept.delete(key)
    this.kept.set(key, b)
    b.keptAs = key
    let total = 0
    for (const k of this.kept.values()) total += CanvasEngine.bytes(k)
    for (const [name, k] of this.kept) {
      if (this.kept.size <= this.options.keep && total <= this.options.keepBytes) break
      this.kept.delete(name)
      k.keptAs = undefined
      total -= CanvasEngine.bytes(k)
    }
  }

  /** Stops keeping a canvas. */
  unkeep(b: Board): void {
    if (b.keptAs && this.kept.get(b.keptAs) === b) this.kept.delete(b.keptAs)
    b.keptAs = undefined
  }

  /**
   * Checks that a canvas may grow by `extra` bytes (a resize or a GIF frame): the run's budget, and for a
   * kept canvas the keep limit, as the canvas stays kept with its new size.
   */
  grow(ctx: Ctx, b: Board, extra: number): void {
    this.budget(ctx, extra)
    if (b.keptAs && CanvasEngine.bytes(b) + extra > this.options.keepBytes)
      throw new DefeatError(
        `Kept canvas "${b.name}" would be too large to keep (limit ${this.options.keepBytes} bytes)`,
      )
  }

  /** After a kept canvas changed size: the other kept canvases still fit in keepBytes. */
  regrow(b: Board): void {
    if (b.keptAs && this.kept.get(b.keptAs) === b) this.keep(b)
  }

  create(ctx: Ctx, name: string, w: number, h: number): Board {
    this.size(w, h)
    this.budget(ctx, w * h * 4, this.run(ctx).boards.get(name))
    const canvas = createCanvas(w, h)
    const b: Board = { name, canvas, ctx: canvas.getContext("2d"), frames: [], loops: 0 }
    const s = this.run(ctx)
    s.boards.set(name, b)
    s.current = b
    return b
  }

  /**
   * The font a string selects, as Skia reads it, or undefined when Skia ignores it (an invalid font would
   * otherwise be measured with whichever font was set before, and cached so for everyone).
   */
  fontOf(font: string): string | undefined {
    if (this.effective.has(font)) return this.effective.get(font)
    const m = this.measurer
    m.font = "10px sans-serif"
    m.font = font
    let out: string | undefined = m.font
    if (out === "10px sans-serif") {
      m.font = "11px serif"
      m.font = font
      if (m.font === "11px serif") out = undefined
    }
    if (this.effective.size > 10_000) this.effective.clear()
    this.effective.set(font, out)
    return out
  }

  measure = (text: string, font: string): number => {
    const eff = this.fontOf(font)
    if (eff === undefined) throw new DefeatError(`Invalid font "${font}"`)
    this.fontUsable(eff)
    const key = `${eff}\n${text}`
    let w = this.widths.get(key)
    if (w === undefined) {
      this.measurer.font = eff
      w = this.measurer.measureText(text).width
      // only short strings (words) repeat: long ones, such as the prefixes of a broken word, would fill it
      if (text.length <= 256) {
        if (this.widths.size > 50_000) this.widths.clear()
        this.widths.set(key, w)
      }
    }
    return w
  }

  decode(bytes: Uint8Array, label: string): Image {
    const info = probeSize(bytes)
    if (!info) throw new DefeatError(`${label} is not a supported image (png, jpeg, gif, webp, avif, svg)`)
    // a raster image is decoded only once its header gives its size
    if (info.type !== "svg" && (!info.width || !info.height))
      throw new DefeatError(`${label}: the size of this ${info.type} image cannot be read from its header`)
    if (info.width * info.height > this.options.maxImagePixels)
      throw new DefeatError(`${label} is too large (${info.width}x${info.height})`)
    if (info.type === "svg" && SVG_REFUSED.test(Buffer.from(bytes).toString("utf8")))
      throw new DefeatError(`${label}: SVG with <use> elements or entity declarations is not supported`)
    const img = new Image()
    img.src = Buffer.from(bytes)
    if (info.type === "svg") {
      const text = svgFontText(Buffer.from(bytes).toString("utf8"))
      if (text) svgText.set(img, text)
    }
    if (!img.width || !img.height) throw new DefeatError(`${label} could not be decoded`)
    if (img.width * img.height > this.options.maxImagePixels)
      throw new DefeatError(`${label} is too large (${img.width}x${img.height})`)
    if (info.type !== "svg") {
      // decode now, once, and check the size Skia decoded against the header: a file it reads differently
      // from probeSize is refused here instead of being cached and drawn
      createCanvas(1, 1).getContext("2d").drawImage(img, 0, 0, 1, 1)
      const w = img.naturalWidth
      const h = img.naturalHeight
      // (an EXIF orientation, or an AVIF rotation, may swap the sides); the size of an AVIF is the largest
      // of its images (a thumbnail, an alpha plane, tiles), so the one decoded must only fit in it
      const fits = (x: number, y: number) =>
        info.type === "avif" ? x <= info.width && y <= info.height : x === info.width && y === info.height
      if (!w || !h || !(fits(w, h) || fits(h, w)) || w * h > this.options.maxImagePixels)
        throw new DefeatError(`${label} could not be decoded as the ${info.type} its header describes`)
    }
    return img
  }

  /**
   * Loads a Lottie animation after checking its image assets: an embedded `data:image/...;base64,` URI is
   * checked against maxImageBytes and maxImagePixels from its header (Skia decodes it unchecked), and any
   * other reference is refused: a file or URL would be read from the bot's disk without the network policy,
   * and a data URI Skia could decode differently from us (not base64, stray characters) is not checked.
   */
  lottie(bytes: Uint8Array): LottieAnimation {
    let json: { assets?: unknown; fonts?: { list?: unknown } }
    try {
      json = JSON.parse(Buffer.from(bytes).toString("utf8"))
    } catch {
      throw new DefeatError("Lottie source is not valid JSON")
    }
    const list = (v: unknown) => (Array.isArray(v) ? (v as { [k: string]: unknown }[]) : [])
    for (const [i, a] of list(json?.assets).entries()) {
      const p = a?.p
      if (typeof p !== "string" || !p) continue
      if (!/^data:/i.test(p)) throw new DefeatError(`Lottie asset ${i} refers to an external file, only data URIs work`)
      if (!/^data:image\/[\w.+-]+;base64,[A-Za-z0-9+/]*={0,2}$/i.test(p))
        throw new DefeatError(`Lottie asset ${i} must be a base64 data:image/... URI`)
      const data = dataURI(p)
      if (data.length > this.options.maxImageBytes) throw new DefeatError(`Lottie asset ${i} is too large`)
      const info = probeSize(data)
      if (!info?.width || !info.height) throw new DefeatError(`Lottie asset ${i} is not a supported image`)
      if (info.width * info.height > this.options.maxImagePixels)
        throw new DefeatError(`Lottie asset ${i} is too large (${info.width}x${info.height})`)
    }
    for (const f of list(json?.fonts?.list))
      if (typeof f?.fPath === "string" && f.fPath)
        throw new DefeatError("Lottie fonts cannot be loaded from a path, register them with $registerFont")
    // the fonts it lists (fFamily, fName) and its text layers name (f): another guild's are refused
    if (currentTenant()) {
      const walk = (v: unknown): void => {
        if (Array.isArray(v)) for (const x of v) walk(x)
        else if (v && typeof v === "object")
          for (const [k, x] of Object.entries(v)) {
            if (typeof x === "string" && (k === "fFamily" || k === "fName" || k === "f")) this.familyAllowed(x)
            else walk(x)
          }
      }
      walk(json)
    }
    return LottieAnimation.loadFromData(Buffer.from(bytes))
  }

  /**
   * Who acts now: the run's guild (or DM) under a sandbox, else the bot. Fonts and cached images are
   * recorded under it, so under a sandbox a guild sees and drops only its own.
   */
  owner(): string {
    const tenant = currentTenant()
    return tenant ? `tenant:${tenantKey(tenant)}` : "bot"
  }

  /**
   * Fonts are process-wide: a script may not replace a generic or existing family (it would change the
   * text of every other script and guild), only add new ones, at most maxFonts per engine. A family it
   * registered itself it may register again; under a sandbox, a family is its guild's.
   */
  fontAllowed(family: string, owner = this.owner()): void {
    const name = family.trim().toLowerCase()
    if (!name) throw new DefeatError("A font needs a family name")
    if (this.registered >= this.options.maxFonts)
      throw new DefeatError(`At most ${this.options.maxFonts} fonts can be registered`)
    const by = this.fonts.get(name)
    if (by === owner) return
    if (
      by !== undefined ||
      RESERVED_FONTS.has(name) ||
      GlobalFonts.has(family) ||
      GlobalFonts.families.some((f) => f.family.toLowerCase() === name)
    )
      throw new DefeatError(`Font family "${family}" already exists, register the font under a new name`)
  }

  /**
   * Registers a font under `family`. The file's own family name is registered too (Skia adds the face to
   * it), so it must pass the same checks: a font naming itself "Arial" or another guild's family would
   * otherwise change their text. Such a font is removed again and refused.
   */
  registerFont(bytes: Uint8Array, family: string): void {
    const owner = this.owner()
    this.fontAllowed(family, owner)
    const before = new Map(GlobalFonts.families.map((f) => [f.family.toLowerCase(), f.styles.length]))
    const key = GlobalFonts.register(Buffer.from(bytes), family)
    if (!key) throw new DefeatError(`Could not register font "${family}"`)
    const added: string[] = []
    for (const f of GlobalFonts.families) {
      const name = f.family.toLowerCase()
      if (name === family.trim().toLowerCase() || before.get(name) === f.styles.length) continue
      const fresh = !before.has(name) && !RESERVED_FONTS.has(name)
      if (this.fonts.get(name) !== owner && !fresh) {
        GlobalFonts.remove(key)
        throw new DefeatError(
          `The font's own family "${f.family}" already exists, only fonts with a family name of their own can be registered`,
        )
      }
      added.push(name)
    }
    for (const name of [family.trim().toLowerCase(), ...added]) {
      this.fonts.set(name, owner)
      fontOwners.set(familyKey(name), owner)
    }
    this.registered++
  }

  /**
   * Whether the current run may see a font family: under a sandbox, families another guild registered (with
   * any engine of the process) are hidden; the system's, the bot's and the guild's own are shown.
   */
  fontVisible(family: string): boolean {
    if (!currentTenant()) return true
    const by = fontOwners.get(familyKey(family))
    return by === undefined || by === "bot" || by === this.owner()
  }

  /** Refuses a family the current run may not see (fontVisible): another guild's font is not drawn with. */
  familyAllowed(family: string): void {
    if (!this.fontVisible(family)) throw new DefeatError(`Font family "${family}" is not available here`)
  }

  /**
   * Refuses a CSS font string naming a family the current run may not see, wherever a script's font reaches
   * Skia ($font, $drawText, $measureText, $textBox and the cards, measure). Outside a sandbox: nothing.
   */
  fontUsable(font: string): void {
    if (!currentTenant()) return
    const eff = this.fontOf(font)
    // a font Skia ignores selects no family
    if (eff !== undefined) for (const f of cssFamilies(eff)) this.familyAllowed(f)
  }

  /** Refuses an SVG that names, anywhere in its text, a family the current run may not see. */
  svgFontsUsable(img: object): void {
    const text = currentTenant() && svgText.get(img)
    if (!text) return
    for (const name of fontOwners.keys()) {
      if (this.fontVisible(name)) continue
      const word = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      if (new RegExp(`(?<![\\p{L}\\p{N}_-])${word}(?![\\p{L}\\p{N}_-])`, "u").test(text)) this.familyAllowed(name)
    }
  }

  user(
    ctx: Ctx,
    id: string,
  ): MaybePromise<{ id: string; avatar?: string | null; username?: string; global_name?: string | null } | undefined> {
    const client = discord(ctx)?.client
    if (!client) return undefined
    return client.cache.users.get(id) ?? settle(() => client.fetchUser(id))
  }

  avatarURL(id: string, u?: { avatar?: string | null }): string {
    return u?.avatar
      ? `${this.options.cdn}/avatars/${id}/${u.avatar}.png?size=512`
      : `${this.options.cdn}/embed/avatars/${Number((BigInt(id) >> 22n) % 6n)}.png`
  }

  /**
   * Whether a URL is one the bot owner configured (under the cdn, or an emoji URL the emoji template
   * makes): those are fetched even from a private address, so a self-hosted mirror works. Scripts' own URLs
   * follow the client's network policy.
   */
  trusted(url: string): boolean {
    const { cdn, emoji } = this.options
    if (emoji) {
      const [prefix = "", suffix = ""] = emoji.split("{code}")
      if (url.startsWith(prefix) && url.endsWith(suffix)) {
        const code = url.slice(prefix.length, url.length - suffix.length)
        if (url.length >= prefix.length + suffix.length && /^[0-9a-f]+(-[0-9a-f]+)*$/.test(code)) return true
      }
    }
    try {
      const u = new URL(url)
      const base = new URL(cdn)
      // a path boundary: a cdn at /discord does not trust /discord-admin
      const dir = base.pathname.endsWith("/") ? base.pathname : `${base.pathname}/`
      return u.origin === base.origin && (u.pathname === base.pathname || u.pathname.startsWith(dir))
    } catch {
      return false
    }
  }

  /** The network policy for one URL: the run's, private addresses allowed for the owner's own bases. */
  netFor(ctx: Ctx, url: string): NetPolicy {
    return this.trusted(url) ? { ...ctx.env.net, allowPrivate: true } : ctx.env.net
  }

  /**
   * The cache key of a source. A URL fetched under a policy that allows private addresses is kept apart
   * from the same URL under one that does not, so a cached image never skips the check of a stricter run.
   */
  cacheKey(ctx: Ctx, src: string): string {
    const key = /^https?:\/\//i.test(src) && ctx.env.net.allowPrivate ? `private:${src}` : src
    // a long source (data URI, SVG text) is kept by its hash, so the key costs no more than the image
    return key.length > 256 ? `sha256:${createHash("sha256").update(key).digest("hex")}` : key
  }

  bytes(ctx: Ctx, src: string): MaybePromise<Uint8Array> {
    // the smaller of the canvas's own limit and the client's network policy
    const limits = {
      timeout: this.options.fetchTimeout,
      maxBytes: Math.min(this.options.maxImageBytes, ctx.env.net.maxBytes),
    }
    const image = (t: string) => t.startsWith("image/") || t === "application/octet-stream"
    if (/^data:/i.test(src)) {
      const out = dataURI(src)
      if (out.length > this.options.maxImageBytes) throw new DefeatError("Data URI is too large")
      return out
    }
    if (/^\s*(<svg|<\?xml)/i.test(src)) return Buffer.from(src)
    if (/^\d{15,21}$/.test(src))
      return then(this.user(ctx, src), (u) => {
        const url = this.avatarURL(src, u ?? undefined)
        return fetchBytes(url, limits, image, this.netFor(ctx, url))
      })
    // fetches are shared by every run waiting on the same image (once), so no one run's signal ends them:
    // the policy's timeout bounds them instead
    if (/^https?:\/\//i.test(src)) return fetchBytes(src, limits, image, this.netFor(ctx, src))
    return this.file(ctx, src)
  }

  file(ctx: Ctx, path: string): Promise<Uint8Array> {
    const unsafe = discord(ctx)?.client?.compileOptions.allowUnsafe
    const base = this.options.assets
    if (!unsafe) {
      if (!base) throw new DefeatError(`Local files need the assets option or allowUnsafe: "${path}"`)
      const full = resolve(base, path)
      const rel = relative(base, full)
      if (rel.startsWith("..") || isAbsolute(rel)) throw new DefeatError(`"${path}" is outside the assets folder`)
      path = full
    } else if (base && !isAbsolute(path)) path = resolve(base, path)
    return readFile(path).then(
      (b) => {
        if (b.length > this.options.maxImageBytes) throw new DefeatError(`"${path}" is too large`)
        return new Uint8Array(b)
      },
      () => {
        throw new DefeatError(`Cannot read "${path}"`)
      },
    )
  }

  once<T>(key: string, make: () => MaybePromise<T>): MaybePromise<T> {
    const pending = this.inflight.get(key)
    if (pending) return pending as Promise<T>
    const r = make()
    if (!(r instanceof Promise)) return r
    const p = r.finally(() => this.inflight.delete(key))
    this.inflight.set(key, p)
    return p
  }

  gif(ctx: Ctx, src: string): MaybePromise<DecodedGif> {
    const key = this.run(ctx).aliases.get(src) ?? src
    const cached = this.cacheKey(ctx, key)
    const owner = this.owner()
    const hit = this.gifs.get(cached)
    if (hit) {
      this.gifs.own(cached, owner)
      return hit
    }
    const loaded = this.once(`gif:${cached}`, () =>
      then(this.bytes(ctx, key), (b) => {
        const info = probeSize(b)
        if (info?.type !== "gif") throw new DefeatError(`${key.slice(0, 80)} is not a GIF`)
        if (info.width * info.height > this.options.maxImagePixels) throw new DefeatError("GIF is too large")
        const budget = Math.max(1, Math.floor(this.options.cacheBytes / (info.width * info.height * 4 || 1)))
        const g = decodeGif(b, Math.min(this.options.maxFrames, budget))
        this.gifs.set(cached, g, Math.max(g.width * g.height * 4 * g.frames.length, b.length) + cached.length)
        return g
      }),
    )
    // every run that waited on the load holds the entry, not only the one that started it
    return then(loaded, (g) => {
      this.gifs.own(cached, owner)
      return g
    })
  }

  load(ctx: Ctx, input: string): MaybePromise<Drawable> {
    const s = this.run(ctx)
    const src = s.aliases.get(input.trim()) ?? input.trim()
    if (!src) throw new DefeatError("Empty image source")
    if (src.startsWith("canvas:")) return this.board(ctx, src.slice(7)).canvas
    const frame = /^frame:(\d+):([\s\S]+)$/.exec(src)
    if (frame)
      return then(this.gif(ctx, frame[2] as string), (g) => {
        const f = g.frames[Number(frame[1])]
        if (!f) throw new DefeatError(`GIF has no frame ${frame[1]} (${g.frames.length} frames)`)
        const c = createCanvas(g.width, g.height)
        const id = c.getContext("2d").createImageData(g.width, g.height)
        id.data.set(f.data)
        c.getContext("2d").putImageData(id, 0, 0)
        return c
      })
    const key = this.cacheKey(ctx, src)
    const owner = this.owner()
    const hit = this.images.get(key)
    if (hit) {
      this.svgFontsUsable(hit)
      this.images.own(key, owner)
      return hit
    }
    const loaded = this.once(key, () =>
      then(this.bytes(ctx, src), (b) => {
        const img = this.decode(b, src.length > 80 ? `${src.slice(0, 80)}...` : src)
        // the source counts too: an SVG is kept as its text, which can be far larger than its pixels
        const size = Math.max(img.width * img.height * 4, b.length) + key.length + (svgText.get(img)?.length ?? 0)
        this.images.set(key, img, size)
        return img
      }),
    )
    return then(loaded, (img) => {
      this.svgFontsUsable(img)
      this.images.own(key, owner)
      return img
    })
  }

  style(ctx: Ctx, b: Board, input: string | undefined, box?: Box): MaybePromise<Style | undefined> {
    const s = input?.trim()
    if (!s) return undefined
    const area = box ?? { x: 0, y: 0, w: b.canvas.width, h: b.canvas.height }
    if (/^(linear|radial|conic)-gradient\(/i.test(s)) return gradient(b.ctx, s, area)
    const p = /^pattern\(([\s\S]+)\)$/i.exec(s)
    if (p) {
      const parts = (p[1] as string).split(",")
      const last = parts.at(-1)?.trim() ?? ""
      const repeat = ["repeat", "repeat-x", "repeat-y", "no-repeat"].includes(last) ? last : "repeat"
      if (repeat === last) parts.pop()
      return then(this.load(ctx, parts.join(",")), (img) => {
        const pat = b.ctx.createPattern(img as Image, repeat as "repeat") as CanvasPattern
        pat.setTransform(new DOMMatrix().translate(area.x, area.y))
        return pat
      })
    }
    return parseColor(s)
  }

  paint(
    ctx: Ctx,
    b: Board,
    style: string | undefined,
    box: Box,
    mode: string | undefined,
    lineWidth: number | undefined,
    path: (c: SKRSContext2D) => void,
  ): MaybePromise<void> {
    return then(this.style(ctx, b, style, box), (s) => {
      const c = b.ctx
      c.save()
      c.beginPath()
      path(c)
      if (mode === "clear") {
        c.clip()
        c.clearRect(0, 0, b.canvas.width, b.canvas.height)
      } else if (mode === "stroke") {
        if (s) c.strokeStyle = s
        if (lineWidth) c.lineWidth = lineWidth
        c.stroke()
      } else {
        if (s) c.fillStyle = s
        c.fill()
      }
      c.restore()
    })
  }

  drawImage(
    ctx: Ctx,
    b: Board,
    src: string,
    x: number,
    y: number,
    w?: number,
    h?: number,
    radius?: string | number,
    fit?: string,
  ): MaybePromise<void> {
    return then(this.load(ctx, src), (img) => {
      const iw = img.width
      const ih = img.height
      const dw = w ?? (h ? (iw * h) / ih : iw)
      const dh = h ?? (w ? (ih * w) / iw : ih)
      const c = b.ctx
      let sx = 0
      let sy = 0
      let sw = iw
      let sh = ih
      let ox = x
      let oy = y
      let ow = dw
      let oh = dh
      if (fit === "cover") {
        const scale = Math.max(dw / iw, dh / ih)
        sw = dw / scale
        sh = dh / scale
        sx = (iw - sw) / 2
        sy = (ih - sh) / 2
      } else if (fit === "contain") {
        const scale = Math.min(dw / iw, dh / ih)
        ow = iw * scale
        oh = ih * scale
        ox = x + (dw - ow) / 2
        oy = y + (dh - oh) / 2
      }
      const r = radius === "circle" ? Math.max(0, Math.min(dw, dh) / 2) : radii(radius)
      if (!r || (Array.isArray(r) && r.every((n) => !n))) return c.drawImage(img, sx, sy, sw, sh, ox, oy, ow, oh)
      c.save()
      c.beginPath()
      c.roundRect(x, y, dw, dh, r)
      c.clip()
      c.drawImage(img, sx, sy, sw, sh, ox, oy, ow, oh)
      c.restore()
    })
  }

  background(ctx: Ctx, b: Board, bg: string, box: Box, radius: number | number[]): MaybePromise<void> {
    if (isStyle(bg))
      return this.paint(ctx, b, bg, box, "fill", undefined, (c) => c.roundRect(box.x, box.y, box.w, box.h, radius))
    return this.drawImage(
      ctx,
      b,
      bg,
      box.x,
      box.y,
      box.w,
      box.h,
      Array.isArray(radius) ? radius.join(" ") : radius,
      "cover",
    )
  }

  avatar(
    ctx: Ctx,
    b: Board,
    src: string,
    x: number,
    y: number,
    size: number,
    border = 0,
    borderColor = "#ffffff",
    shape = "circle",
  ): MaybePromise<void> {
    const radius = Math.max(0, shape === "square" ? 0 : shape === "rounded" ? size * 0.2 : size / 2)
    return seq([
      () =>
        border > 0 &&
        this.paint(ctx, b, borderColor, { x, y, w: size, h: size }, "fill", undefined, (c) =>
          c.roundRect(x - border, y - border, size + border * 2, size + border * 2, Math.max(0, radius + border)),
        ),
      () => this.drawImage(ctx, b, src, x, y, size, size, radius, "cover"),
    ])
  }

  progress(
    ctx: Ctx,
    b: Board,
    x: number,
    y: number,
    w: number,
    h: number,
    value: number,
    max = 100,
    color = "#5865f2",
    background = "#2b2d31",
    radius?: string,
    vertical = false,
  ): MaybePromise<void> {
    const p = Math.min(1, Math.max(0, max ? value / max : 0))
    const r = radius === undefined || radius === "" ? Math.max(0, Math.min(w, h) / 2) : radii(radius)
    const box = { x, y, w, h }
    return seq([
      () =>
        background !== "none" &&
        this.paint(ctx, b, background, box, "fill", undefined, (c) => c.roundRect(x, y, w, h, r)),
      () =>
        p > 0 &&
        then(this.style(ctx, b, color, box), (s) => {
          const c = b.ctx
          c.save()
          c.beginPath()
          c.roundRect(x, y, w, h, r)
          c.clip()
          c.beginPath()
          if (vertical) c.roundRect(x, y + h * (1 - p), w, h * p, r)
          else c.roundRect(x, y, Math.max(w * p, Math.min(w, h)), h, r)
          if (s) c.fillStyle = s
          c.fill()
          c.restore()
        }),
    ])
  }

  textBox(
    ctx: Ctx,
    b: Board,
    text: string,
    x: number,
    y: number,
    w: number,
    o: { [k: string]: string },
  ): MaybePromise<Layout> {
    const fn = "$textBox"
    textLimit(fn, text)
    const current = /([\d.]+)px\s+(.+)$/.exec(b.ctx.font)
    const size = numOpt(fn, o, "size", Number(current?.[1] ?? 24))
    const height = o.height ? numOpt(fn, o, "height", 0) : undefined
    const minSize = o.fit === "true" ? numOpt(fn, o, "minSize", 8) : o.minSize ? numOpt(fn, o, "minSize", 0) : undefined
    for (const [key, v] of [
      ["size", size],
      ["minSize", minSize],
    ] as const)
      if (v !== undefined && !(v > 0 && v <= MAX_FONT_SIZE))
        throw new DefeatError(`${fn}: ${key} must be above 0 and at most ${MAX_FONT_SIZE}, got ${v}`)
    if (o.ellipsis !== undefined && [...o.ellipsis].length > MAX_ELLIPSIS)
      throw new DefeatError(`${fn}: the ellipsis may be at most ${MAX_ELLIPSIS} characters`)
    const family = o.font || current?.[2] || "sans-serif"
    // every size the layout tries makes the same font string around it: a font Skia would ignore is an error
    if (this.fontOf(fontString(size, family, false, false, o.weight)) === undefined)
      throw new DefeatError(`${fn}: invalid font "${o.weight ? `${o.weight} ` : ""}${family}"`)
    this.fontUsable(fontString(size, family, false, false, o.weight))
    const spans = parseRich(text, isColor, this.options.emoji, this.options.cdn)
    const l = layout(spans, {
      size,
      family,
      weight: o.weight,
      maxWidth: w,
      maxHeight: height,
      maxLines: o.maxLines ? numOpt(fn, o, "maxLines", 0) : undefined,
      minSize,
      lineHeight: numOpt(fn, o, "lineHeight", 1.2),
      ellipsis: o.ellipsis,
      measure: this.measure,
    })
    // a text full of different emoji would fetch each one: past MAX_EMOJI they are drawn with fonts, as is
    // an emoji whose image failed to load a short while ago
    const emojis = [...new Set(l.lines.flat().flatMap((p) => (p.emoji ? [p.emoji] : [])))]
      .filter((e) => !this.failedEmoji.get(this.cacheKey(ctx, e)))
      .slice(0, MAX_EMOJI)
    const loadEmoji = (e: string): MaybePromise<Drawable | undefined> => {
      const failed = () => {
        this.failedEmoji.set(this.cacheKey(ctx, e), true)
        return undefined
      }
      try {
        const r = this.load(ctx, e)
        return r instanceof Promise ? r.catch(failed) : r
      } catch {
        return failed()
      }
    }
    const box = { x, y, w, h: height ?? l.lines.length * l.lineHeight }
    return then(all<unknown>([this.style(ctx, b, o.color, box), all(emojis.map(loadEmoji))]), (res) => {
      const base = res[0] as Style | undefined
      const imgs = res[1] as (Drawable | undefined)[]
      const loaded = new Map(emojis.map((e, i) => [e, imgs[i]]))
      const c = b.ctx
      const align = o.align === "center" ? 0.5 : o.align === "right" ? 1 : 0
      const valign = o.valign === "middle" ? 0.5 : o.valign === "bottom" ? 1 : 0
      const top = y + (box.h - l.lines.length * l.lineHeight) * valign
      c.save()
      c.textBaseline = "middle"
      c.textAlign = "left"
      c.letterSpacing = "0px"
      l.lines.forEach((line, i) => {
        let cx = x + (w - (l.widths[i] as number)) * align
        const cy = top + i * l.lineHeight + l.lineHeight / 2
        for (const p of line) {
          const img = p.emoji ? loaded.get(p.emoji) : undefined
          if (img) c.drawImage(img, cx + l.size * 0.05, cy - l.size / 2, l.size, l.size)
          else if (!p.space) {
            c.font = p.font
            c.fillStyle = p.color ? parseColor(p.color) : (base ?? b.ctx.fillStyle)
            c.fillText(p.text, cx, cy)
          }
          cx += p.width
        }
      })
      c.restore()
      return l
    })
  }

  encode(b: Board, format: Format, quality?: number): Uint8Array {
    const q = quality === undefined ? undefined : Math.min(100, Math.max(0, quality))
    const { canvas } = b
    if (format === "gif") {
      // frames keep the size they were taken at: a GIF made before $resizeCanvas or $trimCanvas still encodes
      const first = b.frames[0]
      const width = first?.width ?? canvas.width
      const height = first?.height ?? canvas.height
      const enc = new GifEncoder(width, height, { repeat: b.loops, quality: 10 })
      const frames = b.frames.length
        ? b.frames
        : [{ data: new Uint8Array(b.ctx.getImageData(0, 0, width, height).data.buffer), delay: 100 }]
      for (const f of frames) enc.addFrame(f.data, width, height, { delay: f.delay })
      return enc.finish()
    }
    if (format === "png") return canvas.encodeSync("png")
    if (format === "avif") return canvas.encodeSync("avif", q === undefined ? undefined : { quality: q })
    return canvas.encodeSync(format === "jpg" ? "jpeg" : format, q ?? 92)
  }
}

const formatOf = (name: string | undefined, fallback: Format = "png"): Format => {
  const ext = name?.split(".").pop()?.toLowerCase()
  return (FORMATS as readonly string[]).includes(ext ?? "") ? (ext as Format) : fallback
}

const area = (e: CanvasEngine, ctx: Ctx, b: Board, input: string): Box => {
  const s = input.trim()
  if (!s) return { x: 0, y: 0, w: b.canvas.width, h: b.canvas.height }
  const box = e.run(ctx).boxes.get(s)
  if (box) return box
  const n = s.split(/[\s,]+/).map(Number)
  if (n.length !== 4 || n.some((v) => !Number.isFinite(v)))
    throw new DefeatError(`Expected a box name or "x y width height", got "${input}"`)
  return { x: n[0] as number, y: n[1] as number, w: n[2] as number, h: n[3] as number }
}

export const flex = (total: number, gap: number, sizes: string[]): number[] => {
  const free = total - gap * Math.max(0, sizes.length - 1)
  const fixed = sizes.map((s) =>
    s.endsWith("fr") || s === "auto" || s === ""
      ? 0
      : s.endsWith("%")
        ? (free * Number(s.slice(0, -1))) / 100
        : Number(s),
  )
  if (fixed.some((n) => !Number.isFinite(n))) throw new DefeatError(`Invalid layout size in "${sizes.join(", ")}"`)
  const frs = sizes.map((s) =>
    s.endsWith("fr") ? (s === "fr" ? 1 : Number(s.slice(0, -2))) : s === "auto" || s === "" ? 1 : 0,
  )
  if (frs.some((n) => !Number.isFinite(n) || n < 0))
    throw new DefeatError(`Invalid layout size in "${sizes.join(", ")}"`)
  const totalFr = frs.reduce((a, b) => a + b, 0)
  const rest = Math.max(0, free - fixed.reduce((a, b) => a + b, 0))
  return sizes.map((_, i) => (frs[i] ? (rest * (frs[i] as number)) / totalFr : (fixed[i] as number)))
}

export function functions(e: CanvasEngine): FunctionDef[] {
  const cur = (ctx: Ctx, name?: string) => e.board(ctx, name)
  const full = (b: Board): Box => ({ x: 0, y: 0, w: b.canvas.width, h: b.canvas.height })
  const setter = <K extends keyof SKRSContext2D>(
    name: string,
    key: K,
    values?: readonly string[],
    map?: (v: string) => unknown,
  ) =>
    defineFunction({
      name,
      args: [values ? arg.enum(values) : arg.string()],
      run: (ctx, v) => {
        ;(cur(ctx).ctx as unknown as { [k: string]: unknown })[key as string] = map ? map(v) : v
      },
    })
  const noop = (name: string, f: (c: SKRSContext2D, b: Board) => void, ...aliases: string[]) =>
    alias(defineFunction({ name, run: (ctx) => f(cur(ctx).ctx, cur(ctx)) }), ...aliases)
  const point = (name: string, f: (c: SKRSContext2D, ...n: number[]) => void, count: number) =>
    defineFunction({
      name,
      args: Array.from({ length: count }, () => arg.number()),
      run: (ctx, ...n) => f(cur(ctx).ctx, ...(n as number[])),
    })
  const px = (v: string) => (/^-?[\d.]+$/.test(v) ? `${v}px` : v)
  const region = (b: Board, w: number, h: number) => {
    // a region larger than the canvas only adds transparent pixels, and lets one call allocate gigabytes
    if (!Number.isInteger(w) || !Number.isInteger(h) || w < 1 || h < 1 || w * h > b.canvas.width * b.canvas.height)
      throw new DefeatError(`Pixel region must be whole numbers within the canvas size, got ${w}x${h}`)
  }
  const pixels = (b: Board, x: number, y: number, w: number, h: number) => {
    region(b, w, h)
    return b.ctx.getImageData(x, y, w, h).data
  }
  const hex = (d: Uint8ClampedArray, i: number, alpha?: boolean) =>
    `#${[d[i], d[i + 1], d[i + 2], ...(alpha ? [d[i + 3]] : [])].map((n) => (n as number).toString(16).padStart(2, "0")).join("")}`
  const output = (b: Board, file: string | undefined, quality?: number, force?: Format) => {
    const format = force ?? formatOf(file)
    const name = file || `${b.name}.${format === "jpg" ? "jpeg" : format}`
    return {
      name: force && formatOf(name, "png") !== force ? `${name}.${force}` : name,
      data: e.encode(b, format, quality),
    }
  }
  const attach = (ctx: Ctx, b: Board, file?: string, quality?: number, force?: Format) => {
    const container = discord(ctx)?.container
    if (!container) throw new DefeatError("Attaching needs a message container")
    container.files.push(output(b, file, quality, force))
  }
  const cardUser = (ctx: Ctx, fn: string, o: { [k: string]: string }) => {
    let id = o.user
    if (!id)
      try {
        id = contextUser(ctx, fn)
      } catch {}
    return then(id && (!o.avatar || !o.username) ? e.user(ctx, id) : undefined, (u) => ({
      avatar: o.avatar || id || "",
      name: o.username || u?.global_name || u?.username || "",
    }))
  }
  const card = (ctx: Ctx, name: string, w: number, h: number, bg: string) => {
    const b = e.create(ctx, name, w, h)
    return { b, bgStep: () => e.background(ctx, b, bg, full(b), Math.round(Math.min(w, h) * 0.08)) }
  }

  return [
    defineFunction({
      name: "$createCanvas",
      args: [arg.string(), arg.number(), arg.number(), arg.string().optional()],
      run: (ctx, name, w, h, bg) => {
        const b = e.create(ctx, name, w, h)
        if (bg) return e.background(ctx, b, bg, full(b), 0)
      },
    }),
    defineFunction({
      name: "$useCanvas",
      args: [arg.string()],
      run: (ctx, name) => {
        const s = e.run(ctx)
        const b = e.board(ctx, name)
        s.boards.set(name, b)
        s.current = b
      },
    }),
    defineFunction({
      name: "$deleteCanvas",
      args: [arg.string().optional()],
      run: (ctx, name) => {
        const s = e.run(ctx)
        const b = cur(ctx, name)
        s.boards.delete(b.name)
        // the canvas, and a kept one of the same name (of this guild under a sandbox)
        e.unkeep(b)
        const kept = e.kept.get(e.keptKey(b.name))
        if (kept) e.unkeep(kept)
        if (s.current === b) s.current = undefined
      },
    }),
    defineFunction({
      name: "$keepCanvas",
      args: [arg.string().optional()],
      run: (ctx, name) => {
        e.keep(cur(ctx, name))
      },
    }),
    defineFunction({
      name: "$canvasExists",
      args: [arg.string()],
      run: (ctx, name) => e.run(ctx).boards.has(name) || e.kept.has(e.keptKey(name)),
    }),
    defineFunction({
      name: "$canvasSize",
      args: [arg.enum(["width", "height"]).optional(), arg.string().optional()],
      run: (ctx, prop, name) => {
        const { canvas } = cur(ctx, name)
        return prop ? canvas[prop as "width"] : { width: canvas.width, height: canvas.height }
      },
    }),
    defineFunction({
      name: "$resizeCanvas",
      args: [arg.number(), arg.number(), arg.enum(["crop", "scale"]).optional()],
      run: (ctx, w, h, mode) => {
        e.size(w, h)
        const b = cur(ctx)
        e.grow(ctx, b, w * h * 4 - b.canvas.width * b.canvas.height * 4)
        const copy = createCanvas(b.canvas.width, b.canvas.height)
        copy.getContext("2d").drawImage(b.canvas, 0, 0)
        b.canvas.width = w
        b.canvas.height = h
        if (mode === "scale") b.ctx.drawImage(copy, 0, 0, w, h)
        else b.ctx.drawImage(copy, 0, 0)
        e.regrow(b)
      },
    }),
    defineFunction({
      name: "$trimCanvas",
      run: (ctx) => {
        const b = cur(ctx)
        const { width, height } = b.canvas
        const d = pixels(b, 0, 0, width, height)
        let top = height
        let left = width
        let right = -1
        let bottom = -1
        for (let y = 0; y < height; y++)
          for (let x = 0; x < width; x++)
            if (d[(y * width + x) * 4 + 3]) {
              if (y < top) top = y
              if (y > bottom) bottom = y
              if (x < left) left = x
              if (x > right) right = x
            }
        if (right < 0) return
        const img = b.ctx.getImageData(left, top, right - left + 1, bottom - top + 1)
        b.canvas.width = img.width
        b.canvas.height = img.height
        b.ctx.putImageData(img, 0, 0)
      },
    }),
    ...noop("$clearCanvas", (c, b) => c.clearRect(0, 0, b.canvas.width, b.canvas.height)),
    defineFunction({
      name: "$attachCanvas",
      args: [arg.string().optional(), arg.string().optional(), arg.number().optional()],
      run: (ctx, file, name, quality) => attach(ctx, cur(ctx, name), file, quality),
    }),
    ...alias(
      defineFunction({
        name: "$canvasBase64",
        args: [arg.enum(FORMATS).optional(), arg.string().optional(), arg.number().optional()],
        run: (ctx, format, name, q) =>
          Buffer.from(e.encode(cur(ctx, name), (format as Format) ?? "png", q)).toString("base64"),
      }),
      "$canvasBuffer",
    ),
    defineFunction({
      name: "$canvasDataUrl",
      args: [arg.enum(FORMATS).optional(), arg.string().optional(), arg.number().optional()],
      run: (ctx, format, name, q) => {
        const f = (format as Format) ?? "png"
        return `data:image/${f === "jpg" ? "jpeg" : f};base64,${Buffer.from(e.encode(cur(ctx, name), f, q)).toString("base64")}`
      },
    }),
    defineFunction({
      name: "$saveCanvas",
      tier: "unsafe",
      args: [arg.string(), arg.string().optional(), arg.number().optional()],
      run: (ctx, path, name, q) => writeFile(path, e.encode(cur(ctx, name), formatOf(path), q)),
    }),

    defineFunction({
      name: "$drawRect",
      args: [
        arg.number(),
        arg.number(),
        arg.number().optional(),
        arg.number().optional(),
        arg.string().optional(),
        arg.string().optional(),
        arg.enum(MODES).optional(),
        arg.number().optional(),
      ],
      run: (ctx, x, y, w, h, style, radius, mode, lw) => {
        const b = cur(ctx)
        const box = { x, y, w: w ?? b.canvas.width - x, h: h ?? b.canvas.height - y }
        return e.paint(ctx, b, style, box, mode, lw, (c) => c.roundRect(box.x, box.y, box.w, box.h, radii(radius)))
      },
    }),
    defineFunction({
      name: "$drawCircle",
      args: [
        arg.number(),
        arg.number(),
        arg.number(),
        arg.string().optional(),
        arg.enum(MODES).optional(),
        arg.number().optional(),
      ],
      run: (ctx, x, y, r, style, mode, lw) =>
        e.paint(ctx, cur(ctx), style, { x: x - r, y: y - r, w: r * 2, h: r * 2 }, mode, lw, (c) =>
          c.arc(x, y, r, 0, Math.PI * 2),
        ),
    }),
    defineFunction({
      name: "$drawEllipse",
      args: [
        arg.number(),
        arg.number(),
        arg.number(),
        arg.number(),
        arg.string().optional(),
        arg.number().optional(),
        arg.enum(MODES).optional(),
        arg.number().optional(),
      ],
      run: (ctx, x, y, rx, ry, style, rot, mode, lw) =>
        e.paint(ctx, cur(ctx), style, { x: x - rx, y: y - ry, w: rx * 2, h: ry * 2 }, mode, lw, (c) =>
          c.ellipse(x, y, rx, ry, rad(rot ?? 0), 0, Math.PI * 2),
        ),
    }),
    defineFunction({
      name: "$drawLine",
      args: [
        arg.number(),
        arg.number(),
        arg.number(),
        arg.number(),
        arg.string().optional(),
        arg.number().optional(),
        arg.enum(["butt", "round", "square"]).optional(),
      ],
      run: (ctx, x1, y1, x2, y2, style, lw, cap) => {
        const b = cur(ctx)
        const box = { x: Math.min(x1, x2), y: Math.min(y1, y2), w: Math.abs(x2 - x1) || 1, h: Math.abs(y2 - y1) || 1 }
        return e.paint(ctx, b, style, box, "stroke", lw, (c) => {
          if (cap) c.lineCap = cap as CanvasLineCap
          c.moveTo(x1, y1)
          c.lineTo(x2, y2)
        })
      },
    }),
    defineFunction({
      name: "$drawPolygon",
      args: [arg.string(), arg.string().optional(), arg.enum(MODES).optional(), arg.number().optional()],
      run: (ctx, points, style, mode, lw) => {
        const n = points
          .trim()
          .split(/[\s,]+/)
          .map(Number)
        if (n.length < 6 || n.length % 2 || n.some((v) => !Number.isFinite(v)))
          throw new DefeatError(`$drawPolygon expects at least 3 "x,y" points, got "${points}"`)
        const xs = n.filter((_, i) => i % 2 === 0)
        const ys = n.filter((_, i) => i % 2 === 1)
        const box = {
          x: Math.min(...xs),
          y: Math.min(...ys),
          w: Math.max(...xs) - Math.min(...xs),
          h: Math.max(...ys) - Math.min(...ys),
        }
        return e.paint(ctx, cur(ctx), style, box, mode, lw, (c) => {
          for (let i = 0; i < xs.length; i++) c.lineTo(xs[i] as number, ys[i] as number)
          c.closePath()
        })
      },
    }),
    defineFunction({
      name: "$drawPath",
      args: [arg.string(), arg.string().optional(), arg.enum(MODES).optional(), arg.number().optional()],
      run: (ctx, d, style, mode, lw) => {
        const b = cur(ctx)
        const path = new Path2D(d)
        return then(e.style(ctx, b, style), (s) => {
          const c = b.ctx
          c.save()
          if (mode === "clear") {
            c.clip(path)
            c.clearRect(0, 0, b.canvas.width, b.canvas.height)
          } else if (mode === "stroke") {
            if (s) c.strokeStyle = s
            if (lw) c.lineWidth = lw
            c.stroke(path)
          } else {
            if (s) c.fillStyle = s
            c.fill(path)
          }
          c.restore()
        })
      },
    }),

    ...noop("$beginPath", (c) => c.beginPath()),
    ...noop("$closePath", (c) => c.closePath()),
    point("$moveTo", (c, x, y) => c.moveTo(x as number, y as number), 2),
    point("$lineTo", (c, x, y) => c.lineTo(x as number, y as number), 2),
    point("$arcTo", (c, ...n) => c.arcTo(...(n as [number, number, number, number, number])), 5),
    point(
      "$bezierCurveTo",
      (c, ...n) => c.bezierCurveTo(...(n as [number, number, number, number, number, number])),
      6,
    ),
    point("$quadraticCurveTo", (c, ...n) => c.quadraticCurveTo(...(n as [number, number, number, number])), 4),
    defineFunction({
      name: "$arc",
      args: [
        arg.number(),
        arg.number(),
        arg.number(),
        arg.number().optional(),
        arg.number().optional(),
        arg.bool().optional(),
      ],
      run: (ctx, x, y, r, start, end, ccw) => cur(ctx).ctx.arc(x, y, r, rad(start ?? 0), rad(end ?? 360), ccw),
    }),
    defineFunction({
      name: "$ellipse",
      args: [
        arg.number(),
        arg.number(),
        arg.number(),
        arg.number(),
        arg.number().optional(),
        arg.number().optional(),
        arg.number().optional(),
        arg.bool().optional(),
      ],
      run: (ctx, x, y, rx, ry, rot, start, end, ccw) =>
        cur(ctx).ctx.ellipse(x, y, rx, ry, rad(rot ?? 0), rad(start ?? 0), rad(end ?? 360), ccw),
    }),
    defineFunction({
      name: "$rect",
      args: [arg.number(), arg.number(), arg.number(), arg.number(), arg.string().optional()],
      run: (ctx, x, y, w, h, r) => cur(ctx).ctx.roundRect(x, y, w, h, radii(r)),
    }),
    defineFunction({
      name: "$fill",
      args: [arg.string().optional(), arg.enum(RULES).optional()],
      run: (ctx, style, rule) => {
        const b = cur(ctx)
        return then(e.style(ctx, b, style), (s) => {
          if (s) b.ctx.fillStyle = s
          b.ctx.fill(rule as CanvasFillRule | undefined)
        })
      },
    }),
    defineFunction({
      name: "$stroke",
      args: [arg.string().optional(), arg.number().optional()],
      run: (ctx, style, lw) => {
        const b = cur(ctx)
        return then(e.style(ctx, b, style), (s) => {
          if (s) b.ctx.strokeStyle = s
          if (lw) b.ctx.lineWidth = lw
          b.ctx.stroke()
        })
      },
    }),
    defineFunction({
      name: "$clip",
      args: [arg.enum(RULES).optional()],
      run: (ctx, rule) => cur(ctx).ctx.clip(rule as CanvasFillRule | undefined),
    }),
    defineFunction({
      name: "$fillStyle",
      args: [arg.string()],
      run: (ctx, style) => {
        const b = cur(ctx)
        return then(e.style(ctx, b, style), (s) => {
          if (s) b.ctx.fillStyle = s
        })
      },
    }),
    defineFunction({
      name: "$strokeStyle",
      args: [arg.string()],
      run: (ctx, style) => {
        const b = cur(ctx)
        return then(e.style(ctx, b, style), (s) => {
          if (s) b.ctx.strokeStyle = s
        })
      },
    }),
    setter("$lineWidth", "lineWidth", undefined, Number),
    setter("$lineJoin", "lineJoin", ["round", "bevel", "miter"]),
    setter("$lineCap", "lineCap", ["butt", "round", "square"]),
    setter("$lineDashOffset", "lineDashOffset", undefined, Number),
    defineFunction({
      name: "$lineDash",
      args: [arg.string().optional()],
      run: (ctx, segs) =>
        cur(ctx).ctx.setLineDash(
          segs?.trim()
            ? segs
                .trim()
                .split(/[\s,]+/)
                .map(Number)
            : [],
        ),
    }),

    ...noop("$save", (c) => c.save()),
    ...noop("$restore", (c) => c.restore()),
    point("$translate", (c, x, y) => c.translate(x as number, y as number), 2),
    defineFunction({
      name: "$rotate",
      args: [arg.number(), arg.number().optional(), arg.number().optional()],
      run: (ctx, deg, x, y) => {
        const b = cur(ctx)
        const px0 = x ?? b.canvas.width / 2
        const py0 = y ?? b.canvas.height / 2
        b.ctx.translate(px0, py0)
        b.ctx.rotate(rad(deg))
        b.ctx.translate(-px0, -py0)
      },
    }),
    defineFunction({
      name: "$scale",
      args: [arg.number(), arg.number().optional()],
      run: (ctx, x, y) => cur(ctx).ctx.scale(x, y ?? x),
    }),
    point("$transform", (c, ...n) => c.transform(...(n as [number, number, number, number, number, number])), 6),
    point("$setTransform", (c, ...n) => c.setTransform(...(n as [number, number, number, number, number, number])), 6),
    ...noop("$resetTransform", (c) => c.resetTransform()),
    defineFunction({
      name: "$getTransform",
      run: (ctx) => {
        const m = cur(ctx).ctx.getTransform()
        return [m.a, m.b, m.c, m.d, m.e, m.f]
      },
    }),

    ...alias(setter("$blendMode", "globalCompositeOperation", BLEND), "$compositeOperation"),
    defineFunction({
      name: "$opacity",
      args: [arg.number()],
      run: (ctx, a) => {
        // 50 means 50%; just above 1 is a fraction rounded down to 1 (1.5 is fully opaque), not 1.5%
        cur(ctx).ctx.globalAlpha = Math.min(1, Math.max(0, a >= 2 ? a / 100 : a))
      },
    }),
    ...alias(
      defineFunction({
        name: "$shadow",
        args: [arg.string(), arg.number().optional(), arg.number().optional(), arg.number().optional()],
        run: (ctx, color, blur, x, y) => {
          const c = cur(ctx).ctx
          c.shadowColor = parseColor(color)
          c.shadowBlur = blur ?? 10
          c.shadowOffsetX = x ?? 0
          c.shadowOffsetY = y ?? 0
        },
      }),
      "$shadowOptions",
    ),
    ...noop("$clearShadow", (c) => {
      c.shadowColor = "rgba(0, 0, 0, 0)"
      c.shadowBlur = 0
      c.shadowOffsetX = 0
      c.shadowOffsetY = 0
    }),
    defineFunction({
      name: "$imageSmoothing",
      args: [arg.bool(), arg.enum(["low", "medium", "high"]).optional()],
      run: (ctx, on, q) => {
        const c = cur(ctx).ctx
        c.imageSmoothingEnabled = on
        if (q) c.imageSmoothingQuality = q as ImageSmoothingQuality
      },
    }),

    defineFunction({
      name: "$filter",
      args: [arg.string()],
      run: (ctx, f) => {
        cur(ctx).ctx.filter = f.trim() || "none"
      },
    }),
    defineFunction({
      name: "$addFilter",
      args: [arg.string()],
      run: (ctx, f) => {
        const c = cur(ctx).ctx
        c.filter = c.filter === "none" ? f : `${c.filter} ${f}`
      },
    }),
    defineFunction({
      name: "$removeFilter",
      args: [arg.string()],
      run: (ctx, name) => {
        const c = cur(ctx).ctx
        const left = (c.filter.match(/[a-z-]+\([^)]*\)/gi) ?? []).filter((f) => !f.startsWith(`${name}(`))
        c.filter = left.join(" ") || "none"
      },
    }),
    ...noop("$clearFilter", (c) => {
      c.filter = "none"
    }),
    defineFunction({ name: "$getFilter", run: (ctx) => cur(ctx).ctx.filter }),
    defineFunction({
      name: "$applyFilter",
      args: [
        arg.string(),
        arg.number().optional(),
        arg.number().optional(),
        arg.number().optional(),
        arg.number().optional(),
      ],
      run: (ctx, f, x, y, w, h) => {
        const b = cur(ctx)
        const bx = x ?? 0
        const by = y ?? 0
        const bw = w ?? b.canvas.width - bx
        const bh = h ?? b.canvas.height - by
        const copy = createCanvas(b.canvas.width, b.canvas.height)
        copy.getContext("2d").drawImage(b.canvas, 0, 0)
        const c = b.ctx
        c.save()
        c.resetTransform()
        c.beginPath()
        c.rect(bx, by, bw, bh)
        c.clip()
        c.clearRect(bx, by, bw, bh)
        c.filter = f
        c.drawImage(copy, 0, 0)
        c.restore()
      },
    }),

    defineFunction({
      name: "$font",
      args: [arg.string()],
      run: (ctx, font) => {
        const c = cur(ctx).ctx
        const before = c.font
        const next = /^\s*-?[\d.]+\s*$/.test(font)
          ? `${font}px ${/px\s+(.+)$/.exec(before)?.[1] ?? "sans-serif"}`
          : font
        e.fontUsable(next)
        c.font = next
        if (c.font === before && font.trim() !== before) {
          const probe = createCanvas(1, 1).getContext("2d")
          probe.font = font
          if (probe.font === "10px sans-serif" && font.replace(/\s+/g, " ").trim() !== "10px sans-serif")
            throw new DefeatError(`Invalid font "${font}", expected CSS like "bold 24px Inter"`)
        }
      },
    }),
    setter("$textAlign", "textAlign", ALIGN),
    setter("$textBaseline", "textBaseline", BASELINE),
    setter("$letterSpacing", "letterSpacing", undefined, px),
    setter("$wordSpacing", "wordSpacing", undefined, px),
    setter("$fontVariantCaps", "fontVariantCaps", [
      "normal",
      "small-caps",
      "all-small-caps",
      "petite-caps",
      "all-petite-caps",
      "unicase",
      "titling-caps",
    ]),
    defineFunction({
      name: "$drawText",
      args: [
        arg.string(),
        arg.number(),
        arg.number(),
        arg.string().optional(),
        arg.string().optional(),
        arg.number().optional(),
        arg.enum(["fill", "stroke"]).optional(),
        arg.number().optional(),
      ],
      run: (ctx, text, x, y, style, font, maxWidth, mode, lw) => {
        textLimit("$drawText", text)
        const b = cur(ctx)
        const c = b.ctx
        if (font) {
          e.fontUsable(font)
          c.font = font
        }
        const w = c.measureText(text).width
        const box = {
          x: c.textAlign === "center" ? x - w / 2 : c.textAlign === "right" || c.textAlign === "end" ? x - w : x,
          y,
          w,
          h: 1,
        }
        return then(e.style(ctx, b, style, box), (s) => {
          c.save()
          if (mode === "stroke") {
            if (s) c.strokeStyle = s
            if (lw) c.lineWidth = lw
            c.strokeText(text, x, y, maxWidth)
          } else {
            if (s) c.fillStyle = s
            c.fillText(text, x, y, maxWidth)
          }
          c.restore()
        })
      },
    }),
    defineFunction({
      name: "$measureText",
      args: [
        arg.string(),
        arg.string().optional(),
        arg
          .enum([
            "width",
            "actualBoundingBoxAscent",
            "actualBoundingBoxDescent",
            "actualBoundingBoxLeft",
            "actualBoundingBoxRight",
            "fontBoundingBoxAscent",
            "fontBoundingBoxDescent",
            "alphabeticBaseline",
            "emHeightAscent",
            "emHeightDescent",
          ])
          .optional(),
      ],
      run: (ctx, text, font, prop) => {
        textLimit("$measureText", text)
        const run = e.run(ctx)
        const c = run.current?.ctx ?? createCanvas(1, 1).getContext("2d")
        const before = c.font
        if (font) {
          e.fontUsable(font)
          c.font = font
        }
        const m = c.measureText(text)
        c.font = before
        return m[(prop ?? "width") as "width"]
      },
    }),
    defineFunction({
      name: "$textBox",
      args: [arg.string(), arg.number(), arg.number(), arg.number(), arg.string().optional().rest()],
      run: (ctx, text, x, y, w, opts = []) =>
        then(
          e.textBox(
            ctx,
            cur(ctx),
            text,
            x,
            y,
            w,
            named("$textBox", opts, [
              "height",
              "font",
              "size",
              "weight",
              "color",
              "align",
              "valign",
              "lineHeight",
              "maxLines",
              "minSize",
              "fit",
              "ellipsis",
            ]),
          ),
          () => undefined,
        ),
    }),
    defineFunction({
      name: "$registerFont",
      args: [arg.string(), arg.string()],
      run: (ctx, src, family) => {
        e.fontAllowed(family)
        return then(
          /^https?:\/\//i.test(src)
            ? fetchBytes(
                src,
                { timeout: e.options.fetchTimeout, maxBytes: Math.min(e.options.maxImageBytes, ctx.env.net.maxBytes) },
                undefined,
                e.netFor(ctx, src),
              )
            : /^data:/i.test(src)
              ? e.bytes(ctx, src)
              : e.file(ctx, src),
          (bytes) => e.registerFont(bytes, family),
        )
      },
    }),
    defineFunction({
      name: "$fontFamilies",
      run: () => [...new Set(GlobalFonts.families.map((f) => f.family))].filter((f) => e.fontVisible(f)).sort(),
    }),
    defineFunction({
      name: "$fontExists",
      args: [arg.string()],
      run: (_ctx, name) => GlobalFonts.has(name) && e.fontVisible(name),
    }),

    defineFunction({
      name: "$drawImage",
      args: [
        arg.string(),
        arg.number(),
        arg.number(),
        arg.number().optional(),
        arg.number().optional(),
        arg.string().optional(),
        arg.enum(FITS).optional(),
      ],
      run: (ctx, src, x, y, w, h, radius, fit) =>
        e.drawImage(ctx, cur(ctx), src, x, y, w, h, radius, fit ?? (w && h ? "cover" : "fill")),
    }),
    defineFunction({
      name: "$drawImageArea",
      args: [arg.string(), ...Array.from({ length: 8 }, () => arg.number())],
      run: (ctx, src, ...n) => {
        const b = cur(ctx)
        return then(e.load(ctx, src), (img) =>
          b.ctx.drawImage(img, ...(n as [number, number, number, number, number, number, number, number])),
        )
      },
    }),
    ...alias(
      defineFunction({
        name: "$loadImage",
        args: [arg.string(), arg.string().optional()],
        run: (ctx, src, name) =>
          then(e.load(ctx, src), () => {
            if (name) e.run(ctx).aliases.set(name, src)
          }),
      }),
      "$preloadImage",
    ),
    defineFunction({
      name: "$imageSize",
      args: [arg.string(), arg.enum(["width", "height"]).optional()],
      run: (ctx, src, prop) =>
        then(e.load(ctx, src), (img) => (prop ? img[prop as "width"] : { width: img.width, height: img.height })),
    }),
    defineFunction({
      name: "$deleteImage",
      args: [arg.string()],
      run: (ctx, src) => {
        const key = e.cacheKey(ctx, e.run(ctx).aliases.get(src) ?? src)
        e.run(ctx).aliases.delete(src)
        // under a sandbox the caches are shared by every guild: a guild drops only its own hold on an entry
        if (currentTenant()) {
          e.gifs.disown(key, e.owner())
          return e.images.disown(key, e.owner())
        }
        e.gifs.delete(key)
        return e.images.delete(key)
      },
    }),
    ...alias(
      defineFunction({
        name: "$clearImageCache",
        run: () => {
          if (currentTenant()) {
            e.images.disownAll(e.owner())
            e.gifs.disownAll(e.owner())
            return
          }
          e.images.clear()
          e.gifs.clear()
        },
      }),
      "$clearCanvasCache",
    ),
    defineFunction({
      name: "$avatarCircle",
      args: [
        arg.string(),
        arg.number(),
        arg.number(),
        arg.number(),
        arg.number().optional(),
        arg.string().optional(),
        arg.enum(["circle", "rounded", "square"]).optional(),
      ],
      run: (ctx, src, x, y, size, border, color, shape) =>
        e.avatar(ctx, cur(ctx), src, x, y, size, border, color, shape),
    }),
    defineFunction({
      name: "$progressBar",
      args: [
        arg.number(),
        arg.number(),
        arg.number(),
        arg.number(),
        arg.number(),
        arg.number().optional(),
        arg.string().optional(),
        arg.string().optional(),
        arg.string().optional(),
        arg.enum(["horizontal", "vertical"]).optional(),
      ],
      run: (ctx, x, y, w, h, value, max, color, bg, radius, dir) =>
        e.progress(ctx, cur(ctx), x, y, w, h, value, max, color, bg, radius, dir === "vertical"),
    }),
    ...alias(
      defineFunction({
        name: "$drawLottie",
        args: [
          arg.string(),
          arg.number(),
          arg.number().optional(),
          arg.number().optional(),
          arg.number().optional(),
          arg.number().optional(),
        ],
        run: (ctx, src, frame, x, y, w, h) => {
          const b = cur(ctx)
          return then(e.bytes(ctx, src), (bytes) => {
            const anim = e.lottie(bytes)
            anim.seekFrame(frame)
            anim.render(b.ctx, { x: x ?? 0, y: y ?? 0, width: w ?? anim.width, height: h ?? anim.height })
          })
        },
      }),
      "$lottieRender",
    ),
    defineFunction({
      name: "$lottieInfo",
      args: [
        arg.string(),
        arg.enum(["duration", "fps", "frames", "width", "height", "version", "inPoint", "outPoint"]),
      ],
      run: (ctx, src, prop) => then(e.bytes(ctx, src), (bytes) => e.lottie(bytes)[prop as "fps"]),
    }),

    defineFunction({
      name: "$getPixel",
      args: [arg.number(), arg.number(), arg.enum(COLOR_FORMATS).optional()],
      run: (ctx, x, y, format) => {
        const d = pixels(cur(ctx), x, y, 1, 1)
        const rgba = `rgba(${d[0]}, ${d[1]}, ${d[2]}, ${Math.round(((d[3] as number) / 255) * 1000) / 1000})`
        return format
          ? (formatColor(rgba, format as (typeof COLOR_FORMATS)[number]) as Value)
          : hex(d, 0, (d[3] as number) < 255)
      },
    }),
    defineFunction({
      name: "$getPixels",
      args: [arg.number(), arg.number(), arg.number(), arg.number(), arg.enum(["hex", "rgba"]).optional()],
      run: (ctx, x, y, w, h, format) => {
        region(cur(ctx), w, h)
        const items = w * h * (format === "rgba" ? 4 : 1)
        if (items > MAX_ITEMS)
          throw new DefeatError(`$getPixels would return ${items} items, the limit is ${MAX_ITEMS}`)
        const d = pixels(cur(ctx), x, y, w, h)
        if (format === "rgba") return Array.from(d)
        return Array.from({ length: w * h }, (_, i) => hex(d, i * 4, true))
      },
    }),
    ...alias(
      defineFunction({
        name: "$setPixels",
        args: [arg.number(), arg.number(), arg.number(), arg.number(), arg.string()],
        run: (ctx, x, y, w, h, list) => {
          const b = cur(ctx)
          if (!Number.isInteger(w) || !Number.isInteger(h) || w < 1 || h < 1)
            throw new DefeatError(`$setPixels: width and height must be positive whole numbers, got ${w}x${h}`)
          const colors = list.split(/\s*,\s*(?![^(]*\))/).filter(Boolean)
          if (colors.length !== w * h) throw new DefeatError(`$setPixels needs ${w * h} colours, got ${colors.length}`)
          const img = b.ctx.createImageData(w, h)
          colors.forEach((col, i) => {
            const [r, g, bl, a] = formatColor(col, "array") as number[]
            img.data.set([r as number, g as number, bl as number, Math.round((a as number) * 255)], i * 4)
          })
          b.ctx.putImageData(img, x, y)
        },
      }),
      "$putPixels",
    ),
    ...alias(
      defineFunction({
        name: "$parseColor",
        args: [arg.string(), arg.enum(COLOR_FORMATS).optional()],
        run: (_ctx, c, format) => formatColor(c, (format ?? "hex") as (typeof COLOR_FORMATS)[number]) as Value,
      }),
      "$convertColor",
    ),
    defineFunction({ name: "$isColor", args: [arg.string()], run: (_ctx, c) => isColor(c) }),
    defineFunction({ name: "$hexToRgb", args: [arg.string()], run: (_ctx, c) => formatColor(c, "rgb") as string }),
    defineFunction({ name: "$hexToRgba", args: [arg.string()], run: (_ctx, c) => formatColor(c, "rgba") as string }),
    defineFunction({ name: "$rgbToHex", args: [arg.string()], run: (_ctx, c) => formatColor(c, "hex") as string }),
    defineFunction({ name: "$rgbaToHex", args: [arg.string()], run: (_ctx, c) => formatColor(c, "hexa") as string }),

    defineFunction({
      name: "$addFrame",
      args: [arg.number().optional(), arg.string().optional()],
      run: (ctx, delay, name) => {
        const b = cur(ctx, name)
        const bytes = b.canvas.width * b.canvas.height * 4
        const limit = Math.min(e.options.maxFrames, Math.max(1, Math.floor(e.options.cacheBytes / bytes)))
        if (b.frames.length >= limit) throw new DefeatError(`This GIF can have at most ${limit} frames`)
        const first = b.frames[0]
        const { width, height } = b.canvas
        if (first && (first.width !== width || first.height !== height))
          throw new DefeatError(
            `Frames must all have the same size: the first is ${first.width}x${first.height}, the canvas is ${width}x${height} ($clearFrames starts over)`,
          )
        e.grow(ctx, b, bytes)
        b.frames.push({
          data: new Uint8Array(pixels(b, 0, 0, width, height).buffer),
          delay: delay ?? 100,
          width,
          height,
        })
        e.regrow(b)
      },
    }),
    defineFunction({
      name: "$deleteFrame",
      args: [arg.number().optional()],
      run: (ctx, i) => {
        const b = cur(ctx)
        b.frames.splice(i ?? b.frames.length - 1, 1)
      },
    }),
    ...noop("$clearFrames", (_c, b) => {
      b.frames = []
    }),
    defineFunction({ name: "$frameCount", run: (ctx) => cur(ctx).frames.length }),
    ...alias(
      defineFunction({
        name: "$gifLoops",
        args: [arg.number()],
        run: (ctx, n) => {
          cur(ctx).loops = Math.max(0, Math.floor(n))
        },
      }),
      "$setEncoderLoops",
    ),
    defineFunction({
      name: "$attachGif",
      args: [arg.string().optional(), arg.string().optional()],
      run: (ctx, file, name) => attach(ctx, cur(ctx, name), file, undefined, "gif"),
    }),
    defineFunction({
      name: "$gifInfo",
      args: [arg.string(), arg.enum(["width", "height", "frames", "loops", "duration"]).optional()],
      run: (ctx, src, prop) =>
        then(e.gif(ctx, src), (g) => {
          const info = {
            width: g.width,
            height: g.height,
            frames: g.frames.length,
            loops: g.loops,
            duration: g.frames.reduce((a, f) => a + f.delay, 0),
          }
          return prop ? info[prop as "width"] : info
        }),
    }),
    defineFunction({
      name: "$gifFrameDelay",
      args: [arg.string(), arg.number()],
      run: (ctx, src, i) => then(e.gif(ctx, src), (g) => g.frames[i]?.delay ?? null),
    }),

    defineFunction({
      name: "$layout",
      args: [arg.enum(["row", "column"]), arg.string(), arg.number(), arg.string().optional().rest()],
      run: (ctx, dir, where, gap, items = []) => {
        const b = cur(ctx)
        const box = area(e, ctx, b, where)
        const entries = items
          .filter((i) => i.trim())
          .map((i) => {
            const at = i.indexOf("=")
            return at < 0 ? [i.trim(), "1fr"] : [i.slice(0, at).trim(), i.slice(at + 1).trim()]
          }) as [string, string][]
        const row = dir === "row"
        const sizes = flex(
          row ? box.w : box.h,
          gap,
          entries.map(([, s]) => s),
        )
        let at = row ? box.x : box.y
        const boxes = e.run(ctx).boxes
        entries.forEach(([name], i) => {
          const s = sizes[i] as number
          boxes.set(name, row ? { x: at, y: box.y, w: s, h: box.h } : { x: box.x, y: at, w: box.w, h: s })
          at += s + gap
        })
      },
    }),
    defineFunction({
      name: "$box",
      args: [arg.string(), arg.enum(["x", "y", "width", "height", "centerX", "centerY", "right", "bottom"]).optional()],
      run: (ctx, name, prop) => {
        const b = e.run(ctx).boxes.get(name)
        if (!b) throw new DefeatError(`No layout box named "${name}"`)
        const all = {
          x: b.x,
          y: b.y,
          width: b.w,
          height: b.h,
          centerX: b.x + b.w / 2,
          centerY: b.y + b.h / 2,
          right: b.x + b.w,
          bottom: b.y + b.h,
        }
        return prop ? all[prop as "x"] : all
      },
    }),

    defineFunction({
      name: "$rankCard",
      args: [arg.string().optional().rest()],
      run: (ctx, opts = []) => {
        const fn = "$rankCard"
        const o = named(fn, opts, [
          "user",
          "avatar",
          "username",
          "level",
          "rank",
          "xp",
          "needed",
          "background",
          "accent",
          "status",
          "font",
          "name",
        ])
        const accent = o.accent || "#5865f2"
        // the accent as a colour tag in the text: a colour the markup takes, the first colour of a gradient
        const tag = markupColor(accent, "#5865f2")
        const xp = numOpt(fn, o, "xp", 0)
        const needed = numOpt(fn, o, "needed", 100)
        const { b, bgStep } = card(ctx, o.name || "rankCard", 934, 282, o.background || "#1e1f22")
        const font: { [k: string]: string } = o.font ? { font: o.font } : {}
        return then(cardUser(ctx, fn, o), (u) =>
          seq([
            bgStep,
            () =>
              e.paint(ctx, b, "rgba(0,0,0,0.3)", full(b), "fill", undefined, (c) => c.roundRect(20, 20, 894, 242, 18)),
            () => u.avatar && e.avatar(ctx, b, u.avatar, 50, 51, 180, 6, accent),
            () =>
              o.status &&
              e.paint(
                ctx,
                b,
                Object.hasOwn(STATUS, o.status) ? STATUS[o.status] : o.status,
                full(b),
                "fill",
                undefined,
                (c) => {
                  c.arc(200, 201, 22, 0, Math.PI * 2)
                },
              ),
            () =>
              e.textBox(
                ctx,
                b,
                `${o.rank ? `<#b5bac1>RANK</> **#${escapeRich(o.rank)}**   ` : ""}<${tag}>LEVEL</> **<${tag}>${escapeRich(o.level || "0")}</>**`,
                270,
                40,
                624,
                {
                  ...font,
                  size: "34",
                  align: "right",
                  maxLines: "1",
                  color: "#ffffff",
                },
              ),
            () =>
              e.textBox(ctx, b, `**${escapeRich(u.name)}**`, 270, 120, 330, {
                ...font,
                size: "40",
                fit: "true",
                minSize: "18",
                maxLines: "1",
                color: "#ffffff",
              }),
            () =>
              e.textBox(ctx, b, `**${compact.format(xp)}** <#b5bac1>/ ${compact.format(needed)} XP</>`, 600, 130, 294, {
                ...font,
                size: "26",
                align: "right",
                maxLines: "1",
                color: "#ffffff",
              }),
            () => e.progress(ctx, b, 270, 185, 624, 40, xp, needed, accent, "#484b4e"),
          ]),
        )
      },
    }),
    defineFunction({
      name: "$welcomeCard",
      args: [arg.string().optional().rest()],
      run: (ctx, opts = []) => {
        const fn = "$welcomeCard"
        const o = named(fn, opts, [
          "user",
          "avatar",
          "username",
          "title",
          "subtitle",
          "background",
          "accent",
          "font",
          "name",
        ])
        const accent = o.accent || "#ffffff"
        const { b, bgStep } = card(
          ctx,
          o.name || "welcomeCard",
          1024,
          450,
          o.background || "linear-gradient(135deg, #5865f2, #eb459e)",
        )
        const font: { [k: string]: string } = o.font ? { font: o.font } : {}
        return then(cardUser(ctx, fn, o), (u) =>
          seq([
            bgStep,
            () =>
              o.background &&
              !isStyle(o.background) &&
              e.paint(ctx, b, "rgba(0,0,0,0.35)", full(b), "fill", undefined, (c) => c.rect(0, 0, 1024, 450)),
            () => u.avatar && e.avatar(ctx, b, u.avatar, 412, 40, 200, 8, accent),
            () =>
              e.textBox(ctx, b, o.title ?? `**Welcome ${escapeRich(u.name)}**`, 40, 275, 944, {
                ...font,
                size: "56",
                fit: "true",
                minSize: "24",
                maxLines: "1",
                align: "center",
                color: "#ffffff",
              }),
            () =>
              o.subtitle &&
              e.textBox(ctx, b, o.subtitle, 60, 350, 904, {
                ...font,
                size: "32",
                fit: "true",
                minSize: "16",
                maxLines: "2",
                align: "center",
                color: "#dddddd",
              }),
          ]),
        )
      },
    }),
    defineFunction({
      name: "$profileCard",
      args: [arg.string().optional().rest()],
      run: (ctx, opts = []) => {
        const fn = "$profileCard"
        const o = named(fn, opts, [
          "user",
          "avatar",
          "username",
          "bio",
          "stats",
          "banner",
          "background",
          "accent",
          "font",
          "name",
        ])
        const accent = o.accent || "#5865f2"
        const bg = o.background || "#1e1f22"
        const { b, bgStep } = card(ctx, o.name || "profileCard", 800, 500, bg)
        const font: { [k: string]: string } = o.font ? { font: o.font } : {}
        const stats = (o.stats ?? "")
          .split("|")
          .filter((s) => s.trim())
          .map((s) => {
            const at = s.indexOf(":")
            return at < 0 ? ["", s.trim()] : [s.slice(0, at).trim(), s.slice(at + 1).trim()]
          })
        return then(cardUser(ctx, fn, o), (u) =>
          seq([
            bgStep,
            () =>
              e.background(
                ctx,
                b,
                o.banner || `linear-gradient(90deg, ${accent}, #eb459e)`,
                { x: 0, y: 0, w: 800, h: 180 },
                0,
              ),
            () => u.avatar && e.avatar(ctx, b, u.avatar, 40, 100, 160, 8, isStyle(bg) ? bg : "#1e1f22"),
            () =>
              e.textBox(ctx, b, `**${escapeRich(u.name)}**`, 230, 190, 530, {
                ...font,
                size: "40",
                fit: "true",
                minSize: "18",
                maxLines: "1",
                color: "#ffffff",
              }),
            () =>
              o.bio &&
              e.textBox(ctx, b, o.bio, 40, 290, 720, {
                ...font,
                size: "24",
                height: "90",
                fit: "true",
                minSize: "14",
                color: "#dbdee1",
              }),
            ...stats.map(([label, value], i) => () => {
              const w = (720 - 16 * (stats.length - 1)) / stats.length
              const x = 40 + i * (w + 16)
              return seq([
                () =>
                  e.paint(ctx, b, "rgba(255,255,255,0.06)", full(b), "fill", undefined, (c) =>
                    c.roundRect(x, 400, w, 70, 14),
                  ),
                () =>
                  e.textBox(ctx, b, label ?? "", x, 406, w, {
                    ...font,
                    size: "18",
                    align: "center",
                    maxLines: "1",
                    color: "#b5bac1",
                  }),
                () =>
                  e.textBox(ctx, b, `**${value}**`, x, 432, w, {
                    ...font,
                    size: "28",
                    fit: "true",
                    minSize: "12",
                    align: "center",
                    maxLines: "1",
                    color: accent,
                  }),
              ])
            }),
          ]),
        )
      },
    }),
  ]
}

export function defeatCanvas(options: CanvasOptions = {}): Extension & { engine: CanvasEngine } {
  const engine = new CanvasEngine(options)
  return { engine, ...defineExtension({ name: "@bydefeat/defeat.canvas", functions: functions(engine) }) }
}

/** The extension's functions for tools such as the language server. Bots use defeatCanvas(). */
export const definitions = (): Extension => defeatCanvas()
