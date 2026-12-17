<p align="center">
  <img src=".github/icon.svg" alt="DefeatCanvas" width="128" height="128">
</p>

<h1 align="center">@bydefeat/defeat.canvas</h1>

<p align="center">
  The official image extension for <a href="https://github.com/bydefeat/DefeatScript">DefeatScript</a>.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@bydefeat/defeat.canvas"><img alt="npm version" src="https://img.shields.io/npm/v/%40bydefeat%2Fdefeat.canvas?style=for-the-badge&labelColor=18181b&color=a900ff&logo=npm&label=npm"></a>
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/github/license/bydefeat/DefeatCanvas?style=for-the-badge&labelColor=18181b&color=71717a"></a>
  <a href="https://discord.defeat.vn"><img alt="Discord" src="https://img.shields.io/badge/Discord-Join%20us-5865F2?style=for-the-badge&labelColor=18181b&logo=discord&logoColor=white"></a>
</p>

<p align="center">
  <a href="https://docs.defeat.vn/defeat-canvas">Documentation</a> ·
  <a href="https://www.npmjs.com/package/@bydefeat/defeat.canvas">npm</a> ·
  <a href="CHANGELOG.md">Changelog</a>
</p>

- One-call cards: `$rankCard`, `$welcomeCard`, `$profileCard`, plus `$progressBar`, `$avatarCircle` and `$textBox`.
- A current canvas: after `$createCanvas` every drawing call targets it, so you never repeat the canvas name.
- `$textBox` wraps, aligns, limits lines with an ellipsis, shrinks text to fit, and renders `**bold**`, `*italic*`, `<#hex>colour</>` (a colour name, `#hex` or `rgb(...)`-style function; numbers such as `<100>` stay text), Discord custom emoji and coloured Unicode emoji (images for up to 64 different emoji per text box; any more, and an emoji whose image failed to load in the last minute, are drawn with fonts). `\` escapes markup; user names, levels and ranks in the cards are drawn as written.
- Images from URLs, data URIs, SVG text, other canvases, GIF frames, local assets or a Discord user ID (draws their avatar). Fetched once, cached (LRU by bytes with TTL), with timeouts, size limits and decompression-bomb checks (the size in the header is checked before decoding, and the decoded size must match it). Images are read as PNG, JPEG, GIF, WebP, AVIF or SVG; a raster image is decoded only when its size can be read from its header (an AVIF's is the largest of its `ispe` boxes and track sizes), so other formats Skia could decode, such as BMP and ICO, are refused. Downloads follow DefeatScript's network policy: private and local addresses (localhost, LAN, cloud metadata) are refused unless the client sets `allowPrivateNetwork`, and every redirect is checked again. URLs under the `cdn` path you configure and the emoji URLs your `emoji` template makes are trusted, so a self-hosted mirror on a private address works; a redirect away from them is checked like any other URL. An image cached by a client that allows private addresses is never served to one that does not. The client's `maxBytes` caps downloads too.
- CSS colours everywhere (names, hex, `rgb()`, `hsl()`, Discord colour ints) and CSS gradients sized to the shape you draw.
- PNG, JPEG, WebP, AVIF and animated GIF output, picked from the file name. Attaching is `$attachCanvas[card.webp]`.
- Drawing is synchronous unless an image has to be fetched: a cached rank card renders in about 0.4 ms. Images, GIFs included, are encoded on a background thread, so attaching a large image does not hold up other commands.
- Built on [`@napi-rs/canvas`](https://github.com/Brooooooklyn/canvas) (prebuilt Skia, no compile step). Works on Bun, Node 22.13+ and Deno 2.

## Install

```sh
bun add @bydefeat/defeatscript @bydefeat/defeat.canvas
```

## Quick start

```ts
import { DefeatClient } from "@bydefeat/defeatscript"
import { defeatCanvas } from "@bydefeat/defeat.canvas"

const client = new DefeatClient({
  token: process.env.TOKEN!,
  prefixes: ["!"],
  extensions: [defeatCanvas({ assets: "./assets" })],
  commands: [
    {
      name: "rank",
      code: "$rankCard[level=$getUserVar[level];xp=$getUserVar[xp];needed=500;rank=3]$attachCanvas[rank.png]",
    },
    {
      type: "guildMemberAdd",
      code: "$welcomeCard[user=$authorID;subtitle=You are member **#$guildMemberCount**]$attachCanvas[welcome.webp]",
    },
  ],
})
await client.login()
```

The cards default to the user of the current message or event: their avatar and display name are looked up for you.

Drawing by hand:

```nginx
$createCanvas[card;800;300;linear-gradient(135deg, #5865f2, #eb459e)]
$avatarCircle[$authorID;40;50;200;6;white]
$textBox[**$username** <#ffd166>Lv. 12</>;270;60;490;size=48;fit=true;maxLines=1;color=white]
$progressBar[270;200;490;36;72;100;#ffd166;#00000055]
$attachCanvas[card.png]
```

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `maxSize` | `4096` | Largest canvas width/height. |
| `maxFrames` | `300` | Most frames in an encoded or decoded GIF. Frames are also capped so they fit in `cacheBytes`. |
| `maxImageBytes` | 10 MB | Largest download, data URI or file read. |
| `maxImagePixels` | 4096×4096 | Larger images are rejected from their header before decoding; an image whose header gives no size, or that decodes to another size than its header says (larger, for AVIF), is rejected too. |
| `fetchTimeout` | `10000` | Milliseconds per download. |
| `cacheBytes` | 256 MB | Image cache size, shared by images and decoded GIFs: each counts its decoded RGBA bytes or its source size, whichever is larger. |
| `cacheTTL` | 10 min | How long a cached image is reused. |
| `keep` | `32` | Canvases kept across runs with `$keepCanvas` (the one used longest ago is dropped first). With `sandbox` this is per guild. |
| `keepBytes` | 256 MB | Total size (pixels and GIF frames) of kept canvases; the ones used longest ago are dropped first. With `sandbox` this is per guild. A kept canvas that grows (`$resizeCanvas`, `$addFrame`) must still fit. |
| `keepTotalBytes` | 1 GB | Total size of all kept canvases in the process, across every guild. Keeping one more drops the least recently used kept canvases of any guild until it fits; a canvas larger than this on its own cannot be kept. |
| `maxRunBytes` | 512 MB | Total size of the canvases and GIF frames one run may hold, with the code it starts (`$async`, timers, collectors) and the kept canvases it uses; creating, resizing or adding a frame past it is an error. |
| `maxFonts` | `64` | Fonts one engine may register with `$registerFont` (fonts stay loaded for the whole process). Registering the same file under the same family again is not counted. |
| `maxFontsPerGuild` | `8` | With `sandbox`, fonts one guild may register, counted on top of `maxFonts`, so one guild cannot use up the whole limit. |
| `maxFileBytes` | 10 MB | Largest encoded image for `$attachCanvas`, `$attachGif`, `$canvasBase64` and `$canvasDataUrl` (Discord's upload limit without boosts). |
| `assets` | none | Folder that local image/font paths may read from. Without it local paths need `allowUnsafe`. |
| `emoji` | Twemoji 17.0.3 on jsDelivr | URL template with `{code}` for Unicode emoji in `$textBox`; `false` draws them with fonts. |
| `cdn` | `https://cdn.discordapp.com` | Where avatars and custom emoji come from. |

`ext.engine` is the JavaScript side (`load`, `textBox`, `encode`, the `images` cache, ...); `encode` returns a Promise. `parseColor`, `formatColor`, `layout`, `parseRich`, `decodeGif` and `probeSize` are exported too.

## Concepts

**Canvases.** `$createCanvas[name;w;h;background?]` creates a canvas and makes it current. `$useCanvas[name]` switches. Canvases live for one run, and the code it starts without waiting (`$async`, timers, collectors, socket events) draws on the same canvases. `$keepCanvas` keeps the current one in memory for later runs (`$useCanvas[name]` brings it back). With DefeatScript's `sandbox` each guild (or DM) has its own kept canvases: another guild cannot see, draw on or delete them.

**Styles.** Wherever a style is accepted you can pass a colour, `linear-gradient(...)`, `radial-gradient(...)`, `conic-gradient(from 45deg, ...)` or `pattern(source, repeat)`. Gradients use CSS syntax and stretch over the shape being drawn, so `linear-gradient(to right, red, blue)` on a rect always goes edge to edge. Unknown colours are an error, not silent black.

**Image sources.** `https://...`, `data:image/...`, `<svg ...>` (without `<use>` or `<filter>` elements, a DOCTYPE, or patterns, masks, clip paths or markers that use one another, which can make an SVG take minutes to draw, and without `<script>`, `<foreignObject>` or references to anything but `#ids` and `data:` images that are not SVG), a user ID (avatar), `canvas:name`, `frame:N:source` (frame N of a GIF), a name given with `$loadImage[source;name]`, or a path inside `assets`. In DefeatScript source write `;` inside a data URI as `\;` (values from variables need no escaping).

**Angles** are in degrees. **Opacity** accepts `0.5` or `50` (values from 1 up to 2 mean fully opaque).

**Named options.** `$textBox` and the cards take `key=value` arguments in any order. Unknown keys are an error.

## Functions

Arguments with `?` are optional. `mode` is `fill` (default), `stroke` or `clear`.

### Canvas and output

| Function | |
| --- | --- |
| `$createCanvas[name;width;height;background?]` | create and make current |
| `$useCanvas[name]` `$deleteCanvas[name?]` `$keepCanvas[name?]` `$canvasExists[name]` | |
| `$canvasSize[width\|height?;canvas?]` | object without a property |
| `$resizeCanvas[width;height;crop\|scale?]` `$trimCanvas` `$clearCanvas` | |
| `$attachCanvas[file?;canvas?;quality?]` | adds a file to the reply; format from the extension (`png`, `jpg`, `webp`, `avif`, `gif`) |
| `$canvasBase64[format?;canvas?;quality?]` (`$canvasBuffer`) `$canvasDataUrl[format?;canvas?;quality?]` | |
| `$saveCanvas[path;canvas?;quality?]` | unsafe: writes a file |

### Shapes and paths

| Function | |
| --- | --- |
| `$drawRect[x;y;w?;h?;style?;radius?;mode?;lineWidth?]` | `radius` is `10` or `10 10 0 0` |
| `$drawCircle[x;y;r;style?;mode?;lineWidth?]` `$drawEllipse[x;y;rx;ry;style?;rotation?;mode?;lineWidth?]` | |
| `$drawLine[x1;y1;x2;y2;style?;width?;cap?]` `$drawPolygon[x,y x,y ...;style?;mode?;lineWidth?]` | |
| `$drawPath[svg path;style?;mode?;lineWidth?]` | e.g. `M0 0 L10 10 Z` |
| `$beginPath` `$closePath` `$moveTo` `$lineTo` `$arc[x;y;r;start?;end?;ccw?]` `$arcTo` `$ellipse` `$bezierCurveTo` `$quadraticCurveTo` `$rect[x;y;w;h;radius?]` | |
| `$fill[style?;nonzero\|evenodd?]` `$stroke[style?;width?]` `$clip[rule?]` `$fillStyle[style]` `$strokeStyle[style]` | |
| `$lineWidth` `$lineJoin` `$lineCap` `$lineDash[5 3]` `$lineDashOffset` | |

### State, transforms, effects

| Function | |
| --- | --- |
| `$save` `$restore` | |
| `$translate[x;y]` `$rotate[deg;x?;y?]` (around the centre by default) `$scale[x;y?]` `$transform[a..f]` `$setTransform[a..f]` `$resetTransform` `$getTransform` | |
| `$blendMode[mode]` (`$compositeOperation`) `$opacity[n]` | all 26 canvas blend modes |
| `$shadow[color;blur?;x?;y?]` (`$shadowOptions`) `$clearShadow` `$imageSmoothing[bool;quality?]` | |
| `$filter[css]` `$addFilter[css]` `$removeFilter[name]` `$clearFilter` `$getFilter` | for the next draws: `blur(4px) grayscale(1) brightness(1.2) contrast(2) sepia(1) invert(1) hue-rotate(90deg) saturate(2) drop-shadow(...)`, at most 8 chained |
| `$applyFilter[css;x?;y?;w?;h?]` | filters what is already drawn |

### Text and fonts

| Function | |
| --- | --- |
| `$font[bold 24px Inter]` (or just a size) `$textAlign` `$textBaseline` `$letterSpacing` `$wordSpacing` `$fontVariantCaps` | |
| `$drawText[text;x;y;style?;font?;maxWidth?;fill\|stroke?;lineWidth?]` | fast single line |
| `$measureText[text;font?;property?]` | width or any TextMetrics field |
| `$textBox[text;x;y;width;options...?]` | text up to 20,000 characters (also for `$drawText` and `$measureText`); `height` `font` (family, list for fallbacks) `size` (up to 2048) `weight` `color` `align=left\|center\|right` `valign=top\|middle\|bottom` `lineHeight` `maxLines` `ellipsis` (up to 32 characters) `minSize` `fit=true`; an invalid font, weight or size is an error |
| `$registerFont[source;family]` `$fontFamilies` `$fontExists[family]` | source is a URL, data URI or asset path; fonts are shared by the whole process, so `family` must be a new name (generic, installed and common system families such as `sans-serif` or `Arial` are refused), and so must the family name inside the font file. A family can be registered again only by whoever registered it (with `sandbox`, the same guild). With `sandbox`, `$fontFamilies` and `$fontExists` show the system's and the bot's families and the guild's own, not those other guilds registered, and a font naming another guild's family is an error wherever it is used: `$font`, `$drawText`, `$measureText`, `$textBox` and the cards' `font`, the `fonts` and text layers of a Lottie, and the text of an SVG image (`font-family`, `font`, `<style>`) |

### Images, pixels, colours

| Function | |
| --- | --- |
| `$drawImage[source;x;y;w?;h?;radius?;fill\|cover\|contain?]` | `radius=circle` for a circle; with both sizes the default fit is `cover` |
| `$drawImageArea[source;sx;sy;sw;sh;x;y;w;h]` | |
| `$loadImage[source;name?]` (`$preloadImage`) `$imageSize[source;width\|height?]` `$deleteImage[source]` `$clearImageCache` (`$clearCanvasCache`) | the cache is shared by the whole process. With `sandbox`, `$deleteImage` and `$clearImageCache` drop only what this guild loaded: an image another guild (or the bot) loaded too stays cached for them, and `$deleteImage` returns `false` for an image this guild did not load |
| `$avatarCircle[source;x;y;size;border?;borderColor?;circle\|rounded\|square?]` | |
| `$progressBar[x;y;w;h;value;max?;color?;background?;radius?;horizontal\|vertical?]` | `background=none` to skip |
| `$drawLottie[source;frame;x?;y?;w?;h?]` (`$lottieRender`) `$lottieInfo[source;property]` | source is a data URI, a URL serving JSON or an asset path, parsed once per run; images must be embedded as base64 `data:image/...` URIs (checked against `maxImageBytes` and `maxImagePixels`); file and URL references and other data URIs are refused, and so is a Lottie whose layers, precomps and repeaters add up to more than 50,000 shapes |
| `$getPixel[x;y;format?]` `$getPixels[x;y;w;h;hex\|rgba?]` `$setPixels[x;y;w;h;colours]` (`$putPixels`) | `$getPixels` returns at most 1,000,000 items (`rgba` is 4 per pixel) |
| `$dominantColor[source;format?]` | the most common colour of an image, `hex` by default or any `$parseColor` format |

### GIF

| Function | |
| --- | --- |
| `$addFrame[delay?;canvas?]` | snapshot the canvas as a frame (ms, 0 to 655350); the GIF has the size of the first frame, so after `$resizeCanvas` or `$trimCanvas` call `$clearFrames` before adding frames of the new size |
| `$deleteFrame[index?]` `$clearFrames` `$frameCount` `$gifLoops[n]` (`$setEncoderLoops`, 0 = forever, at most 65535) | |
| `$attachGif[file?;canvas?]` | also `$attachCanvas[x.gif]` |
| `$gifInfo[source;width\|height\|frames\|loops\|duration?]` `$gifFrameDelay[source;index]` | decoded with a built-in decoder |

Animated avatar example (`$userAvatar` returns a GIF URL for animated avatars):

```nginx
$let[url;$userAvatar]
$createCanvas[a;128;128]
$loop[$gifInfo[$get[url];frames];$clearCanvas$drawImage[frame:$sub[$get[i];1]:$get[url];0;0;128;128;circle]$addFrame[$gifFrameDelay[$get[url];$sub[$get[i];1]]];i;true]
$attachGif[avatar.gif]
```

### Layout

| Function | |
| --- | --- |
| `$layout[row\|column;area;gap;name=size...?]` | `area` is `x y w h`, a box name, or empty for the canvas; sizes are px, `%`, `Nfr` (`0fr` is zero) or nothing (`1fr`) |
| `$box[name;x\|y\|width\|height\|centerX\|centerY\|right\|bottom?]` | |

```nginx
$layout[row;20 20 760 260;20;avatar=220;info]
$layout[column;info;10;name=1fr;bar=40]
$avatarCircle[$authorID;$box[avatar;x];$box[avatar;y];220]
$textBox[**$username**;$box[name;x];$box[name;y];$box[name;width];height=$box[name;height];fit=true]
```

### Cards

All take optional `key=value` options (`$rankCard` alone draws the author's card) and create a canvas (named after the card unless `name=` is given) that stays current, so you can draw more on top before attaching.

| Function | Options |
| --- | --- |
| `$rankCard` (934×282) | `user` `avatar` `username` `level` `rank` `xp` `needed` `background` `accent` `status=online\|idle\|dnd\|offline` `font` `name` |
| `$welcomeCard` (1024×450) | `user` `avatar` `username` `title` `subtitle` `background` `accent` `font` `name` |
| `$profileCard` (800×500) | `user` `avatar` `username` `bio` `stats=Label:Value\|Label:Value` `banner` `background` `accent` `font` `name` |

`background` and `banner` accept a style or an image source (drawn with `cover`). `accent` is any colour or gradient (the rank card's level text takes its first colour).

## Compared with the legacy syntax's canvas extension

| Capability | Here | Improvement |
| --- | --- | --- |
| Canvas create/delete/size/resize/trim | `$createCanvas` `$deleteCanvas` `$canvasSize` `$resizeCanvas` `$trimCanvas` | current canvas: no name on every call; background on create; resize can scale; canvases can be kept across runs |
| Attach / buffer / data URL / save | `$attachCanvas` `$canvasBase64` `$canvasDataUrl` `$saveCanvas` | format from the file name, works on the current canvas, AVIF included, encoding off the main thread, file writes gated by `allowUnsafe` |
| drawRect / drawText / drawImage / drawImageArea / putPixels | same names | gradients sized to the shape, `cover`/`contain` fit, `circle` radius, strokes with their own width, no leaking style state |
| Paths, lines, curves | same names, plus `$drawPath` (SVG), `$drawPolygon`, `$drawLine`, `$drawCircle`, `$drawEllipse` | angles in degrees, SVG path strings |
| Gradients (`new*Gradient`, `addColorStop`) | CSS `linear/radial/conic-gradient(...)` anywhere a style goes | one string instead of four calls and a named gradient |
| Patterns | `pattern(source, repeat)` | any image source, including another canvas |
| Filters | `$filter` `$addFilter` `$removeFilter` `$clearFilter` `$getFilter` + `$applyFilter` | can filter pixels already drawn |
| Composite operation, opacity, shadow, save/restore, transforms | same names (+`$blendMode`, `$clearShadow`) | `$rotate` pivot optional |
| Text: font, align, baseline, spacing, caps, measure | same names | `$font[32]` keeps the family; `$measureText` returns any metric |
| Text wrapping, emoji | `$textBox` | ellipsis on the last line, auto-shrink to fit, vertical alignment, line height, bold/italic/colour spans, Unicode emoji images, custom emoji |
| registerFont / fontFamilies | `$registerFont` `$fontFamilies` `$fontExists` | fonts from URLs with limits |
| loadImage / preloadImage / imageSize / deleteImage / clear cache | same names | shared LRU cache with TTL and byte budget, deduped downloads, timeouts, size and content-type checks, header-based bomb rejection, avatars by user ID |
| Progress bar / bar data | `$progressBar` | value/max, vertical, background `none` |
| Rect align / baseline helpers | `$layout` `$box` | rows/columns with px, % and fr sizes |
| Canvas components | cards + `$layout` | built-in rank, welcome and profile cards |
| GIF encoder (encoder objects, frames, palettes, loops) | `$addFrame` `$attachGif` `$gifLoops` `$deleteFrame` `$frameCount` | a canvas is the encoder: draw, `$addFrame`, attach |
| GIF decoder (decoder objects, read next frame, options) | `$gifInfo` `$gifFrameDelay` `frame:N:source` | random access to fully composited frames |
| NeuQuant / colour maps | handled inside the GIF encoder | nothing to manage |
| Lottie | `$drawLottie` `$lottieInfo` | |
| hex/rgb conversions | DefeatScript's `$convertColor`, `$mixColors`, `$lighten`, `$darken` and the hex/rgb/hsl helpers | in the core since DefeatScript 1.1.0 |
| getPixels | `$getPixel` `$getPixels` | single-pixel read in any colour format |

## Development

```sh
bun test           # tests
bun run typecheck
bun run lint
bun run bench      # rank card ops/sec
bun run build && bun run smoke   # dist on Node (deno run -A test/smoke.mjs for Deno)
```

## License

[LGPL-3.0-or-later](LICENSE): the GNU Lesser General Public License, version 3 or (at your option) any later version. It adds permissions to the GNU General Public License version 3, in [COPYING](COPYING).
