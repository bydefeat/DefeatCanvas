# Changelog

## 1.4.0

- Fixed: kept canvases of all guilds together are capped by the new `keepTotalBytes` option (default 1 GB). With `sandbox`, `keepBytes` counts per guild, so many guilds could keep many times it. Keeping past the cap drops the least recently used kept canvases of any guild; using a kept canvas with `$useCanvas` counts as using it.
- Fixed: with `sandbox`, one guild may register at most `maxFontsPerGuild` fonts (default 8), on top of `maxFonts`, so one guild cannot use up the font limit of the whole bot.

## 1.3.1

- Fixed: an SVG whose patterns, masks, clip paths or markers use one another (directly, through inherited `fill`, or from `<style>`) is refused; a few hundred bytes of nesting could take hours to draw.
- Fixed: SVG `<filter>` elements are refused; `feTurbulence` or `feMorphology` could take minutes to draw on a large canvas.
- Fixed: an SVG inside an SVG (`data: image/svg+xml` with a space, other casing, or written with character references) is refused like `data:image/svg+xml`, so its contents cannot skip the SVG checks. Character references and CSS escapes are decoded before checking.
- Fixed: checking an SVG takes linear time; a crafted SVG of a few hundred kilobytes (repeated `<!DOCTYPE`, unterminated comments, long runs of spaces after `url(` or `href=`) blocked the event loop for seconds to hours. Any DOCTYPE is now refused.
- Fixed: a Lottie whose layers, precomps and repeaters add up to more than 50,000 shapes is refused; nested precomps or repeaters in a few kilobytes could take hours to draw.
- Fixed: a filter (`$filter`, `$addFilter`, `$applyFilter`) chains at most 8 functions; 50 chained blurs took about two minutes per draw on a 4096x4096 canvas.
- Fixed: `$addFrame` delays are kept between 0 and 655350 ms and `$gifLoops` at most 65535, the most a GIF holds; a negative delay or a larger value used to wrap around (`-1` became 393210 ms).
- Fixed: `$font[24]` works when the font is already 24px; it said the font was invalid.
- Fixed: an asset whose name starts with `..` (such as `..bg.png`) is no longer refused as outside the assets folder.

## 1.3.0

- `$attachCanvas`, `$attachGif`, `$canvasBase64`, `$canvasDataUrl` and `$saveCanvas` encode on a background thread instead of blocking the event loop. GIFs are encoded in a worker thread, or on the main thread if the worker cannot start. `engine.encode` now returns a Promise.

## 1.2.0

- Fixed: a GIF whose LZW codes point past the code table no longer hangs the process (`$gifInfo`, `$gifFrameDelay`, `frame:N:`); decoding stops at the bad code. The last pixels of a frame are no longer lost when its final codes share a byte.
- Fixed: the published type declarations import `./color.js` and the other modules instead of the `@/` alias, which broke types for users.
- Fixed: `$drawLottie` and `$lottieInfo` load from URLs serving JSON, and a Lottie is parsed once per run.
- Fixed: registering the same font file under the same family again no longer counts against `maxFonts` or loads another copy.
- Fixed: with `sandbox`, `keep` and `keepBytes` apply per guild, so one guild cannot push out another's kept canvases.
- Fixed: a kept canvas comes back without the last run's transform, `$save` states, clip or styles.
- Fixed: `$clearCanvas` and the `clear` mode of shapes clear what they should under a transform.
- Fixed: ©, ®, ™, ▶ and other symbols that are text unless followed by U+FE0F are drawn as text, not Twemoji. The default Twemoji URL is pinned to 17.0.3.
- Fixed: a redirect from the trusted `cdn` or emoji host to another private address is refused.
- Fixed: a cached image is not served to a run whose network `maxBytes` it exceeds.
- Fixed: a run looks up at most 10 uncached users through Discord's API for avatars; the rest get the default avatar.
- Fixed: SVG with `<script>`, `<foreignObject>`, external `href` or `url(...)`, `@import` or an external DTD is refused.
- New `maxFileBytes` option (10 MB): attachments, `$canvasBase64` and `$canvasDataUrl` larger than it are an error. A file name whose extension is not the format written gets one, so `x.bmp` is attached as `x.bmp.png`.
- Fixed: local files are checked with `stat` before reading, so devices and oversized files are not read; links inside `assets` cannot reach outside it.
- Fixed: vertical gradients on `$drawText` span the text's height.
- Fixed: `$drawPolygon` with hundreds of thousands of points no longer overflows the stack.
- Fixed: `$profileCard` stats are drawn as written, not as markup.
- Importing the package no longer creates a canvas.

## 1.1.0

- `$dominantColor[source;format?]`: the most common colour of an image (a URL, a user ID for their avatar, `canvas:name` or any other image source), as `hex` by default or any `$parseColor` format. Mostly transparent pixels are left out.
- `$parseColor` (`$convertColor`), `$isColor`, `$hexToRgb`, `$hexToRgba`, `$rgbToHex` and `$rgbaToHex` moved to DefeatScript's core, which now needs to be 1.1.0 or later. Drawing functions still take CSS colour names; these functions take Discord's.

## 1.0.1

- License: GNU LGPL 3.0 or later (was LGPL 2.1). `LICENSE` holds the LGPL 3.0 and `COPYING` the GPL 3.0 it builds on.

## 1.0.0

First stable release. Needs `@bydefeat/defeatscript` 1.x (a peer dependency).

- One-call cards (`$rankCard`, `$welcomeCard`, `$profileCard`), `$progressBar`, `$avatarCircle` and `$textBox` with wrapping, alignment, shrink-to-fit, ellipsis, markup and emoji.
- A current canvas, CSS colours and gradients, layouts, images from URLs, data URIs, SVG, canvases, GIF frames and Discord avatars, animated GIF and Lottie.
- PNG, JPEG, WebP, AVIF and animated GIF output.
- Safe with untrusted scripts: images follow DefeatScript's network policy, sizes are read from headers before decoding (decompression bombs are refused), memory budgets per run and for kept canvases, capped emoji fetches, and under `sandbox` kept canvases, cached images and fonts are each guild's own.
- Built on `@napi-rs/canvas`; runs on Bun, Node 22.13+ and Deno 2.
