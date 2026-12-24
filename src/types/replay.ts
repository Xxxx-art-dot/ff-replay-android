export interface RawVec3 {
  x: number
  y: number
  z: number
}

export interface RawEvent {
  Event: number
  PlayerID: number
  Time: number
  FParam?: number
  SParam?: string
}

export interface RawKillEvent {
  EventID?: number
  PlayerID: number
  TriggerPoint: number
  Serial?: number
  Group?: number
  weaponDataID?: number
  position?: RawVec3
  beKilledPlayerPos?: RawVec3
  CurRound?: number
}

export interface RawDeadEvent {
  PlayerID: number
  EventID?: number
  TriggerPoint: number
  Group?: number
  position?: RawVec3
  CurRound?: number
}

export interface RawPlayerHighlightInfo {
  PlayerID: number
  GameMode?: number
  Kill?: number
  HighlightScore?: number
  KillEvents?: RawKillEvent[]
  DeadEvents?: RawDeadEvent[]
  FinalHighlightType?: number
}

export interface RawReplayInfo {
  MatchID: string | number
  PlayerCount?: number
  MatchDateTime?: string
  GameTotalTime: number
  MapID?: number
  MatchMode?: number
  GameMode?: number
  RoomType?: number
  GroupMode?: number
  LayerID?: number
  RoomId?: number
  RoomName?: string
  IsClientReplay?: boolean
  FileName?: string
  Events?: RawEvent[]
  PlayerHighlightInfos?: RawPlayerHighlightInfo[]
  HasAnyHighlight?: boolean
}

export interface Vec3 {
  x: number
  y: number
  z: number
}

export interface PlayerInfo {
  playerId: number
  teamId: number
  name: string
  kills: number
  deaths: number
  deathTimes: number[]
  highlightScore: number
  hasPositions: boolean
}

export interface SquadWaypoint {
  time: number
  pos: Vec3
  playerId: number
  playerName: string
  kind: 'kill' | 'death' | 'combat'
}

export interface SquadInfo {
  teamId: number
  name: string
  inferredName: boolean
  color: string
  wipeTime: number | null
  isWinner: boolean
  totalKills: number
  totalDeaths: number
  players: PlayerInfo[]
  waypoints: SquadWaypoint[]
}

export interface KillArcEvent {
  id: string
  time: number
  highlightTime: number | null
  killerId: number
  killerName: string
  killerTeamId: number
  victimId: number
  victimName: string
  victimTeamId: number
  killerPos: Vec3 | null
  victimPos: Vec3 | null
  weaponDataID: number | null
  distance: number | null
  deltaY: number | null
  eventId: number | null
  group: number | null
}

export interface DeathMarkerEvent {
  id: string
  time: number
  victimId: number
  victimName: string
  victimTeamId: number
  killerId: number | null
  killerName: string | null
  killerTeamId: number | null
  pos: Vec3 | null
  weaponDataID: number | null
  eventId: number | null
}

export type FeedEntry =
  | {
      id: string
      kind: 'kill'
      time: number
      kill: KillArcEvent
    }
  | {
      id: string
      kind: 'wipe'
      time: number
      teamId: number
      teamName: string
    }
  | {
      id: string
      kind: 'booyah'
      time: number
      teamId: number
      teamName: string
      playerName: string
    }

export interface WorldBounds {
  minX: number
  maxX: number
  minY: number
  maxY: number
  minZ: number
  maxZ: number
  centerX: number
  centerZ: number
  spanXZ: number
  baseY: number
  /** Scale factor mapping world units -> scene units (map fits inside ~120x120 scene units) */
  scaleXZ: number
  /** Vertical scale factor with slight readability boost */
  scaleY: number
}

export interface ReplayMetadata {
  matchId: string
  roomName: string
  mapId: number | null
  mapLabel: string
  playerCount: number
  gameTotalTime: number
  matchDateTime: string
  fileName: string
  roomId: number | null
  groupMode: number | null
  gameMode: number | null
}

export interface ParsedReplay {
  metadata: ReplayMetadata
  squads: SquadInfo[]
  squadMap: Record<number, SquadInfo>
  players: Record<number, PlayerInfo>
  kills: KillArcEvent[]
  deaths: DeathMarkerEvent[]
  feed: FeedEntry[]
  winnerTeamId: number | null
  booyahTime: number | null
  bounds: WorldBounds
  histogram: number[]
  stats: {
    totalKillEvents: number
    totalDeathEvents: number
    killsWithCoords: number
    deathsWithCoords: number
    resolvedNames: number
    totalPlayers: number
  }
}

export type SelectedEntity =
  | { kind: 'kill'; data: KillArcEvent }
  | { kind: 'death'; data: DeathMarkerEvent }
  | null

/** Compact sample from 0x0006: [time, x, y, z, state] (state: 0 = alive, 1 = knocked) */
export type TrajectorySample = [number, number, number, number, number]

export interface SafeZoneKeyframe {
  phase: number
  subphase: number
  t0: number
  t1: number
  cx: number
  cz: number
  r: number
  nx: number
  nz: number
  nr: number
  shrinking: boolean
  dpsBase: number
  dpsMax: number
}

export interface TerrainGrid {
  cols: number
  rows: number
  minX: number
  maxX: number
  minZ: number
  maxZ: number
  minY: number
  maxY: number
  /** Row-major array of length rows * cols containing smoothed ground-floor elevations in world meters */
  heights: number[]
}

export interface MapOverlayConfig {
  enabled: boolean
  url: string
  minX: number
  maxX: number
  minZ: number
  maxZ: number
  opacity: number
  /** Rotation in degrees around Y axis */
  rotation: number
}

export interface FightCluster {
  id: string
  index: number
  label: string
  startTime: number
  endTime: number
  center: Vec3
  killCount: number
  teamIds: number[]
  primaryKillId: string
  isFinal: boolean
}

export type FollowTarget =
  | { kind: 'player'; slot: number; playerId: number; name: string; teamId: number }
  | { kind: 'squad'; teamId: number; name: string }
  | null

export interface BroadcastOptions {
  obs: boolean
  autoPlay: boolean
  speed: number | null
  director: boolean
}

export interface ReplayTrajectories {
  version: number
  sampleRateHz: number
  duration: number
  mapId?: number | null
  mapKey?: string | null
  stats: {
    posPackets: number
    rawSamples: number
    emittedSamples: number
    playerCount: number
    zoneCount: number
    weaponCount?: number
    glooWallCount?: number
    shotCount?: number
    throwableCount?: number
    zoneDmgCount?: number
    headshotHitCount?: number
    headshotKnockCount?: number
    headshotKillCount?: number
    healingTickCount?: number
    airdropCount?: number
    vehicleExplodeCount?: number
  }
  /** Keyed by player slot = String(PlayerID & 0xFF) */
  players: Record<string, TrajectorySample[]>
  zones: SafeZoneKeyframe[]
  terrain?: TerrainGrid
  weapons?: Record<string, string>
  /** Verified Gloo Wall / Shield events from 0x02dd + 0x02e0 */
  glooWalls?: GlooWallEvent[]
  /** Verified PvP hit/damage tracers from 0x02a8 (IsHealing==0 only) */
  shots?: ShotTracerEvent[]
  /** Verified throwable launches & impacts from 0x02a0 + 0x02a1 */
  throwables?: ThrowableEvent[]
  /** Verified headshot knocks (0x028b.HeadShot==1) & kills (0x026b.HitBodyPart==1) */
  headshots?: HeadshotEvent[]
  /** Verified airdrop deployments from 0x029a (S2C_RUDP_AirDrop_Start) */
  airdrops?: AirdropEvent[]
}

/** Verified Gloo Wall / tactical shield (0x02dd fl=0 spawn + 0x02e0 destroy) */
export interface GlooWallEvent {
  id: number
  tStart: number
  tEnd: number
  x: number
  y: number
  z: number
  /** Verified quaternion yaw in radians: 2 * atan2(qy, qw) */
  rot: number
  teamId: number
  /** 2 = standard Gloo Wall (~60s max), 468 = short-lived tactical shield */
  kind: number
  /** Max durability/HP field v[3] (700 / 1100 / 1400 / 1800) */
  hp: number
}

/** Verified PvP hit/damage event (0x02a8 S2C_RUDP_ShowDamage_Res, IsHealing==0) */
export interface ShotTracerEvent {
  t: number
  fromId: number
  toId: number
  dmg: number
  /** BodyPart enum code (1 = HEADSHOT — verified 41/41 vs 0x028b.HeadShot!) */
  hz: number
  /** True when BodyPart === 1 (HEADSHOT) */
  hs?: boolean
  /** Shield damage value (0x02a8[12] ShieldDamageValue) */
  shd?: number
  x1: number
  y1: number
  z1: number
  x2: number
  y2: number
  z2: number
}

/** Verified headshot knock (0x028b) or elimination (0x026b) */
export interface HeadshotEvent {
  t: number
  killerId: number
  victimId: number
  kind: 'knock' | 'kill'
}

/** Verified airdrop deployment (0x029a S2C_RUDP_AirDrop_Start) */
export interface AirdropEvent {
  t: number
  x: number
  y: number
  z: number
  duration: number
  /** 0 = standard airdrop, 2 = special/super airdrop */
  airdropType: number
}

/** Verified throwable projectile flight & impact (0x02a0 + 0x02a1) */
export interface ThrowableEvent {
  id: number
  /** Subtype DataID (601 = Grenade, 23 = M79; others numeric) */
  type: number
  tStart: number
  tEnd: number
  teamId: number
  x0: number
  y0: number
  z0: number
  x1: number
  y1: number
  z1: number
}

export interface MapPoi {
  name: string
  cx: number
  cz: number
  tier: 'major' | 'minor'
}

export interface BuildingFootprint {
  cx: number
  cz: number
  yGround: number
  w: number
  d: number
  h: number
  /** Rotation angle in radians around Y axis */
  rot: number
}

export interface BuildingsData {
  mapId: number
  buildings: BuildingFootprint[]
}

/** Phase 7: Multi-map tournament registry entry (`public/maps/registry.json`) */
export interface MapRegistryEntry {
  mapId: number | null
  key: string
  name: string
  textureUrl: string
  configUrl: string | null
  poisUrl: string | null
  buildingsUrl: string | null
  realBuildingsUrl?: string | null
  realHeightmapUrl?: string | null
  verified: boolean
  defaultConfig?: MapOverlayConfig
}

/** Phase 7: Terrain heatmap overlay modes */
export type HeatmapMode = 'off' | 'clashes' | 'drops' | 'rotations'

/** Phase 7: Auto-Director broadcast camera status */
export interface DirectorState {
  enabled: boolean
  activeFocusLabel: string | null
  pausedByUser: boolean
}

/** Phase 7: Tournament scoring preset */
export interface ScoringPreset {
  id: string
  label: string
  /** Placement points indexed by 0-based rank (index 0 = #1 Booyah, index 14 = #15) */
  placementPoints: number[]
  killPoint: number
}

export interface MatchTeamSummary {
  teamId: number
  name: string
  color: string
  rank: number
  isWinner: boolean
  kills: number
  placementPoints: number
  killPoints: number
  totalPoints: number
  damage: number
  headshotHits: number
  totalHits: number
  headshotPct: number
  headshotKills: number
  wipeTime: number | null
}

export interface MatchPlayerSummary {
  playerId: number
  name: string
  teamId: number
  teamName: string
  teamColor: string
  kills: number
  damage: number
  headshotHits: number
  totalHits: number
  headshotKills: number
  mvpScore: number
}

export interface MatchSummary {
  preset: ScoringPreset
  standings: MatchTeamSummary[]
  mvp: MatchPlayerSummary | null
  totalKills: number
  totalHeadshotKills: number
  totalDamage: number
  hasShotData: boolean
}



