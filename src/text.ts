export interface Span {
  text: string
  bold?: boolean
  italic?: boolean
  color?: string
  emoji?: string
}

export interface Piece {
  text: string
  font: string
  color?: string
  emoji?: string
  width: number
  space: boolean
}

export type Measure = (text: string, font: string) => number

export interface LayoutOptions {
  size: number
  family: string
  weight?: string
  maxWidth: number
  maxLines?: number
  maxHeight?: number
  minSize?: number
  lineHeight?: number
  ellipsis?: string
  measure: Measure
}

export interface Layout {
  lines: Piece[][]
  widths: number[]
  size: number
  lineHeight: number
  truncated: boolean
  broken: boolean
}

const EMOJI =
  /(?:\p{RI}\p{RI}|\p{Extended_Pictographic}(?:️|\p{EMod})?(?:‍\p{Extended_Pictographic}(?:️|\p{EMod})?)*|[#*0-9]️⃣)/uy

export const emojiCode = (emoji: string): string =>
  [...emoji]
    .map((c) => c.codePointAt(0)?.toString(16))
    .filter((c) => c !== "fe0f" || emoji.includes("‍"))
    .join("-")

/**
 * Whether a tag can be a colour: a name, #hex or a function such as rgb(...). Discord colour numbers and
 * bare hex are colours elsewhere, but as tags they would turn text like "<100>" into markup.
 */
const colorTag = (s: string): boolean =>
  /^(#[0-9a-f]+|[a-z]+|[a-z-]+\(.*\))$/i.test(s) && !/^(0x)?[0-9a-f]{6}$/i.test(s)

/** Escapes the characters parseRich treats as markup, for text that must be drawn as it is (user names). */
export const escapeRich = (s: string): string => s.replace(/[\\*<]/g, "\\$&")

export const parseRich = (
  input: string,
  isColor: (s: string) => boolean,
  emojiURL?: string | false,
  cdn = "https://cdn.discordapp.com",
): Span[] => {
  const spans: Span[] = []
  const colors: string[] = []
  let bold = false
  let italic = false
  let text = ""
  const flush = () => {
    if (text) spans.push({ text, bold, italic, color: colors.at(-1) })
    text = ""
  }
  for (let i = 0; i < input.length; ) {
    const rest = input.slice(i)
    if (rest[0] === "\\" && rest.length > 1) {
      text += rest[1]
      i += 2
      continue
    }
    // before "*": the keycap emoji *️⃣ starts with an asterisk that is not markup
    EMOJI.lastIndex = i
    const emoji = EMOJI.exec(input)
    if (emoji && !/^[0-9#*]$/.test(emoji[0])) {
      if (emojiURL) {
        flush()
        spans.push({ text: emoji[0], emoji: emojiURL.replace("{code}", emojiCode(emoji[0])) })
      } else text += emoji[0]
      i += emoji[0].length
      continue
    }
    if (rest.startsWith("**")) {
      flush()
      bold = !bold
      i += 2
      continue
    }
    if (rest[0] === "*") {
      flush()
      italic = !italic
      i++
      continue
    }
    const custom = /^<(a?):\w+:(\d{15,21})>/.exec(rest)
    if (custom) {
      flush()
      spans.push({ text: "", emoji: `${cdn}/emojis/${custom[2]}.${custom[1] ? "gif" : "png"}` })
      i += custom[0].length
      continue
    }
    if (rest.startsWith("</>")) {
      flush()
      colors.pop()
      i += 3
      continue
    }
    const tag = /^<([^<>\s][^<>]*)>/.exec(rest)
    if (tag?.[1] && colorTag(tag[1]) && isColor(tag[1])) {
      flush()
      colors.push(tag[1])
      i += tag[0].length
      continue
    }
    const ch = String.fromCodePoint(input.codePointAt(i) ?? 0)
    text += ch
    i += ch.length
  }
  flush()
  return spans
}

export const fontString = (size: number, family: string, bold?: boolean, italic?: boolean, weight = "") =>
  `${italic ? "italic " : ""}${bold ? "bold " : weight ? `${weight} ` : ""}${size}px ${family}`

const pieces = (spans: Span[], o: LayoutOptions, size: number): (Piece | "\n")[] => {
  const out: (Piece | "\n")[] = []
  for (const s of spans) {
    const font = fontString(size, o.family, s.bold, s.italic, o.weight)
    if (s.emoji) {
      out.push({ text: s.text, font, emoji: s.emoji, width: size * 1.1, space: false })
      continue
    }
    for (const part of s.text.split(/(\n|[^\S\n]+)/)) {
      if (!part) continue
      if (part === "\n") out.push("\n")
      else {
        const space = !part.trim()
        out.push({ text: part, font, color: s.color, width: o.measure(part, font), space })
      }
    }
  }
  return out
}

const widthOf = (line: Piece[]) => {
  let end = line.length
  while (end > 0 && line[end - 1]?.space) end--
  let w = 0
  for (let i = 0; i < end; i++) w += (line[i] as Piece).width
  return w
}

const breakChars = (p: Piece, room: number, max: number, measure: Measure): Piece[] => {
  const out: Piece[] = []
  // code unit offsets of the code points, so a chunk never splits a surrogate pair
  const at: number[] = []
  for (let i = 0; i < p.text.length; i += (p.text.codePointAt(i) ?? 0) > 0xffff ? 2 : 1) at.push(i)
  at.push(p.text.length)
  const n = at.length - 1
  const slice = (a: number, b: number) => p.text.slice(at[a], at[b])
  let limit = room
  for (let start = 0; start < n; limit = max) {
    // the longest chunk that fits, at least one character: grow exponentially, then binary search, so a
    // long word costs O(line length x log) measurements instead of one per character
    const fits = (end: number) => measure(slice(start, end), p.font) <= limit
    let good = start + 1
    let bad = n + 1
    for (let step = 1; good < n; step *= 2) {
      const next = Math.min(n, good + step)
      if (!fits(next)) {
        bad = next
        break
      }
      good = next
    }
    while (bad - good > 1) {
      const mid = (good + bad) >> 1
      if (fits(mid)) good = mid
      else bad = mid
    }
    const text = slice(start, good)
    out.push({ ...p, text, width: measure(text, p.font) })
    start = good
  }
  return out
}

const wrap = (items: (Piece | "\n")[], max: number, measure: Measure): Piece[][] => {
  const lines: Piece[][] = [[]]
  let width = 0
  const newline = () => {
    lines.push([])
    width = 0
  }
  for (const item of items) {
    if (item === "\n") {
      newline()
      continue
    }
    const line = lines.at(-1) as Piece[]
    if (item.space) {
      if (line.length) {
        line.push(item)
        width += item.width
      }
      continue
    }
    if (width + item.width <= max || (!line.length && item.width <= max)) {
      line.push(item)
      width += item.width
      continue
    }
    if (item.width > max && !item.emoji) {
      // the word starts on this line only if its first character fits in what is left of it
      let room = line.length ? max - width : max
      if (room < max) {
        const first = String.fromCodePoint(item.text.codePointAt(0) ?? 0)
        if (room <= 0 || measure(first, item.font) > room) {
          newline()
          room = max
        }
      }
      breakChars(item, room, max, measure).forEach((part, i) => {
        if (i > 0) newline()
        ;(lines.at(-1) as Piece[]).push(part)
        width += part.width
      })
      continue
    }
    newline()
    ;(lines.at(-1) as Piece[]).push(item)
    width = item.width
  }
  return lines
}

/** The longest start of `text` (whole code points) no wider than `room`, found by binary search. */
const longestFit = (text: string, font: string, room: number, measure: Measure): string => {
  const at: number[] = []
  for (let i = 0; i < text.length; i += (text.codePointAt(i) ?? 0) > 0xffff ? 2 : 1) at.push(i)
  at.push(text.length)
  let good = 0
  let bad = at.length
  while (bad - good > 1) {
    const mid = (good + bad) >> 1
    if (measure(text.slice(0, at[mid]), font) <= room) good = mid
    else bad = mid
  }
  return text.slice(0, at[good])
}

const ellipsize = (line: Piece[], max: number, ellipsis: string, measure: Measure): Piece[] => {
  const last = line.findLast((p) => !p.space) ?? line[0]
  const font = last?.font ?? ""
  const dots: Piece = { text: ellipsis, font, color: last?.color, width: measure(ellipsis, font), space: false }
  const out = line.slice()
  while (out.length && (out.at(-1)?.space || widthOf(out) + dots.width > max)) {
    const p = out.pop() as Piece
    if (p.space || p.emoji) continue
    const room = max - dots.width - out.reduce((a, q) => a + q.width, 0)
    const text = longestFit(p.text, p.font, room, measure)
    if (text) {
      out.push({ ...p, text, width: measure(text, p.font) })
      break
    }
  }
  return [...out, dots]
}

const attempt = (spans: Span[], o: LayoutOptions, size: number): Layout => {
  const lh = size * (o.lineHeight ?? 1.2)
  const byHeight = o.maxHeight ? Math.max(1, Math.floor((o.maxHeight + 0.001) / lh)) : Number.POSITIVE_INFINITY
  // at least one whole line: 0, negative or fractional limits would leave no line to put the ellipsis on
  const maxLines = o.maxLines === undefined ? Number.POSITIVE_INFINITY : Math.max(1, Math.floor(o.maxLines) || 1)
  const limit = Math.min(maxLines, byHeight)
  const items = pieces(spans, o, size)
  const broken = items.some((p) => p !== "\n" && !p.space && !p.emoji && p.width > o.maxWidth)
  let lines = wrap(items, o.maxWidth, o.measure)
  const truncated = lines.length > limit
  if (truncated) {
    lines = lines.slice(0, limit)
    lines[limit - 1] = ellipsize(lines[limit - 1] as Piece[], o.maxWidth, o.ellipsis ?? "…", o.measure)
  }
  return { lines, widths: lines.map(widthOf), size, lineHeight: lh, truncated, broken }
}

export const layout = (spans: Span[], o: LayoutOptions): Layout => {
  const max = o.size
  const min = o.minSize
  if (!min || min >= max) return attempt(spans, o, max)
  const first = attempt(spans, o, max)
  if (!first.truncated && !first.broken) return first
  let lo = Math.ceil(min)
  let hi = Math.floor(max) - 1
  let best: Layout | undefined
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const l = attempt(spans, o, mid)
    if (l.truncated || l.broken) hi = mid - 1
    else {
      best = l
      lo = mid + 1
    }
  }
  return best ?? attempt(spans, o, min)
}
