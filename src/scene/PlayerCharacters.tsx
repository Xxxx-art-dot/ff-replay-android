import { useFrame, useThree } from '@react-three/fiber'
import { useEffect, useMemo, useRef } from 'react'
import * as THREE from 'three'
import type { CameraMode, OfflineTrajectories } from '../types/offline'
import type { ParsedReplay, TerrainGrid, TrajectorySample, WorldBounds } from '../types/replay'
import { worldToScene } from '../utils/parseReplay'
import { sampleTerrainHeight } from './TerrainMesh'

export interface PlayerCharactersProps {
  replay: ParsedReplay
  trajectories: OfflineTrajectories | null
  terrain: TerrainGrid | null
  time: number
  cameraMode: CameraMode
  spectatedId: number | null
  onSpectateChange: (playerId: number) => void
}

const TERRAIN_Y_OFFSET = -0.08
const MAX_PLAYERS = 64
/** Capsule center-to-foot offset verified against Unity heightmap (median dY = +0.758m) */
const PLAYER_WAIST_TO_FOOT_M = 0.76

export interface SampledPlayerPose {
  x: number
  y: number
  z: number
  vx: number
  vy: number
  vz: number
  speed: number
  state: number
}

/**
 * Binary-search interpolation of a player's 2Hz trajectory track, returning
 * world position (x, y, z), velocity (vx, vy, vz), horizontal speed (m/s), and knock state.
 */
export function samplePlayerPose(
  track: TrajectorySample[] | undefined,
  t: number,
  maxGap = 4.5,
): SampledPlayerPose | null {
  if (!track || track.length === 0) return null
  const n = track.length
  if (t < track[0][0] - 0.5 || t > track[n - 1][0] + 0.5) return null
  if (n === 1) {
    const s = track[0]
    return { x: s[1], y: s[2], z: s[3], vx: 0, vy: 0, vz: 0, speed: 0, state: s[4] }
  }

  let lo = 0
  let hi = n - 1
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (track[mid][0] < t) lo = mid + 1
    else hi = mid
  }

  const i1 = lo
  const i0 = Math.max(0, lo - 1)
  const s0 = track[i0]
  const s1 = track[i1]
  const dt = s1[0] - s0[0]

  if (dt > maxGap) {
    if (Math.abs(t - s0[0]) <= 0.6) {
      return { x: s0[1], y: s0[2], z: s0[3], vx: 0, vy: 0, vz: 0, speed: 0, state: s0[4] }
    }
    if (Math.abs(t - s1[0]) <= 0.6) {
      return { x: s1[1], y: s1[2], z: s1[3], vx: 0, vy: 0, vz: 0, speed: 0, state: s1[4] }
    }
    return null
  }

  if (dt <= 0.001) {
    return { x: s1[1], y: s1[2], z: s1[3], vx: 0, vy: 0, vz: 0, speed: 0, state: s1[4] }
  }

  const jump = Math.hypot(s1[1] - s0[1], s1[3] - s0[3])
  if (jump > 65) {
    const pick = t - s0[0] < s1[0] - t ? s0 : s1
    return { x: pick[1], y: pick[2], z: pick[3], vx: 0, vy: 0, vz: 0, speed: 0, state: pick[4] }
  }

  const alpha = Math.min(1, Math.max(0, (t - s0[0]) / dt))
  const vx = (s1[1] - s0[1]) / dt
  const vy = (s1[2] - s0[2]) / dt
  const vz = (s1[3] - s0[3]) / dt
  return {
    x: s0[1] + (s1[1] - s0[1]) * alpha,
    y: s0[2] + (s1[2] - s0[2]) * alpha,
    z: s0[3] + (s1[3] - s0[3]) * alpha,
    vx,
    vy,
    vz,
    speed: Math.hypot(vx, vz),
    state: alpha < 0.5 ? s0[4] : s1[4],
  }
}

/**
 * Grounds a player's world Y coordinate onto the real 128x128 Solara terrain OR
 * real elevated 3D building floors/roofs (`solara_real_buildings.glb`), returning
 * both `footSceneY` (scene units) and `heightAboveTerrainM` (world meters).
 */
export function resolveGroundedFootSceneY(
  x: number,
  y: number,
  z: number,
  bounds: WorldBounds,
  terrain: TerrainGrid | null,
): { footSceneY: number; heightAboveTerrainM: number } {
  const terrainWorldY = terrain ? sampleTerrainHeight(terrain, x, z) : null
  const rawFootWorldY = y - PLAYER_WAIST_TO_FOOT_M
  const footWorldY =
    terrainWorldY !== null ? Math.max(terrainWorldY, rawFootWorldY) : rawFootWorldY
  const heightAboveTerrainM =
    terrainWorldY !== null ? Math.max(0, rawFootWorldY - terrainWorldY) : 0

  const footSceneY = (footWorldY - bounds.baseY) * bounds.scaleY + TERRAIN_Y_OFFSET
  return { footSceneY, heightAboveTerrainM }
}

interface PlayerDescriptor {
  playerId: number
  slot: string
  name: string
  teamId: number
  colorHex: string
  color: THREE.Color
  fallbackDeathTime: number | null
  fallbackDeathPos: { x: number; y: number; z: number } | null
}

// ---------------------------------------------------------------------------
// Sculpted Low-Poly Tactical Soldier Geometry Builders (Zero Minecraft Boxes)
// ---------------------------------------------------------------------------

interface ColoredPart {
  geom: THREE.BufferGeometry
  color: string
}

/**
 * Merges multiple sculpted sub-part geometries into a single non-indexed
 * BufferGeometry with baked vertex colors (linear-converted via THREE.Color)
 * and smooth normals, keeping each anatomical group at 1 draw call.
 */
function mergeColoredParts(parts: ColoredPart[]): THREE.BufferGeometry {
  const prepared: { pos: Float32Array; norm: Float32Array; col: Float32Array; count: number }[] = []
  let totalVerts = 0

  for (const part of parts) {
    const g = part.geom.index ? part.geom.toNonIndexed() : part.geom.clone()
    if (!g.attributes.normal) g.computeVertexNormals()
    const posAttr = g.getAttribute('position') as THREE.BufferAttribute
    const normAttr = g.getAttribute('normal') as THREE.BufferAttribute
    const count = posAttr.count
    const c = new THREE.Color(part.color)
    const col = new Float32Array(count * 3)
    for (let i = 0; i < count; i++) {
      col[i * 3] = c.r
      col[i * 3 + 1] = c.g
      col[i * 3 + 2] = c.b
    }
    prepared.push({
      pos: new Float32Array(posAttr.array),
      norm: new Float32Array(normAttr.array),
      col,
      count,
    })
    totalVerts += count
    g.dispose()
    part.geom.dispose()
  }

  const positions = new Float32Array(totalVerts * 3)
  const normals = new Float32Array(totalVerts * 3)
  const colors = new Float32Array(totalVerts * 3)
  let off = 0
  for (const p of prepared) {
    positions.set(p.pos, off * 3)
    normals.set(p.norm, off * 3)
    colors.set(p.col, off * 3)
    off += p.count
  }

  const out = new THREE.BufferGeometry()
  out.setAttribute('position', new THREE.BufferAttribute(positions, 3))
  out.setAttribute('normal', new THREE.BufferAttribute(normals, 3))
  out.setAttribute('color', new THREE.BufferAttribute(colors, 3))
  out.computeBoundingSphere()
  return out
}

/** Sculpted athletic torso + tactical plate-carrier armor vest + compact backpack. */
function buildSculptedTorsoGeometry(): THREE.BufferGeometry {
  const parts: ColoredPart[] = []

  // Tapered upper torso / tactical combat shirt (wider shoulders, athletic waist)
  const chest = new THREE.CylinderGeometry(0.148, 0.114, 0.30, 10)
  chest.scale(1.06, 1.0, 0.74)
  chest.translate(0, 0.02, 0)
  parts.push({ geom: chest, color: '#a89f84' }) // sunlit tactical khaki combat shirt

  // Pelvis / tactical utility belt
  const pelvis = new THREE.CylinderGeometry(0.118, 0.112, 0.10, 10)
  pelvis.scale(1.06, 1.0, 0.78)
  pelvis.translate(0, -0.15, 0)
  parts.push({ geom: pelvis, color: '#5d6773' }) // tactical slate belt/hips

  // Armored chest vest shell (curved tapered ballistic plate carrier)
  const vest = new THREE.CylinderGeometry(0.156, 0.132, 0.22, 10)
  vest.scale(1.04, 1.0, 0.80)
  vest.translate(0, 0.03, 0.005)
  parts.push({ geom: vest, color: '#6b7b6e' }) // sunlit sage-slate plate carrier

  // Front chest tactical mag pouches (3 subtle beveled pods)
  for (const px of [-0.068, 0, 0.068]) {
    const pouch = new THREE.CapsuleGeometry(0.024, 0.04, 4, 6)
    pouch.scale(1.0, 1.0, 0.65)
    pouch.translate(px, -0.025, 0.125)
    parts.push({ geom: pouch, color: '#867d65' })
  }

  // Collar / neck guard
  const collar = new THREE.CylinderGeometry(0.068, 0.088, 0.055, 8)
  collar.translate(0, 0.185, 0)
  parts.push({ geom: collar, color: '#7a8378' })

  // Compact tactical backpack on upper back
  const packMain = new THREE.CapsuleGeometry(0.088, 0.12, 4, 8)
  packMain.scale(1.18, 1.0, 0.62)
  packMain.translate(0, 0.04, -0.148)
  parts.push({ geom: packMain, color: '#b49e7b' }) // sunlit coyote-khaki pack

  const packTop = new THREE.CylinderGeometry(0.044, 0.044, 0.16, 8)
  packTop.rotateZ(Math.PI / 2)
  packTop.translate(0, 0.15, -0.14)
  parts.push({ geom: packTop, color: '#8a7a62' }) // tactical bedroll / top strap

  return mergeColoredParts(parts)
}

/** Rounded sculpted head + Level-2/3 tactical helmet + dark visor goggles. */
function buildSculptedHeadGeometry(): THREE.BufferGeometry {
  const parts: ColoredPart[] = []

  // Neck
  const neck = new THREE.CylinderGeometry(0.048, 0.056, 0.065, 8)
  neck.translate(0, -0.075, 0)
  parts.push({ geom: neck, color: '#e2b793' })

  // Rounded human head / jawline
  const head = new THREE.SphereGeometry(0.088, 10, 8)
  head.scale(0.92, 1.06, 0.96)
  head.translate(0, 0.005, 0.004)
  parts.push({ geom: head, color: '#ecc29e' }) // sunlit natural skin tone

  // Tactical ballistic helmet dome
  const helmet = new THREE.SphereGeometry(0.104, 12, 8, 0, Math.PI * 2, 0, Math.PI * 0.60)
  helmet.scale(0.98, 0.96, 1.04)
  helmet.translate(0, 0.022, -0.004)
  parts.push({ geom: helmet, color: '#707e8a' }) // light tactical slate-steel helmet

  // Helmet rear nape rim & ear coverage
  const nape = new THREE.CylinderGeometry(0.101, 0.106, 0.048, 10, 1, false, Math.PI * 0.62, Math.PI * 0.76)
  nape.translate(0, -0.004, -0.006)
  parts.push({ geom: nape, color: '#5c6874' })

  // Tinted tactical visor / goggles band across eyes
  const visor = new THREE.CylinderGeometry(0.094, 0.094, 0.036, 10, 1, false, -Math.PI * 0.34, Math.PI * 0.68)
  visor.translate(0, 0.015, 0.008)
  parts.push({ geom: visor, color: '#2a3d4f' })

  return mergeColoredParts(parts)
}

/**
 * Subtle squad-colored tactical accents locked to the torso+head spine:
 * armored shoulder patches + thin helmet center stripe + subtle pack trim.
 */
function buildSquadAccentGeometry(): THREE.BufferGeometry {
  const parts: ColoredPart[] = []

  // Left & right vest shoulder armor patches (clear squad readability at mid/long range)
  for (const sx of [-0.162, 0.162]) {
    const pad = new THREE.CapsuleGeometry(0.044, 0.058, 4, 6)
    pad.scale(0.75, 1.0, 1.2)
    pad.translate(sx, 0.138, 0.0)
    parts.push({ geom: pad, color: '#ffffff' })
  }

  // Crisp tactical squad stripe + band on helmet (local to torso center y=0.65 -> head at +0.26)
  const helmetStripe = new THREE.CapsuleGeometry(0.024, 0.125, 4, 6)
  helmetStripe.rotateX(Math.PI / 2)
  helmetStripe.translate(0, 0.382, -0.002)
  parts.push({ geom: helmetStripe, color: '#ffffff' })

  // Clear horizontal squad chevron bar on upper backpack
  const packStrip = new THREE.BoxGeometry(0.165, 0.038, 0.026)
  packStrip.translate(0, 0.095, -0.208)
  parts.push({ geom: packStrip, color: '#ffffff' })

  return mergeColoredParts(parts)
}

/** Tapered sculpted arm pivoted at shoulder joint (0, 0, 0): sleeve + forearm + tactical glove. */
function buildSculptedArmGeometry(): THREE.BufferGeometry {
  const parts: ColoredPart[] = []

  // Rounded shoulder deltoid cap
  const shoulder = new THREE.SphereGeometry(0.054, 8, 6)
  shoulder.translate(0, -0.01, 0)
  parts.push({ geom: shoulder, color: '#a89f84' })

  // Upper arm sleeve
  const upper = new THREE.CylinderGeometry(0.050, 0.042, 0.18, 8)
  upper.translate(0, -0.10, 0)
  parts.push({ geom: upper, color: '#a89f84' })

  // Elbow pad
  const elbow = new THREE.SphereGeometry(0.044, 7, 6)
  elbow.translate(0, -0.19, 0.006)
  parts.push({ geom: elbow, color: '#5c6670' })

  // Forearm (rolled tactical cuff / skin wrist)
  const forearm = new THREE.CylinderGeometry(0.041, 0.034, 0.15, 8)
  forearm.translate(0, -0.265, 0.012)
  parts.push({ geom: forearm, color: '#e2b793' })

  // Dark tactical glove hand
  const hand = new THREE.CapsuleGeometry(0.030, 0.036, 4, 6)
  hand.translate(0, -0.355, 0.016)
  parts.push({ geom: hand, color: '#4c545e' })

  return mergeColoredParts(parts)
}

/** Tapered sculpted leg pivoted at hip joint (0, 0, 0): cargo trousers + knee pad + combat boot. */
function buildSculptedLegGeometry(): THREE.BufferGeometry {
  const parts: ColoredPart[] = []

  // Thigh (dark tactical cargo trousers)
  const thigh = new THREE.CylinderGeometry(0.068, 0.052, 0.22, 8)
  thigh.translate(0, -0.11, 0)
  parts.push({ geom: thigh, color: '#75808d' })

  // Tactical knee pad
  const knee = new THREE.SphereGeometry(0.054, 8, 6)
  knee.scale(0.95, 1.0, 1.1)
  knee.translate(0, -0.22, 0.01)
  parts.push({ geom: knee, color: '#515b66' })

  // Tapered shin
  const shin = new THREE.CylinderGeometry(0.050, 0.040, 0.19, 8)
  shin.translate(0, -0.315, -0.004)
  parts.push({ geom: shin, color: '#6b7582' })

  // Combat boot ankle + rugged sole + forward toe
  const bootShaft = new THREE.CylinderGeometry(0.044, 0.046, 0.075, 8)
  bootShaft.translate(0, -0.438, 0.004)
  parts.push({ geom: bootShaft, color: '#4c4943' })

  const bootFoot = new THREE.CapsuleGeometry(0.036, 0.062, 4, 6)
  bootFoot.rotateX(Math.PI / 2)
  bootFoot.scale(1.12, 0.78, 1.0)
  bootFoot.translate(0, -0.454, 0.040)
  parts.push({ geom: bootFoot, color: '#44413c' })

  return mergeColoredParts(parts)
}

/** Recognizable modern tactical assault rifle / SMG pointing along +Z. */
function buildTacticalRifleGeometry(): THREE.BufferGeometry {
  const parts: ColoredPart[] = []

  // Buttstock
  const stock = new THREE.BoxGeometry(0.036, 0.068, 0.14)
  stock.translate(0, -0.008, -0.13)
  parts.push({ geom: stock, color: '#67727f' })

  // Upper & lower receiver body
  const receiver = new THREE.BoxGeometry(0.042, 0.066, 0.21)
  receiver.translate(0, 0.008, 0.03)
  parts.push({ geom: receiver, color: '#525c68' })

  // Pistol grip
  const grip = new THREE.BoxGeometry(0.030, 0.075, 0.036)
  grip.rotateX(0.32)
  grip.translate(0, -0.046, -0.02)
  parts.push({ geom: grip, color: '#464e58' })

  // Curved 30-round magazine
  const mag = new THREE.BoxGeometry(0.028, 0.115, 0.048)
  mag.rotateX(-0.22)
  mag.translate(0, -0.072, 0.085)
  parts.push({ geom: mag, color: '#5a6470' })

  // Tactical ribbed handguard
  const handguard = new THREE.CylinderGeometry(0.025, 0.027, 0.16, 7)
  handguard.rotateX(Math.PI / 2)
  handguard.translate(0, 0.012, 0.20)
  parts.push({ geom: handguard, color: '#6b7683' })

  // Slender gunmetal barrel + muzzle compensator
  const barrel = new THREE.CylinderGeometry(0.011, 0.013, 0.16, 6)
  barrel.rotateX(Math.PI / 2)
  barrel.translate(0, 0.015, 0.355)
  parts.push({ geom: barrel, color: '#48515c' })

  // Compact holographic optic on top rail
  const optic = new THREE.BoxGeometry(0.028, 0.034, 0.065)
  optic.translate(0, 0.054, 0.04)
  parts.push({ geom: optic, color: '#414a54' })

  return mergeColoredParts(parts)
}

/** Realistic dark olive-steel death loot crate with top rim. */
function buildLootCrateGeometry(): THREE.BufferGeometry {
  const parts: ColoredPart[] = []
  const base = new THREE.BoxGeometry(0.62, 0.30, 0.44)
  base.translate(0, 0, 0)
  parts.push({ geom: base, color: '#39413b' })

  const lid = new THREE.BoxGeometry(0.66, 0.08, 0.48)
  lid.translate(0, 0.17, 0)
  parts.push({ geom: lid, color: '#d4dce4' })

  return mergeColoredParts(parts)
}

/** Compact Free Fire-style floating nameplate CanvasTexture for the spectated player. */
function createNameplateTexture(name: string, accentHex: string): {
  texture: THREE.CanvasTexture
  aspect: number
} {
  const label = (name || 'PLAYER').trim().slice(0, 16)
  const font = '700 26px system-ui, -apple-system, sans-serif'
  const measure = document.createElement('canvas').getContext('2d')
  const textW = measure ? (measure.font = font, measure.measureText(label).width) : label.length * 16

  const padX = 18
  const dotArea = 22
  const w = Math.max(96, Math.ceil(textW + padX * 2 + dotArea))
  const h = 48

  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')
  if (ctx) {
    ctx.clearRect(0, 0, w, h)
    // Sleek compact dark translucent pill readable against bright daylight sky
    const r = 10
    ctx.beginPath()
    ctx.moveTo(r + 2, 4)
    ctx.lineTo(w - r - 2, 4)
    ctx.quadraticCurveTo(w - 2, 4, w - 2, 4 + r)
    ctx.lineTo(w - 2, h - 4 - r)
    ctx.quadraticCurveTo(w - 2, h - 4, w - r - 2, h - 4)
    ctx.lineTo(r + 2, h - 4)
    ctx.quadraticCurveTo(2, h - 4, 2, h - 4 - r)
    ctx.lineTo(2, 4 + r)
    ctx.quadraticCurveTo(2, 4, r + 2, 4)
    ctx.closePath()

    ctx.fillStyle = 'rgba(12, 18, 28, 0.78)'
    ctx.fill()
    ctx.strokeStyle = accentHex
    ctx.lineWidth = 2.5
    ctx.stroke()

    // Squad indicator dot
    ctx.beginPath()
    ctx.arc(padX + 4, h * 0.5, 6, 0, Math.PI * 2)
    ctx.fillStyle = accentHex
    ctx.fill()

    // Crisp player name
    ctx.font = font
    ctx.textBaseline = 'middle'
    ctx.textAlign = 'left'
    ctx.fillStyle = '#f8fafc'
    ctx.fillText(label, padX + dotArea, h * 0.5 + 1)
  }

  const texture = new THREE.CanvasTexture(canvas)
  texture.colorSpace = THREE.SRGBColorSpace
  texture.minFilter = THREE.LinearFilter
  texture.magFilter = THREE.LinearFilter
  texture.generateMipmaps = false
  texture.needsUpdate = true
  return { texture, aspect: w / h }
}

/**
 * 60 Sculpted Free Fire-Style Tactical Soldiers rendered via InstancedMesh (~13 draw calls total):
 * - Tapered anatomical torso + armored plate carrier + compact backpack
 * - Rounded head + ballistic helmet + dark visor
 * - Realistic matte tactical palette + subtle squad color accents (shoulder patches & helmet stripe)
 * - Two-handed tactical rifle/SMG carry & aiming pose + barrel muzzle flash
 * - Sleek thin subtle spectator ground ring + compact floating nameplate for spectated player
 * - Running stride, knocked kneel/crawl, healing aura, parachute canopy, death loot crate, LOD
 */
export function PlayerCharacters({
  replay,
  trajectories,
  terrain,
  time,
  cameraMode,
  spectatedId,
  onSpectateChange,
}: PlayerCharactersProps) {
  const { camera } = useThree()

  const timeRef = useRef(time)
  timeRef.current = time
  const terrainRef = useRef(terrain)
  terrainRef.current = terrain
  const camModeRef = useRef(cameraMode)
  camModeRef.current = cameraMode
  const specRef = useRef(spectatedId)
  specRef.current = spectatedId

  const playersList = useMemo<PlayerDescriptor[]>(() => {
    const squadColorMap = new Map<number, string>()
    for (const sq of replay.squads) squadColorMap.set(sq.teamId, sq.color)

    const deathMap = new Map<number, { time: number; pos: { x: number; y: number; z: number } | null }>()
    for (const d of replay.deaths) {
      const prev = deathMap.get(d.victimId)
      if (!prev || d.time > prev.time) {
        deathMap.set(d.victimId, { time: d.time, pos: d.pos })
      }
    }

    const list: PlayerDescriptor[] = []
    for (const p of Object.values(replay.players)) {
      const colHex = squadColorMap.get(p.teamId) ?? '#38bdf8'
      const d = deathMap.get(p.playerId)
      list.push({
        playerId: p.playerId,
        slot: String(p.playerId & 0xff),
        name: p.name,
        teamId: p.teamId,
        colorHex: colHex,
        color: new THREE.Color(colHex),
        fallbackDeathTime: d?.time ?? null,
        fallbackDeathPos: d?.pos ?? null,
      })
    }
    return list.slice(0, MAX_PLAYERS)
  }, [replay.players, replay.squads, replay.deaths])

  // Compact floating nameplate for the currently spectated player (1 draw call)
  const spectatedNameplate = useMemo(() => {
    if (spectatedId === null) return null
    const pd = playersList.find((p) => p.playerId === spectatedId)
    if (!pd) return null
    const { texture, aspect } = createNameplateTexture(pd.name, pd.colorHex)
    const material = new THREE.SpriteMaterial({
      map: texture,
      transparent: true,
      opacity: 0.94,
      depthWrite: false,
      depthTest: false,
      toneMapped: false,
    })
    return { texture, material, aspect }
  }, [spectatedId, playersList])

  useEffect(() => {
    return () => {
      spectatedNameplate?.texture.dispose()
      spectatedNameplate?.material.dispose()
    }
  }, [spectatedNameplate])

  // Fast time-indexed lookups for shots (aiming + muzzle flash) & healing ticks (aura)
  const shotsByAttacker = useMemo(() => {
    const map = new Map<number, { t: number; tx: number; tz: number; hs: boolean }[]>()
    for (const s of trajectories?.shots ?? []) {
      let arr = map.get(s.fromId)
      if (!arr) {
        arr = []
        map.set(s.fromId, arr)
      }
      arr.push({ t: s.t, tx: s.x2, tz: s.z2, hs: Boolean(s.hs) })
    }
    return map
  }, [trajectories?.shots])

  const healsByPlayer = useMemo(() => {
    const map = new Map<number, number[]>()
    for (const h of trajectories?.healing ?? []) {
      let arr = map.get(h.playerId)
      if (!arr) {
        arr = []
        map.set(h.playerId, arr)
      }
      arr.push(h.t)
    }
    return map
  }, [trajectories?.healing])

  const lastYawRef = useRef<Float32Array>(new Float32Array(MAX_PLAYERS))
  const instanceToPlayerIdRef = useRef<number[]>([])

  // Sculpted anatomical geometries
  const geoms = useMemo(() => {
    const torso = buildSculptedTorsoGeometry()
    const head = buildSculptedHeadGeometry()
    const accent = buildSquadAccentGeometry()
    const arm = buildSculptedArmGeometry()
    const leg = buildSculptedLegGeometry()
    const weapon = buildTacticalRifleGeometry()
    const lootBox = buildLootCrateGeometry()

    const muzzle = new THREE.OctahedronGeometry(0.14, 0)
    const aura = new THREE.RingGeometry(0.42, 0.58, 22)
    // Realistic curved canopy dome for parachute
    const chute = new THREE.SphereGeometry(0.95, 12, 6, 0, Math.PI * 2, 0, Math.PI * 0.44)
    // Sleek razor-thin Free Fire spectator indicator ring
    const specRing = new THREE.RingGeometry(0.42, 0.465, 36)

    return { torso, head, accent, arm, leg, weapon, muzzle, aura, chute, lootBox, specRing }
  }, [])

  useEffect(() => {
    return () => {
      Object.values(geoms).forEach((g) => g.dispose())
    }
  }, [geoms])

  const mats = useMemo(() => {
    // Sunlit tactical cloth/armor/skin with soft ambient bounce lift (never pitch-black silhouettes)
    const soldier = new THREE.MeshStandardMaterial({
      color: '#ffffff',
      vertexColors: true,
      emissive: '#474c52',
      emissiveIntensity: 0.32,
      roughness: 0.68,
      metalness: 0.04,
      flatShading: false,
    })
    // Crisp squad-colored accent patches (helmet stripe, shoulder pads, pack trim)
    const accent = new THREE.MeshStandardMaterial({
      color: '#ffffff',
      emissive: '#383838',
      emissiveIntensity: 0.28,
      roughness: 0.44,
      metalness: 0.08,
      flatShading: false,
    })
    // Brushed satin gunmetal rifle/SMG
    const weapon = new THREE.MeshStandardMaterial({
      color: '#ffffff',
      vertexColors: true,
      emissive: '#2c323a',
      emissiveIntensity: 0.25,
      roughness: 0.46,
      metalness: 0.38,
      flatShading: false,
    })
    const muzzle = new THREE.MeshBasicMaterial({
      color: '#fef08a',
      transparent: true,
      opacity: 0.95,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false,
    })
    const aura = new THREE.MeshBasicMaterial({
      color: '#10b981',
      transparent: true,
      opacity: 0.78,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
      toneMapped: false,
    })
    const chute = new THREE.MeshStandardMaterial({
      color: '#ffffff',
      roughness: 0.62,
      metalness: 0.05,
      side: THREE.DoubleSide,
      flatShading: false,
    })
    const loot = new THREE.MeshStandardMaterial({
      color: '#ffffff',
      vertexColors: true,
      roughness: 0.58,
      metalness: 0.18,
      flatShading: false,
    })
    // Sleek subtle Free Fire spectator ring (no giant neon orange slab)
    const spec = new THREE.MeshBasicMaterial({
      color: '#e0f2fe',
      transparent: true,
      opacity: 0.64,
      side: THREE.DoubleSide,
      depthWrite: false,
      toneMapped: false,
    })
    return { soldier, accent, weapon, muzzle, aura, chute, loot, spec }
  }, [])

  useEffect(() => {
    return () => {
      Object.values(mats).forEach((m) => m.dispose())
    }
  }, [mats])

  const headRef = useRef<THREE.InstancedMesh | null>(null)
  const torsoRef = useRef<THREE.InstancedMesh | null>(null)
  const accentRef = useRef<THREE.InstancedMesh | null>(null)
  const armLRef = useRef<THREE.InstancedMesh | null>(null)
  const armRRef = useRef<THREE.InstancedMesh | null>(null)
  const legLRef = useRef<THREE.InstancedMesh | null>(null)
  const legRRef = useRef<THREE.InstancedMesh | null>(null)
  const weaponRef = useRef<THREE.InstancedMesh | null>(null)
  const muzzleRef = useRef<THREE.InstancedMesh | null>(null)
  const auraRef = useRef<THREE.InstancedMesh | null>(null)
  const chuteRef = useRef<THREE.InstancedMesh | null>(null)
  const lootRef = useRef<THREE.InstancedMesh | null>(null)
  const specRingRef = useRef<THREE.Mesh | null>(null)
  const specLabelRef = useRef<THREE.Sprite | null>(null)

  const scratch = useMemo(
    () => ({
      rootMat: new THREE.Matrix4(),
      torsoWorldMat: new THREE.Matrix4(),
      partMat: new THREE.Matrix4(),
      pos: new THREE.Vector3(),
      quat: new THREE.Quaternion(),
      scale: new THREE.Vector3(),
      euler: new THREE.Euler(),
      color: new THREE.Color(),
      white: new THREE.Color('#ffffff'),
      knockTint: new THREE.Color('#ef4444'),
      knockBodyTint: new THREE.Color('#fca5a5'),
      hotFlash: new THREE.Color('#fde047'),
      hsFlash: new THREE.Color('#ff2e55'),
      healCol: new THREE.Color('#34d399'),
    }),
    [],
  )

  // Initialize instanceColor buffers once
  useEffect(() => {
    const white = new THREE.Color('#ffffff')
    const meshes = [
      headRef.current,
      torsoRef.current,
      accentRef.current,
      armLRef.current,
      armRRef.current,
      legLRef.current,
      legRRef.current,
      weaponRef.current,
      muzzleRef.current,
      auraRef.current,
      chuteRef.current,
      lootRef.current,
    ]
    for (const m of meshes) {
      if (!m) continue
      for (let i = 0; i < MAX_PLAYERS; i++) m.setColorAt(i, white)
      if (m.instanceColor) m.instanceColor.needsUpdate = true
    }
  }, [])

  useFrame(({ clock }) => {
    const headM = headRef.current
    const torsoM = torsoRef.current
    const accentM = accentRef.current
    const armLM = armLRef.current
    const armRM = armRRef.current
    const legLM = legLRef.current
    const legRM = legRRef.current
    const weaponM = weaponRef.current
    const muzzleM = muzzleRef.current
    const auraM = auraRef.current
    const chuteM = chuteRef.current
    const lootM = lootRef.current
    if (
      !headM ||
      !torsoM ||
      !accentM ||
      !armLM ||
      !armRM ||
      !legLM ||
      !legRM ||
      !weaponM ||
      !muzzleM ||
      !auraM ||
      !chuteM ||
      !lootM
    ) {
      return
    }

    const t = timeRef.current
    const wallClock = clock.getElapsedTime()
    const activeTerrain = terrainRef.current
    const bounds = replay.bounds
    const isMapCam = camModeRef.current === 'map'
    const specId = specRef.current

    let bodyCount = 0
    let limbCount = 0
    let weaponCount = 0
    let muzzleCount = 0
    let auraCount = 0
    let chuteCount = 0
    let lootCount = 0
    let specFound = false

    const idMap = instanceToPlayerIdRef.current
    idMap.length = 0

    const {
      rootMat,
      torsoWorldMat,
      partMat,
      pos,
      quat,
      scale,
      euler,
      color,
      white,
      knockTint,
      knockBodyTint,
      hotFlash,
      hsFlash,
      healCol,
    } = scratch

    for (let i = 0; i < playersList.length; i++) {
      const pd = playersList[i]
      const track = trajectories?.players[pd.slot]
      const pose = samplePlayerPose(track, t)

      if (!pose) {
        // Render tactical loot crate grounded at elimination spot
        if (pd.fallbackDeathTime !== null && t >= pd.fallbackDeathTime && pd.fallbackDeathPos) {
          const dp = pd.fallbackDeathPos
          const [sx, , sz] = worldToScene(dp, bounds)
          const { footSceneY } = resolveGroundedFootSceneY(dp.x, dp.y, dp.z, bounds, activeTerrain)
          const boxS = Math.max(0.42, 3.0 * bounds.scaleXZ)
          pos.set(sx, footSceneY + boxS * 0.16, sz)
          euler.set(0, (i * 1.17) % Math.PI, 0)
          quat.setFromEuler(euler)
          scale.set(boxS, boxS, boxS)
          partMat.compose(pos, quat, scale)
          lootM.setMatrixAt(lootCount, partMat)
          color.copy(white).lerp(pd.color, 0.35)
          lootM.setColorAt(lootCount, color)
          lootCount++
        }
        continue
      }

      const [sx, , sz] = worldToScene({ x: pose.x, y: pose.y, z: pose.z }, bounds)
      const { footSceneY, heightAboveTerrainM } = resolveGroundedFootSceneY(
        pose.x,
        pose.y,
        pose.z,
        bounds,
        activeTerrain,
      )

      // Camera distance for realistic Spectate height & gentle overview readability
      const camDist = Math.hypot(
        camera.position.x - sx,
        camera.position.y - footSceneY,
        camera.position.z - sz,
      )
      const distBoost = Math.min(1, Math.max(0, (camDist - 4.5) / 38))
      const charH = isMapCam ? 1.4 : 0.44 + distBoost * 0.82

      // Check active gunfire within +-0.26s for aiming pose + muzzle flash
      let activeShot: { tx: number; tz: number; hs: boolean; age: number } | null = null
      const pShots = shotsByAttacker.get(pd.playerId)
      if (pShots && pShots.length > 0) {
        let lo = 0
        let hi = pShots.length
        while (lo < hi) {
          const mid = (lo + hi) >> 1
          if (pShots[mid].t < t - 0.24) lo = mid + 1
          else hi = mid
        }
        if (lo < pShots.length && pShots[lo].t <= t + 0.05) {
          const sh = pShots[lo]
          activeShot = { tx: sh.tx, tz: sh.tz, hs: sh.hs, age: Math.max(0, t - sh.t) }
        }
      }

      // Facing yaw: active shot target -> movement velocity -> cached heading
      let yaw = lastYawRef.current[i]
      if (activeShot) {
        yaw = Math.atan2(activeShot.tx - pose.x, activeShot.tz - pose.z)
        lastYawRef.current[i] = yaw
      } else if (pose.speed > 0.65) {
        yaw = Math.atan2(pose.vx, pose.vz)
        lastYawRef.current[i] = yaw
      }

      const isKnocked = pose.state === 1
      const isParachuting = t < 150 && heightAboveTerrainM > 8.5 && pose.vy < -1.2
      const showLimbs = !isMapCam && camDist < 54

      // Root character transform at grounded boot soles
      pos.set(sx, footSceneY, sz)
      euler.set(0, yaw, 0)
      quat.setFromEuler(euler)
      scale.set(charH, charH, charH)
      rootMat.compose(pos, quat, scale)

      // Sleek subtle Free Fire spectator ground ring + compact floating nameplate
      if (specId === pd.playerId) {
        specFound = true
        if (specRingRef.current) {
          const pulse = 1 + 0.045 * Math.sin(wallClock * 4.2)
          specRingRef.current.visible = true
          specRingRef.current.position.set(sx, footSceneY + 0.025, sz)
          specRingRef.current.scale.setScalar(charH * 0.92 * pulse)
        }
        if (specLabelRef.current && spectatedNameplate) {
          specLabelRef.current.visible = true
          const labelH = Math.max(0.14, charH * 0.26)
          specLabelRef.current.position.set(
            sx,
            footSceneY + charH * (isKnocked ? 0.78 : 1.24),
            sz,
          )
          specLabelRef.current.scale.set(labelH * spectatedNameplate.aspect, labelH, 1)
        }
      }

      // Spine / Torso (athletic slight lean when sprinting; forward kneel/crawl when knocked)
      const stridePhase = t * 9.5 + i * 0.7
      const runAmp = Math.min(1, pose.speed / 5.5)
      const bob = isKnocked || isParachuting ? 0 : Math.abs(Math.sin(stridePhase)) * 0.036 * runAmp

      if (isKnocked) {
        pos.set(0, 0.34, 0.05)
        euler.set(1.02, 0, 0)
      } else {
        pos.set(0, 0.65 + bob, 0)
        euler.set(runAmp * 0.14, 0, 0)
      }
      quat.setFromEuler(euler)
      scale.set(1, 1, 1)
      torsoWorldMat.compose(pos, quat, scale).premultiply(rootMat)

      // Realistic matte tactical body (only lightly tinted red when knocked)
      torsoM.setMatrixAt(bodyCount, torsoWorldMat)
      if (isKnocked) {
        color.copy(white).lerp(knockBodyTint, 0.35 + 0.25 * Math.sin(wallClock * 7))
      } else {
        color.copy(white)
      }
      torsoM.setColorAt(bodyCount, color)

      // Squad accent patches (shoulder pads, helmet stripe, pack trim) locked to torso spine
      accentM.setMatrixAt(bodyCount, torsoWorldMat)
      color.copy(pd.color)
      if (isKnocked) {
        color.lerp(knockTint, 0.55 + 0.3 * Math.sin(wallClock * 7))
      }
      accentM.setColorAt(bodyCount, color)

      // Head / Tactical Helmet attached cleanly to top of torso spine (zero neck gap)
      if (isKnocked) {
        pos.set(0, 0.25, 0.03)
        euler.set(-0.55, 0, 0) // looking ahead while crawling
      } else {
        pos.set(0, 0.26, 0)
        euler.set(-runAmp * 0.08, 0, 0)
      }
      quat.setFromEuler(euler)
      partMat.compose(pos, quat, scale).premultiply(torsoWorldMat)
      headM.setMatrixAt(bodyCount, partMat)
      headM.setColorAt(bodyCount, white)

      idMap.push(pd.playerId)
      bodyCount++

      // Articulated sculpted limbs + two-handed tactical rifle
      if (showLimbs) {
        const swing = Math.sin(stridePhase) * 0.68 * runAmp
        const crawl = Math.sin(t * 5.0 + i) * 0.32

        if (isKnocked) {
          // Crawling arms reaching forward
          pos.set(-0.18, 0.36, 0.16)
          euler.set(-0.62 + crawl, 0.08, 0.12)
          quat.setFromEuler(euler)
          partMat.compose(pos, quat, scale).premultiply(rootMat)
          armLM.setMatrixAt(limbCount, partMat)

          pos.set(0.18, 0.36, 0.16)
          euler.set(-0.62 - crawl, -0.08, -0.12)
          quat.setFromEuler(euler)
          partMat.compose(pos, quat, scale).premultiply(rootMat)
          armRM.setMatrixAt(limbCount, partMat)
        } else if (activeShot) {
          // Two-handed rifle aiming stance (right on trigger grip, left supporting handguard)
          pos.set(-0.175, 0.80 + bob, 0.03)
          euler.set(-1.38, 0.42, 0.12)
          quat.setFromEuler(euler)
          partMat.compose(pos, quat, scale).premultiply(rootMat)
          armLM.setMatrixAt(limbCount, partMat)

          pos.set(0.175, 0.80 + bob, 0.03)
          euler.set(-1.46, -0.22, -0.08)
          quat.setFromEuler(euler)
          partMat.compose(pos, quat, scale).premultiply(rootMat)
          armRM.setMatrixAt(limbCount, partMat)
        } else if (isParachuting) {
          // Hands up holding parachute risers
          pos.set(-0.185, 0.82, 0)
          euler.set(-2.55, 0, -0.22)
          quat.setFromEuler(euler)
          partMat.compose(pos, quat, scale).premultiply(rootMat)
          armLM.setMatrixAt(limbCount, partMat)

          pos.set(0.185, 0.82, 0)
          euler.set(-2.55, 0, 0.22)
          quat.setFromEuler(euler)
          partMat.compose(pos, quat, scale).premultiply(rootMat)
          armRM.setMatrixAt(limbCount, partMat)
        } else {
          // Natural Free Fire tactical two-handed rifle ready carry while running/idle
          const carrySway = Math.sin(stridePhase) * 0.12 * runAmp
          pos.set(-0.175, 0.79 + bob, 0.02)
          euler.set(-0.88 + carrySway, 0.52, 0.14)
          quat.setFromEuler(euler)
          partMat.compose(pos, quat, scale).premultiply(rootMat)
          armLM.setMatrixAt(limbCount, partMat)

          pos.set(0.175, 0.79 + bob, 0.02)
          euler.set(-0.78 - carrySway, -0.34, -0.10)
          quat.setFromEuler(euler)
          partMat.compose(pos, quat, scale).premultiply(rootMat)
          armRM.setMatrixAt(limbCount, partMat)
        }

        // Sculpted tactical legs + boots
        if (isKnocked) {
          pos.set(-0.095, 0.21, -0.13)
          euler.set(1.30 - crawl * 0.45, 0, 0)
          quat.setFromEuler(euler)
          partMat.compose(pos, quat, scale).premultiply(rootMat)
          legLM.setMatrixAt(limbCount, partMat)

          pos.set(0.095, 0.21, -0.13)
          euler.set(1.30 + crawl * 0.45, 0, 0)
          quat.setFromEuler(euler)
          partMat.compose(pos, quat, scale).premultiply(rootMat)
          legRM.setMatrixAt(limbCount, partMat)
        } else {
          pos.set(-0.095, 0.48 + bob, 0)
          euler.set(-swing, 0, 0)
          quat.setFromEuler(euler)
          partMat.compose(pos, quat, scale).premultiply(rootMat)
          legLM.setMatrixAt(limbCount, partMat)

          pos.set(0.095, 0.48 + bob, 0)
          euler.set(swing, 0, 0)
          quat.setFromEuler(euler)
          partMat.compose(pos, quat, scale).premultiply(rootMat)
          legRM.setMatrixAt(limbCount, partMat)
        }

        armLM.setColorAt(limbCount, white)
        armRM.setColorAt(limbCount, white)
        legLM.setColorAt(limbCount, white)
        legRM.setColorAt(limbCount, white)
        limbCount++

        // Tactical rifle held naturally in two hands (stowed while parachuting or knocked)
        if (!isKnocked && !isParachuting) {
          if (activeShot) {
            pos.set(0.06, 0.76 + bob, 0.24)
            euler.set(0, 0, 0)
          } else {
            const carryBob = Math.sin(stridePhase) * 0.02 * runAmp
            pos.set(0.03, 0.62 + bob + carryBob, 0.18)
            euler.set(0.24, -0.58 + Math.sin(stridePhase) * 0.08 * runAmp, 0.12)
          }
          quat.setFromEuler(euler)
          scale.set(1, 1, 1)
          partMat.compose(pos, quat, scale).premultiply(rootMat)
          weaponM.setMatrixAt(weaponCount, partMat)
          weaponM.setColorAt(weaponCount, white)
          weaponCount++
        }
      }

      // Muzzle flash burst at rifle barrel tip
      if (activeShot && activeShot.age <= 0.18) {
        const flashS = (1 - activeShot.age / 0.18) * 1.25 + 0.35
        pos.set(0.06, 0.77 + bob, 0.68)
        euler.set(0, wallClock * 12, 0)
        quat.setFromEuler(euler)
        scale.set(flashS, flashS, flashS * 1.65)
        partMat.compose(pos, quat, scale).premultiply(rootMat)
        muzzleM.setMatrixAt(muzzleCount, partMat)
        muzzleM.setColorAt(muzzleCount, activeShot.hs ? hsFlash : hotFlash)
        muzzleCount++
      }

      // Healing aura ring (0x02a8 IsHealing==1 within +-0.9s)
      const pHeals = healsByPlayer.get(pd.playerId)
      if (pHeals && pHeals.length > 0) {
        let lo = 0
        let hi = pHeals.length
        while (lo < hi) {
          const mid = (lo + hi) >> 1
          if (pHeals[mid] < t - 0.9) lo = mid + 1
          else hi = mid
        }
        if (lo < pHeals.length && pHeals[lo] <= t + 0.25) {
          const pulse = 0.9 + 0.35 * ((wallClock * 2.4 + i) % 1)
          pos.set(sx, footSceneY + 0.08 + ((wallClock * 0.8) % 0.35) * charH, sz)
          euler.set(-Math.PI / 2, 0, 0)
          quat.setFromEuler(euler)
          scale.setScalar(charH * 1.05 * pulse)
          partMat.compose(pos, quat, scale)
          auraM.setMatrixAt(auraCount, partMat)
          auraM.setColorAt(auraCount, healCol)
          auraCount++
        }
      }

      // Parachute canopy dome overhead during early drop
      if (isParachuting) {
        pos.set(0, 1.45, 0)
        euler.set(Math.sin(wallClock * 2.2 + i) * 0.12, 0, Math.cos(wallClock * 1.8 + i) * 0.12)
        quat.setFromEuler(euler)
        scale.set(1.3, 1.0, 1.3)
        partMat.compose(pos, quat, scale).premultiply(rootMat)
        chuteM.setMatrixAt(chuteCount, partMat)
        chuteM.setColorAt(chuteCount, pd.color)
        chuteCount++
      }
    }

    if (!specFound) {
      if (specRingRef.current) specRingRef.current.visible = false
      if (specLabelRef.current) specLabelRef.current.visible = false
    }

    const syncMesh = (m: THREE.InstancedMesh, cnt: number) => {
      m.count = cnt
      if (cnt > 0) {
        m.instanceMatrix.needsUpdate = true
        if (m.instanceColor) m.instanceColor.needsUpdate = true
      }
    }

    syncMesh(torsoM, bodyCount)
    syncMesh(headM, bodyCount)
    syncMesh(accentM, bodyCount)
    syncMesh(armLM, limbCount)
    syncMesh(armRM, limbCount)
    syncMesh(legLM, limbCount)
    syncMesh(legRM, limbCount)
    syncMesh(weaponM, weaponCount)
    syncMesh(muzzleM, muzzleCount)
    syncMesh(auraM, auraCount)
    syncMesh(chuteM, chuteCount)
    syncMesh(lootM, lootCount)
  })

  return (
    <group name="tactical-player-characters">
      <instancedMesh
        ref={torsoRef}
        args={[geoms.torso, mats.soldier, MAX_PLAYERS]}
        frustumCulled={false}
        onClick={(e) => {
          if (e.instanceId === undefined) return
          const pid = instanceToPlayerIdRef.current[e.instanceId]
          if (pid !== undefined) {
            e.stopPropagation()
            onSpectateChange(pid)
          }
        }}
      />
      <instancedMesh ref={headRef} args={[geoms.head, mats.soldier, MAX_PLAYERS]} frustumCulled={false} />
      <instancedMesh ref={accentRef} args={[geoms.accent, mats.accent, MAX_PLAYERS]} frustumCulled={false} />
      <instancedMesh ref={armLRef} args={[geoms.arm, mats.soldier, MAX_PLAYERS]} frustumCulled={false} />
      <instancedMesh ref={armRRef} args={[geoms.arm, mats.soldier, MAX_PLAYERS]} frustumCulled={false} />
      <instancedMesh ref={legLRef} args={[geoms.leg, mats.soldier, MAX_PLAYERS]} frustumCulled={false} />
      <instancedMesh ref={legRRef} args={[geoms.leg, mats.soldier, MAX_PLAYERS]} frustumCulled={false} />
      <instancedMesh ref={weaponRef} args={[geoms.weapon, mats.weapon, MAX_PLAYERS]} frustumCulled={false} />
      <instancedMesh
        ref={muzzleRef}
        args={[geoms.muzzle, mats.muzzle, MAX_PLAYERS]}
        frustumCulled={false}
        renderOrder={5}
      />
      <instancedMesh
        ref={auraRef}
        args={[geoms.aura, mats.aura, MAX_PLAYERS]}
        frustumCulled={false}
        renderOrder={4}
      />
      <instancedMesh ref={chuteRef} args={[geoms.chute, mats.chute, MAX_PLAYERS]} frustumCulled={false} />
      <instancedMesh ref={lootRef} args={[geoms.lootBox, mats.loot, MAX_PLAYERS]} frustumCulled={false} />

      <mesh
        ref={specRingRef}
        geometry={geoms.specRing}
        material={mats.spec}
        rotation={[-Math.PI / 2, 0, 0]}
        visible={false}
        renderOrder={5}
      />

      {spectatedNameplate && (
        <sprite
          ref={specLabelRef}
          material={spectatedNameplate.material}
          visible={false}
          renderOrder={6}
          frustumCulled={false}
        />
      )}
    </group>
  )
}
