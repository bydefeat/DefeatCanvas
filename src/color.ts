import { DefeatError } from "@bydefeat/defeatscript"
import { createCanvas } from "@napi-rs/canvas"

const probe = createCanvas(1, 1).getContext("2d")
const SENTINEL = "#010203"
const OTHER = "#040506"

export type RGBA = [number, number, number, number]

export const parseColor = (input: string): string => {
  const s = input.trim()
  if (/^\d{1,8}$/.test(s) && Number(s) <= 0xffffff) return `#${Number(s).toString(16).padStart(6, "0")}`
  if (/^(0x)?[0-9a-f]{6}$/i.test(s)) return `#${s.slice(-6)}`
  // an invalid colour leaves fillStyle unchanged: try from two different starting colours, so a colour
  // that happens to equal one of them (in any spelling: rgb(1,2,3), #010203ff) is still accepted
  const parsed = (start: string) => {
    probe.fillStyle = start
    probe.fillStyle = s
    return probe.fillStyle as string
  }
  const out = parsed(SENTINEL)
  if (out === SENTINEL && parsed(OTHER) === OTHER) throw new DefeatError(`Invalid colour "${input}"`)
  return out
}

export const isColor = (input: string): boolean => {
  try {
    parseColor(input)
    return true
  } catch {
    return false
  }
}

export const toRGBA = (input: string): RGBA => {
  const c = parseColor(input)
  if (c.startsWith("#")) return [1, 3, 5].map((i) => Number.parseInt(c.slice(i, i + 2), 16)).concat(1) as RGBA
  const [r = 0, g = 0, b = 0, a = 1] = (c.match(/[\d.]+/g) ?? []).map(Number)
  return [r, g, b, a]
}

const hex2 = (n: number) => Math.round(n).toString(16).padStart(2, "0")

const hsl = ([r, g, b]: RGBA): [number, number, number] => {
  const [R, G, B] = [r / 255, g / 255, b / 255]
  const max = Math.max(R, G, B)
  const min = Math.min(R, G, B)
  const l = (max + min) / 2
  const d = max - min
  if (!d) return [0, 0, Math.round(l * 100)]
  const s = d / (1 - Math.abs(2 * l - 1))
  const h = max === R ? ((G - B) / d) % 6 : max === G ? (B - R) / d + 2 : (R - G) / d + 4
  return [Math.round((h * 60 + 360) % 360), Math.round(s * 100), Math.round(l * 100)]
}

export const COLOR_FORMATS = ["hex", "hexa", "rgb", "rgba", "hsl", "int", "array"] as const

export const formatColor = (
  input: string,
  format: (typeof COLOR_FORMATS)[number] = "hex",
): string | number | number[] => {
  const c = toRGBA(input)
  const [r, g, b, a] = c
  switch (format) {
    case "hexa":
      return `#${hex2(r)}${hex2(g)}${hex2(b)}${hex2(a * 255)}`
    case "rgb":
      return `rgb(${r}, ${g}, ${b})`
    case "rgba":
      return `rgba(${r}, ${g}, ${b}, ${a})`
    case "hsl": {
      const [h, s, l] = hsl(c)
      return a < 1 ? `hsla(${h}, ${s}%, ${l}%, ${a})` : `hsl(${h}, ${s}%, ${l}%)`
    }
    case "int":
      return (r << 16) | (g << 8) | b
    case "array":
      return c
    default:
      return `#${hex2(r)}${hex2(g)}${hex2(b)}`
  }
}
