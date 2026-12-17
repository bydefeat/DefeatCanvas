import assert from "node:assert/strict"
import { Container, compile, DefeatClient, run } from "@bydefeat/defeatscript"
import { decodeGif, defeatCanvas } from "../dist/index.js"

const ext = defeatCanvas({ emoji: false })
const client = new DefeatClient({ token: "t", extensions: [ext] })
const container = new Container()
const exec = (code) => run(compile(code, client.registry), { data: { client, container, args: [] } })

assert.equal(
  exec("$createCanvas[a;20;20;#5865f2]$drawCircle[10;10;5;red]$getPixel[10;10]|$getPixel[0;0;int]"),
  "#ff0000|5793266",
)
await exec(
  "$createCanvas[a;20;20]$textBox[**hi** <#00ff00>there</>;0;0;20;fit=true]$attachCanvas[a.webp]$addFrame$drawRect[0;0;20;20;blue]$addFrame$attachGif",
)
assert.deepEqual(
  container.files.map((f) => f.name),
  ["a.webp", "a.gif"],
)
assert.equal(decodeGif(container.files[1].data).frames.length, 2)
await exec(
  "$rankCard[avatar=<svg xmlns='http://www.w3.org/2000/svg' width='8' height='8'/>;username=x;level=1;xp=5]$attachCanvas",
)
assert.equal(container.files.at(-1).name, "rankCard.png")
console.log(`${"Deno" in globalThis ? `deno ${Deno.version.deno}` : `node ${process.version}`} smoke ok`)
