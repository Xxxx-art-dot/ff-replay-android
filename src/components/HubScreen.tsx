import {
  CheckCircle2,
  FileArchive,
  FileJson,
  FolderOpen,
  Play,
  ShieldCheck,
  Sparkles,
  Trash2,
  WifiOff,
} from 'lucide-react'
import { useRef, useState } from 'react'
import { DEMO_MATCH_ID } from '../storage/localMatches'
import type { LocalMatchMeta } from '../types/offline'
import { formatTime } from '../utils/palette'
import { parseReplayJson } from '../utils/parseReplay'

export interface HubScreenProps {
  matches: LocalMatchMeta[]
  loadingLibrary: boolean
  onOpenSaved: (id: string) => void
  onDeleteSaved: (id: string) => void
  onStartDecode: (payload: {
    jsonFile: File
    jsonText: string
    binFile: File | null
    roomName: string
    mapLabel: string
    playerCount: number
    duration: number
    matchId: string
  }) => void
}

interface JsonPreview {
  roomName: string
  mapLabel: string
  playerCount: number
  duration: number
  matchId: string
  text: string
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

export function HubScreen({
  matches,
  loadingLibrary,
  onOpenSaved,
  onDeleteSaved,
  onStartDecode,
}: HubScreenProps) {
  const [jsonFile, setJsonFile] = useState<File | null>(null)
  const [binFile, setBinFile] = useState<File | null>(null)
  const [preview, setPreview] = useState<JsonPreview | null>(null)
  const [error, setError] = useState<string | null>(null)

  const jsonInputRef = useRef<HTMLInputElement | null>(null)
  const binInputRef = useRef<HTMLInputElement | null>(null)
  const pairInputRef = useRef<HTMLInputElement | null>(null)

  const handleJsonSelected = async (file: File) => {
    setError(null)
    try {
      const text = await file.text()
      const parsed = parseReplayJson(text, file.name)
      setJsonFile(file)
      setPreview({
        roomName: parsed.metadata.roomName || file.name.replace(/\.json$/i, ''),
        mapLabel: parsed.metadata.mapLabel || 'Solara',
        playerCount: parsed.metadata.playerCount || Object.keys(parsed.players).length,
        duration: parsed.metadata.gameTotalTime || 1093,
        matchId: parsed.metadata.matchId || `local-${Date.now()}`,
        text,
      })
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Invalid ReplayInfo JSON file')
      setJsonFile(null)
      setPreview(null)
    }
  }

  const handleFilesPicked = async (files: FileList | null) => {
    if (!files || files.length === 0) return
    setError(null)
    for (const f of Array.from(files)) {
      const low = f.name.toLowerCase()
      if (low.endsWith('.json')) {
        await handleJsonSelected(f)
      } else if (low.endsWith('.bin')) {
        setBinFile(f)
      }
    }
  }

  const demoMatch = matches.find((m) => m.id === DEMO_MATCH_ID || m.isDemo)
  const savedUserMatches = matches.filter((m) => m.id !== DEMO_MATCH_ID && !m.isDemo)

  return (
    <div className="w-full h-full overflow-y-auto tactical-scroll bg-[#06090f] text-slate-100 safe-pad">
      <div className="max-w-5xl mx-auto px-3 py-4 md:py-6 space-y-5">
        {/* Top Branding Header */}
        <header className="tactical-panel rounded-2xl px-4 py-3.5 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="w-11 h-11 rounded-xl bg-amber-500/15 border border-amber-400/40 flex items-center justify-center shrink-0">
              <Sparkles className="w-5 h-5 text-amber-400" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-lg md:text-xl font-bold tracking-wide text-white">
                  FF REPLAY 3D
                </h1>
                <span className="text-[10px] font-mono uppercase px-2 py-0.5 rounded-full bg-amber-500/20 border border-amber-400/40 text-amber-300">
                  Solara Real 3D
                </span>
              </div>
              <p className="text-xs text-slate-400">
                Standalone On-Device Tactical 3D Replay & Combat Telemetry Decoder
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 px-3 py-1.5 rounded-full bg-emerald-500/12 border border-emerald-400/35 text-emerald-300 text-xs font-medium">
            <WifiOff className="w-3.5 h-3.5" />
            <span>100% Offline • Airplane Mode Ready</span>
          </div>
        </header>

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          {/* Left Column: Import .json + .bin from Phone Storage */}
          <section className="lg:col-span-7 tactical-panel rounded-2xl p-4 space-y-4">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-sm font-bold uppercase tracking-wider text-amber-300">
                  Import Room Replay Files
                </h2>
                <p className="text-xs text-slate-400 mt-0.5">
                  Pick <code className="text-slate-200">ReplayInfo_*.json</code> +{' '}
                  <code className="text-slate-200">ReplayInfo_*.bin</code> from phone storage. Decoded 100% locally.
                </p>
              </div>
              <button
                type="button"
                onClick={() => pairInputRef.current?.click()}
                className="min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-800/90 hover:bg-slate-700 border border-slate-600/50 text-xs font-semibold text-cyan-300 flex items-center gap-2 active:scale-95 transition"
              >
                <FolderOpen className="w-4 h-4" />
                <span>Pick Pair</span>
              </button>
              <input
                ref={pairInputRef}
                type="file"
                multiple
                accept=".json,.bin,application/json,application/octet-stream"
                className="hidden"
                onChange={(e) => {
                  void handleFilesPicked(e.target.files)
                  e.target.value = ''
                }}
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {/* JSON Picker */}
              <button
                type="button"
                onClick={() => jsonInputRef.current?.click()}
                className={`min-h-[96px] p-3.5 rounded-xl border text-left transition flex flex-col justify-between ${
                  jsonFile
                    ? 'bg-emerald-500/10 border-emerald-400/50'
                    : 'bg-slate-900/70 hover:bg-slate-800/75 border-slate-700/70'
                }`}
              >
                <div className="flex items-center justify-between w-full">
                  <span className="text-xs font-bold uppercase tracking-wider text-slate-200 flex items-center gap-1.5">
                    <FileJson className="w-4 h-4 text-amber-400" />
                    1. ReplayInfo .JSON
                  </span>
                  {jsonFile ? (
                    <CheckCircle2 className="w-4 h-4 text-emerald-400" />
                  ) : (
                    <span className="text-[10px] font-mono text-amber-300">REQUIRED</span>
                  )}
                </div>
                <div className="mt-2">
                  {jsonFile ? (
                    <>
                      <div className="text-xs font-medium text-emerald-200 truncate">
                        {jsonFile.name}
                      </div>
                      <div className="text-[11px] font-mono text-slate-400">
                        {formatBytes(jsonFile.size)}
                      </div>
                    </>
                  ) : (
                    <div className="text-xs text-slate-400">
                      Tap to choose match metadata & kill feed JSON
                    </div>
                  )}
                </div>
              </button>
              <input
                ref={jsonInputRef}
                type="file"
                accept=".json,application/json"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0]
                  if (f) void handleJsonSelected(f)
                  e.target.value = ''
                }}
              />

              {/* BIN Picker */}
              <button
                type="button"
                onClick={() => binInputRef.current?.click()}
                className={`min-h-[96px] p-3.5 rounded-xl border text-left transition flex flex-col justify-between ${
                  binFile
                    ? 'bg-cyan-500/10 border-cyan-400/50'
                    : 'bg-slate-900/70 hover:bg-slate-800/75 border-slate-700/70'
                }`}
              >
                <div className="flex items-center justify-between w-full">
                  <span className="text-xs font-bold uppercase tracking-wider text-slate-200 flex items-center gap-1.5">
                    <FileArchive className="w-4 h-4 text-cyan-400" />
                    2. ReplayInfo .BIN
                  </span>
                  {binFile ? (
                    <CheckCircle2 className="w-4 h-4 text-cyan-400" />
                  ) : (
                    <span className="text-[10px] font-mono text-cyan-300">3D TELEMETRY</span>
                  )}
                </div>
                <div className="mt-2">
                  {binFile ? (
                    <>
                      <div className="text-xs font-medium text-cyan-200 truncate">
                        {binFile.name}
                      </div>
                      <div className="text-[11px] font-mono text-slate-400">
                        {formatBytes(binFile.size)}
                      </div>
                    </>
                  ) : (
                    <div className="text-xs text-slate-400">
                      Tap to choose .bin (60P tracks, Gloo, Zones, Tracers)
                    </div>
                  )}
                </div>
              </button>
              <input
                ref={binInputRef}
                type="file"
                accept=".bin,application/octet-stream"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0]
                  if (f) setBinFile(f)
                  e.target.value = ''
                }}
              />
            </div>

            {error && (
              <div className="rounded-xl bg-rose-500/15 border border-rose-400/40 px-3.5 py-2.5 text-xs text-rose-200">
                {error}
              </div>
            )}

            {preview && (
              <div className="rounded-xl bg-slate-900/80 border border-slate-700/70 p-3 flex flex-wrap items-center justify-between gap-2 text-xs">
                <div>
                  <div className="font-bold text-white">{preview.roomName}</div>
                  <div className="text-slate-400 font-mono text-[11px]">
                    Map: {preview.mapLabel} • {preview.playerCount} Players •{' '}
                    {formatTime(preview.duration)}
                  </div>
                </div>
                <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-slate-800 text-slate-300">
                  ID {preview.matchId.slice(-8)}
                </span>
              </div>
            )}

            <button
              type="button"
              disabled={!jsonFile || !preview}
              onClick={() => {
                if (!jsonFile || !preview) return
                onStartDecode({
                  jsonFile,
                  jsonText: preview.text,
                  binFile,
                  roomName: preview.roomName,
                  mapLabel: preview.mapLabel,
                  playerCount: preview.playerCount,
                  duration: preview.duration,
                  matchId: preview.matchId,
                })
              }}
              className={`w-full min-h-[48px] rounded-xl font-bold text-sm tracking-wide flex items-center justify-center gap-2 transition ${
                jsonFile && preview
                  ? 'bg-gradient-to-r from-amber-500 to-orange-500 text-slate-950 shadow-lg shadow-amber-500/25 active:scale-[0.99]'
                  : 'bg-slate-800 text-slate-500 cursor-not-allowed'
              }`}
            >
              <Play className="w-4 h-4 fill-current" />
              <span>
                {binFile ? 'Decode .BIN On-Device & Launch 3D' : 'Launch Replay (JSON Only)'}
              </span>
            </button>
          </section>

          {/* Right Column: Built-in Demo + Saved IndexedDB Library */}
          <section className="lg:col-span-5 tactical-panel rounded-2xl p-4 flex flex-col justify-between space-y-4">
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-bold uppercase tracking-wider text-cyan-300">
                  Local Replay Library
                </h2>
                <span className="text-[11px] font-mono text-slate-400">
                  {matches.length} stored
                </span>
              </div>

              {/* Built-in Solara Real 3D Demo Card */}
              <div className="rounded-xl bg-gradient-to-br from-amber-500/15 via-slate-900/90 to-cyan-500/10 border border-amber-400/40 p-3.5 space-y-2.5">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-1.5">
                      <span className="text-[10px] font-mono uppercase px-1.5 py-0.5 rounded bg-amber-500/25 text-amber-200 font-bold">
                        BUNDLED DEMO
                      </span>
                      <span className="text-[10px] font-mono text-cyan-300 flex items-center gap-1">
                        <ShieldCheck className="w-3 h-3" /> Real GLB + 60P
                      </span>
                    </div>
                    <h3 className="text-sm font-bold text-white mt-1">
                      {demoMatch?.name ?? 'WASK ACADEMY • Solara Tournament'}
                    </h3>
                    <p className="text-[11px] text-slate-300 font-mono">
                      Solara • 60 Players • 862 Gloo • 3,132 Shots • 18:13
                    </p>
                  </div>
                </div>

                <button
                  type="button"
                  disabled={loadingLibrary}
                  onClick={() => onOpenSaved(DEMO_MATCH_ID)}
                  className="w-full min-h-[44px] rounded-xl bg-amber-400 hover:bg-amber-300 text-slate-950 font-bold text-xs uppercase tracking-wider flex items-center justify-center gap-2 active:scale-[0.99] transition"
                >
                  <Play className="w-4 h-4 fill-current" />
                  <span>{loadingLibrary ? 'Preparing Demo…' : 'Open Instant 3D Demo'}</span>
                </button>
              </div>

              {/* User Saved Matches in IndexedDB */}
              <div className="space-y-2 max-h-64 overflow-y-auto tactical-scroll pr-1">
                {savedUserMatches.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-slate-700/80 p-4 text-center text-xs text-slate-400">
                    Imported matches decoded on your phone are saved here in IndexedDB for instant offline replay.
                  </div>
                ) : (
                  savedUserMatches.map((m) => (
                    <div
                      key={m.id}
                      className="rounded-xl bg-slate-900/80 border border-slate-700/70 p-2.5 flex items-center justify-between gap-2"
                    >
                      <button
                        type="button"
                        onClick={() => onOpenSaved(m.id)}
                        className="flex-1 min-h-[44px] text-left px-1"
                      >
                        <div className="text-xs font-bold text-slate-100 truncate">{m.name}</div>
                        <div className="text-[11px] font-mono text-slate-400">
                          {m.mapLabel} • {m.playerCount}P • {formatTime(m.duration)}
                        </div>
                      </button>
                      <button
                        type="button"
                        onClick={() => onOpenSaved(m.id)}
                        className="min-h-[44px] min-w-[44px] rounded-lg bg-cyan-500/15 border border-cyan-400/40 text-cyan-300 flex items-center justify-center"
                        title="Play replay"
                      >
                        <Play className="w-4 h-4 fill-current" />
                      </button>
                      <button
                        type="button"
                        onClick={() => onDeleteSaved(m.id)}
                        className="min-h-[44px] min-w-[44px] rounded-lg bg-rose-500/12 border border-rose-400/30 text-rose-300 flex items-center justify-center"
                        title="Delete saved match"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  ))
                )}
              </div>
            </div>

            <div className="text-[11px] text-slate-500 border-t border-slate-800 pt-2.5 flex items-center justify-between">
              <span>Real Solara Unity Low-Poly GLB (121k tris)</span>
              <span className="font-mono text-slate-400">v1.0 Offline</span>
            </div>
          </section>
        </div>
      </div>
    </div>
  )
}
