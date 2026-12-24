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

  const footSceneY = Math.max(
    0.02,
    (footWorldY - bounds.baseY) * bounds.scaleY + TERRAIN_Y_OFFSET,
  )
  return { footSceneY, heightAboveTerrainM }
}

interface PlayerDescriptor {
  playerId: number
  slot: string
  name: string
  teamId: number
  color: THREE.Color
  fallbackDeathTime: number | null
  fallbackDeathPos: { x: number; y: number; z: number } | null
}

/**
 * 60 Articulated Low-Poly Tactical Humanoids rendered via InstancedMesh (~9 draw calls total):
 * - Head/helmet, torso/vest, 2 shoulder-pivoted arms, 2 hip-pivoted legs
 * - Procedural running stride, aiming pose + barrel muzzle flash on 0x02a8
 * - Knocked crawl/kneel pose (rec[13]==8 / 0x028b)
 * - Healing aura ring (0x02a8 IsHealing==1)
 * - Parachute dome canopy during early drop
 * - Squad-colored death loot box after elimination
 * - Smart distance LOD (collapses limbs beyond 42 scene units / in Tactical Map view)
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
        color: new THREE.Color(colHex),
        fallbackDeathTime: d?.time ?? null,
        fallbackDeathPos: d?.pos ?? null,
      })
    }
    return list.slice(0, MAX_PLAYERS)
  }, [replay.players, replay.squads, replay.deaths])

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

  // Remember each player's last valid heading so idle players don't snap to 0 rad
  const lastYawRef = useRef<Float32Array>(new Float32Array(MAX_PLAYERS))
  const instanceToPlayerIdRef = useRef<number[]>([])

  // Articulated limb geometries (pivoted at shoulder/hip in normalized 1-unit height character space)
  const geoms = useMemo(() => {
    const head = new THREE.BoxGeometry(0.24, 0.24, 0.24)
    const torso = new THREE.BoxGeometry(0.36, 0.46, 0.22)

    const arm = new THREE.BoxGeometry(0.12, 0.42, 0.12)
    arm.translate(0, -0.19, 0) // pivot at top shoulder joint

    const leg = new THREE.BoxGeometry(0.14, 0.46, 0.15)
    leg.translate(0, -0.23, 0) // pivot at top hip joint

    const muzzle = new THREE.OctahedronGeometry(0.18, 0)
    const aura = new THREE.RingGeometry(0.45, 0.66, 20)
    const chute = new THREE.CylinderGeometry(0.85, 0.15, 0.42, 10, 1, true)
    const lootBox = new THREE.BoxGeometry(0.62, 0.36, 0.46)
    const specRing = new THREE.RingGeometry(0.68, 0.92, 24)

    return { head, torso, arm, leg, muzzle, aura, chute, lootBox, specRing }
  }, [])

  useEffect(() => {
    return () => {
      Object.values(geoms).forEach((g) => g.dispose())
    }
  }, [geoms])

  const mats = useMemo(() => {
    const body = new THREE.MeshStandardMaterial({
      color: '#ffffff',
      roughness: 0.45,
      metalness: 0.15,
      flatShading: true,
    })
    const limb = new THREE.MeshStandardMaterial({
      color: '#cbd5e1',
      roughness: 0.55,
      metalness: 0.1,
      flatShading: true,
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
      opacity: 0.85,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
      toneMapped: false,
    })
    const chute = new THREE.MeshStandardMaterial({
      color: '#ffffff',
      roughness: 0.5,
      side: THREE.DoubleSide,
      flatShading: true,
    })
    const loot = new THREE.MeshStandardMaterial({
      color: '#ffffff',
      roughness: 0.4,
      metalness: 0.25,
      flatShading: true,
    })
    const spec = new THREE.MeshBasicMaterial({
      color: '#f59e0b',
      transparent: true,
      opacity: 0.95,
      side: THREE.DoubleSide,
      depthWrite: false,
      toneMapped: false,
    })
    return { body, limb, muzzle, aura, chute, loot, spec }
  }, [])

  useEffect(() => {
    return () => {
      Object.values(mats).forEach((m) => m.dispose())
    }
  }, [mats])

  const headRef = useRef<THREE.InstancedMesh | null>(null)
  const torsoRef = useRef<THREE.InstancedMesh | null>(null)
  const armLRef = useRef<THREE.InstancedMesh | null>(null)
  const armRRef = useRef<THREE.InstancedMesh | null>(null)
  const legLRef = useRef<THREE.InstancedMesh | null>(null)
  const legRRef = useRef<THREE.InstancedMesh | null>(null)
  const muzzleRef = useRef<THREE.InstancedMesh | null>(null)
  const auraRef = useRef<THREE.InstancedMesh | null>(null)
  const chuteRef = useRef<THREE.InstancedMesh | null>(null)
  const lootRef = useRef<THREE.InstancedMesh | null>(null)
  const specRingRef = useRef<THREE.Mesh | null>(null)

  const scratch = useMemo(
    () => ({
      rootMat: new THREE.Matrix4(),
      partMat: new THREE.Matrix4(),
      pos: new THREE.Vector3(),
      quat: new THREE.Quaternion(),
      scale: new THREE.Vector3(),
      euler: new THREE.Euler(),
      color: new THREE.Color(),
      knockTint: new THREE.Color('#ef4444'),
      helmetLight: new THREE.Color('#f8fafc'),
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
      armLRef.current,
      armRRef.current,
      legLRef.current,
      legRRef.current,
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
    const armLM = armLRef.current
    const armRM = armRRef.current
    const legLM = legLRef.current
    const legRM = legRRef.current
    const muzzleM = muzzleRef.current
    const auraM = auraRef.current
    const chuteM = chuteRef.current
    const lootM = lootRef.current
    if (!headM || !torsoM || !armLM || !armRM || !legLM || !legRM || !muzzleM || !auraM || !chuteM || !lootM) {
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
    let muzzleCount = 0
    let auraCount = 0
    let chuteCount = 0
    let lootCount = 0
    let specFound = false

    const idMap = instanceToPlayerIdRef.current
    idMap.length = 0

    const {
      rootMat,
      partMat,
      pos,
      quat,
      scale,
      euler,
      color,
      knockTint,
      helmetLight,
      hotFlash,
      hsFlash,
      healCol,
    } = scratch

    for (let i = 0; i < playersList.length; i++) {
      const pd = playersList[i]
      const track = trajectories?.players[pd.slot]
      const pose = samplePlayerPose(track, t)

      if (!pose) {
        // If player has died by time t, render squad-colored loot box grounded at death spot
        if (pd.fallbackDeathTime !== null && t >= pd.fallbackDeathTime && pd.fallbackDeathPos) {
          const dp = pd.fallbackDeathPos
          const [sx, , sz] = worldToScene(dp, bounds)
          const { footSceneY } = resolveGroundedFootSceneY(dp.x, dp.y, dp.z, bounds, activeTerrain)
          const boxS = Math.max(0.45, 3.2 * bounds.scaleXZ)
          pos.set(sx, footSceneY + boxS * 0.2, sz)
          euler.set(0, (i * 1.17) % Math.PI, 0)
          quat.setFromEuler(euler)
          scale.set(boxS, boxS, boxS)
          partMat.compose(pos, quat, scale)
          lootM.setMatrixAt(lootCount, partMat)
          lootM.setColorAt(lootCount, pd.color)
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

      // Compute camera distance for adaptive tactical readability & distance LOD
      const camDist = Math.hypot(
        camera.position.x - sx,
        camera.position.y - footSceneY,
        camera.position.z - sz,
      )
      // Close spectate (~3 scene units) -> realistic ~0.42 scene height (~3m);
      // Mid/far drone -> scales gently up to 1.35 scene units so squads pop on mobile screens
      const distBoost = Math.min(1, Math.max(0, (camDist - 4) / 36))
      const charH = isMapCam ? 1.45 : 0.44 + distBoost * 0.88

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

      // Resolve facing yaw: prioritize active shot target -> movement velocity -> cached yaw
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

      // Root character transform at player's grounded feet
      pos.set(sx, footSceneY, sz)
      euler.set(0, yaw, 0)
      quat.setFromEuler(euler)
      scale.set(charH, charH, charH)
      rootMat.compose(pos, quat, scale)

      // Spectated player highlight ring
      if (specId === pd.playerId && specRingRef.current) {
        specFound = true
        const pulse = 1 + 0.14 * Math.sin(wallClock * 6)
        specRingRef.current.visible = true
        specRingRef.current.position.set(sx, footSceneY + 0.04, sz)
        specRingRef.current.scale.setScalar(charH * 1.15 * pulse)
      }

      // Torso (crawling leans forward & drops close to floor)
      const stridePhase = t * 9.5 + i * 0.7
      const runAmp = Math.min(1, pose.speed / 5.5)
      const bob = isKnocked || isParachuting ? 0 : Math.abs(Math.sin(stridePhase)) * 0.045 * runAmp

      if (isKnocked) {
        pos.set(0, 0.34, 0.05)
        euler.set(1.05, 0, 0) // pitched forward crawling
      } else {
        pos.set(0, 0.66 + bob, 0)
        euler.set(runAmp * 0.12, 0, 0)
      }
      quat.setFromEuler(euler)
      scale.set(1, 1, 1)
      partMat.compose(pos, quat, scale).premultiply(rootMat)
      torsoM.setMatrixAt(bodyCount, partMat)
      color.copy(pd.color)
      if (isKnocked) color.lerp(knockTint, 0.45 + 0.25 * Math.sin(wallClock * 7))
      torsoM.setColorAt(bodyCount, color)

      // Head / Helmet
      if (isKnocked) {
        pos.set(0, 0.46, 0.28)
        euler.set(0.35, 0, 0)
      } else {
        pos.set(0, 1.03 + bob, 0)
        euler.set(0, 0, 0)
      }
      quat.setFromEuler(euler)
      partMat.compose(pos, quat, scale).premultiply(rootMat)
      headM.setMatrixAt(bodyCount, partMat)
      color.copy(pd.color).lerp(helmetLight, 0.32)
      headM.setColorAt(bodyCount, color)

      idMap.push(pd.playerId)
      bodyCount++

      // Articulated limbs (culled cleanly at far LOD distance)
      if (showLimbs) {
        const swing = Math.sin(stridePhase) * 0.72 * runAmp
        const crawl = Math.sin(t * 5.0 + i) * 0.35

        // Left & Right Arms
        if (isKnocked) {
          pos.set(-0.24, 0.38, 0.18)
          euler.set(-0.55 + crawl, 0, 0)
          quat.setFromEuler(euler)
          partMat.compose(pos, quat, scale).premultiply(rootMat)
          armLM.setMatrixAt(limbCount, partMat)

          pos.set(0.24, 0.38, 0.18)
          euler.set(-0.55 - crawl, 0, 0)
          quat.setFromEuler(euler)
          partMat.compose(pos, quat, scale).premultiply(rootMat)
          armRM.setMatrixAt(limbCount, partMat)
        } else if (activeShot) {
          // Rifle aiming pose: both arms raised forward (+Z)
          pos.set(-0.22, 0.84 + bob, 0.04)
          euler.set(-1.38, 0.22, 0)
          quat.setFromEuler(euler)
          partMat.compose(pos, quat, scale).premultiply(rootMat)
          armLM.setMatrixAt(limbCount, partMat)

          pos.set(0.22, 0.84 + bob, 0.04)
          euler.set(-1.45, -0.15, 0)
          quat.setFromEuler(euler)
          partMat.compose(pos, quat, scale).premultiply(rootMat)
          armRM.setMatrixAt(limbCount, partMat)
        } else if (isParachuting) {
          // Holding parachute risers overhead
          pos.set(-0.24, 0.86, 0)
          euler.set(-2.5, 0, -0.2)
          quat.setFromEuler(euler)
          partMat.compose(pos, quat, scale).premultiply(rootMat)
          armLM.setMatrixAt(limbCount, partMat)

          pos.set(0.24, 0.86, 0)
          euler.set(-2.5, 0, 0.2)
          quat.setFromEuler(euler)
          partMat.compose(pos, quat, scale).premultiply(rootMat)
          armRM.setMatrixAt(limbCount, partMat)
        } else {
          pos.set(-0.25, 0.85 + bob, 0)
          euler.set(swing, 0, 0.08)
          quat.setFromEuler(euler)
          partMat.compose(pos, quat, scale).premultiply(rootMat)
          armLM.setMatrixAt(limbCount, partMat)

          pos.set(0.25, 0.85 + bob, 0)
          euler.set(-swing, 0, -0.08)
          quat.setFromEuler(euler)
          partMat.compose(pos, quat, scale).premultiply(rootMat)
          armRM.setMatrixAt(limbCount, partMat)
        }

        // Left & Right Legs
        if (isKnocked) {
          pos.set(-0.12, 0.22, -0.14)
          euler.set(1.32 - crawl * 0.5, 0, 0)
          quat.setFromEuler(euler)
          partMat.compose(pos, quat, scale).premultiply(rootMat)
          legLM.setMatrixAt(limbCount, partMat)

          pos.set(0.12, 0.22, -0.14)
          euler.set(1.32 + crawl * 0.5, 0, 0)
          quat.setFromEuler(euler)
          partMat.compose(pos, quat, scale).premultiply(rootMat)
          legRM.setMatrixAt(limbCount, partMat)
        } else {
          pos.set(-0.11, 0.46 + bob, 0)
          euler.set(-swing, 0, 0)
          quat.setFromEuler(euler)
          partMat.compose(pos, quat, scale).premultiply(rootMat)
          legLM.setMatrixAt(limbCount, partMat)

          pos.set(0.11, 0.46 + bob, 0)
          euler.set(swing, 0, 0)
          quat.setFromEuler(euler)
          partMat.compose(pos, quat, scale).premultiply(rootMat)
          legRM.setMatrixAt(limbCount, partMat)
        }

        armLM.setColorAt(limbCount, pd.color)
        armRM.setColorAt(limbCount, pd.color)
        legLM.setColorAt(limbCount, pd.color)
        legRM.setColorAt(limbCount, pd.color)
        limbCount++
      }

      // Muzzle flash burst at weapon barrel tip
      if (activeShot && activeShot.age <= 0.18) {
        const flashS = (1 - activeShot.age / 0.18) * 1.35 + 0.4
        pos.set(0, 0.84, 0.58)
        euler.set(0, wallClock * 12, 0)
        quat.setFromEuler(euler)
        scale.set(flashS, flashS, flashS * 1.6)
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
          scale.setScalar(charH * 1.1 * pulse)
          partMat.compose(pos, quat, scale)
          auraM.setMatrixAt(auraCount, partMat)
          auraM.setColorAt(auraCount, healCol)
          auraCount++
        }
      }

      // Parachute canopy dome overhead during early drop
      if (isParachuting) {
        pos.set(0, 1.95, 0)
        euler.set(Math.sin(wallClock * 2.2 + i) * 0.12, 0, Math.cos(wallClock * 1.8 + i) * 0.12)
        quat.setFromEuler(euler)
        scale.set(1.35, 1.1, 1.35)
        partMat.compose(pos, quat, scale).premultiply(rootMat)
        chuteM.setMatrixAt(chuteCount, partMat)
        chuteM.setColorAt(chuteCount, pd.color)
        chuteCount++
      }
    }

    if (!specFound && specRingRef.current) {
      specRingRef.current.visible = false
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
    syncMesh(armLM, limbCount)
    syncMesh(armRM, limbCount)
    syncMesh(legLM, limbCount)
    syncMesh(legRM, limbCount)
    syncMesh(muzzleM, muzzleCount)
    syncMesh(auraM, auraCount)
    syncMesh(chuteM, chuteCount)
    syncMesh(lootM, lootCount)
  })

  return (
    <group name="tactical-player-characters">
      <instancedMesh
        ref={torsoRef}
        args={[geoms.torso, mats.body, MAX_PLAYERS]}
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
      <instancedMesh ref={headRef} args={[geoms.head, mats.body, MAX_PLAYERS]} frustumCulled={false} />
      <instancedMesh ref={armLRef} args={[geoms.arm, mats.limb, MAX_PLAYERS]} frustumCulled={false} />
      <instancedMesh ref={armRRef} args={[geoms.arm, mats.limb, MAX_PLAYERS]} frustumCulled={false} />
      <instancedMesh ref={legLRef} args={[geoms.leg, mats.limb, MAX_PLAYERS]} frustumCulled={false} />
      <instancedMesh ref={legRRef} args={[geoms.leg, mats.limb, MAX_PLAYERS]} frustumCulled={false} />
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

      <mesh ref={specRingRef} geometry={geoms.specRing} material={mats.spec} rotation={[-Math.PI / 2, 0, 0]} visible={false} renderOrder={5} />
    </group>
  )
}
