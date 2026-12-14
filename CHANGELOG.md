# Changelog

## 1.0.0

First stable release. Needs `@bydefeat/defeatscript` 1.x (a peer dependency).

- One-call cards (`$rankCard`, `$welcomeCard`, `$profileCard`), `$progressBar`, `$avatarCircle` and `$textBox` with wrapping, alignment, shrink-to-fit, ellipsis, markup and emoji.
- A current canvas, CSS colours and gradients, layouts, images from URLs, data URIs, SVG, canvases, GIF frames and Discord avatars, animated GIF and Lottie.
- PNG, JPEG, WebP, AVIF and animated GIF output.
- Safe with untrusted scripts: images follow DefeatScript's network policy, sizes are read from headers before decoding (decompression bombs are refused), memory budgets per run and for kept canvases, capped emoji fetches, and under `sandbox` kept canvases, cached images and fonts are each guild's own.
- Built on `@napi-rs/canvas`; runs on Bun, Node 22.13+ and Deno 2.
