import {
  Building2,
  Camera,
  ChevronLeft,
  ChevronRight,
  Eye,
  EyeOff,
  Home,
  Layers,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  Shield,
  Skull,
  Users,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { evaluateZoneAtTime } from '../scene/CombatLayers'
import { samplePlayerPose } from '../scene/PlayerCharacters'
import type {
  BuildingMode,
  CameraMode,
  LayerToggles,
  OfflineTrajectories,
} from '../types/offline'
import type { ParsedReplay } from '../types/replay'
import { formatTime, formatWeaponLabel } from '../utils/palette'

export interface PlayerHudProps {
  replay: ParsedReplay
  trajectories: OfflineTrajectories | null
  time: number
  duration: number
  playing: boolean
  speed: number
  cameraMode: CameraMode
  buildingMode: BuildingMode
  layers: LayerToggles
  spectatedId: number | null
  hudHidden: boolean
  onTogglePlay: () => void
  onSeek: (nextTime: number) => void
  onCycleSpeed: () => void
  onCameraModeChange: (mode: CameraMode) => void
  onCycleBuildingMode: () => void
  onToggleLayer: (key: keyof LayerToggles) => void
  onSpectateChange: (playerId: number) => void
  onToggleHudHidden: () => void
  onBackToHub: () => void
}

const MINIMAP_BOUNDS = { minX: -710, maxX: 770, minZ: -710, maxZ: 770 }

interface SquadCombatCounter {
  teamId: number
  name: string
  color: string
  alive: number
  total: number
  kills: number
  gloo: number
  throwables: number
  dmg: number
  hs: number
  firstAlivePid: number | null
}

export function PlayerHud({
  replay,
  trajectories,
  time,
  duration,
  playing,
  speed,
  cameraMode,
  buildingMode,
  layers,
  spectatedId,
  hudHidden,
  onTogglePlay,
  onSeek,
  onCycleSpeed,
  onCameraModeChange,
  onCycleBuildingMode,
  onToggleLayer,
  onSpectateChange,
  onToggleHudHidden,
  onBackToHub,
}: PlayerHudProps) {
  const [showLayersMenu, setShowLayersMenu] = useState(false)
  const [showSquadStats, setShowSquadStats] = useState(false)
  const minimapCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const mapImgRef = useRef<HTMLImageElement | null>(null)

  // Load local offline Solara minimap image once
  useEffect(() => {
    const img = new Image()
    img.src = './maps/solarus.png'
    img.onload = () => {
      mapImgRef.current = img
    }
  }, [])

  // Pre-index headshot kills/knocks for instant Kill Feed badge lookup
  const headshotKillKeySet = useMemo(() => {
    const set = new Set<string>()
    for (const h of trajectories?.headshots ?? []) {
      const bucket = Math.round(h.t)
      set.add(`${h.killerId}:${h.victimId}:${bucket}`)
      set.add(`${h.killerId}:${h.victimId}:${bucket - 1}`)
      set.add(`${h.killerId}:${h.victimId}:${bucket + 1}`)
    }
    return set
  }, [trajectories?.headshots])

  const deathTimeByPid = useMemo(() => {
    const m = new Map<number, number>()
    for (const d of replay.deaths) {
      const prev = m.get(d.victimId)
      if (prev === undefined || d.time > prev) m.set(d.victimId, d.time)
    }
    return m
  }, [replay.deaths])

  // Live player states, ALIVE / KILLS / ZONE summary, and per-squad Gloo/Throwable/DMG/HS counters
  const liveSnapshot = useMemo(() => {
    let alivePlayers = 0
    const alivePlayerIds: number[] = []
    const playerStatus = new Map<number, 'alive' | 'knocked' | 'dead'>()
    const playerPositions = new Map<number, { x: number; z: number; color: string; state: number }>()

    const squadColorByTeam = new Map<number, string>()
    for (const sq of replay.squads) squadColorByTeam.set(sq.teamId, sq.color)

    for (const p of Object.values(replay.players)) {
      const track = trajectories?.players[String(p.playerId & 0xff)]
      const pose = samplePlayerPose(track, time)
      const dTime = deathTimeByPid.get(p.playerId)
      if (pose) {
        alivePlayers++
        alivePlayerIds.push(p.playerId)
        playerStatus.set(p.playerId, pose.state === 1 ? 'knocked' : 'alive')
        playerPositions.set(p.playerId, {
          x: pose.x,
          z: pose.z,
          color: squadColorByTeam.get(p.teamId) ?? '#38bdf8',
          state: pose.state,
        })
      } else if (dTime !== undefined && time >= dTime) {
        playerStatus.set(p.playerId, 'dead')
      } else if (!trajectories) {
        alivePlayers++
        alivePlayerIds.push(p.playerId)
        playerStatus.set(p.playerId, 'alive')
      } else {
        playerStatus.set(p.playerId, 'dead')
      }
    }

    // Kills up to current time
    let totalKillsNow = 0
    const killsByPlayer = new Map<number, number>()
    const killsByTeam = new Map<number, number>()
    for (const k of replay.kills) {
      if (k.time > time) break
      totalKillsNow++
      killsByPlayer.set(k.killerId, (killsByPlayer.get(k.killerId) ?? 0) + 1)
      killsByTeam.set(k.killerTeamId, (killsByTeam.get(k.killerTeamId) ?? 0) + 1)
    }

    // Per-squad Gloo, Throwables, DMG, HS up to current time
    const glooByTeam = new Map<number, number>()
    for (const g of trajectories?.glooWalls ?? []) {
      if (g.tStart > time) continue
      glooByTeam.set(g.teamId, (glooByTeam.get(g.teamId) ?? 0) + 1)
    }

    const throwByTeam = new Map<number, number>()
    for (const th of trajectories?.throwables ?? []) {
      if (th.tStart > time) continue
      throwByTeam.set(th.teamId, (throwByTeam.get(th.teamId) ?? 0) + 1)
    }

    const dmgByTeam = new Map<number, number>()
    const hsByTeam = new Map<number, number>()
    const dmgByPlayer = new Map<number, number>()
    for (const s of trajectories?.shots ?? []) {
      if (s.t > time) break
      const tId = replay.players[s.fromId]?.teamId ?? ((s.fromId >>> 24) & 0xff)
      dmgByTeam.set(tId, (dmgByTeam.get(tId) ?? 0) + s.dmg)
      dmgByPlayer.set(s.fromId, (dmgByPlayer.get(s.fromId) ?? 0) + s.dmg)
      if (s.hs) hsByTeam.set(tId, (hsByTeam.get(tId) ?? 0) + 1)
    }

    const squadRows: SquadCombatCounter[] = replay.squads.map((sq) => {
      let alive = 0
      let firstAlivePid: number | null = null
      for (const mp of sq.players) {
        const st = playerStatus.get(mp.playerId)
        if (st === 'alive' || st === 'knocked') {
          alive++
          if (firstAlivePid === null) firstAlivePid = mp.playerId
        }
      }
      return {
        teamId: sq.teamId,
        name: sq.name,
        color: sq.color,
        alive,
        total: sq.players.length,
        kills: killsByTeam.get(sq.teamId) ?? 0,
        gloo: glooByTeam.get(sq.teamId) ?? 0,
        throwables: throwByTeam.get(sq.teamId) ?? 0,
        dmg: dmgByTeam.get(sq.teamId) ?? 0,
        hs: hsByTeam.get(sq.teamId) ?? 0,
        firstAlivePid: firstAlivePid ?? sq.players[0]?.playerId ?? null,
      }
    })

    squadRows.sort((a, b) => {
      if ((a.alive > 0) !== (b.alive > 0)) return a.alive > 0 ? -1 : 1
      if (b.kills !== a.kills) return b.kills - a.kills
      return b.dmg - a.dmg
    })

    const aliveSquads = squadRows.filter((s) => s.alive > 0).length
    const zone = evaluateZoneAtTime(trajectories?.zones, time)

    return {
      alivePlayers,
      aliveSquads,
      alivePlayerIds,
      totalKillsNow,
      zone,
      playerStatus,
      playerPositions,
      killsByPlayer,
      dmgByPlayer,
      squadRows,
    }
  }, [replay, trajectories, time, deathTimeByPid])

  // Draw 2D Tactical Minimap (+Z is North = top of image)
  useEffect(() => {
    if (hudHidden) return
    const canvas = minimapCanvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const W = canvas.width
    const H = canvas.height
    ctx.clearRect(0, 0, W, H)

    ctx.fillStyle = '#091220'
    ctx.fillRect(0, 0, W, H)

    if (mapImgRef.current) {
      ctx.globalAlpha = 0.88
      ctx.drawImage(mapImgRef.current, 0, 0, W, H)
      ctx.globalAlpha = 1
    }

    const spanX = MINIMAP_BOUNDS.maxX - MINIMAP_BOUNDS.minX
    const spanZ = MINIMAP_BOUNDS.maxZ - MINIMAP_BOUNDS.minZ
    const toPx = (wx: number, wz: number): [number, number] => {
      const u = (wx - MINIMAP_BOUNDS.minX) / spanX
      const v = 1 - (wz - MINIMAP_BOUNDS.minZ) / spanZ
      return [u * W, v * H]
    }

    // Safe Zone circles
    const zn = liveSnapshot.zone
    if (zn) {
      const [bx, by] = toPx(zn.bx, zn.bz)
      const br = (zn.br / spanX) * W
      ctx.beginPath()
      ctx.arc(bx, by, Math.max(2, br), 0, Math.PI * 2)
      ctx.strokeStyle = '#38bdf8'
      ctx.lineWidth = 1.8
      ctx.stroke()

      if (zn.wr > 0.5) {
        const [wx, wy] = toPx(zn.wx, zn.wz)
        const wr = (zn.wr / spanX) * W
        ctx.beginPath()
        ctx.arc(wx, wy, Math.max(1.5, wr), 0, Math.PI * 2)
        ctx.strokeStyle = 'rgba(248, 250, 252, 0.78)'
        ctx.lineWidth = 1.2
        ctx.stroke()
      }
    }

    // Player dots
    for (const [pid, pos] of liveSnapshot.playerPositions.entries()) {
      const [px, py] = toPx(pos.x, pos.z)
      if (px < -4 || px > W + 4 || py < -4 || py > H + 4) continue
      const isSpec = pid === spectatedId
      ctx.beginPath()
      ctx.arc(px, py, isSpec ? 4.8 : 2.9, 0, Math.PI * 2)
      ctx.fillStyle = pos.state === 1 ? '#ef4444' : pos.color
      ctx.fill()
      if (isSpec) {
        ctx.strokeStyle = '#fef08a'
        ctx.lineWidth = 1.8
        ctx.stroke()
      }
    }
  }, [liveSnapshot, spectatedId, hudHidden])

  // Recent 4 kills for live FF Kill Feed
  const recentKills = useMemo(() => {
    const out = []
    for (let i = replay.kills.length - 1; i >= 0 && out.length < 4; i--) {
      const k = replay.kills[i]
      if (k.time <= time && time - k.time <= 28) {
        out.push(k)
      }
    }
    return out
  }, [replay.kills, time])

  const spectatedPlayer = spectatedId !== null ? replay.players[spectatedId] : null
  const spectatedSquad = spectatedPlayer ? replay.squadMap[spectatedPlayer.teamId] : null
  const spectatedStatus =
    spectatedId !== null ? (liveSnapshot.playerStatus.get(spectatedId) ?? 'alive') : 'alive'

  const cycleSpectate = (dir: -1 | 1) => {
    const pool =
      liveSnapshot.alivePlayerIds.length > 0
        ? liveSnapshot.alivePlayerIds
        : Object.values(replay.players).map((p) => p.playerId)
    if (pool.length === 0) return
    const idx = spectatedId !== null ? pool.indexOf(spectatedId) : -1
    const nextIdx = idx === -1 ? 0 : (idx + dir + pool.length) % pool.length
    onSpectateChange(pool[nextIdx])
  }

  // Clean fullscreen clip mode when HUD is hidden
  if (hudHidden) {
    return (
      <div className="pointer-events-none fixed inset-0 z-30 safe-pad">
        <button
          type="button"
          onClick={onToggleHudHidden}
          className="pointer-events-auto absolute top-3 right-3 min-h-[44px] px-3 rounded-xl tactical-panel text-xs font-bold text-amber-300 flex items-center gap-1.5"
        >
          <Eye className="w-4 h-4" />
          <span>Show HUD</span>
        </button>
      </div>
    )
  }

  const buildingLabel =
    buildingMode === 'solid' ? 'Solid' : buildingMode === 'xray' ? '45% X-Ray' : 'Wireframe'

  return (
    <div className="pointer-events-none fixed inset-0 z-20 flex flex-col justify-between safe-pad p-2">
      {/* TOP ROW: Minimap + Back | ALIVE/KILLS/ZONE | Kill Feed & Controls */}
      <div className="flex items-start justify-between gap-2">
        {/* Top-Left: Back to Hub + 2D Minimap */}
        <div className="pointer-events-auto flex items-start gap-2">
          <div className="flex flex-col gap-1.5">
            <button
              type="button"
              onClick={onBackToHub}
              className="min-h-[40px] px-2.5 rounded-xl tactical-panel text-xs font-bold text-slate-200 hover:text-amber-300 flex items-center gap-1.5 active:scale-95"
              title="Back to Local Replay Hub"
            >
              <Home className="w-4 h-4 text-amber-400" />
              <span>Hub</span>
            </button>

            <div className="tactical-panel rounded-xl p-1 overflow-hidden">
              <canvas
                ref={minimapCanvasRef}
                width={124}
                height={124}
                onClick={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect()
                  const u = (e.clientX - rect.left) / rect.width
                  const v = (e.clientY - rect.top) / rect.height
                  const wx =
                    MINIMAP_BOUNDS.minX + u * (MINIMAP_BOUNDS.maxX - MINIMAP_BOUNDS.minX)
                  const wz =
                    MINIMAP_BOUNDS.maxZ - v * (MINIMAP_BOUNDS.maxZ - MINIMAP_BOUNDS.minZ)
                  let bestPid: number | null = null
                  let bestD = Infinity
                  for (const [pid, pos] of liveSnapshot.playerPositions.entries()) {
                    const d = Math.hypot(pos.x - wx, pos.z - wz)
                    if (d < bestD) {
                      bestD = d
                      bestPid = pid
                    }
                  }
                  if (bestPid !== null) onSpectateChange(bestPid)
                }}
                className="w-[104px] h-[104px] sm:w-[124px] sm:h-[124px] rounded-lg cursor-pointer block"
              />
            </div>
          </div>
        </div>

        {/* Top-Center: FF Esports ALIVE / KILLS / ZONE Pill + Quick Toggles */}
        <div className="pointer-events-auto flex flex-wrap items-center justify-center gap-1.5">
          <div className="tactical-panel rounded-xl px-3 py-1.5 flex items-center gap-3 text-xs">
            <div className="flex items-center gap-1">
              <span className="text-[10px] font-mono text-slate-400">ALIVE</span>
              <span className="font-mono font-bold text-emerald-300">
                {liveSnapshot.alivePlayers}
              </span>
              <span className="text-[10px] font-mono text-slate-500">
                ({liveSnapshot.aliveSquads}SQ)
              </span>
            </div>
            <div className="w-px h-3.5 bg-slate-700" />
            <div className="flex items-center gap-1">
              <span className="text-[10px] font-mono text-slate-400">KILLS</span>
              <span className="font-mono font-bold text-amber-300">
                {liveSnapshot.totalKillsNow}
              </span>
            </div>
            <div className="w-px h-3.5 bg-slate-700" />
            <div className="flex items-center gap-1">
              <span className="text-[10px] font-mono text-slate-400">ZONE</span>
              <span className="font-mono font-bold text-cyan-300">
                {liveSnapshot.zone ? `P${liveSnapshot.zone.phase + 1}` : 'P1'}
                {liveSnapshot.zone?.shrinking ? '⚡' : ''}
              </span>
            </div>
          </div>

          {/* Camera Mode Switcher */}
          <div className="tactical-panel rounded-xl p-0.5 flex items-center text-[11px] font-bold">
            {(['spectate', 'drone', 'map'] as const).map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => onCameraModeChange(m)}
                className={`min-h-[36px] px-2.5 rounded-lg capitalize flex items-center gap-1 transition ${
                  cameraMode === m
                    ? 'bg-amber-400 text-slate-950'
                    : 'text-slate-300 hover:text-white'
                }`}
              >
                {m === 'spectate' && <Camera className="w-3.5 h-3.5" />}
                <span>{m}</span>
              </button>
            ))}
          </div>

          {/* 1-Tap Building X-Ray Mode Button */}
          <button
            type="button"
            onClick={onCycleBuildingMode}
            className="min-h-[38px] px-2.5 rounded-xl tactical-panel text-[11px] font-bold text-cyan-300 flex items-center gap-1.5 active:scale-95"
            title="Cycle Building Visibility: Solid / 45% X-Ray / Wireframe"
          >
            <Building2 className="w-3.5 h-3.5" />
            <span>{buildingLabel}</span>
          </button>

          {/* Tactical Layers Menu Button */}
          <button
            type="button"
            onClick={() => {
              setShowLayersMenu((v) => !v)
              setShowSquadStats(false)
            }}
            className={`min-h-[38px] px-2.5 rounded-xl tactical-panel text-[11px] font-bold flex items-center gap-1.5 ${
              showLayersMenu ? 'border-amber-400/60 text-amber-300' : 'text-slate-200'
            }`}
          >
            <Layers className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Layers</span>
          </button>

          {/* Per-Squad Gloo/Throwable/DMG/HS Stats Drawer Toggle */}
          <button
            type="button"
            onClick={() => {
              setShowSquadStats((v) => !v)
              setShowLayersMenu(false)
            }}
            className={`min-h-[38px] px-2.5 rounded-xl tactical-panel text-[11px] font-bold flex items-center gap-1.5 ${
              showSquadStats ? 'border-amber-400/60 text-amber-300' : 'text-slate-200'
            }`}
          >
            <Users className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Squads</span>
          </button>

          {/* Hide HUD Button */}
          <button
            type="button"
            onClick={onToggleHudHidden}
            className="min-h-[38px] min-w-[38px] px-2 rounded-xl tactical-panel text-slate-300 hover:text-amber-300 flex items-center justify-center"
            title="Hide HUD"
          >
            <EyeOff className="w-4 h-4" />
          </button>
        </div>

        {/* Top-Right: Compact Live Kill Feed */}
        <div className="pointer-events-auto hidden md:flex flex-col gap-1 w-56">
          {recentKills.map((k) => {
            const wName =
              (k.weaponDataID !== null && trajectories?.weapons?.[String(k.weaponDataID)]) ||
              formatWeaponLabel(k.weaponDataID)
            const isHs = headshotKillKeySet.has(
              `${k.killerId}:${k.victimId}:${Math.round(k.time)}`,
            )
            return (
              <button
                key={k.id}
                type="button"
                onClick={() => onSpectateChange(k.killerId)}
                className="tactical-panel rounded-lg px-2 py-1 text-[10px] flex items-center justify-between gap-1 text-left hover:border-amber-400/40"
              >
                <span className="font-bold text-amber-200 truncate max-w-[72px]">
                  {k.killerName}
                </span>
                <span className="px-1 rounded bg-slate-800 text-cyan-300 font-mono shrink-0">
                  {wName}
                </span>
                {isHs && (
                  <span className="px-1 rounded bg-rose-500/30 border border-rose-400/60 text-rose-200 font-bold shrink-0">
                    HS
                  </span>
                )}
                <span className="text-slate-300 truncate max-w-[72px]">{k.victimName}</span>
              </button>
            )
          })}
        </div>
      </div>

      {/* FLOATING POPOVERS: Layers Toggles OR Per-Squad Combat Stats */}
      {(showLayersMenu || showSquadStats) && (
        <div className="pointer-events-auto self-end mr-1 my-auto max-h-[56vh] overflow-y-auto tactical-scroll tactical-panel rounded-2xl p-3 w-72 sm:w-80">
          {showLayersMenu && (
            <div className="space-y-2">
              <div className="text-[11px] font-bold uppercase tracking-wider text-amber-300">
                3D Combat & World Layers
              </div>
              <div className="grid grid-cols-2 gap-1.5 text-xs">
                {(
                  [
                    ['gloo', 'Gloo & Shields'],
                    ['throwables', 'Throwables'],
                    ['tracers', 'Tracers & Sparks'],
                    ['trails', 'Squad Trails'],
                    ['airdropsMines', 'Drops & Mines'],
                    ['heatmap', 'Clash Heatmap'],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => onToggleLayer(key)}
                    className={`min-h-[40px] px-2.5 rounded-xl border font-semibold text-left flex items-center justify-between ${
                      layers[key]
                        ? 'bg-cyan-500/15 border-cyan-400/50 text-cyan-200'
                        : 'bg-slate-900/70 border-slate-700 text-slate-400'
                    }`}
                  >
                    <span className="truncate">{label}</span>
                    <span className="font-mono text-[10px]">{layers[key] ? 'ON' : 'OFF'}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {showSquadStats && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-[10px] font-mono text-slate-400 pb-1 border-b border-slate-800">
                <span>SQUAD</span>
                <span>ALV • K • GLOO • THR • DMG • HS</span>
              </div>
              {liveSnapshot.squadRows.map((sq) => (
                <button
                  key={sq.teamId}
                  type="button"
                  onClick={() => {
                    if (sq.firstAlivePid !== null) onSpectateChange(sq.firstAlivePid)
                  }}
                  className={`w-full min-h-[36px] px-2 py-1 rounded-lg flex items-center justify-between text-[11px] border ${
                    sq.alive > 0
                      ? 'bg-slate-900/75 border-slate-800 text-slate-100'
                      : 'bg-slate-950/60 border-slate-900 text-slate-500'
                  }`}
                >
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span
                      className="w-2.5 h-2.5 rounded-full shrink-0"
                      style={{ backgroundColor: sq.color }}
                    />
                    <span className="font-bold truncate max-w-[88px]">{sq.name}</span>
                  </div>
                  <div className="font-mono text-[10px] flex items-center gap-1.5 shrink-0">
                    <span className="text-emerald-300">
                      {sq.alive}/{sq.total}
                    </span>
                    <span className="text-amber-300">{sq.kills}K</span>
                    <span className="text-cyan-300">{sq.gloo}G</span>
                    <span className="text-orange-300">{sq.throwables}T</span>
                    <span className="text-slate-200">{sq.dmg}</span>
                    <span className="text-rose-300">{sq.hs}HS</span>
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* BOTTOM BAR: Spectated Player Card + Transport Controls (-10s / Play / +10s / Speed / Scrubber) */}
      <div className="pointer-events-auto flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
        {/* Spectated Player Card */}
        <div className="tactical-panel rounded-xl px-2.5 py-1.5 flex items-center justify-between gap-2 sm:w-72 shrink-0">
          <button
            type="button"
            onClick={() => cycleSpectate(-1)}
            className="min-h-[38px] min-w-[36px] rounded-lg bg-slate-800/80 text-slate-200 flex items-center justify-center active:scale-95"
            title="Previous player"
          >
            <ChevronLeft className="w-4 h-4" />
          </button>

          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <span
                className="w-2.5 h-2.5 rounded-full shrink-0"
                style={{ backgroundColor: spectatedSquad?.color ?? '#38bdf8' }}
              />
              <span className="text-xs font-bold text-white truncate">
                {spectatedPlayer?.name ?? 'Auto Spectate'}
              </span>
              {spectatedStatus === 'knocked' && (
                <span className="text-[9px] font-mono px-1 rounded bg-rose-500/30 text-rose-200 font-bold">
                  KNOCKED
                </span>
              )}
              {spectatedStatus === 'dead' && <Skull className="w-3 h-3 text-rose-400 shrink-0" />}
            </div>
            <div className="text-[10px] font-mono text-slate-400 flex items-center gap-2 truncate">
              <span className="truncate">{spectatedSquad?.name ?? 'Squad'}</span>
              <span className="text-amber-300">
                {spectatedId !== null ? (liveSnapshot.killsByPlayer.get(spectatedId) ?? 0) : 0}K
              </span>
              <span className="text-cyan-300 flex items-center gap-0.5">
                <Shield className="w-2.5 h-2.5" />
                {spectatedId !== null ? (liveSnapshot.dmgByPlayer.get(spectatedId) ?? 0) : 0} DMG
              </span>
            </div>
          </div>

          <button
            type="button"
            onClick={() => cycleSpectate(1)}
            className="min-h-[38px] min-w-[36px] rounded-lg bg-slate-800/80 text-slate-200 flex items-center justify-center active:scale-95"
            title="Next player"
          >
            <ChevronRight className="w-4 h-4" />
          </button>
        </div>

        {/* Timeline Transport & Scrubber */}
        <div className="tactical-panel rounded-xl px-3 py-1.5 flex-1 flex items-center gap-2">
          <button
            type="button"
            onClick={() => onSeek(Math.max(0, time - 10))}
            className="min-h-[38px] px-2 rounded-lg bg-slate-800/85 text-xs font-mono font-bold text-slate-200 flex items-center gap-1 active:scale-95"
            title="Rewind 10s"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>-10s</span>
          </button>

          <button
            type="button"
            onClick={onTogglePlay}
            className="min-h-[38px] min-w-[42px] px-2.5 rounded-lg bg-amber-400 text-slate-950 font-bold flex items-center justify-center active:scale-95"
            title={playing ? 'Pause' : 'Play'}
          >
            {playing ? <Pause className="w-4 h-4 fill-current" /> : <Play className="w-4 h-4 fill-current" />}
          </button>

          <button
            type="button"
            onClick={() => onSeek(Math.min(duration, time + 10))}
            className="min-h-[38px] px-2 rounded-lg bg-slate-800/85 text-xs font-mono font-bold text-slate-200 flex items-center gap-1 active:scale-95"
            title="Forward 10s"
          >
            <span>+10s</span>
            <RotateCw className="w-3.5 h-3.5" />
          </button>

          <button
            type="button"
            onClick={onCycleSpeed}
            className="min-h-[38px] px-2.5 rounded-lg bg-slate-800/85 text-xs font-mono font-bold text-cyan-300 active:scale-95"
          >
            {speed}x
          </button>

          <input
            type="range"
            min={0}
            max={Math.max(1, duration)}
            step={0.1}
            value={Math.min(duration, time)}
            onChange={(e) => onSeek(Number(e.target.value))}
            className="scrubber flex-1 min-w-[90px]"
          />

          <span className="text-[11px] font-mono text-slate-300 whitespace-nowrap">
            {formatTime(time)} / {formatTime(duration)}
          </span>
        </div>
      </div>
    </div>
  )
}
