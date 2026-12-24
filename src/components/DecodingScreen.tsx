import { Cpu, XCircle } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type {
  BinWorkerRequest,
  BinWorkerResponse,
  LocalMatchRecord,
  OfflineTrajectories,
} from '../types/offline'

export interface DecodingJob {
  jsonFile: File
  jsonText: string
  binFile: File | null
  roomName: string
  mapLabel: string
  playerCount: number
  duration: number
  matchId: string
}

export interface DecodingScreenProps {
  job: DecodingJob
  onDecoded: (record: LocalMatchRecord) => void
  onCancel: () => void
}

export function DecodingScreen({ job, onDecoded, onCancel }: DecodingScreenProps) {
  const [pct, setPct] = useState(0)
  const [stage, setStage] = useState('Preparing on-device decoder…')
  const [error, setError] = useState<string | null>(null)
  const workerRef = useRef<Worker | null>(null)

  useEffect(() => {
    let cancelled = false

    const finish = (trajectories: OfflineTrajectories | null) => {
      if (cancelled) return
      const id = `match-${job.matchId}-${Date.now().toString(36)}`
      const record: LocalMatchRecord = {
        meta: {
          id,
          name: job.roomName,
          mapLabel: trajectories?.mapKey === 'solarus' ? 'Solara' : job.mapLabel,
          playerCount: trajectories?.stats.playerCount ?? job.playerCount,
          duration: trajectories?.duration ?? job.duration,
          savedAt: Date.now(),
        },
        replayJsonText: job.jsonText,
        trajectories,
      }
      onDecoded(record)
    }

    if (!job.binFile) {
      setPct(100)
      setStage('JSON metadata parsed (no .bin attached)')
      const timer = window.setTimeout(() => finish(null), 180)
      return () => {
        cancelled = true
        window.clearTimeout(timer)
      }
    }

    const runWorker = async () => {
      try {
        setStage('Reading .bin from device storage…')
        const buffer = await job.binFile!.arrayBuffer()
        if (cancelled) return

        const worker = new Worker(
          new URL('../workers/binParser.worker.ts', import.meta.url),
          { type: 'module' },
        )
        workerRef.current = worker

        worker.onmessage = (ev: MessageEvent<BinWorkerResponse>) => {
          if (cancelled) return
          const msg = ev.data
          if (msg.type === 'progress') {
            setPct(msg.pct)
            setStage(msg.stage)
          } else if (msg.type === 'done') {
            setPct(100)
            setStage('Saving match to offline IndexedDB…')
            worker.terminate()
            workerRef.current = null
            finish(msg.result)
          } else if (msg.type === 'error') {
            setError(msg.message)
            worker.terminate()
            workerRef.current = null
          }
        }

        worker.onerror = (err) => {
          if (cancelled) return
          setError(err.message || 'Worker decoding error')
          worker.terminate()
          workerRef.current = null
        }

        const req: BinWorkerRequest = { type: 'parse', buffer }
        worker.postMessage(req, [buffer])
      } catch (e) {
        if (!cancelled) {
          setError(e instanceof Error ? e.message : 'Failed to read .bin file')
        }
      }
    }

    void runWorker()

    return () => {
      cancelled = true
      if (workerRef.current) {
        workerRef.current.terminate()
        workerRef.current = null
      }
    }
  }, [job, onDecoded])

  return (
    <div className="w-full h-full flex items-center justify-center bg-[#06090f] px-4 safe-pad">
      <div className="w-full max-w-md tactical-panel rounded-2xl p-6 space-y-5">
        <div className="flex items-center gap-3">
          <div className="w-11 h-11 rounded-xl bg-cyan-500/15 border border-cyan-400/40 flex items-center justify-center">
            <Cpu className="w-5 h-5 text-cyan-300 animate-pulse" />
          </div>
          <div className="min-w-0">
            <h2 className="text-base font-bold text-white truncate">{job.roomName}</h2>
            <p className="text-xs text-slate-400 truncate">
              On-Device TypeScript .BIN Web Worker • Zero Network
            </p>
          </div>
        </div>

        {error ? (
          <div className="rounded-xl bg-rose-500/15 border border-rose-400/40 p-3.5 text-xs text-rose-200 space-y-2">
            <div className="font-bold text-rose-300">Decoding Failed</div>
            <div>{error}</div>
          </div>
        ) : (
          <div className="space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="text-slate-300 truncate">{stage}</span>
              <span className="font-mono font-bold text-amber-300">{pct}%</span>
            </div>
            <div className="w-full h-3 rounded-full bg-slate-800 overflow-hidden border border-slate-700">
              <div
                className="h-full bg-gradient-to-r from-cyan-400 via-amber-400 to-orange-500 transition-all duration-150"
                style={{ width: `${pct}%` }}
              />
            </div>
          </div>
        )}

        <button
          type="button"
          onClick={() => {
            workerRef.current?.terminate()
            workerRef.current = null
            onCancel()
          }}
          className="w-full min-h-[44px] rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-600/60 text-xs font-semibold text-slate-200 flex items-center justify-center gap-2"
        >
          <XCircle className="w-4 h-4 text-rose-400" />
          <span>{error ? 'Back to Replay Hub' : 'Cancel Decoding'}</span>
        </button>
      </div>
    </div>
  )
}
