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
  color: string
  emissive: string
  emissiveIntensity: number
  opacityMult: number
  edgeColor: string | null
  edgeOpacityMult: number
  creaseAngle: number
}

const BUCKET_STYLES: Record<string, BucketStyle> = {
  buildings: {
    color: '#1e4e6e',
    emissive: '#0ea5e9',
    emissiveIntensity: 0.15,
    opacityMult: 1.0,
    edgeColor: '#38bdf8',
    edgeOpacityMult: 0.72,
    creaseAngle: 34,
  },
  roofs: {
    color: '#2b6cb0',
    emissive: '#38bdf8',
    emissiveIntensity: 0.22,
    opacityMult: 1.08,
    edgeColor: '#bae6fd',
    edgeOpacityMult: 0.9,
    creaseAngle: 30,
  },
  bridges: {
    color: '#0f766e',
    emissive: '#2dd4bf',
    emissiveIntensity: 0.24,
    opacityMult: 1.05,
    edgeColor: '#5eead4',
    edgeOpacityMult: 0.82,
    creaseAngle: 32,
  },
  props: {
    color: '#334155',
    emissive: '#38bdf8',
    emissiveIntensity: 0.08,
    opacityMult: 0.75,
    edgeColor: '#64748b',
    edgeOpacityMult: 0.45,
    creaseAngle: 44,
  },
}

function getBucketKey(name: string): string {
  const low = name.toLowerCase()
  if (low.includes('roof')) return 'roofs'
  if (low.includes('bridge')) return 'bridges'
  if (low.includes('prop')) return 'props'
  return 'buildings'
}

interface LoadedBucketResources {
  root: THREE.Group
  meshEntries: { key: string; mesh: THREE.Mesh; mat: THREE.MeshStandardMaterial }[]
  edgeEntries: { key: string; lines: THREE.LineSegments; mat: THREE.LineBasicMaterial }[]
  propObjects: THREE.Object3D[]
  disposables: { dispose: () => void }[]
}

function applyBuildingMode(
  loaded: LoadedBucketResources,
  mode: BuildingMode,
  showProps: boolean,
): void {
  for (const { key, mesh, mat } of loaded.meshEntries) {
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
      mat.needsUpdate = true
    } else {
      // Tactical X-Ray 45%
      mesh.visible = true
      mat.transparent = true
      mat.opacity = Math.min(0.85, 0.45 * style.opacityMult)
      mat.depthWrite = false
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
    lines.visible = true
    if (mode === 'wireframe') {
      mat.opacity = Math.min(0.96, 0.92 * style.edgeOpacityMult + 0.15)
    } else if (mode === 'solid') {
      mat.opacity = Math.min(0.88, 0.72 * style.edgeOpacityMult)
    } else {
      mat.opacity = Math.min(0.9, 0.68 * style.edgeOpacityMult)
    }
    mat.needsUpdate = true
  }
}

/**
 * Renders real Free Fire Solara low-poly buildings, roofs, bridges, towers, and cover props
 * from `./maps/solara_real_buildings.glb` with 1-tap Solid / 45% X-Ray / Wireframe switching.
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
        const meshEntries: { key: string; mesh: THREE.Mesh; mat: THREE.MeshStandardMaterial }[] = []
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
          const bucketKey = getBucketKey(src.name || src.parent?.name || 'buildings')
          const style = BUCKET_STYLES[bucketKey] ?? BUCKET_STYLES.buildings

          if (!geom.attributes.normal) {
            geom.computeVertexNormals()
          }

          if (Array.isArray(src.material)) src.material.forEach((mt) => mt.dispose())
          else src.material?.dispose?.()

          const mat = new THREE.MeshStandardMaterial({
            color: style.color,
            emissive: style.emissive,
            emissiveIntensity: style.emissiveIntensity,
            roughness: 0.45,
            metalness: 0.16,
            flatShading: true,
            transparent: true,
            opacity: 0.45,
            depthWrite: false,
            side: THREE.DoubleSide,
          })
          disposables.push(geom, mat)

          const mesh = new THREE.Mesh(geom, mat)
          mesh.name = `real-${bucketKey}`
          mesh.castShadow = false
          mesh.receiveShadow = false
          mesh.renderOrder = bucketKey === 'roofs' ? 3 : bucketKey === 'bridges' ? 2 : 1
          root.add(mesh)
          meshEntries.push({ key: bucketKey, mesh, mat })

          if (bucketKey === 'props') {
            propObjects.push(mesh)
          }

          if (style.edgeColor) {
            const edgeGeom = new THREE.EdgesGeometry(geom, style.creaseAngle)
            const edgeMat = new THREE.LineBasicMaterial({
              color: style.edgeColor,
              transparent: true,
              opacity: 0.65,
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
