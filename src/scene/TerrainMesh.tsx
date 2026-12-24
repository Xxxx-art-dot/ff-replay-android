import { useEffect, useMemo, useRef, useState } from 'react'
import * as THREE from 'three'
import type { MapOverlayConfig, TerrainGrid, WorldBounds } from '../types/replay'
import { worldToScene } from '../utils/parseReplay'

export interface TerrainMeshProps {
  terrain: TerrainGrid
  bounds: WorldBounds
  mapConfig: MapOverlayConfig | null
  showContours: boolean
}

const TERRAIN_Y_OFFSET = -0.08

/**
 * Bilinear interpolation of smoothed ground-floor world height (meters)
 * at arbitrary world XZ coordinates. Returns null if outside the grid bounds.
 */
export function sampleTerrainHeight(
  terrain: TerrainGrid,
  x: number,
  z: number,
): number | null {
  const { cols, rows, minX, maxX, minZ, maxZ, heights } = terrain
  if (cols < 2 || rows < 2 || heights.length < cols * rows) return null
  const spanX = maxX - minX
  const spanZ = maxZ - minZ
  if (spanX <= 0 || spanZ <= 0) return null

  const u = (x - minX) / spanX
  const v = (z - minZ) / spanZ
  if (u < 0 || u > 1 || v < 0 || v > 1) return null

  const fx = u * (cols - 1)
  const fz = v * (rows - 1)
  const c0 = Math.min(cols - 2, Math.max(0, Math.floor(fx)))
  const r0 = Math.min(rows - 2, Math.max(0, Math.floor(fz)))
  const tx = fx - c0
  const tz = fz - r0

  const h00 = heights[r0 * cols + c0]
  const h10 = heights[r0 * cols + c0 + 1]
  const h01 = heights[(r0 + 1) * cols + c0]
  const h11 = heights[(r0 + 1) * cols + c0 + 1]

  if (
    !Number.isFinite(h00) ||
    !Number.isFinite(h10) ||
    !Number.isFinite(h01) ||
    !Number.isFinite(h11)
  ) {
    return null
  }

  const top = h00 + (h10 - h00) * tx
  const bot = h01 + (h11 - h01) * tx
  return top + (bot - top) * tz
}

/**
 * Returns the rendered terrain surface Y coordinate in Three.js scene space,
 * matching the exact vertex placement used by TerrainMesh.
 */
export function sampleTerrainSceneY(
  terrain: TerrainGrid,
  bounds: WorldBounds,
  x: number,
  z: number,
): number | null {
  const wy = sampleTerrainHeight(terrain, x, z)
  if (wy === null) return null
  const [, sy] = worldToScene({ x, y: wy, z }, bounds)
  return Math.max(0.02, sy + TERRAIN_Y_OFFSET)
}

const VERTEX_SHADER = /* glsl */ `
  attribute vec3 aWorldPos;
  varying vec3 vWorldPos;
  varying vec3 vNormalDir;
  varying vec2 vUv;

  void main() {
    vWorldPos = aWorldPos;
    vNormalDir = normalize(normal);
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`

const FRAGMENT_SHADER = /* glsl */ `
  uniform float uMinY;
  uniform float uMaxY;
  uniform float uShowContours;
  uniform sampler2D uMapTex;
  uniform float uHasMap;
  uniform float uMapOpacity;
  uniform vec4 uMapBounds; // (minX, maxX, minZ, maxZ)
  uniform float uMapRotRad;

  varying vec3 vWorldPos;
  varying vec3 vNormalDir;
  varying vec2 vUv;

  void main() {
    float spanY = max(1.0, uMaxY - uMinY);
    float hNorm = clamp((vWorldPos.y - uMinY) / spanY, 0.0, 1.0);

    // Dark tactical topographic elevation ramp:
    // valleys #09111d -> slopes #102433 -> ridges #1a394c -> subtle amber crest
    vec3 colValley = vec3(0.035, 0.067, 0.114);
    vec3 colSlope  = vec3(0.063, 0.141, 0.200);
    vec3 colRidge  = vec3(0.102, 0.224, 0.298);
    vec3 colCrest  = vec3(0.285, 0.235, 0.165);

    vec3 baseCol = mix(colValley, colSlope, smoothstep(0.0, 0.48, hNorm));
    baseCol = mix(baseCol, colRidge, smoothstep(0.42, 0.86, hNorm));
    baseCol = mix(baseCol, colCrest, smoothstep(0.82, 1.0, hNorm) * 0.42);

    // Lightweight Lambert + hemisphere hillshade (no shadow map overhead)
    vec3 n = normalize(vNormalDir);
    vec3 sunDir = normalize(vec3(0.48, 0.78, 0.39));
    float ndl = max(dot(n, sunDir), 0.0);
    float slope = 1.0 - clamp(n.y, 0.0, 1.0);
    float shade = 0.72 + ndl * 0.44 + n.y * 0.1;
    vec3 col = baseCol * shade;

    // Subtle ridge catchlight on steeper slopes
    col += vec3(0.05, 0.13, 0.18) * slope * 0.55;

    // Optional draped 2D map overlay texture with live bounds & rotation
    if (uHasMap > 0.5 && uMapOpacity > 0.001) {
      float mMinX = uMapBounds.x;
      float mMaxX = uMapBounds.y;
      float mMinZ = uMapBounds.z;
      float mMaxZ = uMapBounds.w;
      float mSpanX = max(1.0, mMaxX - mMinX);
      float mSpanZ = max(1.0, mMaxZ - mMinZ);
      vec2 center = vec2((mMinX + mMaxX) * 0.5, (mMinZ + mMaxZ) * 0.5);
      vec2 rel = vWorldPos.xz - center;

      float cs = cos(uMapRotRad);
      float sn = sin(uMapRotRad);
      vec2 rotRel = vec2(rel.x * cs - rel.y * sn, rel.x * sn + rel.y * cs);

      // Free Fire +Z is North (top of image = v = 1 in Three.js flipY=true)
      vec2 mapUv = vec2(rotRel.x / mSpanX + 0.5, 0.5 + rotRel.y / mSpanZ);
      float inX = smoothstep(0.0, 0.012, mapUv.x) * (1.0 - smoothstep(0.988, 1.0, mapUv.x));
      float inY = smoothstep(0.0, 0.012, mapUv.y) * (1.0 - smoothstep(0.988, 1.0, mapUv.y));
      float inside = inX * inY;

      if (inside > 0.001) {
        vec4 texCol = texture2D(uMapTex, clamp(mapUv, 0.0, 1.0));
        // Apply light hillshade tint so 3D topography stays readable through the map
        vec3 litMap = texCol.rgb * (0.78 + ndl * 0.34);
        float blend = clamp(uMapOpacity * texCol.a * inside, 0.0, 1.0);
        col = mix(col, litMap, blend);
      }
    }

    // Crisp anti-aliased elevation contour lines (~8m minor, ~32m major)
    if (uShowContours > 0.5) {
      float minorStep = 8.0;
      float majorStep = 32.0;

      float hMin = vWorldPos.y / minorStep;
      float fwMin = max(fwidth(hMin), 0.0002);
      float distMin = abs(fract(hMin - 0.5) - 0.5) / fwMin;
      float lineMin = (1.0 - smoothstep(0.35, 1.25, distMin));

      float hMaj = vWorldPos.y / majorStep;
      float fwMaj = max(fwidth(hMaj), 0.0002);
      float distMaj = abs(fract(hMaj - 0.5) - 0.5) / fwMaj;
      float lineMaj = (1.0 - smoothstep(0.45, 1.55, distMaj));

      // Fade contours gently where pixel derivative becomes very dense at far distance
      float fadeMin = 1.0 - smoothstep(0.18, 0.45, fwMin);
      float fadeMaj = 1.0 - smoothstep(0.22, 0.52, fwMaj);

      vec3 minorCol = vec3(0.22, 0.52, 0.66);
      vec3 majorCol = mix(vec3(0.38, 0.78, 0.92), vec3(0.95, 0.72, 0.36), smoothstep(0.75, 1.0, hNorm) * 0.5);

      float mapAtten = (uHasMap > 0.5) ? (1.0 - uMapOpacity * 0.45) : 1.0;
      col = mix(col, minorCol, lineMin * fadeMin * 0.34 * mapAtten);
      col = mix(col, majorCol, lineMaj * fadeMaj * 0.68 * mapAtten);
    }

    // Subtle soft edge fade so the terrain blends into the dark tactical grid plane
    float edgeX = smoothstep(0.0, 0.045, vUv.x) * (1.0 - smoothstep(0.955, 1.0, vUv.x));
    float edgeY = smoothstep(0.0, 0.045, vUv.y) * (1.0 - smoothstep(0.955, 1.0, vUv.y));
    float alpha = mix(0.0, 0.96, edgeX * edgeY);

    gl_FragColor = vec4(col, alpha);
  }
`

export function TerrainMesh({ terrain, bounds, mapConfig, showContours }: TerrainMeshProps) {
  const [texEntry, setTexEntry] = useState<{ url: string; tex: THREE.Texture } | null>(null)
  const texRef = useRef<THREE.Texture | null>(null)
  const loadedUrlRef = useRef<string | null>(null)

  const mapEnabled = Boolean(mapConfig?.enabled && mapConfig.url.trim().length > 0)
  const mapUrl = mapEnabled && mapConfig ? mapConfig.url.trim() : ''
  const activeTex = mapEnabled && texEntry && texEntry.url === mapUrl ? texEntry.tex : null

  // Build single draw-call displaced terrain BufferGeometry aligned 1:1 with worldToScene
  const geometry = useMemo(() => {
    const cols = Math.max(2, terrain.cols)
    const rows = Math.max(2, terrain.rows)
    const vertCount = cols * rows

    const positions = new Float32Array(vertCount * 3)
    const worldPositions = new Float32Array(vertCount * 3)
    const uvs = new Float32Array(vertCount * 2)

    const spanX = terrain.maxX - terrain.minX
    const spanZ = terrain.maxZ - terrain.minZ
    const fallbackY = Number.isFinite(terrain.minY) ? terrain.minY : bounds.baseY

    for (let r = 0; r < rows; r++) {
      const v = r / (rows - 1)
      const wz = terrain.minZ + v * spanZ
      for (let c = 0; c < cols; c++) {
        const u = c / (cols - 1)
        const wx = terrain.minX + u * spanX
        const idx = r * cols + c
        const rawH = terrain.heights[idx]
        const wy = Number.isFinite(rawH) ? rawH : fallbackY

        const [sx, sy, sz] = worldToScene({ x: wx, y: wy, z: wz }, bounds)
        const p3 = idx * 3
        positions[p3] = sx
        positions[p3 + 1] = Math.max(0.02, sy + TERRAIN_Y_OFFSET)
        positions[p3 + 2] = sz

        worldPositions[p3] = wx
        worldPositions[p3 + 1] = wy
        worldPositions[p3 + 2] = wz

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
        // Right-handed +Y upward normals: (p01 - p00) x (p10 - p00) = (+Z) x (+X) = +Y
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
    geom.setAttribute('aWorldPos', new THREE.BufferAttribute(worldPositions, 3))
    geom.setAttribute('uv', new THREE.BufferAttribute(uvs, 2))
    geom.setIndex(new THREE.BufferAttribute(indices, 1))
    geom.computeVertexNormals()
    geom.computeBoundingSphere()
    return geom
  }, [terrain, bounds])

  useEffect(() => () => geometry.dispose(), [geometry])

  // 1x1 transparent fallback texture so sampler2D uniform is always valid
  const fallbackTex = useMemo(() => {
    const data = new Uint8Array([0, 0, 0, 0])
    const tex = new THREE.DataTexture(data, 1, 1, THREE.RGBAFormat)
    tex.needsUpdate = true
    return tex
  }, [])

  useEffect(() => () => fallbackTex.dispose(), [fallbackTex])

  // Load optional 2D map overlay texture safely; fall back cleanly on 404/error
  useEffect(() => {
    if (!mapEnabled || !mapUrl) return
    if (texRef.current && loadedUrlRef.current === mapUrl) return

    let cancelled = false
    const loader = new THREE.TextureLoader()
    loader.setCrossOrigin('anonymous')

    loader.load(
      mapUrl,
      (tex) => {
        if (cancelled) {
          tex.dispose()
          return
        }
        tex.colorSpace = THREE.SRGBColorSpace
        tex.wrapS = THREE.ClampToEdgeWrapping
        tex.wrapT = THREE.ClampToEdgeWrapping
        tex.minFilter = THREE.LinearMipmapLinearFilter
        tex.magFilter = THREE.LinearFilter
        tex.anisotropy = 4
        tex.needsUpdate = true
        if (texRef.current && texRef.current !== tex) {
          texRef.current.dispose()
        }
        texRef.current = tex
        loadedUrlRef.current = mapUrl
        setTexEntry({ url: mapUrl, tex })
      },
      undefined,
      () => {
        if (cancelled) return
        if (texRef.current) {
          texRef.current.dispose()
          texRef.current = null
        }
        loadedUrlRef.current = null
        setTexEntry(null)
      },
    )

    return () => {
      cancelled = true
    }
  }, [mapEnabled, mapUrl])

  // Dispose any remaining loaded texture on unmount
  useEffect(() => {
    return () => {
      if (texRef.current) {
        texRef.current.dispose()
        texRef.current = null
      }
      loadedUrlRef.current = null
    }
  }, [])

  const material = useMemo(() => {
    return new THREE.ShaderMaterial({
      vertexShader: VERTEX_SHADER,
      fragmentShader: FRAGMENT_SHADER,
      transparent: true,
      depthWrite: true,
      side: THREE.FrontSide,
      uniforms: {
        uMinY: { value: terrain.minY },
        uMaxY: { value: terrain.maxY },
        uShowContours: { value: showContours ? 1 : 0 },
        uMapTex: { value: fallbackTex },
        uHasMap: { value: 0 },
        uMapOpacity: { value: 0 },
        uMapBounds: {
          value: new THREE.Vector4(terrain.minX, terrain.maxX, terrain.minZ, terrain.maxZ),
        },
        uMapRotRad: { value: 0 },
      },
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fallbackTex])

  useEffect(() => () => material.dispose(), [material])

  // Sync dynamic uniforms without recompiling the shader
  useEffect(() => {
    material.uniforms.uMinY.value = terrain.minY
    material.uniforms.uMaxY.value = terrain.maxY
    material.uniforms.uShowContours.value = showContours ? 1 : 0
    material.uniforms.uMapTex.value = activeTex ?? fallbackTex
    material.uniforms.uHasMap.value = activeTex ? 1 : 0
    material.uniforms.uMapOpacity.value = mapConfig ? Math.min(1, Math.max(0, mapConfig.opacity)) : 0
    material.uniforms.uMapBounds.value.set(
      mapConfig?.minX ?? terrain.minX,
      mapConfig?.maxX ?? terrain.maxX,
      mapConfig?.minZ ?? terrain.minZ,
      mapConfig?.maxZ ?? terrain.maxZ,
    )
    material.uniforms.uMapRotRad.value = ((mapConfig?.rotation ?? 0) * Math.PI) / 180
  }, [material, terrain, showContours, activeTex, fallbackTex, mapConfig])

  if (terrain.cols < 2 || terrain.rows < 2 || terrain.heights.length < terrain.cols * terrain.rows) {
    return null
  }

  return <mesh name="tactical-terrain-mesh" geometry={geometry} material={material} receiveShadow={false} castShadow={false} />
}
