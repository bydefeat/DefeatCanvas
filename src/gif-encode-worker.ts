import { parentPort } from "node:worker_threads"
import { encodeGif, type GifJob } from "./gif.js"

type Job = { id: number; job: GifJob }
type Port = { postMessage: (m: unknown, t?: ArrayBuffer[]) => void; onmessage: (e: { data: Job }) => void }
const port = (parentPort ?? globalThis) as unknown as Port

const handle = ({ id, job }: Job) => {
  try {
    const data = new Uint8Array(encodeGif(job))
    port.postMessage({ id, data }, [data.buffer])
  } catch (e) {
    port.postMessage({ id, error: e instanceof Error ? e.message : String(e) })
  }
}

if (parentPort) parentPort.on("message", handle)
else port.onmessage = (e) => handle(e.data)
