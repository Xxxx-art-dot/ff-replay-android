import { useCallback, useEffect, useRef, useState } from 'react'
import { DecodingScreen, type DecodingJob } from './components/DecodingScreen'
import { HubScreen } from './components/HubScreen'
import { PlayerHud } from './components/PlayerHud'
import {
  enterImmersiveLandscape,
  exitImmersiveLandscape,
  subscribeHardwareBack,
} from './platform/native'
import { ReplayScene3D } from './scene/ReplayScene3D'
import {
  deleteMatch,
  ensureDemoMatch,
  listMatches,
  loadMatch,
  saveMatch,
} from './storage/localMatches'
import type {
  AppScreen,
  BuildingMode,
  CameraMode,
  LayerToggles,
  LocalMatchMeta,
  LocalMatchRecord,
  OfflineTrajectories,
} from './types/offline'
import type { ParsedReplay } from './types/replay'
import { parseReplayJson } from './utils/parseReplay'

const SPEEDS = [0.5, 1, 2, 4] as const

const DEFAULT_LAYERS: LayerToggles = {
  gloo: true,
  throwables: true,
  tracers: true,
  trails: false,
  airdropsMines: true,
  heatmap: false,
}

export function App() {
  const [screen, setScreen] = useState<AppScreen>('hub')
  const [matches, setMatches] = useState<LocalMatchMeta[]>([])
  const [loadingLibrary, setLoadingLibrary] = useState(true)
  const [decodingJob, setDecodingJob] = useState<DecodingJob | null>(null)

  const [activeReplay, setActiveReplay] = useState<ParsedReplay | null>(null)
  const [activeTrajectories, setActiveTrajectories] = useState<OfflineTrajectories | null>(null)
  const [time, setTime] = useState(95)
  const [playing, setPlaying] = useState(true)
  const [speed, setSpeed] = useState<number>(1)
  const [cameraMode, setCameraMode] = useState<CameraMode>('spectate')
  const [buildingMode, setBuildingMode] = useState<BuildingMode>('solid')
  const [layers, setLayers] = useState<LayerToggles>(DEFAULT_LAYERS)
  const [spectatedId, setSpectatedId] = useState<number | null>(null)
  const [hudHidden, setHudHidden] = useState(false)

  const refreshLibrary = useCallback(async () => {
    const items = await listMatches()
    setMatches(items)
  }, [])

  // Seed offline Solara demo into IndexedDB on initial launch
  useEffect(() => {
    let active = true
    setLoadingLibrary(true)
    ensureDemoMatch()
      .catch(() => {})
      .finally(async () => {
        if (!active) return
        await refreshLibrary()
        setLoadingLibrary(false)
      })
    return () => {
      active = false
    }
  }, [refreshLibrary])

  const enterPlayerWithRecord = useCallback((rec: LocalMatchRecord) => {
    const parsed = parseReplayJson(rec.replayJsonText, `${rec.meta.name}.json`)
    const firstPid = Object.values(parsed.players)[0]?.playerId ?? null
    // Start right as players drop onto Solara (~95s) so action is immediate
    const dur = rec.trajectories?.duration ?? parsed.metadata.gameTotalTime ?? 1093
    const initialT = dur > 140 ? 95 : 0

    setActiveReplay(parsed)
    setActiveTrajectories(rec.trajectories)
    setSpectatedId(firstPid)
    setTime(initialT)
    setPlaying(true)
    setHudHidden(false)
    setScreen('player')
    void enterImmersiveLandscape()
  }, [])

  const handleBackToHub = useCallback(() => {
    setPlaying(false)
    setScreen('hub')
    // Unmount Three.js scene cleanly so WebGL resources are freed immediately
    setActiveReplay(null)
    setActiveTrajectories(null)
    setDecodingJob(null)
    setHudHidden(false)
    void exitImmersiveLandscape()
  }, [])

  // Native Android hardware back-button routing
  const screenRef = useRef(screen)
  screenRef.current = screen
  const hudHiddenRef = useRef(hudHidden)
  hudHiddenRef.current = hudHidden

  useEffect(() => {
    return subscribeHardwareBack(() => {
      if (screenRef.current === 'player') {
        if (hudHiddenRef.current) {
          setHudHidden(false)
          return true
        }
        handleBackToHub()
        return true
      }
      if (screenRef.current === 'decoding') {
        setDecodingJob(null)
        setScreen('hub')
        return true
      }
      return false
    })
  }, [handleBackToHub])

  // Smooth 60fps playback clock
  const duration =
    activeTrajectories?.duration ?? activeReplay?.metadata.gameTotalTime ?? 1093

  useEffect(() => {
    if (screen !== 'player' || !playing) return
    let raf = 0
    let last = performance.now()
    const tick = (now: number) => {
      const dt = Math.min(0.1, (now - last) / 1000)
      last = now
      setTime((prev) => {
        const next = prev + dt * speed
        if (next >= duration) {
          setPlaying(false)
          return duration
        }
        return next
      })
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [screen, playing, speed, duration])

  const handleOpenSaved = useCallback(
    async (id: string) => {
      let rec = await loadMatch(id)
      if (!rec) {
        await ensureDemoMatch()
        rec = await loadMatch(id)
      }
      if (rec) enterPlayerWithRecord(rec)
    },
    [enterPlayerWithRecord],
  )

  const handleDeleteSaved = useCallback(
    async (id: string) => {
      await deleteMatch(id)
      await refreshLibrary()
    },
    [refreshLibrary],
  )

  const handleDecoded = useCallback(
    async (rec: LocalMatchRecord) => {
      await saveMatch(rec)
      await refreshLibrary()
      setDecodingJob(null)
      enterPlayerWithRecord(rec)
    },
    [enterPlayerWithRecord, refreshLibrary],
  )

  if (screen === 'decoding' && decodingJob) {
    return (
      <DecodingScreen
        job={decodingJob}
        onDecoded={(rec) => void handleDecoded(rec)}
        onCancel={() => {
          setDecodingJob(null)
          setScreen('hub')
        }}
      />
    )
  }

  if (screen === 'player' && activeReplay) {
    return (
      <div className="w-full h-full relative overflow-hidden bg-[#05080f]">
        <ReplayScene3D
          replay={activeReplay}
          trajectories={activeTrajectories}
          time={time}
          playing={playing}
          cameraMode={cameraMode}
          buildingMode={buildingMode}
          layers={layers}
          spectatedId={spectatedId}
          onSpectateChange={setSpectatedId}
        />
        <PlayerHud
          replay={activeReplay}
          trajectories={activeTrajectories}
          time={time}
          duration={duration}
          playing={playing}
          speed={speed}
          cameraMode={cameraMode}
          buildingMode={buildingMode}
          layers={layers}
          spectatedId={spectatedId}
          hudHidden={hudHidden}
          onTogglePlay={() => setPlaying((p) => !p)}
          onSeek={(nextT) => setTime(nextT)}
          onCycleSpeed={() => {
            const idx = SPEEDS.indexOf(speed as (typeof SPEEDS)[number])
            setSpeed(SPEEDS[(idx + 1) % SPEEDS.length])
          }}
          onCameraModeChange={setCameraMode}
          onCycleBuildingMode={() =>
            setBuildingMode((m) =>
              m === 'solid' ? 'xray' : m === 'xray' ? 'wireframe' : 'solid',
            )
          }
          onToggleLayer={(key) =>
            setLayers((prev) => ({ ...prev, [key]: !prev[key] }))
          }
          onSpectateChange={setSpectatedId}
          onToggleHudHidden={() => setHudHidden((h) => !h)}
          onBackToHub={handleBackToHub}
        />
      </div>
    )
  }

  return (
    <HubScreen
      matches={matches}
      loadingLibrary={loadingLibrary}
      onOpenSaved={(id) => void handleOpenSaved(id)}
      onDeleteSaved={(id) => void handleDeleteSaved(id)}
      onStartDecode={(job) => {
        setDecodingJob(job)
        setScreen('decoding')
      }}
    />
  )
}

export default App
