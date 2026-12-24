import { OrbitControls } from '@react-three/drei'
import { useFrame, useThree } from '@react-three/fiber'
import { useCallback, useEffect, useMemo, useRef } from 'react'
import * as THREE from 'three'
import type { OrbitControls as OrbitControlsImpl } from 'three-stdlib'
import type { CameraMode, OfflineTrajectories } from '../types/offline'
import type { ParsedReplay, TerrainGrid } from '../types/replay'
import { worldToScene } from '../utils/parseReplay'
import { evaluateZoneAtTime } from './CombatLayers'
import { resolveGroundedFootSceneY, samplePlayerPose } from './PlayerCharacters'
import { sampleTerrainSceneY } from './TerrainMesh'

export interface CameraRigProps {
  replay: ParsedReplay
  trajectories: OfflineTrajectories | null
  terrain: TerrainGrid | null
  time: number
  cameraMode: CameraMode
  spectatedId: number | null
  onSpectateChange: (playerId: number) => void
}

const TERRAIN_Y_OFFSET = -0.08
const CAM_MIN_CLEARANCE = 3.0
const TARGET_MIN_CLEARANCE = 1.0

/**
 * 3-Mode Tactical Camera Controller:
 * - `spectate`: Behind-shoulder follow camera locked onto `spectatedId` with smooth heading
 *   interpolation, automatic switch-to-killer on death, and strict terrain floor clamping.
 * - `drone`: Free 3D OrbitControls camera (touch orbit, two-finger pan & pinch zoom) with
 *   per-frame terrain collision clamping and maxPolarAngle = 0.46*PI (~83 deg) to prevent
 *   ever tilting or dipping underneath the terrain sheet.
 * - `map`: High top-down Tactical Map camera (`+Z` North-up, pan & pinch zoom, rotation locked).
 */
export function CameraRig({
  replay,
  trajectories,
  terrain,
  time,
  cameraMode,
  spectatedId,
  onSpectateChange,
}: CameraRigProps) {
  const { camera } = useThree()
  const controlsRef = useRef<OrbitControlsImpl | null>(null)

  const timeRef = useRef(time)
  timeRef.current = time
  const terrainRef = useRef(terrain)
  terrainRef.current = terrain

  const allPlayerIds = useMemo(
    () => Object.values(replay.players).map((p) => p.playerId),
    [replay.players],
  )

  const deathLookup = useMemo(() => {
    const map = new Map<number, { time: number; killerId: number | null }>()
    for (const d of replay.deaths) {
      const prev = map.get(d.victimId)
      if (!prev || d.time > prev.time) {
        map.set(d.victimId, { time: d.time, killerId: d.killerId })
      }
    }
    for (const d of trajectories?.deathsBin ?? []) {
      if (!map.has(d.victimId)) {
        map.set(d.victimId, { time: d.t, killerId: d.killerId })
      }
    }
    return map
  }, [replay.deaths, trajectories?.deathsBin])

  const getTerrainHeightAtScene = useCallback(
    (sceneX: number, sceneZ: number, probeRadius = 0): number => {
      const bounds = replay.bounds
      const activeTerrain = terrainRef.current
      const seaY = (0 - bounds.baseY) * bounds.scaleY + TERRAIN_Y_OFFSET
      if (!activeTerrain) return seaY

      const sampleAt = (sx: number, sz: number): number => {
        const wx = sx / bounds.scaleXZ + bounds.centerX
        const wz = sz / bounds.scaleXZ + bounds.centerZ
        const sy = sampleTerrainSceneY(activeTerrain, bounds, wx, wz)
        return sy !== null ? sy : seaY
      }

      let maxH = sampleAt(sceneX, sceneZ)
      if (probeRadius > 0) {
        maxH = Math.max(
          maxH,
          sampleAt(sceneX + probeRadius, sceneZ),
          sampleAt(sceneX - probeRadius, sceneZ),
          sampleAt(sceneX, sceneZ + probeRadius),
          sampleAt(sceneX, sceneZ - probeRadius),
        )
      }
      return maxH
    },
    [replay.bounds],
  )

  const smoothYawRef = useRef(0)
  const smoothTargetRef = useRef(new THREE.Vector3(0, 4, 0))
  const smoothCamPosRef = useRef(new THREE.Vector3(0, 56, -72))
  const lastAutoSwitchTimeRef = useRef(-999)
  const prevModeRef = useRef<CameraMode | null>(null)

  // Reposition camera cleanly above ground when entering Drone or Tactical Map mode
  useEffect(() => {
    if (prevModeRef.current === cameraMode) return
    prevModeRef.current = cameraMode
    const ctrl = controlsRef.current
    const zn = evaluateZoneAtTime(trajectories?.zones, timeRef.current)
    const [zx, , zz] = zn
      ? worldToScene({ x: zn.bx, y: 0, z: zn.bz }, replay.bounds)
      : ([0, 0, 0] as [number, number, number])

    const groundAtFocus = getTerrainHeightAtScene(zx, zz, 2.0)

    if (cameraMode === 'map') {
      camera.position.set(zx, Math.max(148, groundAtFocus + 130), zz - 0.01)
      camera.up.set(0, 0, 1)
      if (ctrl) {
        ctrl.target.set(zx, groundAtFocus + TARGET_MIN_CLEARANCE, zz)
        ctrl.update()
      }
    } else if (cameraMode === 'drone') {
      camera.up.set(0, 1, 0)
      const camZ = zz - 66
      const groundAtCam = getTerrainHeightAtScene(zx, camZ, 2.5)
      const spawnY = Math.max(groundAtCam + 42, groundAtFocus + 38, 48)
      camera.position.set(zx, spawnY, camZ)
      if (ctrl) {
        ctrl.target.set(zx, groundAtFocus + TARGET_MIN_CLEARANCE + 0.8, zz)
        ctrl.update()
      }
    } else {
      camera.up.set(0, 1, 0)
    }
  }, [cameraMode, camera, replay.bounds, trajectories?.zones, getTerrainHeightAtScene])

  useFrame((_, delta) => {
    // 1. Drone mode: strictly clamp orbit target & camera Y above terrain every frame
    if (cameraMode === 'drone') {
      const ctrl = controlsRef.current
      let clamped = false

      if (ctrl) {
        const minTargetY =
          getTerrainHeightAtScene(ctrl.target.x, ctrl.target.z, 1.0) + TARGET_MIN_CLEARANCE
        if (ctrl.target.y < minTargetY) {
          ctrl.target.y = minTargetY
          clamped = true
        }
      }

      const minCamY =
        getTerrainHeightAtScene(camera.position.x, camera.position.z, 2.2) + CAM_MIN_CLEARANCE
      if (camera.position.y < minCamY) {
        camera.position.y = minCamY
        clamped = true
      }

      if (clamped && ctrl) {
        ctrl.update()
        // Re-assert camera floor after OrbitControls damping step
        const recheckCamY =
          getTerrainHeightAtScene(camera.position.x, camera.position.z, 2.2) + CAM_MIN_CLEARANCE
        if (camera.position.y < recheckCamY) {
          camera.position.y = recheckCamY
        }
      }
      return
    }

    if (cameraMode !== 'spectate') return

    const t = timeRef.current
    const bounds = replay.bounds
    const activeTerrain = terrainRef.current

    const isPlayerAliveAt = (pid: number): boolean => {
      const track = trajectories?.players[String(pid & 0xff)]
      if (track) return samplePlayerPose(track, t) !== null
      const d = deathLookup.get(pid)
      return !d || t < d.time
    }

    // Auto-pick first alive player if none selected
    if (spectatedId === null) {
      const firstAlive = allPlayerIds.find((id) => isPlayerAliveAt(id)) ?? allPlayerIds[0]
      if (firstAlive !== undefined) onSpectateChange(firstAlive)
      return
    }

    const track = trajectories?.players[String(spectatedId & 0xff)]
    const pose = samplePlayerPose(track, t)

    // Auto-switch to killer (or alive squadmate / any alive player) on death
    if (!pose && Math.abs(t - lastAutoSwitchTimeRef.current) > 0.4) {
      const d = deathLookup.get(spectatedId)
      if (d && t >= d.time - 0.3) {
        lastAutoSwitchTimeRef.current = t
        if (d.killerId && d.killerId !== spectatedId && isPlayerAliveAt(d.killerId)) {
          onSpectateChange(d.killerId)
          return
        }
        const myTeam = replay.players[spectatedId]?.teamId
        const squadMate = allPlayerIds.find(
          (id) => id !== spectatedId && replay.players[id]?.teamId === myTeam && isPlayerAliveAt(id),
        )
        if (squadMate !== undefined) {
          onSpectateChange(squadMate)
          return
        }
        const anyAlive = allPlayerIds.find((id) => id !== spectatedId && isPlayerAliveAt(id))
        if (anyAlive !== undefined) {
          onSpectateChange(anyAlive)
          return
        }
      }
    }

    if (!pose) return

    const [sx, , sz] = worldToScene({ x: pose.x, y: pose.y, z: pose.z }, bounds)
    const { footSceneY } = resolveGroundedFootSceneY(
      pose.x,
      pose.y,
      pose.z,
      bounds,
      activeTerrain,
    )

    // Smooth behind-shoulder yaw from player velocity (or keep steady when standing)
    if (pose.speed > 0.8) {
      const targetYaw = Math.atan2(pose.vx, pose.vz)
      let diff = targetYaw - smoothYawRef.current
      while (diff > Math.PI) diff -= Math.PI * 2
      while (diff < -Math.PI) diff += Math.PI * 2
      smoothYawRef.current += diff * Math.min(1, delta * 5.5)
    }

    const yaw = smoothYawRef.current
    const shoulderDist = 4.6
    const shoulderHeight = 3.2
    const lookAhead = 2.4
    const rightOff = 0.45

    const desiredPosX = sx - Math.sin(yaw) * shoulderDist + Math.cos(yaw) * rightOff
    const desiredPosZ = sz - Math.cos(yaw) * shoulderDist - Math.sin(yaw) * rightOff
    const camMinGroundY = getTerrainHeightAtScene(desiredPosX, desiredPosZ, 1.5) + CAM_MIN_CLEARANCE
    const desiredPosY = Math.max(footSceneY + shoulderHeight, camMinGroundY)

    const desiredLookX = sx + Math.sin(yaw) * lookAhead
    const desiredLookZ = sz + Math.cos(yaw) * lookAhead
    const lookMinGroundY =
      getTerrainHeightAtScene(desiredLookX, desiredLookZ, 0.5) + TARGET_MIN_CLEARANCE
    const desiredLookY = Math.max(footSceneY + 1.0, lookMinGroundY)

    const lerpA = 1 - Math.exp(-delta * 8.5)
    smoothCamPosRef.current.x += (desiredPosX - smoothCamPosRef.current.x) * lerpA
    smoothCamPosRef.current.y += (desiredPosY - smoothCamPosRef.current.y) * lerpA
    smoothCamPosRef.current.z += (desiredPosZ - smoothCamPosRef.current.z) * lerpA

    // Strictly clamp interpolated camera position above terrain every single frame
    const finalCamMinY =
      getTerrainHeightAtScene(smoothCamPosRef.current.x, smoothCamPosRef.current.z, 1.5) +
      CAM_MIN_CLEARANCE
    if (smoothCamPosRef.current.y < finalCamMinY) {
      smoothCamPosRef.current.y = finalCamMinY
    }

    smoothTargetRef.current.x += (desiredLookX - smoothTargetRef.current.x) * lerpA
    smoothTargetRef.current.y += (desiredLookY - smoothTargetRef.current.y) * lerpA
    smoothTargetRef.current.z += (desiredLookZ - smoothTargetRef.current.z) * lerpA

    const finalTargetMinY =
      getTerrainHeightAtScene(smoothTargetRef.current.x, smoothTargetRef.current.z, 0.5) +
      TARGET_MIN_CLEARANCE
    if (smoothTargetRef.current.y < finalTargetMinY) {
      smoothTargetRef.current.y = finalTargetMinY
    }

    camera.up.set(0, 1, 0)
    camera.position.copy(smoothCamPosRef.current)
    camera.lookAt(smoothTargetRef.current)
  })

  if (cameraMode === 'spectate') {
    return null
  }

  return (
    <OrbitControls
      ref={controlsRef}
      makeDefault
      enableDamping
      dampingFactor={0.08}
      enableRotate={cameraMode === 'drone'}
      enablePan
      enableZoom
      screenSpacePanning={cameraMode === 'map'}
      minDistance={4}
      maxDistance={230}
      maxPolarAngle={cameraMode === 'map' ? 0.02 : Math.PI * 0.46}
      minPolarAngle={cameraMode === 'map' ? 0 : 0.08}
    />
  )
}
