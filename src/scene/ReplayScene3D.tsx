import { Canvas, useThree } from '@react-three/fiber'
import { useEffect, useMemo, useState } from 'react'
import * as THREE from 'three'
import type { ReplayScene3DProps } from '../types/offline'
import type { MapOverlayConfig, MapPoi, TerrainGrid } from '../types/replay'
import { CameraRig } from './CameraRig'
import { CombatLayers } from './CombatLayers'
import { HeatmapOverlay } from './HeatmapOverlay'
import { PlayerCharacters } from './PlayerCharacters'
import { PoiLabels } from './PoiLabels'
import { RealBuildingsLayer } from './RealBuildingsLayer'
import { TerrainMesh } from './TerrainMesh'

const DEFAULT_SOLARA_CONFIG: MapOverlayConfig = {
  enabled: true,
  url: './maps/solarus.png',
  minX: -710,
  maxX: 770,
  minZ: -710,
  maxZ: 770,
  opacity: 0.76,
  rotation: 0,
}

/** Ensures full WebGL GPU context + buffer disposal when exiting Back to Hub on Android. */
function WebGLDisposeOnUnmount() {
  const { gl, scene } = useThree()
  useEffect(() => {
    return () => {
      scene.traverse((obj) => {
        const mesh = obj as THREE.Mesh
        mesh.geometry?.dispose?.()
        const mat = mesh.material
        if (Array.isArray(mat)) mat.forEach((m) => m?.dispose?.())
        else mat?.dispose?.()
      })
      gl.renderLists?.dispose?.()
      gl.dispose()
      try {
        gl.forceContextLoss()
      } catch {
        // Ignore if browser already lost context
      }
    }
  }, [gl, scene])
  return null
}

/**
 * Standalone Offline 3D Tactical Scene for Android (`./maps/...` local APK assets only).
 */
export function ReplayScene3D({
  replay,
  trajectories,
  time,
  cameraMode,
  buildingMode,
  layers,
  spectatedId,
  onSpectateChange,
}: ReplayScene3DProps) {
  const [realTerrain, setRealTerrain] = useState<TerrainGrid | null>(null)
  const [mapConfig, setMapConfig] = useState<MapOverlayConfig>(DEFAULT_SOLARA_CONFIG)
  const [pois, setPois] = useState<MapPoi[]>([])

  // Load real 128x128 Solara Unity heightmap, map drape config, and official POIs from local assets
  useEffect(() => {
    let cancelled = false

    fetch('./maps/solara_real_heightmap.json')
      .then((r) => (r.ok ? r.json() : null))
      .then((data: TerrainGrid | null) => {
        if (!cancelled && data && Array.isArray(data.heights)) {
          setRealTerrain(data)
        }
      })
      .catch(() => {})

    fetch('./maps/config.json')
      .then((r) => (r.ok ? r.json() : null))
      .then((cfg: MapOverlayConfig | null) => {
        if (!cancelled && cfg && typeof cfg.url === 'string') {
          setMapConfig({
            ...cfg,
            url: cfg.url.startsWith('./') ? cfg.url : './maps/solarus.png',
          })
        }
      })
      .catch(() => {})

    fetch('./maps/solarus_pois.json')
      .then((r) => (r.ok ? r.json() : null))
      .then((list: MapPoi[] | null) => {
        if (!cancelled && Array.isArray(list)) {
          setPois(list)
        }
      })
      .catch(() => {})

    return () => {
      cancelled = true
    }
  }, [])

  const isSolara = useMemo(() => {
    const mk = trajectories?.mapKey?.toLowerCase()
    const mid = trajectories?.mapId ?? replay.metadata.mapId
    if (mk && mk !== 'solarus') return false
    if (mid !== null && mid !== undefined && mid !== 29) return false
    return true
  }, [trajectories?.mapKey, trajectories?.mapId, replay.metadata.mapId])

  const activeTerrain: TerrainGrid | null = useMemo(() => {
    if (isSolara && realTerrain) return realTerrain
    return trajectories?.terrain ?? realTerrain ?? null
  }, [isSolara, realTerrain, trajectories?.terrain])

  return (
    <div className="w-full h-full relative bg-[#05080f]">
      <Canvas
        dpr={[1, 1.75]}
        gl={{
          antialias: true,
          powerPreference: 'high-performance',
          alpha: false,
          stencil: false,
        }}
        camera={{ position: [0, 58, -78], fov: 52, near: 0.12, far: 650 }}
      >
        <color attach="background" args={['#05080f']} />
        <fog attach="fog" args={['#05080f', 190, 420]} />

        <ambientLight intensity={0.75} />
        <hemisphereLight args={['#bae6fd', '#0f172a', 0.65]} />
        <directionalLight position={[65, 110, 55]} intensity={1.15} color="#f8fafc" />

        {activeTerrain && (
          <TerrainMesh
            terrain={activeTerrain}
            bounds={replay.bounds}
            mapConfig={isSolara ? mapConfig : null}
            showContours
          />
        )}

        {isSolara && (
          <RealBuildingsLayer
            url="./maps/solara_real_buildings.glb"
            bounds={replay.bounds}
            mode={buildingMode}
          />
        )}

        {layers.heatmap && (
          <HeatmapOverlay
            mode="clashes"
            bounds={replay.bounds}
            terrain={activeTerrain}
            showTerrain={Boolean(activeTerrain)}
            replay={replay}
            trajectories={trajectories}
            isolatedTeamId={null}
          />
        )}

        {pois.length > 0 && (
          <PoiLabels pois={pois} bounds={replay.bounds} terrain={activeTerrain} />
        )}

        <PlayerCharacters
          replay={replay}
          trajectories={trajectories}
          terrain={activeTerrain}
          time={time}
          cameraMode={cameraMode}
          spectatedId={spectatedId}
          onSpectateChange={onSpectateChange}
        />

        <CombatLayers
          replay={replay}
          trajectories={trajectories}
          terrain={activeTerrain}
          time={time}
          layers={layers}
        />

        <CameraRig
          replay={replay}
          trajectories={trajectories}
          terrain={activeTerrain}
          time={time}
          cameraMode={cameraMode}
          spectatedId={spectatedId}
          onSpectateChange={onSpectateChange}
        />

        <WebGLDisposeOnUnmount />
      </Canvas>
    </div>
  )
}

export default ReplayScene3D
