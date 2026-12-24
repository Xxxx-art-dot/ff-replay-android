import { useEffect, useMemo } from 'react'
import * as THREE from 'three'
import type {
  HeatmapMode,
  ParsedReplay,
  ReplayTrajectories,
  TerrainGrid,
  WorldBounds,
} from '../types/replay'
import { worldToScene } from '../utils/parseReplay'
import { sampleTerrainSceneY } from './TerrainMesh'

export interface HeatmapOverlayProps {
  mode: HeatmapMode
  bounds: WorldBounds
  terrain: TerrainGrid | null
  showTerrain: boolean
  replay: ParsedReplay
  trajectories: ReplayTrajectories | null
  isolatedTeamId: number | null
}

const TEX_SIZE = 256
const SURFACE_LIFT = 0.32
const LOBBY_ALTITUDE_CUTOFF = 400

interface SpatialDomain {
  minX: number
  maxX: number
  minZ: number
  maxZ: number
}

/**
 * Color ramp stops: deep blue -> cyan -> emerald -> amber -> crimson.
 * Each stop is [t, r, g, b, a].
 */
const RAMP_STOPS: readonly [number, number, number, number, number][] = [
  [0.0, 8, 20, 48, 0],
  [0.14, 29, 78, 216, 130], // deep blue
  [0.36, 6, 182, 212, 185], // cyan
  [0.58, 16, 185, 129, 215], // emerald
  [0.78, 245, 158, 11, 238], // amber
  [0.94, 239, 68, 68, 250], // crimson
  [1.0, 254, 202, 202, 255], // hot core highlight
]

function sampleRamp(t: number): [number, number, number, number] {
  const c = Math.max(0, Math.min(1, t))
  for (let i = 1; i < RAMP_STOPS.length; i++) {
    const s1 = RAMP_STOPS[i]
    if (c <= s1[0]) {
      const s0 = RAMP_STOPS[i - 1]
      const span = s1[0] - s0[0]
      const a = span > 0 ? (c - s0[0]) / span : 0
      return [
        Math.round(s0[1] + (s1[1] - s0[1]) * a),
        Math.round(s0[2] + (s1[2] - s0[2]) * a),
        Math.round(s0[3] + (s1[3] - s0[3]) * a),
        Math.round(s0[4] + (s1[4] - s0[4]) * a),
      ]
    }
  }
  const last = RAMP_STOPS[RAMP_STOPS.length - 1]
  return [last[1], last[2], last[3], last[4]]
}

/**
 * Accumulates a smooth radial Gaussian splat onto the 256x256 density buffer.
 * Matches TerrainMesh UV convention with Three.js flipY=true:
 *   u = (x - minX) / spanX -> px = u * (TEX_SIZE - 1)
 *   v = (z - minZ) / spanZ -> py = (1 - v) * (TEX_SIZE - 1)   (+Z North = top of image)
 */
function addGaussianSplat(
  grid: Float32Array,
  domain: SpatialDomain,
  wx: number,
  wz: number,
  weight: number,
  sigmaPx: number,
) {
  const spanX = domain.maxX - domain.minX
  const spanZ = domain.maxZ - domain.minZ
  if (spanX <= 0 || spanZ <= 0 || weight <= 0) return

  const u = (wx - domain.minX) / spanX
  const v = (wz - domain.minZ) / spanZ
  if (u < -0.05 || u > 1.05 || v < -0.05 || v > 1.05) return

  const cx = u * (TEX_SIZE - 1)
  const cy = (1 - v) * (TEX_SIZE - 1)
  const radius = Math.ceil(sigmaPx * 2.8)
  const invTwoSigmaSq = 1 / (2 * sigmaPx * sigmaPx)

  const x0 = Math.max(0, Math.floor(cx - radius))
  const x1 = Math.min(TEX_SIZE - 1, Math.ceil(cx + radius))
  const y0 = Math.max(0, Math.floor(cy - radius))
  const y1 = Math.min(TEX_SIZE - 1, Math.ceil(cy + radius))

  for (let py = y0; py <= y1; py++) {
    const dy = py - cy
    const dySq = dy * dy
    const rowOff = py * TEX_SIZE
    for (let px = x0; px <= x1; px++) {
      const dx = px - cx
      const dSq = dx * dx + dySq
      if (dSq > radius * radius) continue
      grid[rowOff + px] += weight * Math.exp(-dSq * invTwoSigmaSq)
    }
  }
}

function buildHeatmapTexture(
  mode: Exclude<HeatmapMode, 'off'>,
  domain: SpatialDomain,
  replay: ParsedReplay,
  trajectories: ReplayTrajectories | null,
  isolatedTeamId: number | null,
): THREE.CanvasTexture {
  const grid = new Float32Array(TEX_SIZE * TEX_SIZE)

  if (mode === 'clashes') {
    const headshotVictims = new Map<number, number[]>()
    const headshots = trajectories?.headshots
    if (headshots) {
      for (let i = 0; i < headshots.length; i++) {
        const hs = headshots[i]
        if (hs.kind !== 'kill') continue
        const list = headshotVictims.get(hs.victimId)
        if (list) list.push(hs.t)
        else headshotVictims.set(hs.victimId, [hs.t])
      }
    }

    // Kills (weighted highest, extra weight on headshots)
    for (let i = 0; i < replay.kills.length; i++) {
      const k = replay.kills[i]
      const hsTimes = headshotVictims.get(k.victimId)
      const isHs = Boolean(hsTimes && hsTimes.some((ht) => Math.abs(ht - k.time) <= 1.2))
      const hsBonus = isHs ? 1.8 : 0

      if (k.victimPos) {
        addGaussianSplat(grid, domain, k.victimPos.x, k.victimPos.z, 2.8 + hsBonus, 7.5)
      }
      if (k.killerPos) {
        addGaussianSplat(grid, domain, k.killerPos.x, k.killerPos.z, 1.9 + hsBonus * 0.5, 6.8)
      }
    }

    // Unpaired death coordinates
    for (let i = 0; i < replay.deaths.length; i++) {
      const d = replay.deaths[i]
      if (!d.pos || d.killerId != null) continue
      addGaussianSplat(grid, domain, d.pos.x, d.pos.z, 1.8, 7.0)
    }

    // Verified PvP shot tracers (damage + headshot hotspots)
    const shots = trajectories?.shots
    if (shots && shots.length > 0) {
      const stride = shots.length > 1800 ? Math.ceil(shots.length / 1800) : 1
      for (let i = 0; i < shots.length; i += stride) {
        const s = shots[i]
        const isHs = Boolean(s.hs || s.hz === 1)
        const w = (0.28 + Math.min(0.45, Math.max(0, s.dmg) * 0.004) + (isHs ? 0.55 : 0)) * stride
        addGaussianSplat(grid, domain, s.x2, s.z2, w, 5.2)
        addGaussianSplat(grid, domain, s.x1, s.z1, w * 0.45, 4.8)
      }
    }
  } else if (mode === 'drops' && trajectories) {
    // Early-game landing clusters (t = 45s..90s), skipping airborne lobby y > 400m
    for (const track of Object.values(trajectories.players)) {
      if (!track || track.length === 0) continue
      let emitted = 0
      let lastT = -999
      for (let i = 0; i < track.length; i++) {
        const sample = track[i]
        const t = sample[0]
        if (t < 45) continue
        if (t > 90) break
        const y = sample[2]
        if (y > LOBBY_ALTITUDE_CUTOFF) continue
        if (t - lastT < 4.5) continue
        addGaussianSplat(grid, domain, sample[1], sample[3], 1.6, 8.8)
        lastT = t
        emitted += 1
        if (emitted >= 5) break
      }
    }
  } else if (mode === 'rotations' && trajectories) {
    const slotTeam = new Map<string, number>()
    for (const p of Object.values(replay.players)) {
      slotTeam.set(String(p.playerId & 0xff), p.teamId)
    }

    const entries = Object.entries(trajectories.players)
    const sigma = isolatedTeamId !== null ? 4.8 : 5.6
    const step = isolatedTeamId !== null ? 1 : 2

    for (let e = 0; e < entries.length; e++) {
      const [slotStr, track] = entries[e]
      if (!track || track.length === 0) continue
      if (isolatedTeamId !== null) {
        const tid = slotTeam.get(slotStr)
        if (tid !== isolatedTeamId) continue
      }

      let prevT = -999
      let prevX = 0
      let prevZ = 0
      for (let i = 0; i < track.length; i += step) {
        const s = track[i]
        const t = s[0]
        const x = s[1]
        const y = s[2]
        const z = s[3]
        if (y > LOBBY_ALTITUDE_CUTOFF) {
          prevT = -999
          continue
        }

        let weight = 0.25
        if (prevT > -900) {
          const dt = t - prevT
          if (dt > 0 && dt <= 6.5) {
            const dist = Math.hypot(x - prevX, z - prevZ)
            if (dist < 65) {
              // Emphasize active rotation corridors while still lighting up held compounds
              weight = 0.16 + Math.min(0.65, dist * 0.03)
            }
          }
        }
        addGaussianSplat(grid, domain, x, z, weight, sigma)
        prevT = t
        prevX = x
        prevZ = z
      }
    }
  }

  // Robust normalization so bright cores glow without hiding mid-density zones
  let maxVal = 0
  const nonZero: number[] = []
  for (let i = 0; i < grid.length; i++) {
    const v = grid[i]
    if (v > maxVal) maxVal = v
    if (v > 0.02) nonZero.push(v)
  }

  let normRef = maxVal
  if (nonZero.length > 32) {
    nonZero.sort((a, b) => a - b)
    const p98 = nonZero[Math.min(nonZero.length - 1, Math.floor(nonZero.length * 0.985))]
    normRef = Math.max(p98, maxVal * 0.45)
  }

  const canvas = document.createElement('canvas')
  canvas.width = TEX_SIZE
  canvas.height = TEX_SIZE
  const ctx = canvas.getContext('2d')

  if (ctx && normRef > 0.0001) {
    const img = ctx.createImageData(TEX_SIZE, TEX_SIZE)
    const data = img.data
    const invRef = 1 / normRef

    for (let i = 0; i < grid.length; i++) {
      const raw = grid[i]
      if (raw <= 0.001) continue
      const norm = Math.min(1, raw * invRef)
      // Slight gamma lift for readable tactical gradients across low/mid density
      const curved = Math.pow(norm, 0.72)
      if (curved < 0.035) continue

      const [r, g, b, a] = sampleRamp(curved)
      const p4 = i * 4
      data[p4] = r
      data[p4 + 1] = g
      data[p4 + 2] = b
      // Softly feather the very faint outer rim so there are no visible box edges
      const rimFade = Math.min(1, (curved - 0.035) / 0.14)
      data[p4 + 3] = Math.round(a * rimFade)
    }
    ctx.putImageData(img, 0, 0)
  }

  const tex = new THREE.CanvasTexture(canvas)
  tex.colorSpace = THREE.SRGBColorSpace
  tex.wrapS = THREE.ClampToEdgeWrapping
  tex.wrapT = THREE.ClampToEdgeWrapping
  tex.minFilter = THREE.LinearFilter
  tex.magFilter = THREE.LinearFilter
  tex.needsUpdate = true
  return tex
}

export function HeatmapOverlay({
  mode,
  bounds,
  terrain,
  showTerrain,
  replay,
  trajectories,
  isolatedTeamId,
}: HeatmapOverlayProps) {
  const useTerrain = Boolean(terrain && showTerrain)

  const domain = useMemo<SpatialDomain>(() => {
    if (useTerrain && terrain) {
      return {
        minX: terrain.minX,
        maxX: terrain.maxX,
        minZ: terrain.minZ,
        maxZ: terrain.maxZ,
      }
    }
    const half = bounds.spanXZ * 0.5
    return {
      minX: bounds.centerX - half,
      maxX: bounds.centerX + half,
      minZ: bounds.centerZ - half,
      maxZ: bounds.centerZ + half,
    }
  }, [useTerrain, terrain, bounds])

  const texture = useMemo(() => {
    if (mode === 'off') return null
    return buildHeatmapTexture(mode, domain, replay, trajectories, isolatedTeamId)
  }, [mode, domain, replay, trajectories, isolatedTeamId])

  useEffect(() => {
    return () => {
      texture?.dispose()
    }
  }, [texture])

  // Single displaced mesh geometry draped +0.32 scene units above TerrainMesh (matching +Z=North UV)
  const geometry = useMemo(() => {
    if (mode === 'off') return null

    const cols = useTerrain && terrain ? Math.min(Math.max(2, terrain.cols), 64) : 2
    const rows = useTerrain && terrain ? Math.min(Math.max(2, terrain.rows), 64) : 2
    const vertCount = cols * rows

    const positions = new Float32Array(vertCount * 3)
    const uvs = new Float32Array(vertCount * 2)

    const spanX = domain.maxX - domain.minX
    const spanZ = domain.maxZ - domain.minZ

    for (let r = 0; r < rows; r++) {
      const v = r / (rows - 1)
      const wz = domain.minZ + v * spanZ
      for (let c = 0; c < cols; c++) {
        const u = c / (cols - 1)
        const wx = domain.minX + u * spanX
        const idx = r * cols + c

        const [sx, , sz] = worldToScene({ x: wx, y: bounds.baseY, z: wz }, bounds)
        const baseY =
          useTerrain && terrain
            ? (sampleTerrainSceneY(terrain, bounds, wx, wz) ?? 0.05)
            : 0.05

        const p3 = idx * 3
        positions[p3] = sx
        positions[p3 + 1] = baseY + SURFACE_LIFT
        positions[p3 + 2] = sz

        const p2 = idx * 2
        uvs[p2] = u
        uvs[p2 + 1] = v
      }
    }

    const quadCount = (cols - 1) * (rows - 1)
    const indices = new Uint32Array(quadCount * 6)
    let k = 0
    for (let r = 0; r < rows - 1; r++) {
      for (let c = 0; c < cols - 1; c++) {
        const i00 = r * cols + c
        const i10 = i00 + 1
        const i01 = i00 + cols
        const i11 = i01 + 1
        // Right-handed +Y upward normals matching TerrainMesh
        indices[k++] = i00
        indices[k++] = i01
        indices[k++] = i10
        indices[k++] = i10
        indices[k++] = i01
        indices[k++] = i11
      }
    }

    const geom = new THREE.BufferGeometry()
    geom.setAttribute('position', new THREE.BufferAttribute(positions, 3))
    geom.setAttribute('uv', new THREE.BufferAttribute(uvs, 2))
    geom.setIndex(new THREE.BufferAttribute(indices, 1))
    geom.computeBoundingSphere()
    return geom
  }, [mode, useTerrain, terrain, domain, bounds])

  useEffect(() => {
    return () => {
      geometry?.dispose()
    }
  }, [geometry])

  if (mode === 'off' || !texture || !geometry) return null

  return (
    <mesh
      name={`heatmap-overlay-${mode}`}
      geometry={geometry}
      renderOrder={1}
      frustumCulled={false}
    >
      <meshBasicMaterial
        map={texture}
        transparent
        opacity={0.72}
        depthWrite={false}
        side={THREE.FrontSide}
        toneMapped={false}
      />
    </mesh>
  )
}
