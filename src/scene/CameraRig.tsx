import { OrbitControls } from '@react-three/drei'
import { useFrame, useThree } from '@react-three/fiber'
import { useEffect, useMemo, useRef } from 'react'
import * as THREE from 'three'
import type { OrbitControls as OrbitControlsImpl } from 'three-stdlib'
import type { CameraMode, OfflineTrajectories } from '../types/offline'
import type { ParsedReplay, TerrainGrid } from '../types/replay'
import { worldToScene } from '../utils/parseReplay'
import { evaluateZoneAtTime } from './CombatLayers'
import { resolveGroundedFootSceneY, samplePlayerPose } from './PlayerCharacters'

export interface CameraRigProps {
  replay: ParsedReplay
  trajectories: OfflineTrajectories | null
  terrain: TerrainGrid | null
  time: number
  cameraMode: CameraMode
  spectatedId: number | null
  onSpectateChange: (playerId: number) => void
}

/**
 * 3-Mode Tactical Camera Controller:
 * - `spectate`: Behind-shoulder follow camera locked onto `spectatedId` with smooth heading
 *   interpolation and automatic switch-to-killer (or alive teammate / nearest alive player) on death.
 * - `drone`: Free 3D OrbitControls camera (touch orbit, two-finger pan & pinch zoom).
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

  const smoothYawRef = useRef(0)
  const smoothTargetRef = useRef(new THREE.Vector3(0, 1, 0))
  const smoothCamPosRef = useRef(new THREE.Vector3(0, 55, 85))
  const lastAutoSwitchTimeRef = useRef(-999)
  const prevModeRef = useRef<CameraMode | null>(null)

  // Reposition camera cleanly when entering Drone or Tactical Map mode
  useEffect(() => {
    if (prevModeRef.current === cameraMode) return
    prevModeRef.current = cameraMode
    const ctrl = controlsRef.current
    const zn = evaluateZoneAtTime(trajectories?.zones, timeRef.current)
    const [zx, , zz] = zn
      ? worldToScene({ x: zn.bx, y: 0, z: zn.bz }, replay.bounds)
      : ([0, 0, 0] as [number, number, number])

    if (cameraMode === 'map') {
      camera.position.set(zx, 148, zz - 0.01)
      camera.up.set(0, 0, 1)
      if (ctrl) {
        ctrl.target.set(zx, 0, zz)
        ctrl.update()
      }
    } else if (cameraMode === 'drone') {
      camera.up.set(0, 1, 0)
      if (camera.position.y > 125 || camera.position.y < 3) {
        camera.position.set(zx, 58, zz - 78)
      }
      if (ctrl) {
        ctrl.target.set(zx, 1, zz)
        ctrl.update()
      }
    } else {
      camera.up.set(0, 1, 0)
    }
  }, [cameraMode, camera, replay.bounds, trajectories?.zones])

  useFrame((_, delta) => {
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
    const shoulderDist = 3.8
    const shoulderHeight = 2.05
    const lookAhead = 2.2
    const rightOff = 0.42

    const desiredPosX = sx - Math.sin(yaw) * shoulderDist + Math.cos(yaw) * rightOff
    const desiredPosZ = sz - Math.cos(yaw) * shoulderDist - Math.sin(yaw) * rightOff
    let desiredPosY = footSceneY + shoulderHeight

    // Prevent behind-shoulder camera from dipping underneath Solara hills
    if (activeTerrain) {
      const camWorldX = desiredPosX / bounds.scaleXZ + bounds.centerX
      const camWorldZ = desiredPosZ / bounds.scaleXZ + bounds.centerZ
      const { footSceneY: camGroundY } = resolveGroundedFootSceneY(
        camWorldX,
        bounds.baseY,
        camWorldZ,
        bounds,
        activeTerrain,
      )
      desiredPosY = Math.max(desiredPosY, camGroundY + 0.85)
    }

    const desiredLookX = sx + Math.sin(yaw) * lookAhead
    const desiredLookY = footSceneY + 0.55
    const desiredLookZ = sz + Math.cos(yaw) * lookAhead

    const lerpA = 1 - Math.exp(-delta * 8.5)
    // Zero-allocation manual lerp
    smoothCamPosRef.current.x += (desiredPosX - smoothCamPosRef.current.x) * lerpA
    smoothCamPosRef.current.y += (desiredPosY - smoothCamPosRef.current.y) * lerpA
    smoothCamPosRef.current.z += (desiredPosZ - smoothCamPosRef.current.z) * lerpA

    smoothTargetRef.current.x += (desiredLookX - smoothTargetRef.current.x) * lerpA
    smoothTargetRef.current.y += (desiredLookY - smoothTargetRef.current.y) * lerpA
    smoothTargetRef.current.z += (desiredLookZ - smoothTargetRef.current.z) * lerpA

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
      minDistance={3}
      maxDistance={230}
      maxPolarAngle={cameraMode === 'map' ? 0.02 : Math.PI * 0.485}
      minPolarAngle={cameraMode === 'map' ? 0 : 0.08}
    />
  )
}
