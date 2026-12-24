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
  opacity: 0.94,
  rotation: 0,
}

const SKY_VERTEX_SHADER = /* glsl */ `
  varying vec3 vDir;
  void main() {
    vDir = normalize(position);
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`

const SKY_FRAGMENT_SHADER = /* glsl */ `
  uniform vec3 uSunDir;
  varying vec3 vDir;

  float hash21(vec2 p) {
    p = fract(p * vec2(123.34, 456.21));
    p += dot(p, p + 45.32);
    return fract(p.x * p.y);
  }

  float valueNoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(
      mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x),
      mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x),
      u.y
    );
  }

  void main() {
    vec3 dir = normalize(vDir);
    float h = clamp(dir.y, -0.25, 1.0);

    // Free Fire vibrant sunny Mediterranean sky gradient:
    // clear azure zenith (#2f92f6) -> mid sky (#3b9eff -> #9ed8ff) -> bright horizon (#e6f3fc)
    vec3 colZenith  = vec3(0.045, 0.255, 0.880); // sRGB ~#3b9eff linear-calibrated
    vec3 colMid     = vec3(0.285, 0.640, 0.960); // sRGB ~#9ed8ff
    vec3 colHorizon = vec3(0.790, 0.895, 0.975); // sRGB ~#e6f3fc
    vec3 colGround  = vec3(0.620, 0.785, 0.915); // soft haze below horizon

    float tLow = smoothstep(0.0, 0.24, max(h, 0.0));
    float tHigh = smoothstep(0.18, 0.85, max(h, 0.0));
    vec3 sky = mix(colHorizon, colMid, tLow);
    sky = mix(sky, colZenith, tHigh);
    if (h < 0.0) {
      sky = mix(colHorizon, colGround, smoothstep(0.0, -0.22, h));
    }

    // Subtle wispy high-altitude daylight clouds above horizon
    if (h > 0.03) {
      vec2 cloudUv = dir.xz / (h + 0.18) * 1.15;
      float n1 = valueNoise(cloudUv * 1.4 + vec2(2.3, 1.1));
      float n2 = valueNoise(cloudUv * 3.1 - vec2(0.7, 3.4));
      float cloud = smoothstep(0.56, 0.86, n1 * 0.68 + n2 * 0.32);
      float cloudFade = smoothstep(0.03, 0.18, h) * (1.0 - smoothstep(0.55, 0.92, h));
      sky = mix(sky, vec3(0.96, 0.98, 1.0), cloud * cloudFade * 0.28);
    }

    // Warm afternoon sun halo + crisp solar disc
    float sunDot = max(dot(dir, normalize(uSunDir)), 0.0);
    float sunHalo = pow(sunDot, 12.0) * 0.24 + pow(sunDot, 96.0) * 0.55;
    float sunDisc = smoothstep(0.9982, 0.9994, sunDot) * 1.15;
    sky += vec3(1.0, 0.95, 0.82) * (sunHalo + sunDisc);

    gl_FragColor = vec4(sky, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`

/** Vibrant Free Fire sunny daylight sky dome (1 draw call, zero texture RAM). */
function DaylightSkyDome() {
  const { geom, mat } = useMemo(() => {
    const g = new THREE.SphereGeometry(480, 28, 18)
    const m = new THREE.ShaderMaterial({
      vertexShader: SKY_VERTEX_SHADER,
      fragmentShader: SKY_FRAGMENT_SHADER,
      uniforms: {
        uSunDir: { value: new THREE.Vector3(0.48, 0.72, 0.42).normalize() },
      },
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
    })
    return { geom: g, mat: m }
  }, [])

  useEffect(() => {
    return () => {
      geom.dispose()
      mat.dispose()
    }
  }, [geom, mat])

  return <mesh name="daylight-sky-dome" geometry={geom} material={mat} frustumCulled={false} renderOrder={-10} />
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
 * Graphics V2: Sunny Free Fire daylight sky dome, ACESFilmic sRGB pipeline, textured Solara map.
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
            opacity: Math.max(0.92, cfg.opacity ?? 0.94),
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
    <div className="w-full h-full relative bg-[#7cc4fa]">
      <Canvas
        dpr={[1, 1.75]}
        gl={{
          antialias: true,
          powerPreference: 'high-performance',
          alpha: false,
          stencil: false,
          toneMapping: THREE.ACESFilmicToneMapping,
          toneMappingExposure: 1.06,
        }}
        onCreated={({ gl }) => {
          gl.outputColorSpace = THREE.SRGBColorSpace
          gl.toneMapping = THREE.ACESFilmicToneMapping
          gl.toneMappingExposure = 1.06
        }}
        camera={{ position: [0, 58, -78], fov: 52, near: 0.12, far: 720 }}
      >
        <color attach="background" args={['#9ed8ff']} />
        <fog attach="fog" args={['#cfe6f7', 165, 430]} />

        <DaylightSkyDome />

        {/* Realistic Free Fire sunny daylight lighting */}
        <hemisphereLight args={['#8fd0ff', '#8f7e6a', 1.05]} />
        <directionalLight position={[95, 145, 82]} intensity={2.05} color="#fff6e5" />
        <directionalLight position={[-75, 55, -60]} intensity={0.38} color="#b9dcff" />

        {activeTerrain && (
          <TerrainMesh
            terrain={activeTerrain}
            bounds={replay.bounds}
            mapConfig={isSolara ? mapConfig : null}
            showContours={cameraMode === 'map'}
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
