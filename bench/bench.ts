import { Container, compile, DefeatClient, run } from "@bydefeat/defeatscript"
import { createCanvas } from "@napi-rs/canvas"
import { defeatCanvas } from "../src/index.js"

const avatar = createCanvas(256, 256)
const a = avatar.getContext("2d")
a.fillStyle = "#f0b232"
a.fillRect(0, 0, 256, 256)
const uri = avatar.toDataURL("image/png").replace(";", "\\;")
const ext = defeatCanvas({ emoji: false })
const client = new DefeatClient({ token: "t", extensions: [ext] })
const draw = compile(
  `$rankCard[avatar=${uri};username=Benchmark User;level=42;rank=7;xp=1234;needed=5000;status=online]`,
  client.registry,
)
const encode = compile(`${draw.source}$attachCanvas[rank.png]`, client.registry)

const bench = async (name: string, n: number, fn: () => unknown) => {
  for (let i = 0; i < 20; i++) await fn()
  const start = performance.now()
  for (let i = 0; i < n; i++) await fn()
  const ms = performance.now() - start
  console.log(
    `${name.padEnd(28)} ${Math.round((n / ms) * 1000)
      .toLocaleString("en-US")
      .padStart(8)} ops/sec  ${(ms / n).toFixed(2)} ms/op`,
  )
}

console.log(`@bydefeat/defeat.canvas on ${"Bun" in globalThis ? `Bun ${Bun.version}` : `Node ${process.version}`}`)
const exec = (p: typeof draw) => {
  const out = run(p, { data: { client, container: new Container(), args: [] } })
  if (p === draw && out instanceof Promise)
    throw new Error("rank card render should be synchronous once the avatar is cached")
  return out
}
await bench("rank card (draw)", 300, () => exec(draw))
await bench("rank card (draw + PNG)", 100, () => exec(encode))
