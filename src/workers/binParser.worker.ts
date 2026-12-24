/// <reference lib="webworker" />
import { decodeBin } from '../bin/decoder.ts'
import type { BinWorkerRequest, BinWorkerResponse } from '../types/offline.ts'

const workerScope = self as unknown as DedicatedWorkerGlobalScope

workerScope.onmessage = (ev: MessageEvent<BinWorkerRequest>) => {
  const msg = ev.data
  if (!msg || msg.type !== 'parse') return

  try {
    const bytes = new Uint8Array(msg.buffer)
    const result = decodeBin(bytes, {
      hz: 2.0,
      gridSize: 64,
      onProgress: (pct, stage) => {
        const res: BinWorkerResponse = { type: 'progress', pct, stage }
        workerScope.postMessage(res)
      },
    })
    const done: BinWorkerResponse = { type: 'done', result }
    workerScope.postMessage(done)
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err)
    const fail: BinWorkerResponse = { type: 'error', message: errMsg }
    workerScope.postMessage(fail)
  }
}
