/**
 * Shared contracts for the standalone offline Android app (Phase 10).
 * All producers (on-device .bin decoder) and consumers (3D scene, HUD) use these.
 * ZERO server dependency: everything is decoded on-device or loaded from ./ (APK assets).
 */
import type { ParsedReplay, ReplayTrajectories } from './replay'

/** 0x02a8 IsHealing==1 tick (kept separate from PvP shots; drives healing aura) */
export interface HealingEvent {
  t: number
  /** Target (healed) PlayerID */
  playerId: number
  amount: number
}

/** 0x0285 reload start / 0x0286 reload end */
export interface ReloadEvent {
  t: number
  playerId: number
  /** 'start' (0x0285) | 'end' (0x0286) */
  phase: 'start' | 'end'
  weaponId?: number
}

/** 0x028c revive */
export interface ReviveEvent {
  t: number
  /** Reviver PlayerID (if present) */
  reviverId: number | null
  /** Revived PlayerID */
  playerId: number
  x?: number
  y?: number
  z?: number
}

/** 0x028b KnockDown */
export interface KnockEvent {
  t: number
  killerId: number
  victimId: number
  headshot: boolean
  weaponId?: number
}

/** 0x026b Dead */
export interface DeathEvent {
  t: number
  killerId: number
  victimId: number
  headshot: boolean
  weaponId?: number
}

/** 0x02ed landmine (placement / trigger) */
export interface LandmineEvent {
  t: number
  x: number
  y: number
  z: number
  ownerId?: number
  tEnd?: number
}

/** 0x02cf oil drum / barrel explosion, 0x02ab vehicle explosion */
export interface ExplosionEvent {
  t: number
  x: number
  y: number
  z: number
  kind: 'barrel' | 'vehicle'
}

/** Decoder output: the viewer ReplayTrajectories shape + extra offline telemetry. */
export interface OfflineTrajectories extends ReplayTrajectories {
  healing?: HealingEvent[]
  reloads?: ReloadEvent[]
  revives?: ReviveEvent[]
  knocks?: KnockEvent[]
  deathsBin?: DeathEvent[]
  landmines?: LandmineEvent[]
  explosions?: ExplosionEvent[]
  /** Map string from 0x02b0 (e.g. "pony") */
  mapString?: string | null
}

/** Worker protocol (src/workers/binParser.worker.ts) */
export type BinWorkerRequest = { type: 'parse'; buffer: ArrayBuffer }
export type BinWorkerResponse =
  | { type: 'progress'; pct: number; stage: string }
  | { type: 'done'; result: OfflineTrajectories }
  | { type: 'error'; message: string }

/** IndexedDB record (src/storage/localMatches.ts) */
export interface LocalMatchMeta {
  id: string
  name: string
  mapLabel: string
  playerCount: number
  duration: number
  savedAt: number
  isDemo?: boolean
}
export interface LocalMatchRecord {
  meta: LocalMatchMeta
  /** Raw ReplayInfo JSON text (BOM-safe parse via utils/parseReplay) */
  replayJsonText: string
  trajectories: OfflineTrajectories | null
}

export type AppScreen = 'hub' | 'decoding' | 'player'
export type CameraMode = 'spectate' | 'drone' | 'map'
export type BuildingMode = 'solid' | 'xray' | 'wireframe'

export interface LayerToggles {
  gloo: boolean
  throwables: boolean
  tracers: boolean
  trails: boolean
  airdropsMines: boolean
  heatmap: boolean
}

/** Props of the single 3D entry component src/scene/ReplayScene3D.tsx */
export interface ReplayScene3DProps {
  replay: ParsedReplay
  trajectories: OfflineTrajectories | null
  /** Seconds, driven by the HUD clock */
  time: number
  playing: boolean
  cameraMode: CameraMode
  buildingMode: BuildingMode
  layers: LayerToggles
  /** PlayerID currently spectated (null = auto/first alive) */
  spectatedId: number | null
  /** Scene asks HUD to switch spectate target (e.g. to killer on death) */
  onSpectateChange: (playerId: number) => void
}
