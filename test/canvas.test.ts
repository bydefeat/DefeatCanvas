import { afterAll, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Container, compile, DefeatClient, run, withTenant } from "@bydefeat/defeatscript"
import { createCanvas, GifEncoder } from "@napi-rs/canvas"
import {
  type CanvasOptions,
  decodeGif,
  defeatCanvas,
  emojiCode,
  escapeRich,
  flex,
  formatColor,
  isColor,
  LRU,
  layout,
  parseColor,
  parseRich,
  probeSize,
} from "../src/index.js"

const png = (w: number, h: number, color = "#ff0000") => {
  const c = createCanvas(w, h)
  const x = c.getContext("2d")
  x.fillStyle = color
  x.fillRect(0, 0, w, h)
  return new Uint8Array(c.encodeSync("png"))
}

const hits = new Map<string, number>()
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const { pathname: path, port } = new URL(req.url)
    hits.set(path, (hits.get(path) ?? 0) + 1)
    if (path === "/hop/private") return Response.redirect(`http://127.0.0.1:${port}/red.png`, 302)
    if (path === "/hop/trusted") return Response.redirect(`http://localhost:${port}/red.png`, 302)
    if (path === "/anim.json")
      return new Response(JSON.stringify({ v: "5.7.0", fr: 30, ip: 0, op: 30, w: 8, h: 8, layers: [] }), {
        headers: { "content-type": "application/json" },
      })
    if (path === "/red.png" || path.startsWith("/avatars/"))
      return new Response(png(10, 10), { headers: { "content-type": "image/png" } })
    if (path.startsWith("/embed/avatars/"))
      return new Response(png(10, 10, "#00ff00"), { headers: { "content-type": "image/png" } })
    if (path === "/html") return new Response("<html></html>", { headers: { "content-type": "text/html" } })
    if (path === "/fake.png") return new Response("not really a png", { headers: { "content-type": "image/png" } })
    if (path === "/big") return new Response(new Uint8Array(2_000_000), { headers: { "content-type": "image/png" } })
    if (path === "/slow") {
      await Bun.sleep(500)
      return new Response(png(2, 2), { headers: { "content-type": "image/png" } })
    }
    if (path === "/bomb.png") {
      const b = png(2, 2)
      new DataView(b.buffer, b.byteOffset).setUint32(16, 100_000)
      new DataView(b.buffer, b.byteOffset).setUint32(20, 100_000)
      return new Response(b, { headers: { "content-type": "image/png" } })
    }
    if (path === "/anim.gif") {
      const enc = new GifEncoder(4, 4, { repeat: 0 })
      enc.addFrame(new Uint8Array(64).fill(255), 4, 4, { delay: 30 })
      const blue = new Uint8Array(64)
      for (let i = 0; i < 16; i++) blue.set([0, 0, 255, 255], i * 4)
      enc.addFrame(blue, 4, 4, { delay: 60 })
      return new Response(new Uint8Array(enc.finish()), { headers: { "content-type": "image/gif" } })
    }
    return new Response("missing", { status: 404 })
  },
})
const base = `http://localhost:${server.port}`
const dirs: string[] = []
afterAll(() => {
  server.stop(true)
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

const MSG = {
  id: "m1",
  channel_id: "c1",
  guild_id: "g1",
  author: { id: "175928847299117063", username: "alice", global_name: "Alice" },
}

const setup = (options: CanvasOptions = {}, allowUnsafe = false) => {
  const ext = defeatCanvas({ emoji: false, cdn: base, ...options })
  const client = new DefeatClient({ token: "t", extensions: [ext], allowUnsafe })
  client.cache.users.set(MSG.author.id, { ...MSG.author, avatar: "abc", discriminator: "0" } as never)
  let container = new Container()
  const exec = (code: string) => {
    container = new Container()
    return run(compile(code, client.registry, { allowUnsafe }), {
      data: { client, container, message: MSG, args: [] },
      net: { allowPrivate: true },
    })
  }
  return { ext, client, exec, files: () => container.files }
}

const DEJAVU = "/usr/share/fonts/truetype/dejavu"
const FONT_FILES = { "font.ttf": "DejaVuSans.ttf", "bold.ttf": "DejaVuSans-Bold.ttf" }
const noDejaVu = !Object.values(FONT_FILES).every((f) => existsSync(`${DEJAVU}/${f}`))

const renamedFont = (family: string) => {
  const files = FONT_FILES
  const from = (f: string) => `${DEJAVU}/${f}`
  if (family.length !== 11) throw new Error("The family must be as long as DejaVu Sans")
  const dir = mkdtempSync(join(tmpdir(), "canvas-font-"))
  dirs.push(dir)
  for (const [name, file] of Object.entries(files)) {
    const bytes = readFileSync(from(file))
    for (const [a, b] of [
      [Buffer.from("DejaVu Sans"), Buffer.from(family)],
      [Buffer.from("DejaVu Sans", "utf16le").swap16(), Buffer.from(family, "utf16le").swap16()],
    ] as const)
      for (let i = bytes.indexOf(a); i >= 0; i = bytes.indexOf(a, i + 1)) b.copy(bytes, i)
    writeFileSync(join(dir, name), bytes)
  }
  return dir
}

const px = (code: string, ...points: [number, number][]) => {
  const { exec } = setup()
  return exec(`${code}${points.map(([x, y]) => `$getPixel[${x};${y}]`).join("|")}`)
}

describe("registration", () => {
  test("adds functions without shadowing any core function", () => {
    const core = new Set(new DefeatClient({ token: "t" }).registry.names())
    const names =
      defeatCanvas().functions?.flatMap((f) => ("functions" in f ? f.functions : [f]).map((x) => x.name)) ?? []
    expect(names.length).toBeGreaterThan(100)
    expect(names.filter((n) => core.has(n))).toEqual([])
    expect(new Set(names).size).toBe(names.length)
  })

  test("$saveCanvas is unsafe", () => {
    const { client } = setup()
    expect(() => compile("$createCanvas[a;1;1]$saveCanvas[x.png]", client.registry)).toThrow(/unsafe/)
  })
})

describe("colours", () => {
  test("parses names, hex, rgb, hsl, Discord ints and bare hex", () => {
    expect(parseColor("red")).toBe("#ff0000")
    expect(parseColor("#abc")).toBe("#aabbcc")
    expect(parseColor("rgba(255, 0, 0, 0.5)")).toBe("rgba(255, 0, 0, 0.5)")
    expect(parseColor("hsl(120, 100%, 50%)")).toBe("#00ff00")
    expect(parseColor("5793266")).toBe("#5865f2")
    expect(parseColor("0")).toBe("#000000")
    expect(parseColor("ff8800")).toBe("#ff8800")
    expect(parseColor("#010203")).toBe("#010203")
    expect(() => parseColor("notacolour")).toThrow(/Invalid colour/)
    expect(() => parseColor("#ggg")).toThrow()
    expect(isColor("rebeccapurple")).toBe(true)
  })

  test("converts between formats", () => {
    expect(formatColor("#5865f2", "int")).toBe(5793266)
    expect(formatColor("red", "rgb")).toBe("rgb(255, 0, 0)")
    expect(formatColor("rgba(0,0,255,0.5)", "hexa")).toBe("#0000ff80")
    expect(formatColor("#00ff00", "hsl")).toBe("hsl(120, 100%, 50%)")
    expect(formatColor("white", "array")).toEqual([255, 255, 255, 1])
    const { exec } = setup()
    expect(exec("$parseColor[16711680]|$hexToRgb[#00f]|$rgbaToHex[rgba(255,255,255,0)]|$isColor[nope]")).toBe(
      "#ff0000|rgb(0, 0, 255)|#ffffff00|false",
    )
  })
})

describe("text layout", () => {
  const measure = (t: string) => t.length * 10
  const opts = { size: 10, family: "x", maxWidth: 100, measure }
  const text = (l: ReturnType<typeof layout>) =>
    l.lines.map((line) =>
      line
        .map((p) => p.text)
        .join("")
        .trimEnd(),
    )

  test("wraps words greedily and honours newlines", () => {
    const l = layout([{ text: "aaa bbb ccc ddd\neee" }], opts)
    expect(text(l)).toEqual(["aaa bbb", "ccc ddd", "eee"])
    expect(l.widths).toEqual([70, 70, 30])
  })

  test("breaks words longer than the line by character", () => {
    expect(text(layout([{ text: "ab abcdefghijklmnop" }], opts))).toEqual(["ab abcdefg", "hijklmnop"])
  })

  test("max lines adds an ellipsis that fits", () => {
    const l = layout([{ text: "aaaa bbbb cccc dddd eeee ffff" }], { ...opts, maxLines: 2, ellipsis: "..." })
    expect(l.truncated).toBe(true)
    expect(text(l)).toEqual(["aaaa bbbb", "cccc dd..."])
    expect(l.widths[1]).toBeLessThanOrEqual(100)
  })

  test("max height limits lines", () => {
    const l = layout([{ text: "a b c d e f g h i j k l m n o p q r s t u v" }], {
      ...opts,
      maxWidth: 30,
      maxHeight: 36,
    })
    expect(l.lines.length).toBe(3)
    expect(l.truncated).toBe(true)
  })

  test("auto-fit picks the largest size that fits", () => {
    const scaled = (t: string, font: string) => t.length * Number(/(\d+)px/.exec(font)?.[1])
    const l = layout([{ text: "hello world" }], { ...opts, measure: scaled, size: 40, minSize: 4, maxLines: 1 })
    expect(l.size).toBe(9)
    expect(l.truncated).toBe(false)
    const tiny = layout([{ text: "hello world" }], { ...opts, measure: scaled, size: 40, minSize: 20, maxLines: 1 })
    expect(tiny.size).toBe(20)
    expect(tiny.truncated).toBe(true)
  })

  test("parses rich text spans and emoji", () => {
    const spans = parseRich("a **b** *c* <#f00>d</> \\*e <:x:123456789012345678> 👍🏽", isColor, "e/{code}", "cdn")
    expect(spans.map((s) => [s.text, !!s.bold, !!s.italic, s.color ?? "", s.emoji ?? ""])).toEqual([
      ["a ", false, false, "", ""],
      ["b", true, false, "", ""],
      [" ", false, false, "", ""],
      ["c", false, true, "", ""],
      [" ", false, false, "", ""],
      ["d", false, false, "#f00", ""],
      [" *e ", false, false, "", ""],
      ["", false, false, "", "cdn/emojis/123456789012345678.png"],
      [" ", false, false, "", ""],
      ["👍🏽", false, false, "", "e/1f44d-1f3fd"],
    ])
    expect(parseRich("<@123> <notacolour>", isColor)[0]?.text).toBe("<@123> <notacolour>")
    expect(emojiCode("❤️")).toBe("2764")
    expect(emojiCode("👨‍👩‍👧")).toBe("1f468-200d-1f469-200d-1f467")
  })

  test("$textBox draws wrapped, coloured text", () => {
    const out = px(
      "$createCanvas[t;200;100;#000]$textBox[<#00ff00>████ ████ ████</>;0;0;200;size=40;lineHeight=1]",
      [10, 20],
      [10, 60],
      [190, 90],
    )
    expect(out).toBe("#00ff00|#00ff00|#000000")
  })

  test("$textBox rejects unknown options", () => {
    const { exec } = setup()
    expect(() => exec("$createCanvas[t;10;10]$textBox[x;0;0;10;colour=red]")).toThrow(/unknown option "colour"/)
  })

  test("$measureText measures with the given font", () => {
    const { exec } = setup()
    expect(Number(exec("$measureText[hello;20px sans-serif]"))).toBeGreaterThan(
      Number(exec("$measureText[hello;10px sans-serif]")),
    )
  })
})

describe("drawing", () => {
  test("shapes fill the right pixels", () => {
    expect(px("$createCanvas[a;20;20]$drawRect[5;5;10;10;blue]", [10, 10], [2, 2])).toBe("#0000ff|#00000000")
    expect(px("$createCanvas[a;20;20]$drawCircle[10;10;5;red]", [10, 10], [1, 1])).toBe("#ff0000|#00000000")
    expect(px("$createCanvas[a;20;20;white]$drawRect[0;0;20;20;;0;clear]", [5, 5])).toBe("#00000000")
    expect(px("$createCanvas[a;20;20]$drawPolygon[0,0 20,0 0,20;lime]", [2, 2], [18, 18])).toBe("#00ff00|#00000000")
    expect(px("$createCanvas[a;20;20]$drawPath[M0 0 H20 V10 H0 Z;#123456]", [5, 5], [5, 15])).toBe("#123456|#00000000")
    expect(px("$createCanvas[a;20;20]$drawLine[0;10;20;10;red;4]", [10, 10], [10, 2])).toBe("#ff0000|#00000000")
    expect(px("$createCanvas[a;20;20]$beginPath$rect[0;0;10;20]$fill[#ff00ff]", [5, 5], [15, 5])).toBe(
      "#ff00ff|#00000000",
    )
  })

  test("gradients span the shape's own box", () => {
    expect(
      px("$createCanvas[a;100;10]$drawRect[0;0;100;10;linear-gradient(to right, red, blue)]", [1, 5], [98, 5]),
    ).toMatch(/^#f[a-f0-9]00[0-9a-f]{2}\|#0[0-9a-f]00f[a-f]$/)
    expect(
      px("$createCanvas[a;100;10]$drawRect[50;0;50;10;linear-gradient(90deg, #000 0%, #fff 100%)]", [51, 5]),
    ).toMatch(/^#0/)
    expect(px("$createCanvas[a;20;20]$drawRect[0;0;20;20;radial-gradient(white, black)]", [10, 10], [0, 0])).toMatch(
      /^#f[0-9a-f]{5}\|#[0-3]/,
    )
  })

  test("compositing, opacity, filters, clipping and transforms", () => {
    expect(px("$createCanvas[a;10;10;#ffff00]$blendMode[multiply]$drawRect[0;0;10;10;#00ffff]", [5, 5])).toBe("#00ff00")
    expect(px("$createCanvas[a;10;10;#000]$opacity[0.5]$drawRect[0;0;10;10;#fff]", [5, 5])).toBe("#808080")
    expect(px("$createCanvas[a;10;10;#ff0000]$applyFilter[grayscale(100%)]", [5, 5])).toBe("#363636")
    expect(px("$createCanvas[a;10;10;#ff0000]$applyFilter[invert(100%);0;0;5;10]", [2, 5], [8, 5])).toBe(
      "#00ffff|#ff0000",
    )
    expect(px("$createCanvas[a;10;10]$beginPath$rect[0;0;5;10]$clip$drawRect[0;0;10;10;red]", [2, 2], [8, 8])).toBe(
      "#ff0000|#00000000",
    )
    expect(px("$createCanvas[a;20;20]$translate[10;10]$drawRect[0;0;5;5;red]", [12, 12], [2, 2])).toBe(
      "#ff0000|#00000000",
    )
    expect(px("$createCanvas[a;20;20]$rotate[90]$drawRect[0;0;20;5;red]", [17, 10], [10, 2])).toBe("#ff0000|#00000000")
    expect(px("$createCanvas[a;20;20]$scale[2]$drawRect[0;0;5;5;red]", [8, 8], [12, 12])).toBe("#ff0000|#00000000")
    const { exec } = setup()
    expect(exec("$createCanvas[a;1;1]$translate[3;4]$getTransform")).toBe("[1,0,0,1,3,4]")
    expect(exec("$createCanvas[a;1;1]$filter[blur(2px)]$addFilter[sepia(1)]$removeFilter[blur]$getFilter")).toBe(
      "sepia(1)",
    )
  })

  test("pixels can be written and read", () => {
    const { exec } = setup()
    expect(exec("$createCanvas[a;2;1]$setPixels[0;0;2;1;red, rgba(0,0,255,0.5)]$getPixels[0;0;2;1]")).toBe(
      '["#ff0000ff","#0000ff80"]',
    )
    expect(exec("$createCanvas[a;1;1;#5865f2]$getPixel[0;0;int]")).toBe("5793266")
  })

  test("canvases are named, switchable, resizable and trimmable", () => {
    const { exec } = setup()
    expect(
      exec(
        "$createCanvas[a;10;10]$createCanvas[b;5;5]$canvasSize[width]-$useCanvas[a]$canvasSize[width]-$canvasSize[height;b]",
      ),
    ).toBe("5-10-5")
    expect(exec("$createCanvas[a;20;20]$drawRect[5;6;4;3;red]$trimCanvas$canvasSize")).toBe('{"width":4,"height":3}')
    expect(
      exec("$createCanvas[a;4;4;red]$resizeCanvas[8;2;scale]$canvasSize[width]x$canvasSize[height]$getPixel[7;1]"),
    ).toBe("8x2#ff0000")
    expect(() => exec("$drawRect[0;0;1;1;red]")).toThrow(/No canvas yet/)
    expect(() => exec("$createCanvas[a;5000;10]")).toThrow(/between 1 and 4096/)
    expect(() => exec("$createCanvas[a;10;10]$useCanvas[zzz]")).toThrow(/No canvas named/)
  })

  test("kept canvases survive across runs", () => {
    const { exec } = setup({ keep: 1 })
    exec("$createCanvas[k;3;3;red]$keepCanvas")
    expect(exec("$canvasExists[k]$useCanvas[k]$getPixel[1;1]")).toBe("true#ff0000")
    exec("$createCanvas[j;1;1]$keepCanvas")
    expect(exec("$canvasExists[k]")).toBe("false")
  })

  test("layout boxes split rows and columns", () => {
    expect(flex(100, 10, ["20", "1fr", "2fr"])).toEqual([20, 20, 40])
    expect(flex(100, 0, ["50%", "auto"])).toEqual([50, 50])
    const { exec } = setup()
    expect(
      exec(
        "$createCanvas[a;300;100]$layout[row;;10;avatar=100;info]$layout[column;info;0;top=1fr;bottom=1fr]$box[info;x] $box[bottom;y] $box[bottom;width]",
      ),
    ).toBe("110 50 190")
  })
})

describe("images", () => {
  test("the default network policy keeps scripts off private and local addresses", async () => {
    const { client } = setup({ cdn: "https://cdn.discordapp.com" })
    const strict = (code: string) =>
      run(compile(code, client.registry), { data: { client, container: new Container(), message: MSG, args: [] } })
    const before = hits.get("/red.png") ?? 0
    await expect(Promise.resolve().then(() => strict(`$loadImage[${base}/red.png]`))).rejects.toThrow(/private|local/i)
    await expect(Promise.resolve().then(() => strict(`$registerFont[${base}/font.ttf;X]`))).rejects.toThrow(
      /private|local/i,
    )
    await expect(
      Promise.resolve().then(() => strict("$loadImage[http://169.254.169.254/latest/meta-data/]")),
    ).rejects.toThrow(/private|local/i)
    expect(hits.get("/red.png") ?? 0).toBe(before)
  })

  test("$dominantColor gives an image's most common colour", async () => {
    const { exec } = setup()
    expect(await exec(`$dominantColor[${base}/red.png]`)).toBe("#ff0000")
    expect(await exec("$createCanvas[d;10;10;#3366ff]$drawRect[0;0;3;3;#ff0000]$dominantColor[canvas:d;rgb]")).toBe(
      "rgb(51, 102, 255)",
    )
    await expect(Promise.resolve().then(() => exec("$createCanvas[e;4;4]$dominantColor[canvas:e]"))).rejects.toThrow(
      /no opaque/,
    )
  })

  test("an image cached by a run that may reach private hosts is not handed to one that may not", async () => {
    const { client, exec } = setup({ cdn: "https://cdn.discordapp.com" })
    const strict = (code: string) =>
      run(compile(code, client.registry), { data: { client, container: new Container(), message: MSG, args: [] } })
    expect(await exec(`$loadImage[${base}/red.png;r]$imageSize[r]`)).toBe(`{"width":10,"height":10}`)
    await expect(Promise.resolve().then(() => strict(`$loadImage[${base}/red.png]`))).rejects.toThrow(/private|local/i)
  })

  test("the owner's configured cdn may be a private address; the network limit caps image size", async () => {
    const { client } = setup()
    const strict = (code: string, net = {}) =>
      run(compile(code, client.registry), {
        data: { client, container: new Container(), message: MSG, args: [] },
        net,
      })
    expect(await strict(`$loadImage[${MSG.author.id};a]$imageSize[a]`)).toBe(`{"width":10,"height":10}`)
    await expect(
      Promise.resolve().then(() => strict(`$loadImage[${base}/big;b]`, { allowPrivate: true, maxBytes: 1000 })),
    ).rejects.toThrow(/larger than 1000/)
  })

  test("draws data URIs, canvases and SVG with fit modes and radius", () => {
    const uri = `data:image/png\\;base64,${Buffer.from(png(10, 20, "#00ff00")).toString("base64")}`
    expect(px(`$createCanvas[a;20;20]$drawImage[${uri};0;0;20;20;;contain]`, [10, 10], [1, 10])).toBe(
      "#00ff00|#00000000",
    )
    expect(px(`$createCanvas[a;20;20]$drawImage[${uri};0;0;20;20]`, [1, 1])).toBe("#00ff00")
    expect(px(`$createCanvas[a;20;20]$drawImage[${uri};0;0;20;20;circle]`, [0, 0], [10, 10])).toBe("#00000000|#00ff00")
    expect(px("$createCanvas[src;4;4;blue]$createCanvas[dst;8;8]$drawImage[canvas:src;0;0;8;8]", [7, 7])).toBe(
      "#0000ff",
    )
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4" fill="red"/></svg>'
    expect(px(`$createCanvas[a;4;4]$drawImage[${svg};0;0]`, [2, 2])).toBe("#ff0000")
  })

  test("fetches once, caches and dedupes concurrent loads", async () => {
    const { exec } = setup()
    hits.delete("/red.png")
    const out = await exec(
      `$createCanvas[a;10;10]$drawImage[${base}/red.png;0;0]$drawImage[${base}/red.png;0;0]$getPixel[5;5]`,
    )
    expect(out).toBe("#ff0000")
    await exec(`$imageSize[${base}/red.png;width]`)
    expect(hits.get("/red.png")).toBe(1)
    const { exec: other } = setup()
    hits.delete("/red.png")
    await Promise.all([other(`$loadImage[${base}/red.png]`), other(`$loadImage[${base}/red.png]`)])
    expect(hits.get("/red.png")).toBe(1)
  })

  test("rejects non-images, oversized bodies, decompression bombs and slow servers", async () => {
    const { exec } = setup({ maxImageBytes: 1_000_000, fetchTimeout: 100 })
    await expect(exec(`$loadImage[${base}/html]`)).rejects.toThrow(/not an image/)
    await expect(exec(`$loadImage[${base}/fake.png]`)).rejects.toThrow(/not a supported image/)
    await expect(exec(`$loadImage[${base}/big]`)).rejects.toThrow(/larger than/)
    await expect(exec(`$loadImage[${base}/bomb.png]`)).rejects.toThrow(/too large/)
    await expect(exec(`$loadImage[${base}/slow]`)).rejects.toThrow(/timed out/)
    await expect(exec(`$loadImage[${base}/nope.png]`)).rejects.toThrow(/status 404/)
  })

  test("resolves Discord user IDs to avatars", async () => {
    const { exec } = setup()
    const before = hits.get("/avatars/175928847299117063/abc.png") ?? 0
    expect(await exec(`$createCanvas[a;10;10]$drawImage[${MSG.author.id};0;0]$getPixel[5;5]`)).toBe("#ff0000")
    expect(hits.get("/avatars/175928847299117063/abc.png")).toBe(before + 1)
  })

  test("local files need the assets folder or allowUnsafe", async () => {
    const dir = mkdtempSync(join(tmpdir(), "defeatcanvas-"))
    dirs.push(dir)
    writeFileSync(join(dir, "bg.png"), png(2, 2, "#0000ff"))
    expect(() => setup().exec("$loadImage[bg.png]")).toThrow(/assets option or allowUnsafe/)
    const { exec } = setup({ assets: dir })
    expect(await exec("$createCanvas[a;2;2]$drawImage[bg.png;0;0]$getPixel[1;1]")).toBe("#0000ff")
    expect(() => exec("$loadImage[../secret.png]")).toThrow(/outside the assets folder/)
    expect(
      await setup({}, true).exec(
        `$createCanvas[a;2;2]$drawImage[${join(dir, "bg.png").replaceAll("\\", "/")};0;0]$getPixel[0;0]`,
      ),
    ).toBe("#0000ff")
  })

  test("LRU evicts by size and expires by TTL", async () => {
    const lru = new LRU<string>(10, 30)
    lru.set("a", "A", 4)
    lru.set("b", "B", 4)
    lru.get("a")
    lru.set("c", "C", 4)
    expect([lru.get("a"), lru.get("b"), lru.get("c")]).toEqual(["A", undefined, "C"])
    lru.set("huge", "H", 11)
    expect(lru.get("huge")).toBeUndefined()
    await Bun.sleep(40)
    expect(lru.get("a")).toBeUndefined()
    expect(lru.size).toBe(4)
  })

  test("probes image headers without decoding", () => {
    expect(probeSize(png(7, 3))).toEqual({ type: "png", width: 7, height: 3 })
    const c = createCanvas(9, 5)
    expect(probeSize(c.encodeSync("jpeg"))).toEqual({ type: "jpeg", width: 9, height: 5 })
    expect(probeSize(c.encodeSync("webp", 80))).toMatchObject({ type: "webp", width: 9, height: 5 })
    expect(probeSize(c.encodeSync("webp", 100))).toMatchObject({ type: "webp", width: 9, height: 5 })
    expect(probeSize(new TextEncoder().encode("hello"))).toBeUndefined()
  })
})

describe("output", () => {
  test("attaches to the message container in the format of the file name", async () => {
    const { exec, files } = setup()
    await exec("$createCanvas[card;10;10;red]$attachCanvas")
    expect(files()[0]?.name).toBe("card.png")
    await exec("$createCanvas[card;10;10;red]$attachCanvas[x.webp]$attachCanvas[y.jpg;;50]$attachCanvas[z.avif]")
    const [webp, jpg, avif] = files().map((f) => f.data as Uint8Array)
    expect(probeSize(webp as Uint8Array)?.type).toBe("webp")
    expect(probeSize(jpg as Uint8Array)?.type).toBe("jpeg")
    expect(probeSize(avif as Uint8Array)?.type).toBe("avif")
    expect(files().map((f) => f.name)).toEqual(["x.webp", "y.jpg", "z.avif"])
  })

  test("base64 and data URLs", async () => {
    const { exec } = setup()
    const b64 = (await exec("$createCanvas[a;3;2]$canvasBase64")) as string
    expect(probeSize(Buffer.from(b64, "base64"))).toEqual({ type: "png", width: 3, height: 2 })
    expect(await exec("$createCanvas[a;3;2]$canvasDataUrl[jpeg]")).toStartWith("data:image/jpeg;base64,/9j/")
  })

  test("saves files only with allowUnsafe", async () => {
    const dir = mkdtempSync(join(tmpdir(), "defeatcanvas-"))
    dirs.push(dir)
    const file = join(dir, "out.png").replaceAll("\\", "/")
    await setup({}, true).exec(`$createCanvas[a;3;3;red]$saveCanvas[${file}]`)
    expect(probeSize(new Uint8Array(await Bun.file(file).arrayBuffer()))?.width).toBe(3)
  })
})

describe("gif", () => {
  test("animated GIF round-trips through our own decoder", async () => {
    const { exec, files } = setup()
    await exec(
      "$createCanvas[g;8;8;#ff0000]$addFrame[50]$drawRect[0;0;8;8;#0000ff]$addFrame[120]$drawRect[0;0;4;8;#00ff00]$addFrame$gifLoops[3]$frameCount$attachGif[anim]",
    )
    const file = files()[0]
    expect(file?.name).toBe("anim.gif")
    const gif = decodeGif(file?.data as Uint8Array)
    expect([gif.width, gif.height, gif.loops, gif.frames.length]).toEqual([8, 8, 3, 3])
    expect(gif.frames.map((f) => f.delay)).toEqual([50, 120, 100])
    const at = (f: number, x: number, y: number) => {
      const d = gif.frames[f]?.data as Uint8ClampedArray
      const i = (y * 8 + x) * 4
      return [d[i], d[i + 1], d[i + 2], d[i + 3]]
    }
    expect(at(0, 3, 3)).toEqual([255, 0, 0, 255])
    expect(at(1, 3, 3)).toEqual([0, 0, 255, 255])
    expect(at(2, 1, 1)).toEqual([0, 255, 0, 255])
    expect(at(2, 6, 1)).toEqual([0, 0, 255, 255])
  })

  test("encoding lets other work run and a GIF matches GifEncoder byte for byte", async () => {
    const { exec, files } = setup()
    for (const code of ["$attachCanvas[a.png]", "$addFrame[40]$drawRect[0;0;100;300;blue]$addFrame$attachGif[a]"]) {
      let ran = false
      setImmediate(() => {
        ran = true
      })
      await exec(`$createCanvas[g;400;300;red]${code}`)
      expect(ran).toBe(true)
    }
    const c = createCanvas(400, 300).getContext("2d")
    const enc = new GifEncoder(400, 300, { repeat: 0, quality: 10 })
    c.fillStyle = "red"
    c.fillRect(0, 0, 400, 300)
    enc.addFrame(new Uint8Array(c.getImageData(0, 0, 400, 300).data.buffer), 400, 300, { delay: 40 })
    c.fillStyle = "blue"
    c.fillRect(0, 0, 100, 300)
    enc.addFrame(new Uint8Array(c.getImageData(0, 0, 400, 300).data.buffer), 400, 300, { delay: 100 })
    expect(Buffer.from(files()[0]?.data as Uint8Array).equals(enc.finish())).toBe(true)
  })

  test("decodes a larger noisy GIF exactly where the palette allows", () => {
    const enc = new GifEncoder(64, 48, { repeat: 0 })
    const data = new Uint8Array(64 * 48 * 4)
    for (let i = 0; i < 64 * 48; i++)
      data.set([(i * 37) % 4 === 0 ? 255 : 0, (i * 13) % 3 === 0 ? 255 : 0, 0, 255], i * 4)
    enc.addFrame(data, 64, 48, { delay: 40 })
    const g = decodeGif(enc.finish())
    expect(g.frames.length).toBe(1)
    let wrong = 0
    for (let i = 0; i < data.length; i++)
      if (Math.abs((g.frames[0]?.data[i] as number) - (data[i] as number)) > 8) wrong++
    expect(wrong).toBe(0)
  })

  test("frames of a remote GIF can be drawn and inspected", async () => {
    const { exec } = setup()
    expect(
      await exec(
        `$gifInfo[${base}/anim.gif;frames]/$gifInfo[${base}/anim.gif;duration]/$gifFrameDelay[${base}/anim.gif;1]`,
      ),
    ).toBe("2/90/60")
    expect(await exec(`$createCanvas[a;4;4]$drawImage[frame:1:${base}/anim.gif;0;0]$getPixel[2;2]`)).toBe("#0000ff")
    await expect((async () => exec(`$createCanvas[a;4;4]$drawImage[frame:9:${base}/anim.gif;0;0]`))()).rejects.toThrow(
      /no frame 9/,
    )
  })

  test("frame count is capped", () => {
    const { exec } = setup({ maxFrames: 2 })
    expect(() => exec("$createCanvas[g;2;2]$addFrame$addFrame$addFrame")).toThrow(/at most 2 frames/)
    expect(() => setup({ cacheBytes: 100 }).exec("$createCanvas[g;4;4]$addFrame$addFrame$addFrame")).toThrow(
      /at most 1 frames/,
    )
  })
})

describe("builders", () => {
  test("progress bar fills proportionally", () => {
    expect(px("$createCanvas[a;100;10]$progressBar[0;0;100;10;25;100;red;blue;0]", [10, 5], [50, 5])).toBe(
      "#ff0000|#0000ff",
    )
    expect(px("$createCanvas[a;10;100]$progressBar[0;0;10;100;3;4;red;none;0;vertical]", [5, 10], [5, 50])).toBe(
      "#00000000|#ff0000",
    )
  })

  test("avatar circle draws a bordered round image", async () => {
    const out = await setup().exec(
      `$createCanvas[a;40;40]$avatarCircle[${base}/red.png;5;5;30;5;#00ff00]$getPixel[20;20]|$getPixel[20;2]|$getPixel[1;1]`,
    )
    expect(out).toBe("#ff0000|#00ff00|#00000000")
  })

  test("rank, welcome and profile cards default to the message author", async () => {
    const { exec, files } = setup()
    hits.delete("/avatars/175928847299117063/abc.png")
    await exec(
      "$rankCard[level=5;xp=50;needed=100;rank=2]$attachCanvas$welcomeCard[subtitle=hi]$attachCanvas$profileCard[bio=hello;stats=Coins:5|Level:2]$attachCanvas",
    )
    expect(files().map((f) => [f.name, probeSize(f.data as Uint8Array)?.width])).toEqual([
      ["rankCard.png", 934],
      ["welcomeCard.png", 1024],
      ["profileCard.png", 800],
    ])
    expect(hits.get("/avatars/175928847299117063/abc.png")).toBe(1)
    const { exec: e2 } = setup()
    expect(
      await e2("$rankCard[avatar=;level=1;xp=60;needed=100;accent=#00ff00]$getPixel[300;205]|$getPixel[880;205]"),
    ).toBe("#00ff00|#484b4e")
  })
})

describe("review fixes", () => {
  const tinyGif = (w: number, h: number, minSize: number) =>
    new Uint8Array([
      ...[0x47, 0x49, 0x46, 0x38, 0x39, 0x61],
      1,
      0,
      1,
      0,
      0,
      0,
      0,
      0x2c,
      0,
      0,
      0,
      0,
      w & 255,
      w >> 8,
      h & 255,
      h >> 8,
      0,
      minSize,
      1,
      0,
      0,
      0x3b,
    ])

  test("a GIF with an absurd LZW code size or an oversized frame is rejected quickly", () => {
    const start = performance.now()
    expect(() => decodeGif(tinyGif(1, 1, 30))).toThrow(/code size/)
    expect(() => decodeGif(tinyGif(65535, 16384, 2))).toThrow(/larger than the image/)
    expect(performance.now() - start).toBeLessThan(500)
  })

  test("colours that equal the parser's sentinel in another spelling are valid", () => {
    expect(isColor("rgb(1,2,3)")).toBe(true)
    expect(isColor("#010203ff")).toBe(true)
    expect(isColor("#040506")).toBe(true)
    expect(isColor("nope")).toBe(false)
  })

  test("$getPixels cannot read a region larger than the canvas", async () => {
    const { exec } = setup()
    await expect(Promise.resolve().then(() => exec("$createCanvas[c;4;4]$getPixels[0;0;20000;20000]"))).rejects.toThrow(
      /within the canvas size/,
    )
    expect(await exec("$createCanvas[c;2;1;#ff0000]$getPixels[0;0;2;1]")).toBe('["#ff0000ff","#ff0000ff"]')
  })
})

describe("limits and markup", () => {
  const b64 = (b: Uint8Array | string) => Buffer.from(b).toString("base64")
  const bigPng = () => {
    const b = png(2, 2)
    new DataView(b.buffer, b.byteOffset).setUint32(16, 12_000)
    new DataView(b.buffer, b.byteOffset).setUint32(20, 12_000)
    return b
  }
  const lottie = (assets: unknown[]) =>
    `data:application/json\\;base64,${b64(JSON.stringify({ v: "5.7.0", fr: 30, ip: 0, op: 30, w: 64, h: 32, layers: [], assets }))}`

  test("Lottie image assets are checked before Skia decodes them", () => {
    const { exec } = setup()
    const asset = (p: string) => ({ id: "i", w: 2, h: 2, u: "", p, e: 1 })
    expect(exec(`$lottieInfo[${lottie([asset(`data:image/png;base64,${b64(png(2, 2))}`)])};width]`)).toBe("64")
    expect(() => exec(`$lottieInfo[${lottie([asset(`data:image/png;base64,${b64(bigPng())}`)])};width]`)).toThrow(
      /too large \(12000x12000\)/,
    )
    expect(() => exec(`$lottieInfo[${lottie([asset("secret.png")])};width]`)).toThrow(/external file/)
    expect(() => exec(`$createCanvas[a;10;10]$drawLottie[${lottie([asset("data:image/png;base64,aGk=")])};0]`)).toThrow(
      /not a supported image/,
    )
  })

  test("a run's canvases and frames share a byte budget; kept canvases are capped by bytes", () => {
    const { exec } = setup({ maxRunBytes: 1000, keepBytes: 500 })
    expect(exec("$createCanvas[a;10;10]$createCanvas[a;10;10]$createCanvas[b;10;10]$canvasExists[b]")).toBe("true")
    expect(() => exec("$createCanvas[a;10;10]$createCanvas[b;10;10]$createCanvas[c;10;10]")).toThrow(/limit/)
    expect(() => exec("$createCanvas[a;10;10]$addFrame$addFrame")).toThrow(/limit/)
    expect(() => exec("$createCanvas[a;10;10]$resizeCanvas[20;20]")).toThrow(/limit/)
    exec("$createCanvas[k1;10;10]$keepCanvas")
    exec("$createCanvas[k2;10;10]$keepCanvas")
    expect(exec("$canvasExists[k1]-$canvasExists[k2]")).toBe("false-true")
    expect(() => exec("$createCanvas[k3;12;12]$keepCanvas")).toThrow(/too large to keep/)
  })

  test("$getPixels respects the array item cap", () => {
    const { exec } = setup()
    expect(() => exec("$createCanvas[a;1001;1000]$getPixels[0;0;1001;1000]")).toThrow(/limit is 1000000/)
    expect(() => exec("$createCanvas[a;501;500]$getPixels[0;0;501;500;rgba]")).toThrow(/limit is 1000000/)
    expect(String(exec("$createCanvas[a;500;500]$getPixels[0;0;500;500;rgba]")).length).toBeGreaterThan(0)
  })

  test("$registerFont cannot replace generic, system or other engines' families, and is capped", async () => {
    const { exec } = setup()
    for (const family of ["sans-serif", "Serif", "monospace", "Arial", "Liberation Sans"])
      if (family !== "Liberation Sans" || existsSync("/usr/share/fonts"))
        expect(() => exec(`$registerFont[data:font/ttf\\;base64,AAAA;${family}]`)).toThrow(/already exists/)
    expect(() => setup({ maxFonts: 0 }).exec("$registerFont[data:font/ttf\\;base64,AAAA;Fresh Family]")).toThrow(
      /At most 0 fonts/,
    )
  })

  test.skipIf(noDejaVu)("registering the same font again is not counted against maxFonts", async () => {
    const dir = renamedFont("Canvas IntA")
    const own = setup({ assets: dir, maxFonts: 1 })
    for (let i = 0; i < 3; i++) await own.exec("$registerFont[font.ttf;Canvas Test Family]")
    await expect(Promise.resolve().then(() => own.exec("$registerFont[bold.ttf;Canvas Test Family]"))).rejects.toThrow(
      /At most 1 fonts/,
    )
    const other = setup({ assets: dir })
    expect(() => other.exec("$registerFont[font.ttf;Canvas Test Family]")).toThrow(/already exists/)
  })

  test("the image cache counts source bytes and keys long sources by hash", () => {
    const { exec, ext } = setup()
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><!--${"x".repeat(100_000)}--></svg>`
    exec(`$loadImage[${svg}]`)
    expect(ext.engine.images.count).toBe(1)
    expect(ext.engine.images.size).toBeGreaterThan(100_000)
    expect(ext.engine.images.size).toBeLessThan(101_000)
    const ctx = { env: { net: {} } } as never
    expect(ext.engine.cacheKey(ctx, svg)).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(ext.engine.cacheKey(ctx, "https://x/y.png")).toBe("https://x/y.png")
  })

  test("maxLines below one or fractional keeps one line", () => {
    const measure = (t: string) => t.length * 10
    for (const maxLines of [0, -2, 1.5, 0.5]) {
      const l = layout([{ text: "aaa bbb ccc" }], { size: 10, family: "x", maxWidth: 40, measure, maxLines })
      expect(l.lines.length).toBe(1)
      expect(l.truncated).toBe(true)
    }
    expect(() => setup().exec("$createCanvas[a;40;40]$textBox[aaa bbb ccc;0;0;20;maxLines=0]")).not.toThrow()
  })

  test("long words break with few measurements; text length is capped", () => {
    let calls = 0
    const measure = (t: string) => {
      calls++
      return t.length * 10
    }
    const word = "abcdefghij".repeat(2000)
    const l = layout([{ text: word }], { size: 10, family: "x", maxWidth: 10_000, measure })
    expect(l.lines.length).toBe(20)
    expect(l.lines.map((line) => line.map((p) => p.text).join("")).join("")).toBe(word)
    expect(l.widths.every((w) => w <= 10_000)).toBe(true)
    expect(calls).toBeLessThan(1000)
    const astral = layout([{ text: "😀😀😀" }], { size: 10, family: "x", maxWidth: 20, measure })
    expect(astral.lines.map((line) => line[0]?.text)).toEqual(["😀", "😀", "😀"])
    const { exec } = setup()
    const long = "x".repeat(20_001)
    for (const call of [`$textBox[${long};0;0;10;size=10]`, `$drawText[${long};0;0]`, `$measureText[${long}]`])
      expect(() => exec(`$createCanvas[a;10;10]${call}`)).toThrow(/limit is 20000/)
    const start = performance.now()
    exec(`$createCanvas[a;200;200]$textBox[${"x".repeat(20_000)};0;0;200;size=10]`)
    expect(performance.now() - start).toBeLessThan(2000)
  })

  test("user names, level and rank are not markup", async () => {
    const name = "a*b**c<#f00>d</>\\e"
    expect(parseRich(`**${escapeRich(name)}**`, isColor)).toEqual([{ text: name, bold: true, italic: false }])
    const { exec } = setup()
    await exec("$rankCard[avatar=;username=*<red>x;level=**2;rank=<#fff>1]$attachCanvas")
  })

  test("the keycap asterisk is an emoji and numbers are not colour tags", () => {
    expect(parseRich("*️⃣ a", isColor).map((s) => [s.text, !!s.italic])).toEqual([["*️⃣ a", false]])
    expect(parseRich("*️⃣", isColor, "e/{code}")[0]?.emoji).toBe("e/2a-20e3")
    expect(parseRich("<100> <ff0000> <0xff0000>", isColor)[0]?.text).toBe("<100> <ff0000> <0xff0000>")
    expect(parseRich("<red>a</><rgb(0,0,255)>b</><#0f0>c</>", isColor).map((s) => s.color)).toEqual([
      "red",
      "rgb(0,0,255)",
      "#0f0",
    ])
  })

  test("GIF frames keep their size after $resizeCanvas and $trimCanvas", async () => {
    const { exec, files } = setup()
    await exec("$createCanvas[g;4;4;red]$addFrame$addFrame$resizeCanvas[2;2]$attachGif")
    const g = decodeGif(files()[0]?.data as Uint8Array)
    expect([g.width, g.height, g.frames.length]).toEqual([4, 4, 2])
    await exec("$createCanvas[g;4;4]$drawRect[1;1;1;1;red]$addFrame$trimCanvas$attachGif")
    expect(decodeGif(files()[0]?.data as Uint8Array).width).toBe(4)
    expect(() => exec("$createCanvas[g;4;4]$addFrame$resizeCanvas[2;2]$addFrame")).toThrow(/same size/)
    expect(exec("$createCanvas[g;4;4]$addFrame$resizeCanvas[2;2]$clearFrames$addFrame$frameCount")).toBe("1")
  })

  test("$setPixels needs positive whole sizes", () => {
    const { exec } = setup()
    expect(() => exec("$createCanvas[a;4;4]$setPixels[0;0;0.5;2;red]")).toThrow(/positive whole numbers/)
    expect(() => exec("$createCanvas[a;4;4]$setPixels[0;0;0;0;]")).toThrow(/positive whole numbers/)
  })

  test("percent-encoded data URIs carry raw bytes", () => {
    const bytes = png(3, 2)
    const uri = `data:image/png,${[...bytes].map((n) => `%${n.toString(16).padStart(2, "0")}`).join("")}`
    expect(setup().exec(`$imageSize[${uri}]`)).toBe('{"width":3,"height":2}')
  })

  test("$deleteImage finds images cached under the run's network policy", async () => {
    const { exec, ext } = setup()
    await exec(`$loadImage[${base}/red.png;r]`)
    expect(ext.engine.images.count).toBe(1)
    expect(await exec(`$loadImage[${base}/red.png;r]$deleteImage[r]`)).toBe("true")
    expect(ext.engine.images.count).toBe(0)
  })

  test("0fr, opacity above 1 and negative radii", () => {
    expect(flex(100, 0, ["0fr", "1fr"])).toEqual([0, 100])
    expect(flex(100, 0, ["fr", "fr"])).toEqual([50, 50])
    expect(() => flex(100, 0, ["-1fr"])).toThrow(/Invalid layout size/)
    expect(px("$createCanvas[a;2;2;#000]$opacity[1.5]$drawRect[0;0;2;2;#fff]", [1, 1])).toBe("#ffffff")
    expect(px("$createCanvas[a;2;2;#000]$opacity[50]$drawRect[0;0;2;2;#fff]", [1, 1])).toBe("#808080")
    expect(px("$createCanvas[a;10;10]$drawRect[0;0;10;10;red;-5]", [0, 0])).toBe("#ff0000")
    expect(px("$createCanvas[a;10;10]$drawRect[0;0;10;10;red;2 -1]", [9, 0])).toBe("#ff0000")
    expect(px("$createCanvas[a;10;10]$progressBar[10;0;-10;5;50]", [0, 0])).toMatch(/^#/)
  })
})

describe("security review", () => {
  const b64 = (b: Uint8Array | string) => Buffer.from(b).toString("base64")
  const jpeg = (w: number, h: number) => {
    const c = createCanvas(w, h)
    const x = c.getContext("2d")
    x.fillStyle = "#123456"
    x.fillRect(0, 0, w, h)
    return new Uint8Array(c.encodeSync("jpeg", 50))
  }
  const concat = (...parts: (Uint8Array | number[])[]) => new Uint8Array(parts.flatMap((p) => [...p]))
  const sof = (w: number, h: number) => [0xff, 0xc0, 0, 17, 8, h >> 8, h & 255, w >> 8, w & 255, 3]

  test("a JPEG marker without a length cannot hide the real frame size (decompression bomb)", () => {
    const real = jpeg(2000, 2000)
    const app1 = new Uint8Array(2 + 0xffff)
    app1.set([0xff, 0xe1, 0xff, 0xff])
    app1.set(sof(16, 16), 65509 - 4)
    const bomb = concat([0xff, 0xd8, 0xff, 0x01], app1, real.subarray(2))
    expect(probeSize(bomb)).toEqual({ type: "jpeg", width: 2000, height: 2000 })
    const { exec } = setup({ maxImagePixels: 1000 * 1000 })
    expect(() => exec(`$imageSize[data:image/jpeg\\;base64,${b64(bomb)}]`)).toThrow(/too large \(2000x2000\)/)
    const lottie = `data:application/json\\;base64,${b64(
      JSON.stringify({
        v: "5.7.0",
        fr: 30,
        ip: 0,
        op: 30,
        w: 8,
        h: 8,
        layers: [],
        assets: [{ id: "i", w: 16, h: 16, u: "", p: `data:image/jpeg;base64,${b64(bomb)}`, e: 1 }],
      }),
    )}`
    expect(() => exec(`$lottieInfo[${lottie};width]`)).toThrow(/too large \(2000x2000\)/)
  })

  test("JPEG markers are read as libjpeg reads them; two frame headers are refused", () => {
    const real = jpeg(30, 20)
    expect(probeSize(real)).toEqual({ type: "jpeg", width: 30, height: 20 })
    const filled = concat([0xff, 0xd8, 0xff, 0xff, 0x01, 0xff, 0xd3], real.subarray(2))
    expect(probeSize(filled)).toEqual({ type: "jpeg", width: 30, height: 20 })
    const sos = real.findIndex((v, i) => v === 0xff && real[i + 1] === 0xda)
    expect(probeSize(concat(real.subarray(0, sos), sof(16, 16), real.subarray(sos)))).toBeUndefined()
    expect(probeSize(concat(real.subarray(0, -2), sof(16, 16), [0xff, 0xd9]))).toBeUndefined()
    expect(probeSize(concat([0xff, 0xd8, 0x00], real.subarray(2)))).toBeUndefined()
    expect(probeSize(concat([0xff, 0xd8, 0xff, 0xd8], real.subarray(2)))).toBeUndefined()
  })

  test("code a run starts ($async) shares its canvases and byte budget", async () => {
    const { client } = setup({ maxRunBytes: 1000 })
    const errors: unknown[] = []
    const go = (code: string) =>
      run(compile(code, client.registry), {
        data: { client, container: new Container(), message: MSG, args: [] },
        net: { allowPrivate: true },
        onError: (e) => errors.push(e),
      })
    expect(await go("$createCanvas[a;10;10]$async[$drawRect[0;0;5;5;red]]$wait[20ms]$getPixel[1;1]")).toBe("#ff0000")
    expect(errors).toEqual([])
    await go("$createCanvas[a;10;10]$createCanvas[b;10;10]$async[$createCanvas[c;10;10]]$wait[20ms]")
    expect(String(errors[0])).toMatch(/limit is/)
    expect(await go("$canvasExists[a]")).toBe("false")
  })

  test("kept canvases are per guild under a sandbox, and stay within the keep and run limits", () => {
    const { exec } = setup({ maxRunBytes: 1000, keepBytes: 500 })
    const as = <T>(guild: string, f: () => T) => withTenant({ guild }, f)
    as("A", () => exec("$createCanvas[k;10;10;red]$keepCanvas"))
    expect(as("A", () => exec("$canvasExists[k]"))).toBe("true")
    expect(as("B", () => exec("$canvasExists[k]"))).toBe("false")
    for (const code of ["$useCanvas[k]", "$createCanvas[a;10;10]$drawImage[canvas:k;0;0]", "$deleteCanvas[k]"])
      expect(() => as("B", () => exec(code))).toThrow(/No canvas named "k"/)
    expect(as("A", () => exec("$useCanvas[k]$getPixel[1;1]"))).toBe("#ff0000")
    expect(() => as("A", () => exec("$useCanvas[k]$createCanvas[a;10;10]$createCanvas[b;10;10]"))).toThrow(/limit/)
    expect(() => as("A", () => exec("$useCanvas[k]$addFrame"))).toThrow(/too large to keep/)
    expect(() => as("A", () => exec("$useCanvas[k]$resizeCanvas[12;12]"))).toThrow(/too large to keep/)
    expect(as("A", () => exec("$useCanvas[k]$canvasSize[width]-$frameCount"))).toBe("10-0")
    as("A", () => exec("$deleteCanvas[k]"))
    expect(as("A", () => exec("$canvasExists[k]"))).toBe("false")
  })

  test("kept canvases of all guilds share keepTotalBytes, the least recently used go first", () => {
    const { exec } = setup({ keepBytes: 500, keepTotalBytes: 800 })
    const as = (guild: string, code: string) => withTenant({ guild }, () => exec(code))
    as("A", "$createCanvas[k;10;10]$keepCanvas")
    as("B", "$createCanvas[k;10;10]$keepCanvas")
    as("A", "$useCanvas[k]")
    as("C", "$createCanvas[k;10;10]$keepCanvas")
    expect(["A", "B", "C"].map((g) => as(g, "$canvasExists[k]")).join("-")).toBe("true-false-true")
    exec("$createCanvas[k;10;10]$keepCanvas")
    expect(["A", "C"].map((g) => as(g, "$canvasExists[k]")).join("-")).toBe("false-true")
    expect(() => setup({ keepTotalBytes: 300 }).exec("$createCanvas[k;10;10]$keepCanvas")).toThrow(
      /too large to keep \(limit 300 bytes\)/,
    )
  })

  test("under a sandbox each guild has its own font limit on top of maxFonts", () => {
    const { exec } = setup({ maxFontsPerGuild: 0 })
    expect(() =>
      withTenant({ guild: "A" }, () => exec("$registerFont[data:font/ttf\\;base64,AAAA;Guild Cap]")),
    ).toThrow(/At most 0 fonts can be registered per guild/)
    expect(() => exec("$registerFont[data:font/ttf\\;base64,AAAA;Guild Cap]")).toThrow(/Could not register/)
  })

  test.skipIf(noDejaVu)("one guild's fonts do not use up another guild's font limit", async () => {
    const { exec } = setup({ assets: tmpdir(), maxFontsPerGuild: 1 })
    const [a, a2, b] = ["Canvas IntF", "Canvas IntG", "Canvas IntH"].map((f) =>
      renamedFont(f).slice(tmpdir().length + 1),
    )
    await withTenant({ guild: "A" }, () => exec(`$registerFont[${a}/font.ttf;Guild Cap A]`))
    await expect(
      Promise.resolve().then(() =>
        withTenant({ guild: "A" }, () => exec(`$registerFont[${a2}/font.ttf;Guild Cap A2]`)),
      ),
    ).rejects.toThrow(/per guild/)
    await withTenant({ guild: "B" }, () => exec(`$registerFont[${b}/font.ttf;Guild Cap B]`))
    expect(withTenant({ guild: "B" }, () => exec("$fontExists[Guild Cap B]"))).toBe("true")
  })

  test.skipIf(noDejaVu)(
    "a guild cannot take another's font family, nor register a font whose own family exists",
    async () => {
      const dir = renamedFont("Canvas IntB")
      const { exec } = setup({ assets: dir })
      await withTenant({ guild: "A" }, () => exec("$registerFont[font.ttf;Guild A Family]"))
      await withTenant({ guild: "A" }, () => exec("$registerFont[font.ttf;Guild A Family]"))
      expect(() => withTenant({ guild: "B" }, () => exec("$registerFont[font.ttf;Guild A Family]"))).toThrow(
        /already exists/,
      )
      await expect(
        Promise.resolve().then(() => withTenant({ guild: "B" }, () => exec("$registerFont[bold.ttf;Guild B Family]"))),
      ).rejects.toThrow(/own family "Canvas IntB"/)
      expect(exec("$fontExists[Guild B Family]")).toBe("false")
      await withTenant({ guild: "A" }, () => exec("$registerFont[bold.ttf;Guild A Family]"))
      const system = setup({ assets: DEJAVU })
      await expect(
        Promise.resolve().then(() => system.exec("$registerFont[DejaVuSans.ttf;Fresh Alias Family]")),
      ).rejects.toThrow(/own family "DejaVu Sans"/)
      expect(system.exec("$fontExists[Fresh Alias Family]")).toBe("false")
    },
  )

  test("under a sandbox a guild deletes and clears only the cached images it loaded", async () => {
    const { exec, ext } = setup()
    const as = <T>(guild: string, f: () => T) => withTenant({ guild }, f)
    const { images, gifs } = ext.engine
    const red = `${base}/red.png`
    const own = `${base}/avatars/only-c.png`
    const bot = `${base}/embed/avatars/0.png`
    await as("A", () => exec(`$loadImage[${red}]$gifInfo[${base}/anim.gif;frames]`))
    await as("C", () => exec(`$loadImage[${own}]`))
    await exec(`$loadImage[${bot}]`)
    await as("A", () => exec(`$loadImage[${bot}]`))
    expect([images.count, gifs.count]).toEqual([3, 1])
    await as("B", () => exec("$clearImageCache"))
    expect(await as("B", () => exec(`$deleteImage[${own}]`))).toBe("false")
    expect(await as("B", () => exec(`$deleteImage[${red}]`))).toBe("false")
    expect([images.count, gifs.count]).toEqual([3, 1])
    await as("B", () => exec(`$loadImage[${red}]`))
    expect(await as("A", () => exec(`$deleteImage[${bot}]`))).toBe("true")
    await as("A", () => exec("$clearImageCache"))
    expect([images.count, gifs.count]).toEqual([3, 0])
    expect(await as("A", () => exec(`$deleteImage[${red}]`))).toBe("false")
    expect(await as("B", () => exec(`$deleteImage[${red}]`))).toBe("true")
    expect(await as("C", () => exec(`$deleteImage[${own}]`))).toBe("true")
    expect(images.count).toBe(1)
    await as("A", () => exec(`$loadImage[${red}]`))
    expect(images.count).toBe(2)
    exec("$clearImageCache")
    expect(images.count).toBe(0)
  })

  test.skipIf(noDejaVu)(
    "under a sandbox $fontFamilies and $fontExists show the system's, the bot's and the guild's own fonts",
    async () => {
      const dir = renamedFont("Canvas IntC")
      const botDir = renamedFont("Canvas IntD")
      const { exec } = setup({ assets: dir })
      await withTenant({ guild: "A" }, () => exec("$registerFont[font.ttf;Hidden Family A]"))
      await setup({ assets: botDir }).exec("$registerFont[font.ttf;Bot Family Z]")
      const as = (guild: string, code: string) => withTenant({ guild }, () => exec(code)) as string
      const families = (guild?: string) =>
        JSON.parse((guild ? as(guild, "$fontFamilies") : exec("$fontFamilies")) as string) as string[]
      for (const family of ["Hidden Family A", "Canvas IntC"]) {
        expect(as("A", `$fontExists[${family}]`)).toBe("true")
        expect(as("B", `$fontExists[${family}]`)).toBe("false")
        expect(families("A")).toContain(family)
        expect(families("B")).not.toContain(family)
        expect(families()).toContain(family)
      }
      for (const guild of ["A", "B"]) {
        expect(as(guild, "$fontExists[Bot Family Z]")).toBe("true")
        expect(families(guild)).toContain("Bot Family Z")
        expect(families(guild)).toContain("DejaVu Sans")
      }
      expect(exec("$fontExists[Hidden Family A]")).toBe("true")
    },
  )

  test.skipIf(noDejaVu)("under a sandbox a guild cannot draw or measure with another guild's font family", async () => {
    const dir = renamedFont("Canvas IntE")
    const { exec, ext } = setup({ assets: dir })
    await withTenant({ guild: "A" }, () => exec("$registerFont[font.ttf;Hidden Family E]"))
    const as = <T>(guild: string, f: () => T) => withTenant({ guild }, f)
    const svg = (family: string) =>
      `data:image/svg+xml\\;base64,${b64(`<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10"><text y="9" font-family="${family}">x</text></svg>`)}`
    const lottie = `data:application/json\\;base64,${b64(
      JSON.stringify({
        v: "5.7.0",
        fr: 30,
        ip: 0,
        op: 30,
        w: 8,
        h: 8,
        layers: [],
        fonts: { list: [{ fName: "E", fFamily: "Hidden Family E", fStyle: "Regular" }] },
      }),
    )}`
    const uses = [
      "$createCanvas[a;10;10]$font[20px Hidden Family E]",
      "$createCanvas[a;10;10]$font[bold 20px 'hidden  family e', serif]",
      "$createCanvas[a;10;10]$font[20px Canvas IntE]",
      "$createCanvas[a;10;10]$drawText[x;0;9;red;20px Hidden Family E]",
      "$measureText[x;20px sans-serif, Hidden Family E]",
      "$createCanvas[a;10;10]$textBox[x;0;0;10;font=Hidden Family E]",
      "$rankCard[avatar=;username=x;font=Hidden Family E]",
      `$imageSize[${svg("Hidden Family E")}]`,
      `$imageSize[${svg("x, hidden&#32;family&#x20;e")}]`,
      `$lottieInfo[${lottie};width]`,
    ]
    for (const code of uses) await as("A", () => exec(code))
    for (const code of uses)
      await expect(Promise.resolve().then(() => as("B", () => exec(code)))).rejects.toThrow(
        /Font family "(hidden +family e|canvas inte)" is not available here/i,
      )
    expect(() => as("B", () => ext.engine.measure("x", "20px Hidden Family E"))).toThrow(/not available here/)
    expect(
      await as("B", () =>
        exec(
          `$createCanvas[a;10;10]$font[20px DejaVu Sans, No Such Family]$measureText[x]-$imageSize[${svg("serif")};width]`,
        ),
      ),
    ).toMatch(/^[\d.]+-20$/)
    for (const code of uses) await exec(code)
  })

  test("a raster image whose size is not in its header is not decoded; AVIF is sized by its ispe boxes", () => {
    const avif = (w: number, h: number) => {
      const c = createCanvas(w, h)
      c.getContext("2d").fillRect(0, 0, w, h)
      return new Uint8Array(c.encodeSync("avif"))
    }
    const real = avif(300, 200)
    expect(probeSize(real)).toEqual({ type: "avif", width: 300, height: 200 })
    const ispe = Buffer.from(real).indexOf("ispe")
    const patch = (b: Uint8Array, at: number, ...values: number[]) => {
      const out = b.slice()
      for (const [i, v] of values.entries()) new DataView(out.buffer).setUint32(at + 4 * i, v)
      return out
    }
    const { exec } = setup({ maxImagePixels: 1000 * 1000 })
    const size = (b: Uint8Array) => exec(`$imageSize[data:image/avif\\;base64,${b64(b)}]`)
    expect(size(real)).toBe('{"width":300,"height":200}')
    expect(() => size(patch(real, ispe + 8, 5000, 5000))).toThrow(/too large \(5000x5000\)/)
    const renamed = real.slice()
    renamed.set(Buffer.from("free"), ispe)
    for (const b of [renamed, patch(real, ispe + 8, 0, 200), patch(real, ispe - 4, 0xffff)]) {
      expect(probeSize(b)).toEqual({ type: "avif", width: 0, height: 0 })
      expect(() => size(b)).toThrow(/cannot be read from its header/)
    }
    const ipco = Buffer.from(real).indexOf("ipco") - 4
    const ipcoEnd = ipco + new DataView(real.buffer).getUint32(ipco)
    const extra = patch(new Uint8Array(20), 0, 20, 0x69737065, 0, 40, 6000)
    const two = new Uint8Array([...real.subarray(0, ipcoEnd), ...extra, ...real.subarray(ipcoEnd)])
    for (const name of ["meta", "iprp", "ipco"]) {
      const at = Buffer.from(two).indexOf(name) - 4
      new DataView(two.buffer).setUint32(at, new DataView(two.buffer).getUint32(at) + 20)
    }
    expect(probeSize(two)).toEqual({ type: "avif", width: 300, height: 6000 })
    expect(() => size(two)).toThrow(/too large \(300x6000\)/)
    const mif1 = real.slice()
    mif1.set(Buffer.from("mif1"), 8)
    expect(probeSize(mif1)?.width).toBe(300)
    const heic = real.slice()
    heic.set(Buffer.from("heic"), 8)
    for (let p = 16; p < 32; p += 4) heic.set(Buffer.from("heic"), p)
    expect(probeSize(heic)).toBeUndefined()
    const bmp = new Uint8Array(54 + 4 * 2 * 2)
    bmp.set([0x42, 0x4d])
    new DataView(bmp.buffer).setUint32(14, 40, true)
    new DataView(bmp.buffer).setInt32(18, 2, true)
    new DataView(bmp.buffer).setInt32(22, 2, true)
    new DataView(bmp.buffer).setUint16(26, 1, true)
    new DataView(bmp.buffer).setUint16(28, 32, true)
    expect(probeSize(bmp)).toBeUndefined()
    expect(() => exec(`$imageSize[data:image/bmp\\;base64,${b64(bmp)}]`)).toThrow(/not a supported image/)
    const webp = new Uint8Array(40)
    webp.set([...Buffer.from("RIFF"), 32, 0, 0, 0, ...Buffer.from("WEBPVP8Z")])
    expect(probeSize(webp)).toEqual({ type: "webp", width: 0, height: 0 })
    expect(() => exec(`$imageSize[data:image/webp\\;base64,${b64(webp)}]`)).toThrow(/cannot be read from its header/)
  })

  test("SVG with <use> or entity declarations is refused before Skia draws it", () => {
    let defs = '<g id="l0"><rect width="1" height="1"/></g>'
    for (let l = 1; l <= 5; l++) defs += `<g id="l${l}">${`<use href="#l${l - 1}"/>`.repeat(10)}</g>`
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><defs>${defs}</defs><use href="#l5"/></svg>`
    const { exec } = setup()
    const start = performance.now()
    expect(() => exec(`$createCanvas[a;8;8]$drawImage[${svg};0;0]`)).toThrow(/<use>/)
    expect(performance.now() - start).toBeLessThan(200)
    const entity = `<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY u "x">]><svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>`
    expect(() => exec(`$imageSize[${entity}]`)).toThrow(/entity/)
    expect(exec(`$imageSize[<svg xmlns="http://www.w3.org/2000/svg" width="8" height="4"/>]`)).toBe(
      '{"width":8,"height":4}',
    )
  })

  test("the ellipsis cut is a binary search and the ellipsis is capped", () => {
    let calls = 0
    const measure = (t: string) => {
      calls++
      return t.length * 10
    }
    const l = layout([{ text: `${"x".repeat(16_000)} y` }], {
      size: 10,
      family: "x",
      maxWidth: 160_000,
      maxLines: 1,
      ellipsis: ".".repeat(8000),
      measure,
    })
    expect(l.lines[0]?.map((p) => p.text.length)).toEqual([8000, 8000])
    expect(calls).toBeLessThan(100)
    const { exec } = setup()
    expect(() => exec(`$createCanvas[a;10;10]$textBox[a b;0;0;10;maxLines=1;ellipsis=${".".repeat(33)}]`)).toThrow(
      /at most 32/,
    )
    expect(() => exec(`$createCanvas[a;10;10]$textBox[a b;0;0;10;maxLines=1;ellipsis=${".".repeat(32)}]`)).not.toThrow()
  })

  test("a text box loads at most 64 emoji images and does not retry failed ones at once", async () => {
    const emoji = [...Array(400)]
      .map((_, i) => String.fromCodePoint(0x1f300 + i))
      .filter((c) => /^\p{Extended_Pictographic}$/u.test(c))
      .slice(0, 200)
    expect(emoji.length).toBe(200)
    const { exec } = setup({ emoji: `${base}/emoji/{code}.png` })
    const count = () => [...hits].filter(([p]) => p.startsWith("/emoji/")).reduce((a, [, n]) => a + n, 0)
    await exec(`$createCanvas[a;100;100]$textBox[${emoji.join("")};0;0;1000;size=10]`)
    expect(count()).toBe(64)
    await exec(`$createCanvas[a;100;100]$textBox[${emoji.slice(0, 64).join("")};0;0;1000;size=10]`)
    expect(count()).toBe(64)
  })

  test("a word that does not start in the room left on a line starts a new one", () => {
    const measure = (t: string) => [...t].reduce((a, c) => a + (c === "i" ? 5 : 10), 0)
    const word = "b".repeat(25)
    const l = layout([{ text: `aaaaaaaai ${word} c` }], { size: 10, family: "x", maxWidth: 100, measure })
    expect(l.widths).toEqual([85, 100, 100, 70])
    expect(l.widths.every((w) => w <= 100)).toBe(true)
    expect(l.lines.map((line) => line.map((p) => p.text).join("")).join("|")).toBe(
      `aaaaaaaai |${word.slice(0, 10)}|${word.slice(10, 20)}|${word.slice(20)} c`,
    )
  })

  test("the rank card's accent works as markup for ints, bare hex and gradients; status is not a lookup", async () => {
    for (const accent of ["5793266", "5865f2", "0x5865f2", "linear-gradient(90deg, #ff0000, blue)", "#abc"]) {
      const { exec, ext } = setup()
      const texts: string[] = []
      const textBox = ext.engine.textBox.bind(ext.engine)
      ext.engine.textBox = (...a: Parameters<typeof textBox>) => {
        texts.push(a[2])
        return textBox(...a)
      }
      await exec(`$rankCard[avatar=;username=x;level=7;accent=${accent}]`)
      const spans = parseRich(texts[0] as string, isColor)
      expect(spans.map((s) => s.text).join("")).toBe("LEVEL 7")
      expect(spans.filter((s) => s.text.trim()).every((s) => s.color)).toBe(true)
    }
    const { exec } = setup()
    for (const status of ["constructor", "toString", "__proto__"])
      expect(() => exec(`$rankCard[avatar=;username=x;status=${status}]`)).toThrow(/Invalid colour/)
  })

  test("text boxes, layouts and cards take no options", async () => {
    const { exec, files } = setup()
    expect(exec("$createCanvas[a;10;10]$textBox[hi;0;0;10]$layout[row;;0]")).toBe("")
    for (const card of ["$rankCard", "$welcomeCard", "$profileCard"]) {
      await exec(`${card}$attachCanvas`)
      expect(files()[0]?.name).toMatch(/Card\.png$/)
    }
  })

  test("images and GIFs share one cache budget", async () => {
    const a = new LRU<number>(100, 60_000)
    const b = new LRU<number>(100, 60_000, a as LRU<unknown>)
    a.set("x", 1, 60)
    b.set("x", 2, 60)
    expect(a.size + b.size).toBeLessThanOrEqual(100)
    expect([a.get("x"), b.get("x")]).toEqual([undefined, 2])
    const { exec, ext } = setup({ cacheBytes: 700 })
    await exec(`$loadImage[${base}/red.png]$gifInfo[${base}/anim.gif;frames]`)
    const gif = new GifEncoder(10, 10, { repeat: 0 })
    gif.addFrame(new Uint8Array(400).fill(255), 10, 10, { delay: 10 })
    await exec(`$gifInfo[data:image/gif\\;base64,${b64(new Uint8Array(gif.finish()))};frames]`)
    expect(ext.engine.images.size + ext.engine.gifs.size).toBeLessThanOrEqual(700)
  })

  test("trusted bases end at a path boundary; emoji URLs match the template", () => {
    const { engine } = defeatCanvas({ cdn: "https://cdn.example/discord", emoji: "https://e.example/tw/{code}.png" })
    expect(engine.trusted("https://cdn.example/discord/avatars/1.png")).toBe(true)
    expect(engine.trusted("https://cdn.example/discord")).toBe(true)
    expect(engine.trusted("https://cdn.example/discord-admin/secret")).toBe(false)
    expect(engine.trusted("https://e.example/tw/1f600-200d-1f525.png")).toBe(true)
    expect(engine.trusted("https://e.example/tw/../admin.png")).toBe(false)
    expect(engine.trusted("https://e.example/tw/x/admin.png")).toBe(false)
    expect(engine.trusted("https://e.example/twx/1f600.png")).toBe(false)
  })

  test("an invalid font or size is an error, not a cached measurement of another font", () => {
    const { exec, ext } = setup()
    for (const opt of ["weight=xyz", "size=0", "size=-5", "size=1e30", "font=10px", "fit=true;minSize=0"])
      expect(() => exec(`$createCanvas[a;10;10]$textBox[hi;0;0;10;${opt}]`)).toThrow(/invalid font|size/i)
    expect(() => ext.engine.measure("hi", "not a font")).toThrow(/Invalid font/)
    expect(ext.engine.measure("hi", "bold 20px sans-serif")).toBeGreaterThan(
      ext.engine.measure("hi", "10px sans-serif"),
    )
  })

  test("Lottie image assets must be base64 data:image URIs", () => {
    const { exec } = setup()
    const anim = (p: string) =>
      `data:application/json\\;base64,${b64(
        JSON.stringify({ v: "5.7.0", fr: 30, ip: 0, op: 30, w: 8, h: 8, layers: [], assets: [{ id: "i", p, e: 1 }] }),
      )}`
    const ok = `data:image/png;base64,${b64(png(2, 2))}`
    expect(exec(`$lottieInfo[${anim(ok)};width]`)).toBe("8")
    for (const p of [
      `data:text/plain;base64,${b64(png(2, 2))}`,
      `data:image/png,${encodeURIComponent("x")}`,
      `${ok}!`,
      `data:image/png;base64,${b64(png(2, 2))}=AAAA`,
    ])
      expect(() => exec(`$lottieInfo[${anim(p)};width]`)).toThrow(/base64 data:image/)
  })
})

describe("audit fixes", () => {
  const b64 = (b: Uint8Array | string) => Buffer.from(b).toString("base64")
  const rawGif = (w: number, h: number, minSize: number, data: number[]) =>
    new Uint8Array([
      ...[0x47, 0x49, 0x46, 0x38, 0x39, 0x61, w & 255, w >> 8, h & 255, h >> 8, 0x81, 0, 0],
      ...[0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255],
      ...[0x2c, 0, 0, 0, 0, w & 255, w >> 8, h & 255, h >> 8, 0, minSize, data.length, ...data, 0, 0x3b],
    ])
  const strictRun = (client: DefeatClient, code: string, net?: object) =>
    Promise.resolve().then(() =>
      run(compile(code, client.registry), {
        data: { client, container: new Container(), message: MSG, args: [] },
        ...(net ? { net } : {}),
      }),
    )

  test("a GIF whose LZW codes point past the table stops decoding instead of looping forever", () => {
    const g = decodeGif(rawGif(16, 16, 2, [0xb8, 0x0f, 0x00]))
    expect(g.frames.length).toBe(1)
  })

  test("LZW codes left in the bit buffer after the last byte are decoded", () => {
    const g = decodeGif(rawGif(2, 1, 2, [0x8c, 0x00]))
    expect([...(g.frames[0]?.data ?? [])]).toEqual([255, 0, 0, 255, 0, 255, 0, 255])
  })

  test("one guild's kept canvases cannot push out another's", () => {
    const { exec } = setup({ keep: 1 })
    const as = (guild: string, code: string) => withTenant({ guild }, () => exec(code))
    as("A", "$createCanvas[a;2;2]$keepCanvas")
    as("B", "$createCanvas[b1;2;2]$keepCanvas$createCanvas[b2;2;2]$keepCanvas")
    expect(as("A", "$canvasExists[a]")).toBe("true")
    expect(as("B", "$canvasExists[b1]-$canvasExists[b2]")).toBe("false-true")
  })

  test("a kept canvas comes back with its pixels but not the last run's transform or saved states", () => {
    const { exec } = setup()
    exec("$createCanvas[k;4;4;red]$translate[2;2]$save$scale[2]$keepCanvas")
    expect(exec("$useCanvas[k]$getTransform")).toBe("[1,0,0,1,0,0]")
    expect(exec("$useCanvas[k]$restore$getTransform|$getPixel[0;0]")).toBe("[1,0,0,1,0,0]|#ff0000")
  })

  test("clearing ignores the current transform", () => {
    expect(px("$createCanvas[a;4;4;red]$translate[2;2]$clearCanvas", [0, 0])).toBe("#00000000")
    expect(px("$createCanvas[a;4;4;red]$translate[2;2]$drawRect[-2;-2;2;2;;;clear]", [0, 0], [3, 3])).toBe(
      "#00000000|#ff0000",
    )
    expect(px("$createCanvas[a;4;4;red]$translate[2;2]$drawPath[M-2 -2 h2 v2 h-2 Z;;clear]", [0, 0])).toBe("#00000000")
  })

  test("text-style symbols without FE0F stay text; the Twemoji URL is pinned", () => {
    const spans = parseRich("© ® ™ ▶ ▶️ 😀 ☝🏻", isColor, "e/{code}")
    expect(spans.flatMap((s) => (s.emoji ? [s.emoji] : []))).toEqual(["e/25b6", "e/1f600", "e/261d-1f3fb"])
    expect(defeatCanvas().engine.options.emoji).toMatch(/twemoji@\d+\.\d+\.\d+\//)
  })

  test("only the trusted origin may be private, not hosts it redirects to", async () => {
    const { client } = setup()
    expect(await strictRun(client, `$imageSize[${base}/hop/trusted;width]`)).toBe("10")
    await expect(strictRun(client, `$imageSize[${base}/hop/private;width]`)).rejects.toThrow(/private or local/)
  })

  test("a cached image is not handed to a run whose byte limit it exceeds", async () => {
    const { client, exec } = setup()
    await exec(`$loadImage[${base}/red.png]`)
    await expect(
      strictRun(client, `$imageSize[${base}/red.png;width]`, { allowPrivate: true, maxBytes: 20 }),
    ).rejects.toThrow(/larger than 20/)
  })

  test("a run looks up at most 10 uncached users for avatars", async () => {
    const { client, exec } = setup()
    let calls = 0
    client.fetchUser = async (id: string) => {
      calls++
      return { id, avatar: "abc" } as never
    }
    const ids = Array.from({ length: 15 }, (_, i) => String(200000000000000000n + BigInt(i)))
    await exec(ids.map((id) => `$loadImage[${id}]`).join(""))
    expect(calls).toBe(10)
  })

  test("SVG with scripts, foreign objects or external references is refused", () => {
    const { exec } = setup()
    const svg = (body: string) =>
      `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="4" height="4">${body}</svg>`
    for (const body of [
      '<image href="file:///etc/passwd" width="4" height="4"/>',
      '<image xlink:href = \'http://example.com/a.png\' width="4" height="4"/>',
      '<image href="data:image/svg+xml\\;base64,AAAA"/>',
      "<foreignObject/>",
      "<script>1</script>",
      '<rect width="4" height="4" style="fill:url( http://example.com/#a)"/>',
      '<style>@import "http://example.com/a.css"\\;</style>',
    ])
      expect(() => exec(`$imageSize[${svg(body)}]`)).toThrow(/not supported/)
    const ok = `<defs><linearGradient id="g"/></defs><rect fill="url(#g)" width="4" height="4"/><image href="data:image/png\\;base64,${b64(png(1, 1))}" width="1" height="1"/>`
    expect(exec(`$imageSize[${svg(ok)};width]`)).toBe("4")
  })

  test("encoded canvases are capped by maxFileBytes; attachments carry the extension of what they hold", async () => {
    const { exec } = setup({ maxFileBytes: 10 })
    for (const code of ["$attachCanvas", "$canvasBase64", "$canvasDataUrl", "$attachGif"])
      await expect(Promise.resolve().then(() => exec(`$createCanvas[a;4;4]${code}`))).rejects.toThrow(/the limit is 10/)
    const { exec: ok, files } = setup()
    await ok("$createCanvas[a;4;4]$attachCanvas[x.bmp]$attachCanvas[pic]$attachCanvas[y.JPG]$attachGif[z.png]")
    expect(files().map((f) => f.name)).toEqual(["x.bmp.png", "pic.png", "y.JPG", "z.png.gif"])
  })

  test.skipIf(!existsSync("/dev/zero"))("with allowUnsafe a device file is refused, not read", async () => {
    await expect(Promise.resolve().then(() => setup({}, true).exec("$loadImage[/dev/zero]"))).rejects.toThrow(
      /not a file/,
    )
  })

  test("a link inside the assets folder cannot reach outside it", async () => {
    const outside = mkdtempSync(join(tmpdir(), "defeatcanvas-out-"))
    const dir = mkdtempSync(join(tmpdir(), "defeatcanvas-assets-"))
    dirs.push(dir, outside)
    writeFileSync(join(outside, "secret.png"), png(2, 2))
    symlinkSync(outside, join(dir, "link"), "junction")
    const { exec } = setup({ assets: dir })
    await expect(Promise.resolve().then(() => exec("$loadImage[link/secret.png]"))).rejects.toThrow(
      /outside the assets folder/,
    )
  })

  test("a vertical gradient on text spans the glyphs' height", () => {
    const { exec } = setup()
    const d = JSON.parse(
      exec(
        "$createCanvas[a;40;40]$drawText[H;5;35;linear-gradient(#ff0000, #0000ff);bold 30px sans-serif]$getPixels[0;0;40;40]",
      ) as string,
    ) as string[]
    const rows = d.flatMap((c, i) => (c.endsWith("ff") ? [Math.floor(i / 40)] : []))
    const at = (row: number) => d.slice(row * 40, row * 40 + 40).find((c) => c.endsWith("ff")) as string
    const [r1, b1, r2, b2] = [at(Math.min(...rows)), at(Math.max(...rows))].flatMap((c) => [
      Number.parseInt(c.slice(1, 3), 16),
      Number.parseInt(c.slice(5, 7), 16),
    ])
    expect([(r1 as number) > (b1 as number), (b2 as number) > (r2 as number)]).toEqual([true, true])
  })

  test("a polygon with a million points does not overflow the stack", () => {
    const pts = "0,0 9,0 9,9 ".repeat(340_000)
    expect(px(`$createCanvas[a;10;10]$drawPolygon[${pts}0,9;red]`, [5, 5])).toBe("#ff0000")
  })

  test("profile card stats are drawn as written", async () => {
    const { exec, ext } = setup()
    const texts: string[] = []
    const textBox = ext.engine.textBox.bind(ext.engine)
    ext.engine.textBox = (...a: Parameters<typeof textBox>) => {
      texts.push(a[2])
      return textBox(...a)
    }
    await exec("$profileCard[avatar=;username=x;stats=*a*:<red>5**]")
    const plain = texts.map((t) =>
      parseRich(t, isColor)
        .map((s) => s.text)
        .join(""),
    )
    expect(plain).toContain("*a*")
    expect(plain).toContain("<red>5**")
  })

  test("Lottie loads from a JSON URL and is parsed once per run", async () => {
    const { exec } = setup()
    hits.delete("/anim.json")
    expect(
      await exec(
        `$lottieInfo[${base}/anim.json;width]-$lottieInfo[${base}/anim.json;height]$createCanvas[a;8;8]$drawLottie[${base}/anim.json;0]`,
      ),
    ).toBe("8-8")
    expect(hits.get("/anim.json")).toBe(1)
  })
})

describe("review round 7", () => {
  const b64 = (b: Uint8Array | string) => Buffer.from(b).toString("base64")
  const svg = (body: string) => `<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8">${body}</svg>`
  const timed = (f: () => unknown) => {
    const start = performance.now()
    try {
      f()
    } catch {}
    return performance.now() - start
  }

  test("SVG patterns, masks, clip paths and markers that use one another are refused", () => {
    const { exec } = setup()
    const chain = (tag: string, use: (id: string) => string) => {
      let defs = `<${tag} id="p0"><rect width="8" height="8" fill="white"/></${tag}>`
      for (let i = 1; i < 30; i++)
        defs += `<${tag} id="p${i}">${`<rect width="8" height="8" ${use(`p${i - 1}`)}/>`.repeat(2)}</${tag}>`
      return svg(`<defs>${defs}</defs><rect width="8" height="8" ${use("p29")}/>`)
    }
    const nested = [
      chain("pattern", (id) => `fill="url(#${id})"`),
      chain("mask", (id) => `mask="url(#${id})"`),
      chain("clipPath", (id) => `clip-path="url( '#${id}' )"`),
      svg(
        '<defs><pattern id="a" width="2" height="2"><rect width="1" height="1"/></pattern><pattern id="b" width="8" height="8" fill="url(#a)"><rect width="8" height="8"/><rect width="8" height="8"/></pattern></defs><rect width="8" height="8" fill="url(#b)"/>',
      ),
      svg(
        '<style>.x{mask:url(#m0)}</style><defs><mask id="m0"><rect width="8" height="8" fill="white"/></mask><mask id="m1"><rect class="x" width="8" height="8"/></mask></defs><rect width="8" height="8" mask="url(#m1)"/>',
      ),
      svg(
        '<defs><mask id="m0"><rect width="8" height="8" fill="white"/></mask><mask id="m1"><rect title="a>b" width="8" height="8" mask="&#117\\;rl(#m0)"/></mask></defs><rect width="8" height="8" mask="url(#m1)"/>',
      ),
    ]
    for (const s of nested) {
      expect(timed(() => exec(`$createCanvas[a;8;8]$drawImage[${s};0;0]`))).toBeLessThan(500)
      expect(() => exec(`$imageSize[${s}]`)).toThrow(/use one another/)
    }
    const { ext } = setup()
    for (const trick of [
      '<style>.x{mask:u\\72l(\\23m0)}</style><defs><mask id="m0"><rect width="8" height="8"/></mask><mask id="m1"><rect class="x" width="8" height="8"/></mask></defs>',
      '<defs><mask id="m0"><rect width="8" height="8"/></mask></defs><rect title="\\"/><mask id="m1"><rect mask="url(#m0)"/></mask>',
    ])
      expect(() => ext.engine.decode(Buffer.from(svg(trick)), "svg")).toThrow(/use one another/)
    const ok = svg(
      '<defs><linearGradient id="g"/><mask id="m"><rect width="8" height="8" fill="url(#g)"/></mask><clipPath id="c"><rect width="4" height="4"/></clipPath><pattern id="p1" width="2" height="2"><rect width="1" height="1"/></pattern><pattern id="p2" href="#p1" patternTransform="scale(2)"/></defs><rect width="8" height="8" fill="url(#p2)"/><rect width="8" height="8" fill="red" mask="url(#m)"/><rect width="8" height="8" clip-path="url(#c)"/><rect width="8" height="8" clip-path="url(#c)"/>',
    )
    expect(exec(`$imageSize[${ok};width]`)).toBe("8")
  })

  test("SVG filters are refused", () => {
    const { exec } = setup()
    const s = svg(
      '<filter id="f"><feTurbulence baseFrequency="0.9" numOctaves="255"/></filter><rect width="8" height="8" filter="url(#f)"/>',
    )
    expect(() => exec(`$imageSize[${s}]`)).toThrow(/<filter>/)
  })

  test("an SVG inside an SVG is refused however its type is written", () => {
    const { exec } = setup()
    const inner = b64(svg('<rect width="8" height="8" fill="lime"/>'))
    for (const type of [" image/svg+xml", "image/&#115\\;vg+xml", "Image/Svg+Xml"])
      expect(() =>
        exec(`$imageSize[${svg(`<image width="8" height="8" href="data:${type}\\;base64,${inner}"/>`)}]`),
      ).toThrow(/not supported/)
  })

  test("SVG checks take linear time on unterminated declarations and comments", () => {
    const { ext } = setup()
    const spaces = " ".repeat(200_000)
    for (const body of [
      "<!DOCTYPE".repeat(40_000),
      `<text>${"<!--".repeat(60_000)}`,
      `<style>${"/*a".repeat(60_000)}</style><text>x</text>`,
      `<rect fill="url(${spaces}"/>`,
      `<rect href=${spaces}/>`,
      `<mask id="${spaces}`,
      `<mask id="m"><rect mask="url(${spaces}"/></mask>`,
    ])
      expect(timed(() => ext.engine.decode(Buffer.from(svg(body)), "svg"))).toBeLessThan(1000)
  })

  test("Lottie precomps and repeaters that multiply into millions of shapes are refused", () => {
    const { exec } = setup()
    const shape = {
      ty: 4,
      ip: 0,
      op: 30,
      st: 0,
      ks: {},
      shapes: [
        { ty: "rc", p: { a: 0, k: [4, 4] }, s: { a: 0, k: [8, 8] }, r: { a: 0, k: 0 } },
        { ty: "fl", c: { a: 0, k: [1, 0, 0, 1] }, o: { a: 0, k: 50 } },
      ],
    }
    const pre = (id: string) => ({ ty: 0, refId: id, ip: 0, op: 30, st: 0, w: 8, h: 8, ks: {} })
    const assets: unknown[] = [{ id: "a0", layers: [shape, shape] }]
    for (let i = 1; i < 30; i++) assets.push({ id: `a${i}`, layers: [pre(`a${i - 1}`), pre(`a${i - 1}`)] })
    const anim = (json: object) =>
      `data:application/json\\;base64,${b64(JSON.stringify({ v: "5.7.0", fr: 30, ip: 0, op: 30, w: 8, h: 8, ...json }))}`
    const repeat = { ty: "rp", c: { a: 0, k: 1000 }, o: { a: 0, k: 0 }, m: 1, tr: { ty: "tr" } }
    const repeated = { ...shape, shapes: [...shape.shapes, repeat, repeat, repeat] }
    for (const json of [{ assets, layers: [pre("a29")] }, { layers: [repeated] }]) {
      expect(timed(() => exec(`$createCanvas[a;8;8]$drawLottie[${anim(json)};0]`))).toBeLessThan(500)
      expect(() => exec(`$lottieInfo[${anim(json)};width]`)).toThrow(/too complex/)
    }
    expect(exec(`$lottieInfo[${anim({ assets: assets.slice(0, 4), layers: [pre("a3")] })};width]`)).toBe("8")
  })

  test("filters are capped at 8 functions", () => {
    const { exec } = setup()
    const blur = (n: number) => Array(n).fill("blur(1px)").join(" ")
    expect(exec(`$createCanvas[a;8;8]$filter[${blur(8)}]$getFilter`)).toBe(blur(8))
    for (const code of [
      `$filter[${blur(9)}]`,
      `$filter[${blur(8)}]$addFilter[grayscale(1)]`,
      `$applyFilter[${blur(9)}]`,
    ])
      expect(() => exec(`$createCanvas[a;8;8]${code}`)).toThrow(/at most 8/)
  })

  test("GIF frame delays and loop counts are clamped to what a GIF can hold", async () => {
    const { exec, files } = setup()
    await exec("$createCanvas[g;2;2;red]$addFrame[-5]$addFrame[100000000]$gifLoops[70000]$attachGif")
    const gif = decodeGif(files()[0]?.data as Uint8Array)
    expect(gif.frames.map((f) => f.delay)).toEqual([10, 655350])
    expect(gif.loops).toBe(65535)
  })

  test("$font with a bare size works when the font already has that size", () => {
    const { exec } = setup()
    expect(exec("$createCanvas[a;4;4]$font[24]$font[24]$font[24px sans-serif]$font[24]ok")).toBe("ok")
    expect(() => exec("$createCanvas[a;4;4]$font[nonsense]")).toThrow(/Invalid font/)
  })

  test("an asset whose name starts with two dots is inside the assets folder", async () => {
    const dir = mkdtempSync(join(tmpdir(), "defeatcanvas-"))
    dirs.push(dir)
    writeFileSync(join(dir, "..bg.png"), png(2, 2, "#0000ff"))
    const { exec } = setup({ assets: dir })
    expect(await exec("$createCanvas[a;2;2]$drawImage[..bg.png;0;0]$getPixel[1;1]")).toBe("#0000ff")
  })
})
