import { useEffect, useMemo, useRef, useState } from 'react'
import * as THREE from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import type { BuildingMode } from '../types/offline'
import type { WorldBounds } from '../types/replay'

export interface RealBuildingsLayerProps {
  url: string
  bounds: WorldBounds
  mode: BuildingMode
  showProps?: boolean
  onStatusChange?: (status: 'loading' | 'ready' | 'error') => void
}

const TERRAIN_Y_OFFSET = -0.08

interface BucketStyle {
  /** Sunlit architectural fallback color when GLB mesh has no embedded diffuse texture */
  daylightColor: string
  roughness: number
  metalness: number
  opacityMult: number
  edgeColor: string | null
  edgeOpacityMult: number
  creaseAngle: number
}

const BUCKET_STYLES: Record<string, BucketStyle> = {
  buildings: {
    daylightColor: '#dfd8ca', // Warm sunlit Solara Mediterranean stucco/concrete
    roughness: 0.85,
    metalness: 0.05,
    opacityMult: 1.0,
    edgeColor: '#0369a1',
    edgeOpacityMult: 0.78,
    creaseAngle: 34,
  },
  roofs: {
    daylightColor: '#b56c50', // Sun-baked Solara terracotta / roof tile
    roughness: 0.82,
    metalness: 0.06,
    opacityMult: 1.05,
    edgeColor: '#0284c7',
    edgeOpacityMult: 0.88,
    creaseAngle: 30,
  },
  bridges: {
    daylightColor: '#b7bec6', // Light concrete & brushed steel walkway
    roughness: 0.74,
    metalness: 0.16,
    opacityMult: 1.0,
    edgeColor: '#0f766e',
    edgeOpacityMult: 0.84,
    creaseAngle: 32,
  },
  rocks: {
    daylightColor: '#8d8578', // Warm weathered Solara limestone rock
    roughness: 0.92,
    metalness: 0.02,
    opacityMult: 0.95,
    edgeColor: null,
    edgeOpacityMult: 0.0,
    creaseAngle: 45,
  },
  foliage: {
    daylightColor: '#4c7c38', // Lush sunlit Mediterranean greenery
    roughness: 0.9,
    metalness: 0.0,
    opacityMult: 0.9,
    edgeColor: null,
    edgeOpacityMult: 0.0,
    creaseAngle: 50,
  },
  props: {
    daylightColor: '#848b7e', // Matte tactical crate / wall / cover prop
    roughness: 0.86,
    metalness: 0.08,
    opacityMult: 0.8,
    edgeColor: '#475569',
    edgeOpacityMult: 0.45,
    creaseAngle: 44,
  },
}

function getBucketKey(name: string): string {
  const low = name.toLowerCase()
  if (low.includes('roof')) return 'roofs'
  if (low.includes('bridge')) return 'bridges'
  if (low.includes('foliage') || low.includes('tree') || low.includes('leaf') || low.includes('bush')) {
    return 'foliage'
  }
  if (low.includes('rock') || low.includes('cliff') || low.includes('stone')) return 'rocks'
  if (low.includes('prop')) return 'props'
  return 'buildings'
}

interface MeshEntry {
  key: string
  mesh: THREE.Mesh
  mat: THREE.MeshStandardMaterial
  isTextured: boolean
  isAlphaCutout: boolean
  baseAlphaTest: number
}

interface LoadedBucketResources {
  root: THREE.Group
  meshEntries: MeshEntry[]
  edgeEntries: { key: string; lines: THREE.LineSegments; mat: THREE.LineBasicMaterial }[]
  propObjects: THREE.Object3D[]
  disposables: { dispose: () => void }[]
}

function applyBuildingMode(
  loaded: LoadedBucketResources,
  mode: BuildingMode,
  showProps: boolean,
): void {
  for (const { key, mesh, mat, isAlphaCutout, baseAlphaTest } of loaded.meshEntries) {
    const style = BUCKET_STYLES[key] ?? BUCKET_STYLES.buildings
    const isProp = key === 'props'
    if (isProp && !showProps) {
      mesh.visible = false
      continue
    }

    if (mode === 'wireframe') {
      mesh.visible = false
    } else if (mode === 'solid') {
      mesh.visible = true
      mat.transparent = false
      mat.opacity = 1.0
      mat.depthWrite = true
      mat.alphaTest = isAlphaCutout ? baseAlphaTest : 0
      mat.needsUpdate = true
    } else {
      // Tactical 45% X-Ray: keep foliage/rocks readable, make walls/roofs semi-transparent for indoor fights
      mesh.visible = true
      mat.transparent = true
      mat.opacity = Math.min(0.75, 0.44 * style.opacityMult)
      mat.depthWrite = false
      mat.alphaTest = isAlphaCutout ? baseAlphaTest : 0
      mat.needsUpdate = true
    }
  }

  for (const { key, lines, mat } of loaded.edgeEntries) {
    const style = BUCKET_STYLES[key] ?? BUCKET_STYLES.buildings
    const isProp = key === 'props'
    if (isProp && !showProps) {
      lines.visible = false
      continue
    }
    if (mode === 'solid') {
      // Real Free Fire daylight look: zero wireframe overlay lines in Solid mode
      lines.visible = false
    } else if (mode === 'wireframe') {
      lines.visible = true
      mat.opacity = Math.min(0.95, 0.88 * style.edgeOpacityMult + 0.14)
      mat.needsUpdate = true
    } else {
      // Subtle architectural outline in 45% X-Ray mode for indoor clarity
      lines.visible = true
      mat.opacity = Math.min(0.55, 0.45 * style.edgeOpacityMult)
      mat.needsUpdate = true
    }
  }
}

/**
 * Renders real Free Fire Solara buildings, roofs, bridges, rocks, trees, and cover props
 * from `./maps/solara_real_buildings.glb` with 1-tap Solid (real textures) / 45% X-Ray / Wireframe switching.
 */
export function RealBuildingsLayer({
  url,
  bounds,
  mode,
  showProps = true,
  onStatusChange,
}: RealBuildingsLayerProps) {
  const [loaded, setLoaded] = useState<LoadedBucketResources | null>(null)
  const modeRef = useRef(mode)
  modeRef.current = mode
  const showPropsRef = useRef(showProps)
  showPropsRef.current = showProps
  const statusCbRef = useRef(onStatusChange)
  statusCbRef.current = onStatusChange

  useEffect(() => {
    let cancelled = false
    const loader = new GLTFLoader()
    statusCbRef.current?.('loading')

    loader.load(
      url,
      (gltf) => {
        if (cancelled) {
          gltf.scene.traverse((obj) => {
            const m = obj as THREE.Mesh
            m.geometry?.dispose?.()
            if (Array.isArray(m.material)) m.material.forEach((mt) => mt.dispose())
            else m.material?.dispose?.()
          })
          return
        }

        const root = new THREE.Group()
        root.name = 'solara-real-buildings-meshes'
        const meshEntries: MeshEntry[] = []
        const edgeEntries: { key: string; lines: THREE.LineSegments; mat: THREE.LineBasicMaterial }[] = []
        const propObjects: THREE.Object3D[] = []
        const disposables: { dispose: () => void }[] = []

        const meshes: THREE.Mesh[] = []
        gltf.scene.traverse((obj) => {
          if ((obj as THREE.Mesh).isMesh) {
            meshes.push(obj as THREE.Mesh)
          }
        })

        for (const src of meshes) {
          const geom = src.geometry
          if (!geom) continue
          const srcMatRaw = Array.isArray(src.material) ? src.material[0] : src.material
          const srcStd = srcMatRaw as THREE.MeshStandardMaterial | undefined
          const bucketKey = getBucketKey(src.name || srcStd?.name || src.parent?.name || 'buildings')
          const style = BUCKET_STYLES[bucketKey] ?? BUCKET_STYLES.buildings

          if (!geom.attributes.normal) {
            geom.computeVertexNormals()
          }

          const embeddedMap = srcStd?.map ?? null
          const isTextured = Boolean(embeddedMap)
          let mat: THREE.MeshStandardMaterial
          let isAlphaCutout = false
          let baseAlphaTest = 0

          if (isTextured && embeddedMap) {
            // GLB V2 real Unity PBR diffuse texture + color tint
            embeddedMap.colorSpace = THREE.SRGBColorSpace
            embeddedMap.anisotropy = 4
            embeddedMap.needsUpdate = true
            disposables.push(embeddedMap)

            isAlphaCutout = (srcStd?.alphaTest ?? 0) > 0.01 || bucketKey === 'foliage'
            baseAlphaTest = isAlphaCutout ? Math.max(0.42, srcStd?.alphaTest ?? 0.45) : 0

            const tint = srcStd?.color ? srcStd.color.clone() : new THREE.Color('#ffffff')
            // Guard against overly dark Unity shader tint multipliers when a diffuse albedo map is present
            if (tint.r + tint.g + tint.b < 0.35) {
              tint.set('#ffffff')
            }
            mat = new THREE.MeshStandardMaterial({
              map: embeddedMap,
              color: tint,
              roughness: style.roughness,
              metalness: style.metalness,
              flatShading: false,
              alphaTest: baseAlphaTest,
              transparent: false,
              opacity: 1.0,
              depthWrite: true,
              side: THREE.DoubleSide,
            })

            if (Array.isArray(src.material)) src.material.forEach((mt) => mt.dispose())
            else src.material?.dispose?.()
          } else {
            // Untextured V1 GLB fallback: clean sunlit Mediterranean Solara daylight materials
            if (Array.isArray(src.material)) src.material.forEach((mt) => mt.dispose())
            else src.material?.dispose?.()

            mat = new THREE.MeshStandardMaterial({
              color: style.daylightColor,
              roughness: style.roughness,
              metalness: style.metalness,
              flatShading: true,
              transparent: false,
              opacity: 1.0,
              depthWrite: true,
              side: THREE.DoubleSide,
            })
          }

          disposables.push(geom, mat)

          const mesh = new THREE.Mesh(geom, mat)
          mesh.name = src.name || `real-${bucketKey}`
          mesh.castShadow = false
          mesh.receiveShadow = false
          mesh.renderOrder = bucketKey === 'roofs' ? 3 : bucketKey === 'bridges' ? 2 : 1
          root.add(mesh)
          meshEntries.push({
            key: bucketKey,
            mesh,
            mat,
            isTextured,
            isAlphaCutout,
            baseAlphaTest,
          })

          if (bucketKey === 'props') {
            propObjects.push(mesh)
          }

          // Generate crisp tactical edges for X-Ray & Wireframe modes (skip foliage/rocks for mobile speed)
          if (style.edgeColor && bucketKey !== 'foliage' && bucketKey !== 'rocks') {
            const edgeGeom = new THREE.EdgesGeometry(geom, style.creaseAngle)
            const edgeMat = new THREE.LineBasicMaterial({
              color: style.edgeColor,
              transparent: true,
              opacity: 0.45,
              depthWrite: false,
            })
            disposables.push(edgeGeom, edgeMat)

            const lines = new THREE.LineSegments(edgeGeom, edgeMat)
            lines.name = `real-${bucketKey}-edges`
            lines.renderOrder = mesh.renderOrder + 1
            root.add(lines)
            edgeEntries.push({ key: bucketKey, lines, mat: edgeMat })
          }
        }

        const res: LoadedBucketResources = {
          root,
          meshEntries,
          edgeEntries,
          propObjects,
          disposables,
        }
        applyBuildingMode(res, modeRef.current, showPropsRef.current)

        setLoaded((prev) => {
          prev?.disposables.forEach((d) => d.dispose())
          return res
        })
        statusCbRef.current?.('ready')
      },
      undefined,
      () => {
        if (!cancelled) {
          setLoaded((prev) => {
            prev?.disposables.forEach((d) => d.dispose())
            return null
          })
          statusCbRef.current?.('error')
        }
      },
    )

    return () => {
      cancelled = true
    }
  }, [url])

  useEffect(() => {
    return () => {
      loaded?.disposables.forEach((d) => d.dispose())
    }
  }, [loaded])

  useEffect(() => {
    if (!loaded) return
    applyBuildingMode(loaded, mode, showProps)
  }, [loaded, mode, showProps])

  const transform = useMemo(() => {
    return {
      position: [
        -bounds.centerX * bounds.scaleXZ,
        -bounds.baseY * bounds.scaleY + TERRAIN_Y_OFFSET,
        -bounds.centerZ * bounds.scaleXZ,
      ] as [number, number, number],
      scale: [bounds.scaleXZ, bounds.scaleY, bounds.scaleXZ] as [number, number, number],
    }
  }, [bounds.centerX, bounds.centerZ, bounds.baseY, bounds.scaleXZ, bounds.scaleY])

  if (!loaded) return null

  return (
    <group
      name="solara-real-buildings-transform"
      position={transform.position}
      scale={transform.scale}
    >
      <primitive object={loaded.root} />
    </group>
  )
}
