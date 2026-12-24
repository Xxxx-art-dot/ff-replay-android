import { useFrame } from '@react-three/fiber'
import { useEffect, useMemo, useRef } from 'react'
import * as THREE from 'three'
import type { LayerToggles, OfflineTrajectories } from '../types/offline'
import type { ParsedReplay, SafeZoneKeyframe, TerrainGrid, WorldBounds } from '../types/replay'
import { worldToScene } from '../utils/parseReplay'
import { resolveGroundedFootSceneY, samplePlayerPose } from './PlayerCharacters'
import { sampleTerrainHeight } from './TerrainMesh'

export interface CombatLayersProps {
  replay: ParsedReplay
  trajectories: OfflineTrajectories | null
  terrain: TerrainGrid | null
  time: number
  layers: LayerToggles
}

const TERRAIN_Y_OFFSET = -0.08
const SHOT_WINDOW = 0.36
const GLOO_WORLD_WIDTH = 3.0
const GLOO_WORLD_HEIGHT = 2.2
const GLOO_ARC_DEPTH = 0.68
const GLOO_THICKNESS = 0.28
const GLOO_SEGMENTS = 10
const THROWABLE_PULSE_DURATION = 1.45
const EXPLOSIVE_TYPES = new Set([601, 23, 624, 608, 196])
const UTILITY_TYPES = new Set([617, 905415])
const AIRDROP_WINDOW = 90
const AIRDROP_SKY_H = 26
const EXPLOSION_DURATION = 1.5
const REVIVE_DURATION = 3.5

/** Grounds a world (x, y, z) cover/impact coordinate onto real Solara terrain or elevated roof. */
function resolveFloorSceneY(
  x: number,
  y: number,
  z: number,
  bounds: WorldBounds,
  terrain: TerrainGrid | null,
  lift = 0.04,
): number {
  const ty = terrain ? sampleTerrainHeight(terrain, x, z) : null
  const wy = ty !== null ? Math.max(ty, y) : y
  return Math.max(0.02, (wy - bounds.baseY) * bounds.scaleY + TERRAIN_Y_OFFSET + lift)
}

/** Builds a real-scale (~3.0m x 2.2m) curved Gloo Wall geometry centered on X, bottom at Y=0, bowing along +Z. */
function buildCurvedGlooGeometry(): THREE.BufferGeometry {
  const segs = GLOO_SEGMENTS
  const halfW = GLOO_WORLD_WIDTH * 0.5
  const halfT = GLOO_THICKNESS * 0.5
  const cols = segs + 1
  const positions = new Float32Array(cols * 4 * 3)
  const colors = new Float32Array(cols * 4 * 3)

  let ptr = 0
  for (let i = 0; i <= segs; i++) {
    const u = (i / segs) * 2 - 1
    const arch = 1 - u * u
    const x = u * halfW
    const zCenter = GLOO_ARC_DEPTH * arch
    const topY = GLOO_WORLD_HEIGHT * (0.86 + 0.14 * arch)

    const dzdx = (-2 * u * GLOO_ARC_DEPTH) / halfW
    const inv = 1 / Math.hypot(1, dzdx)
    const nx = -dzdx * inv
    const nz = inv

    const rim = 0.65 + 0.35 * (1 - arch)
    const baseB = 0.62 * rim

    // Back-bottom, back-top, front-bottom, front-top
    positions[ptr] = x - nx * halfT
    positions[ptr + 1] = 0
    positions[ptr + 2] = zCenter - nz * halfT
    colors[ptr] = baseB
    colors[ptr + 1] = baseB
    colors[ptr + 2] = baseB
    ptr += 3

    positions[ptr] = x - nx * halfT * 0.75
    positions[ptr + 1] = topY
    positions[ptr + 2] = zCenter - nz * halfT * 0.75
    colors[ptr] = 1
    colors[ptr + 1] = 1
    colors[ptr + 2] = 1
    ptr += 3

    positions[ptr] = x + nx * halfT
    positions[ptr + 1] = 0
    positions[ptr + 2] = zCenter + nz * halfT
    colors[ptr] = baseB * 1.1
    colors[ptr + 1] = baseB * 1.1
    colors[ptr + 2] = baseB * 1.1
    ptr += 3

    positions[ptr] = x + nx * halfT * 0.75
    positions[ptr + 1] = topY
    positions[ptr + 2] = zCenter + nz * halfT * 0.75
    colors[ptr] = 1
    colors[ptr + 1] = 1
    colors[ptr + 2] = 1
    ptr += 3
  }

  const indices: number[] = []
  for (let i = 0; i < segs; i++) {
    const a = i * 4
    const b = (i + 1) * 4
    indices.push(a, a + 1, b, b, a + 1, b + 1)
    indices.push(a + 2, b + 2, a + 3, b + 2, b + 3, a + 3)
    indices.push(a + 1, a + 3, b + 1, b + 1, a + 3, b + 3)
  }
  indices.push(0, 2, 1, 2, 3, 1)
  const r = segs * 4
  indices.push(r, r + 1, r + 2, r + 2, r + 1, r + 3)

  const geom = new THREE.BufferGeometry()
  geom.setAttribute('position', new THREE.BufferAttribute(positions, 3))
  geom.setAttribute('color', new THREE.BufferAttribute(colors, 3))
  geom.setIndex(indices)
  geom.computeVertexNormals()
  return geom
}

/** Distinct translucent energy shield dome for WallType == 468. */
function buildEnergyShieldGeometry(): THREE.BufferGeometry {
  const geom = new THREE.CylinderGeometry(1.75, 1.85, 2.35, 8, 1, true, -Math.PI * 0.38, Math.PI * 0.76)
  geom.translate(0, 1.175, 0)
  return geom
}

export function evaluateZoneAtTime(
  zones: SafeZoneKeyframe[] | undefined,
  t: number,
): {
  phase: number
  bx: number
  bz: number
  br: number
  wx: number
  wz: number
  wr: number
  shrinking: boolean
} | null {
  if (!zones || zones.length === 0) return null
  let active = zones[0]
  for (let i = 0; i < zones.length; i++) {
    if (t >= zones[i].t0) active = zones[i]
    else break
  }
  if (active.shrinking && active.t1 > active.t0) {
    const a = Math.min(1, Math.max(0, (t - active.t0) / (active.t1 - active.t0)))
    return {
      phase: active.phase,
      bx: active.cx + (active.nx - active.cx) * a,
      bz: active.cz + (active.nz - active.cz) * a,
      br: Math.max(1, active.r + (active.nr - active.r) * a),
      wx: active.nx,
      wz: active.nz,
      wr: active.nr,
      shrinking: true,
    }
  }
  return {
    phase: active.phase,
    bx: active.cx,
    bz: active.cz,
    br: Math.max(1, active.r),
    wx: active.nx,
    wz: active.nz,
    wr: active.nr,
    shrinking: false,
  }
}

/**
 * Full Grounded Tactical Combat & World Layers:
 * - Curved 3D Gloo Walls (kind=2, ~3.0m x 2.2m) + distinct translucent Energy Shields (WallType==468)
 * - 3D Ballistic Throwable Arcs over real roofs + explosive (orange-red) vs utility (cyan) blast rings
 * - Gunfire & Headshot tracers + Shield-hit sparks (shd > 0)
 * - Reload spinning rings (0x0285/0x0286) & Revive crosses/pulses (0x028c)
 * - 20s Player Movement Trails (single pre-allocated LineSegments)
 * - Descending Airdrop crates/beams (0x029a), Landmine/Hazard rings (0x02ed), Barrel/Vehicle Explosions (0x02cf/0x02ab)
 * - Animated Safe Zone blue curtain & white next-zone ring (0x0275)
 */
export function CombatLayers({ replay, trajectories, terrain, time, layers }: CombatLayersProps) {
  const timeRef = useRef(time)
  timeRef.current = time
  const terrainRef = useRef(terrain)
  terrainRef.current = terrain
  const layersRef = useRef(layers)
  layersRef.current = layers

  const squadColors = useMemo(() => {
    const m = new Map<number, THREE.Color>()
    for (const sq of replay.squads) m.set(sq.teamId, new THREE.Color(sq.color))
    return m
  }, [replay.squads])

  const pidToTeam = useMemo(() => {
    const m = new Map<number, number>()
    for (const p of Object.values(replay.players)) m.set(p.playerId, p.teamId)
    return m
  }, [replay.players])

  // Pair reload start (0x0285) -> reload end (0x0286) intervals per player
  const reloadWindows = useMemo(() => {
    const out: { playerId: number; t0: number; t1: number }[] = []
    const open = new Map<number, number>()
    for (const r of trajectories?.reloads ?? []) {
      if (r.phase === 'start') {
        open.set(r.playerId, r.t)
      } else {
        const t0 = open.get(r.playerId)
        if (t0 !== undefined && r.t >= t0 && r.t - t0 <= 4.5) {
          out.push({ playerId: r.playerId, t0, t1: r.t })
        }
        open.delete(r.playerId)
      }
    }
    out.sort((a, b) => a.t0 - b.t0)
    return out
  }, [trajectories?.reloads])

  const standardWalls = useMemo(
    () => (trajectories?.glooWalls ?? []).filter((w) => w.kind !== 468).sort((a, b) => a.tStart - b.tStart),
    [trajectories?.glooWalls],
  )
  const energyShields = useMemo(
    () => (trajectories?.glooWalls ?? []).filter((w) => w.kind === 468).sort((a, b) => a.tStart - b.tStart),
    [trajectories?.glooWalls],
  )
  const sortedShots = useMemo(
    () => (trajectories?.shots ?? []).slice().sort((a, b) => a.t - b.t),
    [trajectories?.shots],
  )
  const sortedThrowables = useMemo(
    () => (trajectories?.throwables ?? []).slice().sort((a, b) => a.tStart - b.tStart),
    [trajectories?.throwables],
  )
  const sortedAirdrops = useMemo(
    () => (trajectories?.airdrops ?? []).slice().sort((a, b) => a.t - b.t),
    [trajectories?.airdrops],
  )
  const landmines = useMemo(() => trajectories?.landmines ?? [], [trajectories?.landmines])
  const explosions = useMemo(() => trajectories?.explosions ?? [], [trajectories?.explosions])
  const revives = useMemo(() => trajectories?.revives ?? [], [trajectories?.revives])

  // Capacities
  const MAX_GLOO = 160
  const MAX_SHIELD = 32
  const MAX_SHOTS = 180
  const MAX_SPARKS = 64
  const MAX_THROW = 32
  const MAX_ARC_SEGS = MAX_THROW * 12
  const MAX_IND = 48
  const MAX_AIRDROPS = 12
  const MAX_MINES = 128
  const MAX_EXP = 24
  const MAX_TRAIL_SEGS = 60 * 24

  const geoms = useMemo(() => {
    const gloo = buildCurvedGlooGeometry()
    const shield = buildEnergyShieldGeometry()

    const makeDynamicLines = (maxSegments: number) => {
      const g = new THREE.BufferGeometry()
      const p = new THREE.BufferAttribute(new Float32Array(maxSegments * 2 * 3), 3)
      const c = new THREE.BufferAttribute(new Float32Array(maxSegments * 2 * 3), 3)
      p.setUsage(THREE.DynamicDrawUsage)
      c.setUsage(THREE.DynamicDrawUsage)
      g.setAttribute('position', p)
      g.setAttribute('color', c)
      g.setDrawRange(0, 0)
      return g
    }

    const tracer = makeDynamicLines(MAX_SHOTS)
    const arc = makeDynamicLines(MAX_ARC_SEGS)
    const trail = makeDynamicLines(MAX_TRAIL_SEGS)

    const sphere = new THREE.SphereGeometry(1, 10, 8)
    const ring = new THREE.RingGeometry(0.74, 1.0, 28)
    const spark = new THREE.OctahedronGeometry(1, 0)
    const crate = new THREE.BoxGeometry(1, 1, 1)
    const beam = new THREE.CylinderGeometry(0.18, 0.54, 1, 10, 1, true)
    const zoneCurtain = new THREE.CylinderGeometry(1, 1, 1, 64, 1, true)
    const zoneRing = new THREE.RingGeometry(0.988, 1.0, 72)

    return { gloo, shield, tracer, arc, trail, sphere, ring, spark, crate, beam, zoneCurtain, zoneRing }
  }, [MAX_ARC_SEGS, MAX_SHOTS, MAX_TRAIL_SEGS])

  useEffect(() => () => Object.values(geoms).forEach((g) => g.dispose()), [geoms])

  const mats = useMemo(() => {
    const gloo = new THREE.MeshBasicMaterial({
      color: '#ffffff',
      vertexColors: true,
      transparent: true,
      opacity: 0.82,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
      toneMapped: false,
    })
    const shield = new THREE.MeshBasicMaterial({
      color: '#c084fc',
      transparent: true,
      opacity: 0.46,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
      toneMapped: false,
    })
    const line = new THREE.LineBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: 0.92,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false,
    })
    const trailLine = new THREE.LineBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: 0.72,
      depthWrite: false,
    })
    const additive = new THREE.MeshBasicMaterial({
      color: '#ffffff',
      transparent: true,
      opacity: 0.92,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
      toneMapped: false,
    })
    const crate = new THREE.MeshStandardMaterial({
      color: '#ffffff',
      roughness: 0.35,
      metalness: 0.2,
      flatShading: true,
    })
    const beam = new THREE.MeshBasicMaterial({
      color: '#ffffff',
      transparent: true,
      opacity: 0.36,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
      toneMapped: false,
    })
    const blueCurtain = new THREE.MeshBasicMaterial({
      color: '#38bdf8',
      transparent: true,
      opacity: 0.14,
      side: THREE.DoubleSide,
      depthWrite: false,
    })
    const blueRing = new THREE.MeshBasicMaterial({
      color: '#38bdf8',
      transparent: true,
      opacity: 0.88,
      side: THREE.DoubleSide,
      depthWrite: false,
    })
    const whiteRing = new THREE.MeshBasicMaterial({
      color: '#f8fafc',
      transparent: true,
      opacity: 0.65,
      side: THREE.DoubleSide,
      depthWrite: false,
    })
    return { gloo, shield, line, trailLine, additive, crate, beam, blueCurtain, blueRing, whiteRing }
  }, [])

  useEffect(() => () => Object.values(mats).forEach((m) => m.dispose()), [mats])

  const glooRef = useRef<THREE.InstancedMesh | null>(null)
  const shieldRef = useRef<THREE.InstancedMesh | null>(null)
  const flightRef = useRef<THREE.InstancedMesh | null>(null)
  const blastRef = useRef<THREE.InstancedMesh | null>(null)
  const sparkRef = useRef<THREE.InstancedMesh | null>(null)
  const reloadRef = useRef<THREE.InstancedMesh | null>(null)
  const reviveRef = useRef<THREE.InstancedMesh | null>(null)
  const crateRef = useRef<THREE.InstancedMesh | null>(null)
  const beamRef = useRef<THREE.InstancedMesh | null>(null)
  const dropRingRef = useRef<THREE.InstancedMesh | null>(null)
  const mineRef = useRef<THREE.InstancedMesh | null>(null)
  const expSphereRef = useRef<THREE.InstancedMesh | null>(null)
  const zoneCurtainRef = useRef<THREE.Mesh | null>(null)
  const zoneBlueRingRef = useRef<THREE.Mesh | null>(null)
  const zoneWhiteRingRef = useRef<THREE.Mesh | null>(null)

  const scratch = useMemo(
    () => ({
      dummy: new THREE.Object3D(),
      c1: new THREE.Color(),
      c2: new THREE.Color(),
      cyan: new THREE.Color('#38bdf8'),
      ice: new THREE.Color('#bae6fd'),
      violet: new THREE.Color('#c084fc'),
      amber: new THREE.Color('#f59e0b'),
      hot: new THREE.Color('#fef08a'),
      orange: new THREE.Color('#f97316'),
      crimson: new THREE.Color('#ff2e55'),
      hsTip: new THREE.Color('#fff1f2'),
      emerald: new THREE.Color('#10b981'),
      mineRed: new THREE.Color('#ef4444'),
    }),
    [],
  )

  // Seed instanceColor buffers
  useEffect(() => {
    const white = new THREE.Color('#ffffff')
    const pairs: Array<[THREE.InstancedMesh | null, number]> = [
      [glooRef.current, MAX_GLOO],
      [shieldRef.current, MAX_SHIELD],
      [flightRef.current, MAX_THROW],
      [blastRef.current, MAX_THROW],
      [sparkRef.current, MAX_SPARKS],
      [reloadRef.current, MAX_IND],
      [reviveRef.current, MAX_IND],
      [crateRef.current, MAX_AIRDROPS],
      [beamRef.current, MAX_AIRDROPS],
      [dropRingRef.current, MAX_AIRDROPS],
      [mineRef.current, MAX_MINES],
      [expSphereRef.current, MAX_EXP],
    ]
    for (const [m, cap] of pairs) {
      if (!m) continue
      m.count = 0
      for (let i = 0; i < cap; i++) m.setColorAt(i, white)
      if (m.instanceColor) m.instanceColor.needsUpdate = true
    }
  }, [])

  useFrame(({ clock }) => {
    const t = timeRef.current
    const wallClock = clock.getElapsedTime()
    const activeTerrain = terrainRef.current
    const ly = layersRef.current
    const bounds = replay.bounds
    const { dummy, c1, c2, cyan, ice, violet, amber, hot, orange, crimson, hsTip, emerald, mineRed } = scratch

    const sync = (m: THREE.InstancedMesh | null, cnt: number) => {
      if (!m) return
      m.count = cnt
      if (cnt > 0) {
        m.instanceMatrix.needsUpdate = true
        if (m.instanceColor) m.instanceColor.needsUpdate = true
      }
    }

    // 1. Curved Gloo Walls (kind != 468) & Translucent Energy Shields (WallType == 468)
    let gCnt = 0
    let sCnt = 0
    if (ly.gloo) {
      for (let i = 0; i < standardWalls.length; i++) {
        const w = standardWalls[i]
        if (w.tStart > t) break
        if (t > w.tEnd || gCnt >= MAX_GLOO) continue
        const pop = Math.min(1, Math.max(0.08, (t - w.tStart) / 0.16))
        const fade = Math.min(1, Math.max(0.1, (w.tEnd - t) / 0.2))
        const [sx, , sz] = worldToScene({ x: w.x, y: w.y, z: w.z }, bounds)
        const gy = resolveFloorSceneY(w.x, w.y, w.z, bounds, activeTerrain, 0.01)
        // Boost readability slightly on overview while preserving ~3.0m x 2.2m aspect ratio
        const sMul = 1.25
        dummy.position.set(sx, gy, sz)
        dummy.rotation.set(0, w.rot, 0)
        dummy.scale.set(bounds.scaleXZ * sMul, bounds.scaleY * sMul * pop * fade, bounds.scaleXZ * sMul)
        dummy.updateMatrix()
        glooRef.current?.setMatrixAt(gCnt, dummy.matrix)
        const tc = squadColors.get(w.teamId) ?? cyan
        c1.copy(tc).lerp(cyan, 0.55).multiplyScalar(1.15 * fade)
        glooRef.current?.setColorAt(gCnt, c1)
        gCnt++
      }

      for (let i = 0; i < energyShields.length; i++) {
        const w = energyShields[i]
        if (w.tStart > t) break
        if (t > w.tEnd || sCnt >= MAX_SHIELD) continue
        const [sx, , sz] = worldToScene({ x: w.x, y: w.y, z: w.z }, bounds)
        const gy = resolveFloorSceneY(w.x, w.y, w.z, bounds, activeTerrain, 0.02)
        const pulse = 1 + 0.06 * Math.sin(wallClock * 9 + i)
        dummy.position.set(sx, gy, sz)
        dummy.rotation.set(0, w.rot, 0)
        dummy.scale.set(bounds.scaleXZ * 1.3 * pulse, bounds.scaleY * 1.25, bounds.scaleXZ * 1.3 * pulse)
        dummy.updateMatrix()
        shieldRef.current?.setMatrixAt(sCnt, dummy.matrix)
        const tc = squadColors.get(w.teamId) ?? violet
        c1.copy(violet).lerp(tc, 0.35).multiplyScalar(1.25)
        shieldRef.current?.setColorAt(sCnt, c1)
        sCnt++
      }
    }
    sync(glooRef.current, gCnt)
    sync(shieldRef.current, sCnt)

    // 2. Throwables: 3D ballistic trajectory arcs over roofs + in-flight sphere + ground blast rings
    let fCnt = 0
    let bCnt = 0
    let arcSegCnt = 0
    const arcPos = (geoms.arc.getAttribute('position') as THREE.BufferAttribute).array as Float32Array
    const arcCol = (geoms.arc.getAttribute('color') as THREE.BufferAttribute).array as Float32Array

    if (ly.throwables) {
      for (let i = 0; i < sortedThrowables.length; i++) {
        const th = sortedThrowables[i]
        if (th.tStart > t) break
        const blastEnd = th.tEnd + THROWABLE_PULSE_DURATION
        if (t > blastEnd) continue

        const isUtil = UTILITY_TYPES.has(th.type)
        const isExp = EXPLOSIVE_TYPES.has(th.type) || !isUtil
        const baseCol = isUtil ? cyan : orange

        const [sx0, , sz0] = worldToScene({ x: th.x0, y: th.y0, z: th.z0 }, bounds)
        const [sx1, , sz1] = worldToScene({ x: th.x1, y: th.y1, z: th.z1 }, bounds)
        const sy0 = resolveFloorSceneY(th.x0, th.y0, th.z0, bounds, activeTerrain, 0.22)
        const sy1 = resolveFloorSceneY(th.x1, th.y1, th.z1, bounds, activeTerrain, 0.06)
        const hDist = Math.hypot(sx1 - sx0, sz1 - sz0)
        const apexLift = Math.min(8.5, Math.max(1.4, hDist * 0.42))

        if (t <= th.tEnd && fCnt < MAX_THROW) {
          const dur = Math.max(0.05, th.tEnd - th.tStart)
          const u = Math.min(1, Math.max(0, (t - th.tStart) / dur))

          // Draw 10-segment ballistic parabola arc up to current flight / impact target
          const segs = 10
          for (let s = 0; s < segs && arcSegCnt < MAX_ARC_SEGS; s++) {
            const u0 = s / segs
            const u1 = (s + 1) / segs
            const p = arcSegCnt * 6
            arcPos[p] = sx0 + (sx1 - sx0) * u0
            arcPos[p + 1] = sy0 + (sy1 - sy0) * u0 + Math.sin(Math.PI * u0) * apexLift
            arcPos[p + 2] = sz0 + (sz1 - sz0) * u0
            arcPos[p + 3] = sx0 + (sx1 - sx0) * u1
            arcPos[p + 4] = sy0 + (sy1 - sy0) * u1 + Math.sin(Math.PI * u1) * apexLift
            arcPos[p + 5] = sz0 + (sz1 - sz0) * u1

            const bright = u1 <= u ? 0.95 : 0.32
            c1.copy(baseCol).multiplyScalar(bright)
            arcCol[p] = c1.r
            arcCol[p + 1] = c1.g
            arcCol[p + 2] = c1.b
            arcCol[p + 3] = c1.r
            arcCol[p + 4] = c1.g
            arcCol[p + 5] = c1.b
            arcSegCnt++
          }

          const px = sx0 + (sx1 - sx0) * u
          const py = sy0 + (sy1 - sy0) * u + Math.sin(Math.PI * u) * apexLift
          const pz = sz0 + (sz1 - sz0) * u
          const rad = Math.max(0.24, 2.2 * bounds.scaleXZ)
          dummy.position.set(px, py, pz)
          dummy.rotation.set(0, 0, 0)
          dummy.scale.setScalar(rad)
          dummy.updateMatrix()
          flightRef.current?.setMatrixAt(fCnt, dummy.matrix)
          c1.copy(isExp ? hot : ice)
          flightRef.current?.setColorAt(fCnt, c1)
          fCnt++
        } else if (t >= th.tEnd && bCnt < MAX_THROW) {
          const u = Math.min(1, Math.max(0, (t - th.tEnd) / THROWABLE_PULSE_DURATION))
          const expand = 1 - Math.pow(1 - u, 2.2)
          const maxR = (isUtil ? 9.5 : 12.0) * bounds.scaleXZ
          const r = Math.max(0.2, 0.25 + maxR * expand)
          dummy.position.set(sx1, sy1 + 0.04, sz1)
          dummy.rotation.set(-Math.PI / 2, 0, 0)
          dummy.scale.set(r, r, 1)
          dummy.updateMatrix()
          blastRef.current?.setMatrixAt(bCnt, dummy.matrix)
          const fade = Math.pow(1 - u, 1.5)
          c1.copy(isUtil ? ice : hot)
            .lerp(baseCol, Math.min(1, u * 1.4))
            .multiplyScalar(fade * (isUtil ? 1.0 : 1.4))
          blastRef.current?.setColorAt(bCnt, c1)
          bCnt++
        }
      }
    }
    sync(flightRef.current, fCnt)
    sync(blastRef.current, bCnt)
    geoms.arc.setDrawRange(0, arcSegCnt * 2)
    if (arcSegCnt > 0) {
      ;(geoms.arc.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true
      ;(geoms.arc.getAttribute('color') as THREE.BufferAttribute).needsUpdate = true
    }

    // 3. Gunfire / Headshot Tracers + Shield-hit Sparks + Reload/Revive markers
    let trCnt = 0
    let spkCnt = 0
    let relCnt = 0
    let revCnt = 0
    const trPos = (geoms.tracer.getAttribute('position') as THREE.BufferAttribute).array as Float32Array
    const trCol = (geoms.tracer.getAttribute('color') as THREE.BufferAttribute).array as Float32Array

    if (ly.tracers) {
      const minT = t - SHOT_WINDOW
      let lo = 0
      let hi = sortedShots.length
      while (lo < hi) {
        const mid = (lo + hi) >> 1
        if (sortedShots[mid].t < minT) lo = mid + 1
        else hi = mid
      }
      const chest = 1.15 * bounds.scaleY
      for (let i = lo; i < sortedShots.length; i++) {
        const s = sortedShots[i]
        if (s.t > t || trCnt >= MAX_SHOTS) break
        const life = Math.max(0, 1 - (t - s.t) / SHOT_WINDOW)
        const fade = life * life

        const [x1, , z1] = worldToScene({ x: s.x1, y: s.y1, z: s.z1 }, bounds)
        const [x2, , z2] = worldToScene({ x: s.x2, y: s.y2, z: s.z2 }, bounds)
        const y1 = resolveFloorSceneY(s.x1, s.y1 - 0.76, s.z1, bounds, activeTerrain, chest)
        const y2 = resolveFloorSceneY(s.x2, s.y2 - 0.76, s.z2, bounds, activeTerrain, chest)

        if (s.hs) {
          c1.copy(crimson).multiplyScalar(life * 1.7)
          c2.copy(hsTip).multiplyScalar(life * 2.0)
        } else {
          const tc = squadColors.get(pidToTeam.get(s.fromId) ?? -1) ?? amber
          c1.copy(tc).lerp(amber, 0.4).multiplyScalar(fade * 1.05)
          c2.copy(hot).multiplyScalar(fade * 1.25)
        }

        const p = trCnt * 6
        trPos[p] = x1
        trPos[p + 1] = y1
        trPos[p + 2] = z1
        trPos[p + 3] = x2
        trPos[p + 4] = y2
        trPos[p + 5] = z2
        trCol[p] = c1.r
        trCol[p + 1] = c1.g
        trCol[p + 2] = c1.b
        trCol[p + 3] = c2.r
        trCol[p + 4] = c2.g
        trCol[p + 5] = c2.b
        trCnt++

        // Shield-hit spark burst (0x02a8[12] ShieldDamageValue > 0)
        if ((s.shd ?? 0) > 0 && spkCnt < MAX_SPARKS) {
          const spkR = Math.max(0.22, (1.8 + (1 - life) * 2.4) * bounds.scaleXZ)
          dummy.position.set(x2, y2, z2)
          dummy.rotation.set(wallClock * 8 + i, wallClock * 6, 0)
          dummy.scale.setScalar(spkR)
          dummy.updateMatrix()
          sparkRef.current?.setMatrixAt(spkCnt, dummy.matrix)
          c1.copy(cyan).lerp(violet, 0.45).multiplyScalar(life * 1.6)
          sparkRef.current?.setColorAt(spkCnt, c1)
          spkCnt++
        }
      }

      // Reload indicators (spinning amber ring overhead during active reload window)
      for (let i = 0; i < reloadWindows.length; i++) {
        const rw = reloadWindows[i]
        if (rw.t0 > t) break
        if (t > rw.t1 || relCnt >= MAX_IND) continue
        const track = trajectories?.players[String(rw.playerId & 0xff)]
        const pose = samplePlayerPose(track, t)
        if (!pose) continue
        const [sx, , sz] = worldToScene({ x: pose.x, y: pose.y, z: pose.z }, bounds)
        const { footSceneY } = resolveGroundedFootSceneY(pose.x, pose.y, pose.z, bounds, activeTerrain)
        dummy.position.set(sx, footSceneY + 1.05, sz)
        dummy.rotation.set(-Math.PI / 2, 0, wallClock * 8)
        dummy.scale.setScalar(0.38)
        dummy.updateMatrix()
        reloadRef.current?.setMatrixAt(relCnt, dummy.matrix)
        reloadRef.current?.setColorAt(relCnt, amber)
        relCnt++
      }

      // Revive beacons (0x028c pulsing emerald ring)
      for (let i = 0; i < revives.length; i++) {
        const rv = revives[i]
        if (t < rv.t || t > rv.t + REVIVE_DURATION || revCnt >= MAX_IND) continue
        let wx = rv.x
        let wy = rv.y
        let wz = rv.z
        if (wx === undefined || wy === undefined || wz === undefined) {
          const pose = samplePlayerPose(trajectories?.players[String(rv.playerId & 0xff)], t)
          if (!pose) continue
          wx = pose.x
          wy = pose.y
          wz = pose.z
        }
        const [sx, , sz] = worldToScene({ x: wx, y: wy, z: wz }, bounds)
        const gy = resolveFloorSceneY(wx, wy - 0.76, wz, bounds, activeTerrain, 0.08)
        const u = (t - rv.t) / REVIVE_DURATION
        const r = 0.4 + u * 1.4
        dummy.position.set(sx, gy, sz)
        dummy.rotation.set(-Math.PI / 2, 0, 0)
        dummy.scale.set(r, r, 1)
        dummy.updateMatrix()
        reviveRef.current?.setMatrixAt(revCnt, dummy.matrix)
        c1.copy(emerald).multiplyScalar((1 - u) * 1.5)
        reviveRef.current?.setColorAt(revCnt, c1)
        revCnt++
      }
    }
    geoms.tracer.setDrawRange(0, trCnt * 2)
    if (trCnt > 0) {
      ;(geoms.tracer.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true
      ;(geoms.tracer.getAttribute('color') as THREE.BufferAttribute).needsUpdate = true
    }
    sync(sparkRef.current, spkCnt)
    sync(reloadRef.current, relCnt)
    sync(reviveRef.current, revCnt)

    // 4. Player Movement Trails (22-second sliding window in 1 draw call)
    let trailSegs = 0
    const tlPos = (geoms.trail.getAttribute('position') as THREE.BufferAttribute).array as Float32Array
    const tlCol = (geoms.trail.getAttribute('color') as THREE.BufferAttribute).array as Float32Array
    if (ly.trails && trajectories) {
      const minT = Math.max(0, t - 24)
      for (const p of Object.values(replay.players)) {
        const track = trajectories.players[String(p.playerId & 0xff)]
        if (!track || track.length < 2) continue
        const tc = squadColors.get(p.teamId) ?? cyan
        let lo = 0
        let hi = track.length
        while (lo < hi) {
          const mid = (lo + hi) >> 1
          if (track[mid][0] < minT) lo = mid + 1
          else hi = mid
        }
        let prev: [number, number, number, number] | null = null
        for (let k = Math.max(0, lo - 1); k < track.length; k += 2) {
          const s = track[k]
          if (s[0] > t || trailSegs >= MAX_TRAIL_SEGS) break
          const [sx, , sz] = worldToScene({ x: s[1], y: s[2], z: s[3] }, bounds)
          const { footSceneY } = resolveGroundedFootSceneY(s[1], s[2], s[3], bounds, activeTerrain)
          const sy = footSceneY + 0.08
          if (prev && s[0] - prev[3] <= 4.5 && Math.hypot(sx - prev[0], sz - prev[2]) < 10) {
            const fade = Math.max(0.18, 1 - (t - s[0]) / 24)
            const ptr = trailSegs * 6
            tlPos[ptr] = prev[0]
            tlPos[ptr + 1] = prev[1]
            tlPos[ptr + 2] = prev[2]
            tlPos[ptr + 3] = sx
            tlPos[ptr + 4] = sy
            tlPos[ptr + 5] = sz
            c1.copy(tc).multiplyScalar(fade)
            tlCol[ptr] = c1.r
            tlCol[ptr + 1] = c1.g
            tlCol[ptr + 2] = c1.b
            tlCol[ptr + 3] = c1.r
            tlCol[ptr + 4] = c1.g
            tlCol[ptr + 5] = c1.b
            trailSegs++
          }
          prev = [sx, sy, sz, s[0]]
        }
      }
    }
    geoms.trail.setDrawRange(0, trailSegs * 2)
    if (trailSegs > 0) {
      ;(geoms.trail.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true
      ;(geoms.trail.getAttribute('color') as THREE.BufferAttribute).needsUpdate = true
    }

    // 5. Airdrops, Landmines/Hazards & Barrel/Vehicle Explosions
    let adCnt = 0
    let mnCnt = 0
    let exCnt = 0
    if (ly.airdropsMines) {
      const crateS = Math.max(0.75, 4.0 * bounds.scaleXZ)
      const baseRingR = Math.max(1.1, 6.0 * bounds.scaleXZ)
      for (let i = 0; i < sortedAirdrops.length; i++) {
        const ad = sortedAirdrops[i]
        if (ad.t > t) break
        if (t > ad.t + AIRDROP_WINDOW || adCnt >= MAX_AIRDROPS) continue
        const elapsed = t - ad.t
        const dur = Math.max(1, ad.duration || 10)
        const dropU = Math.min(1, Math.max(0, elapsed / dur))
        const [sx, , sz] = worldToScene({ x: ad.x, y: ad.y, z: ad.z }, bounds)
        const gy = resolveFloorSceneY(ad.x, ad.y, ad.z, bounds, activeTerrain, 0.04)
        const crateY = gy + (1 - dropU) * AIRDROP_SKY_H + crateS * 0.5
        const col = ad.airdropType === 2 ? amber : cyan

        dummy.position.set(sx, crateY, sz)
        dummy.rotation.set(0, wallClock * 0.4 + i, 0)
        dummy.scale.setScalar(crateS)
        dummy.updateMatrix()
        crateRef.current?.setMatrixAt(adCnt, dummy.matrix)
        crateRef.current?.setColorAt(adCnt, col)

        const beamH = AIRDROP_SKY_H * (elapsed < dur ? 1 : Math.max(0.25, 1 - (elapsed - dur) / AIRDROP_WINDOW))
        dummy.position.set(sx, gy + beamH * 0.5, sz)
        dummy.rotation.set(0, 0, 0)
        dummy.scale.set(crateS * 0.7, beamH, crateS * 0.7)
        dummy.updateMatrix()
        beamRef.current?.setMatrixAt(adCnt, dummy.matrix)
        beamRef.current?.setColorAt(adCnt, col)

        const rPulse = baseRingR * (0.92 + 0.16 * Math.sin(wallClock * 4 + i))
        dummy.position.set(sx, gy + 0.03, sz)
        dummy.rotation.set(-Math.PI / 2, 0, 0)
        dummy.scale.set(rPulse, rPulse, 1)
        dummy.updateMatrix()
        dropRingRef.current?.setMatrixAt(adCnt, dummy.matrix)
        dropRingRef.current?.setColorAt(adCnt, col)
        adCnt++
      }

      // Landmine & explosive barrel hazard rings
      const mineBaseR = Math.max(0.28, 2.8 * bounds.scaleXZ)
      for (let i = 0; i < landmines.length; i++) {
        const mn = landmines[i]
        if (t < mn.t) continue
        if (mn.tEnd !== undefined && t > mn.tEnd) continue
        if (mnCnt >= MAX_MINES) break
        const [sx, , sz] = worldToScene({ x: mn.x, y: mn.y, z: mn.z }, bounds)
        const gy = resolveFloorSceneY(mn.x, mn.y, mn.z, bounds, activeTerrain, 0.05)
        const pulse = 0.88 + 0.22 * Math.sin(wallClock * 4.5 + i * 0.6)
        dummy.position.set(sx, gy, sz)
        dummy.rotation.set(-Math.PI / 2, 0, 0)
        dummy.scale.set(mineBaseR * pulse, mineBaseR * pulse, 1)
        dummy.updateMatrix()
        mineRef.current?.setMatrixAt(mnCnt, dummy.matrix)
        c1.copy(mineRed).multiplyScalar(0.85 + 0.25 * pulse)
        mineRef.current?.setColorAt(mnCnt, c1)
        mnCnt++
      }

      // Barrel (0x02cf) & Vehicle (0x02ab) explosions
      for (let i = 0; i < explosions.length; i++) {
        const ex = explosions[i]
        if (t < ex.t || t > ex.t + EXPLOSION_DURATION || exCnt >= MAX_EXP) continue
        const u = (t - ex.t) / EXPLOSION_DURATION
        const [sx, , sz] = worldToScene({ x: ex.x, y: ex.y, z: ex.z }, bounds)
        const gy = resolveFloorSceneY(ex.x, ex.y, ex.z, bounds, activeTerrain, 0.1)
        const maxM = ex.kind === 'vehicle' ? 14.0 : 8.5
        const rad = Math.max(0.3, (1.2 + maxM * (1 - Math.pow(1 - u, 2.4))) * bounds.scaleXZ)
        dummy.position.set(sx, gy + rad * 0.25, sz)
        dummy.rotation.set(0, 0, 0)
        dummy.scale.setScalar(rad)
        dummy.updateMatrix()
        expSphereRef.current?.setMatrixAt(exCnt, dummy.matrix)
        c1.copy(hot)
          .lerp(ex.kind === 'vehicle' ? crimson : orange, Math.min(1, u * 1.4))
          .multiplyScalar((1 - u) * 1.65)
        expSphereRef.current?.setColorAt(exCnt, c1)
        exCnt++
      }
    }
    sync(crateRef.current, adCnt)
    sync(beamRef.current, adCnt)
    sync(dropRingRef.current, adCnt)
    sync(mineRef.current, mnCnt)
    sync(expSphereRef.current, exCnt)

    // 6. Safe Zone Curtain & Rings (0x0275)
    const zn = evaluateZoneAtTime(trajectories?.zones, t)
    if (zn && zoneCurtainRef.current && zoneBlueRingRef.current && zoneWhiteRingRef.current) {
      const [bx, , bz] = worldToScene({ x: zn.bx, y: 0, z: zn.bz }, bounds)
      const br = Math.max(0.5, zn.br * bounds.scaleXZ)
      const baseFloor = activeTerrain
        ? Math.max(0.05, ((activeTerrain.minY - bounds.baseY) * bounds.scaleY) + TERRAIN_Y_OFFSET)
        : 0.05
      const wallH = 18

      zoneCurtainRef.current.visible = true
      zoneCurtainRef.current.position.set(bx, baseFloor + wallH * 0.5, bz)
      zoneCurtainRef.current.scale.set(br, wallH, br)

      zoneBlueRingRef.current.visible = true
      zoneBlueRingRef.current.position.set(bx, baseFloor + 0.35, bz)
      zoneBlueRingRef.current.scale.set(br, br, 1)

      if (zn.wr > 0.5) {
        const [wx, , wz] = worldToScene({ x: zn.wx, y: 0, z: zn.wz }, bounds)
        const wr = Math.max(0.4, zn.wr * bounds.scaleXZ)
        zoneWhiteRingRef.current.visible = true
        zoneWhiteRingRef.current.position.set(wx, baseFloor + 0.32, wz)
        zoneWhiteRingRef.current.scale.set(wr, wr, 1)
      } else {
        zoneWhiteRingRef.current.visible = false
      }
    } else {
      if (zoneCurtainRef.current) zoneCurtainRef.current.visible = false
      if (zoneBlueRingRef.current) zoneBlueRingRef.current.visible = false
      if (zoneWhiteRingRef.current) zoneWhiteRingRef.current.visible = false
    }
  })

  return (
    <group name="tactical-combat-layers">
      <instancedMesh ref={glooRef} args={[geoms.gloo, mats.gloo, MAX_GLOO]} frustumCulled={false} renderOrder={3} />
      <instancedMesh ref={shieldRef} args={[geoms.shield, mats.shield, MAX_SHIELD]} frustumCulled={false} renderOrder={3} />

      <lineSegments geometry={geoms.arc} material={mats.line} frustumCulled={false} renderOrder={4} />
      <instancedMesh ref={flightRef} args={[geoms.sphere, mats.additive, MAX_THROW]} frustumCulled={false} renderOrder={4} />
      <instancedMesh ref={blastRef} args={[geoms.ring, mats.additive, MAX_THROW]} frustumCulled={false} renderOrder={4} />

      <lineSegments geometry={geoms.tracer} material={mats.line} frustumCulled={false} renderOrder={5} />
      <instancedMesh ref={sparkRef} args={[geoms.spark, mats.additive, MAX_SPARKS]} frustumCulled={false} renderOrder={5} />
      <instancedMesh ref={reloadRef} args={[geoms.ring, mats.additive, MAX_IND]} frustumCulled={false} renderOrder={5} />
      <instancedMesh ref={reviveRef} args={[geoms.ring, mats.additive, MAX_IND]} frustumCulled={false} renderOrder={5} />

      <lineSegments geometry={geoms.trail} material={mats.trailLine} frustumCulled={false} renderOrder={2} />

      <instancedMesh ref={crateRef} args={[geoms.crate, mats.crate, MAX_AIRDROPS]} frustumCulled={false} renderOrder={4} />
      <instancedMesh ref={beamRef} args={[geoms.beam, mats.beam, MAX_AIRDROPS]} frustumCulled={false} renderOrder={3} />
      <instancedMesh ref={dropRingRef} args={[geoms.ring, mats.additive, MAX_AIRDROPS]} frustumCulled={false} renderOrder={3} />

      <instancedMesh ref={mineRef} args={[geoms.ring, mats.additive, MAX_MINES]} frustumCulled={false} renderOrder={3} />
      <instancedMesh ref={expSphereRef} args={[geoms.sphere, mats.additive, MAX_EXP]} frustumCulled={false} renderOrder={5} />

      <mesh ref={zoneCurtainRef} geometry={geoms.zoneCurtain} material={mats.blueCurtain} visible={false} renderOrder={2} />
      <mesh ref={zoneBlueRingRef} geometry={geoms.zoneRing} material={mats.blueRing} rotation={[-Math.PI / 2, 0, 0]} visible={false} renderOrder={3} />
      <mesh ref={zoneWhiteRingRef} geometry={geoms.zoneRing} material={mats.whiteRing} rotation={[-Math.PI / 2, 0, 0]} visible={false} renderOrder={3} />
    </group>
  )
}
