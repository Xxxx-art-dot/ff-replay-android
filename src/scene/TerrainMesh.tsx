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
const SEA_LEVEL_WORLD_Y = 0.0

/**
 * Bilinear interpolation of ground-floor world height (meters)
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
 * matching the EXACT linear world->scene formula used by RealBuildingsLayer,
 * TerrainMesh, PlayerCharacters, and CombatLayers (zero coastal clamping distortion).
 */
export function sampleTerrainSceneY(
  terrain: TerrainGrid,
  bounds: WorldBounds,
  x: number,
  z: number,
): number | null {
  const wy = sampleTerrainHeight(terrain, x, z)
  if (wy === null) return null
  return (wy - bounds.baseY) * bounds.scaleY + TERRAIN_Y_OFFSET
}

/**
 * Builds a seamless 256x256 tileable procedural ground micro-detail texture
 * (fine grass blades, pebbles, soil & asphalt grain centered near 0.5)
 * so close-up Spectate ground views stay crisp instead of blurry.
 */
function createGroundMicroDetailTexture(): THREE.CanvasTexture {
  const size = 256
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  const ctx = canvas.getContext('2d')

  if (ctx) {
    const img = ctx.createImageData(size, size)
    const data = img.data

    const hash = (x: number, y: number, seed: number) => {
      const ix = ((x % size) + size) % size
      const iy = ((y % size) + size) % size
      let n = Math.imul(ix, 374761393) + Math.imul(iy, 668265263) + Math.imul(seed, 1442695041)
      n = Math.imul(n ^ (n >>> 13), 1274126177)
      return ((n ^ (n >>> 16)) >>> 0) / 4294967295
    }

    const smoothNoise = (x: number, y: number, period: number, seed: number) => {
      const gx = (x / size) * period
      const gy = (y / size) * period
      const x0 = Math.floor(gx)
      const y0 = Math.floor(gy)
      const fx = gx - x0
      const fy = gy - y0
      const ux = fx * fx * (3 - 2 * fx)
      const uy = fy * fy * (3 - 2 * fy)

      const wx0 = ((x0 % period) + period) % period
      const wy0 = ((y0 % period) + period) % period
      const wx1 = (wx0 + 1) % period
      const wy1 = (wy0 + 1) % period

      const a = hash(wx0, wy0, seed)
      const b = hash(wx1, wy0, seed)
      const c = hash(wx0, wy1, seed)
      const d = hash(wx1, wy1, seed)
      return (a + (b - a) * ux) * (1 - uy) + (c + (d - c) * ux) * uy
    }

    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const nMacro = smoothNoise(x, y, 8, 11)
        const nMed = smoothNoise(x, y, 24, 29)
        const nFine = smoothNoise(x, y, 64, 53)
        const grit = hash(x, y, 97)

        const v = nMacro * 0.25 + nMed * 0.32 + nFine * 0.26 + grit * 0.17
        const luma = Math.max(0, Math.min(255, Math.round(128 + (v - 0.5) * 145)))
        const gShift = Math.max(0, Math.min(255, Math.round(luma + (nFine - 0.5) * 18)))
        const bShift = Math.max(0, Math.min(255, Math.round(luma - (nMacro - 0.5) * 14)))

        const p = (y * size + x) * 4
        data[p] = luma
        data[p + 1] = gShift
        data[p + 2] = bShift
        data[p + 3] = 255
      }
    }
    ctx.putImageData(img, 0, 0)
  }

  const tex = new THREE.CanvasTexture(canvas)
  tex.colorSpace = THREE.NoColorSpace
  tex.wrapS = THREE.RepeatWrapping
  tex.wrapT = THREE.RepeatWrapping
  tex.minFilter = THREE.LinearMipmapLinearFilter
  tex.magFilter = THREE.LinearFilter
  tex.anisotropy = 4
  tex.needsUpdate = true
  return tex
}

const VERTEX_SHADER = /* glsl */ `
  attribute vec3 aWorldPos;
  varying vec3 vWorldPos;
  varying vec3 vNormalDir;
  varying vec2 vUv;
  varying float vFogDepth;

  void main() {
    vWorldPos = aWorldPos;
    vNormalDir = normalize(normal);
    vUv = uv;
    vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
    vFogDepth = -mvPos.z;
    gl_Position = projectionMatrix * mvPos;
  }
`

const FRAGMENT_SHADER = /* glsl */ `
  uniform float uMinY;
  uniform float uMaxY;
  uniform float uShowContours;
  uniform sampler2D uMapTex;
  uniform sampler2D uDetailTex;
  uniform float uHasMap;
  uniform float uMapOpacity;
  uniform vec4 uMapBounds; // (minX, maxX, minZ, maxZ)
  uniform float uMapRotRad;
  uniform vec3 uFogColor;
  uniform float uFogNear;
  uniform float uFogFar;

  varying vec3 vWorldPos;
  varying vec3 vNormalDir;
  varying vec2 vUv;
  varying float vFogDepth;

  void main() {
    float spanY = max(1.0, uMaxY - uMinY);
    float hNorm = clamp((vWorldPos.y - uMinY) / spanY, 0.0, 1.0);

    // Sunlit Mediterranean Solara terrain biome (linear space)
    vec3 colSea    = vec3(0.055, 0.255, 0.420);
    vec3 colSand   = vec3(0.42, 0.38, 0.25);
    vec3 colGrass  = vec3(0.18, 0.30, 0.11);
    vec3 colHill   = vec3(0.28, 0.27, 0.18);
    vec3 colRidge  = vec3(0.42, 0.39, 0.32);

    vec3 baseCol = mix(colSand, colGrass, smoothstep(0.02, 0.18, hNorm));
    baseCol = mix(baseCol, colHill, smoothstep(0.45, 0.78, hNorm));
    baseCol = mix(baseCol, colRidge, smoothstep(0.76, 1.0, hNorm));

    // Realistic sunlit daylight shading
    vec3 n = normalize(vNormalDir);
    vec3 sunDir = normalize(vec3(0.48, 0.72, 0.42));
    float ndl = max(dot(n, sunDir), 0.0);
    float slope = 1.0 - clamp(n.y, 0.0, 1.0);

    vec3 sunLight = vec3(1.04, 0.99, 0.90) * ndl * 0.62;
    vec3 hemiLight = mix(vec3(0.32, 0.29, 0.24), vec3(0.54, 0.68, 0.84), n.y * 0.5 + 0.5) * 0.78;
    vec3 lightTerm = hemiLight + sunLight;

    baseCol = mix(baseCol, vec3(0.34, 0.32, 0.28), smoothstep(0.22, 0.62, slope) * 0.65);
    vec3 col = baseCol * lightTerm;

    // Dual-frequency seamless procedural micro-detail grain
    vec3 detClose = texture2D(uDetailTex, vWorldPos.xz * 0.19).rgb;
    vec3 detFine  = texture2D(uDetailTex, vWorldPos.xz * 0.78).rgb;
    float closeFade = 1.0 - smoothstep(16.0, 58.0, vFogDepth);
    float medFade   = 1.0 - smoothstep(45.0, 145.0, vFogDepth);
    vec3 microGrain = mix(vec3(0.5), detClose, 0.68 * medFade);
    microGrain = mix(microGrain, detFine, 0.46 * closeFade);
    vec3 detailFactor = vec3(1.0) + (microGrain - vec3(0.5)) * (0.48 * medFade + 0.36 * closeFade);

    // Draped high-res Solara map texture (solarus.png)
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
        vec2 clampedUv = clamp(mapUv, 0.0, 1.0);
        vec4 texCol = texture2D(uMapTex, clampedUv);

        vec2 texel = vec2(1.0 / 1536.0);
        vec3 blur = (
          texture2D(uMapTex, clampedUv + vec2(texel.x, 0.0)).rgb +
          texture2D(uMapTex, clampedUv - vec2(texel.x, 0.0)).rgb +
          texture2D(uMapTex, clampedUv + vec2(0.0, texel.y)).rgb +
          texture2D(uMapTex, clampedUv - vec2(0.0, texel.y)).rgb
        ) * 0.25;
        vec3 sharpMap = max(vec3(0.0), texCol.rgb + (texCol.rgb - blur) * 0.42);

        float luma = dot(sharpMap, vec3(0.2126, 0.7152, 0.0722));
        sharpMap = mix(vec3(luma), sharpMap, 1.14);

        vec3 litMap = sharpMap * (0.76 + ndl * 0.40) * detailFactor;
        float blend = clamp(uMapOpacity * texCol.a * inside, 0.0, 1.0);
        col = mix(col * detailFactor, litMap, blend);
      } else {
        col *= detailFactor;
      }
    } else {
      col *= detailFactor;
    }

    // Crisp elevation contour lines (Tactical Map mode)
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

      float fadeMin = 1.0 - smoothstep(0.18, 0.45, fwMin);
      float fadeMaj = 1.0 - smoothstep(0.22, 0.52, fwMaj);

      col = mix(col, vec3(0.18, 0.28, 0.34), lineMin * fadeMin * 0.22);
      col = mix(col, vec3(0.08, 0.16, 0.22), lineMaj * fadeMaj * 0.42);
    }

    // Blend outer perimeter edge smoothly into the surrounding Mediterranean ocean color (never transparent void!)
    float edgeX = smoothstep(0.0, 0.025, vUv.x) * (1.0 - smoothstep(0.975, 1.0, vUv.x));
    float edgeY = smoothstep(0.0, 0.025, vUv.y) * (1.0 - smoothstep(0.975, 1.0, vUv.y));
    col = mix(colSea, col, edgeX * edgeY);

    // Horizon daylight fog matching ReplayScene3D (#cfe6f7)
    float fogFactor = smoothstep(uFogNear, uFogFar, vFogDepth);
    col = mix(col, uFogColor, fogFactor);

    gl_FragColor = vec4(col, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`

const OCEAN_VERTEX_SHADER = /* glsl */ `
  varying vec3 vWorldScene;
  varying float vFogDepth;
  void main() {
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorldScene = wp.xyz;
    vec4 mvPos = viewMatrix * wp;
    vFogDepth = -mvPos.z;
    gl_Position = projectionMatrix * mvPos;
  }
`

const OCEAN_FRAGMENT_SHADER = /* glsl */ `
  uniform vec3 uFogColor;
  uniform float uFogNear;
  uniform float uFogFar;
  varying vec3 vWorldScene;
  varying float vFogDepth;

  void main() {
    float dist = length(vWorldScene.xz);
    float shallow = 1.0 - smoothstep(55.0, 165.0, dist);
    vec3 colShallow = vec3(0.068, 0.310, 0.475);
    vec3 colDeep    = vec3(0.032, 0.165, 0.345);
    vec3 col = mix(colDeep, colShallow, shallow);

    // Subtle sunlit Mediterranean water ripple sheen
    float w1 = sin(vWorldScene.x * 0.42 + vWorldScene.z * 0.31) * 0.5 + 0.5;
    float w2 = sin(vWorldScene.x * 0.23 - vWorldScene.z * 0.57) * 0.5 + 0.5;
    col += vec3(0.015, 0.028, 0.036) * (w1 * w2);

    float fogFactor = smoothstep(uFogNear, uFogFar, vFogDepth);
    col = mix(col, uFogColor, fogFactor);

    gl_FragColor = vec4(col, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`

export function TerrainMesh({ terrain, bounds, mapConfig, showContours }: TerrainMeshProps) {
  const [texEntry, setTexEntry] = useState<{ url: string; tex: THREE.Texture } | null>(null)
  const texRef = useRef<THREE.Texture | null>(null)
  const loadedUrlRef = useRef<string | null>(null)

  const mapEnabled = Boolean(mapConfig?.enabled && mapConfig.url.trim().length > 0)
  const mapUrl = mapEnabled && mapConfig ? mapConfig.url.trim() : ''
  const activeTex = mapEnabled && texEntry && texEntry.url === mapUrl ? texEntry.tex : null

  const seaSceneY = useMemo(
    () => (SEA_LEVEL_WORLD_Y - bounds.baseY) * bounds.scaleY + TERRAIN_Y_OFFSET - 0.03,
    [bounds.baseY, bounds.scaleY],
  )

  // Build displaced terrain + closed perimeter outer skirt (never a floating paper shell)
  const { geometry, skirtGeometry } = useMemo(() => {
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
        positions[p3 + 1] = sy + TERRAIN_Y_OFFSET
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

    // Perimeter vertical skirt dropping from all 4 outer edges down to seaSceneY - 8.0
    const skirtBottomY = seaSceneY - 8.0
    const skirtPos: number[] = []
    const skirtIdx: number[] = []

    const addEdgeStrip = (edgeVerts: number[]) => {
      const base = skirtPos.length / 3
      for (let i = 0; i < edgeVerts.length; i++) {
        const vi = edgeVerts[i] * 3
        const x = positions[vi]
        const y = positions[vi + 1]
        const z = positions[vi + 2]
        skirtPos.push(x, y, z)
        skirtPos.push(x, skirtBottomY, z)
      }
      for (let i = 0; i < edgeVerts.length - 1; i++) {
        const a = base + i * 2
        const b = a + 2
        skirtIdx.push(a, a + 1, b, b, a + 1, b + 1)
      }
    }

    const southEdge: number[] = []
    for (let c = 0; c < cols; c++) southEdge.push(c)
    const eastEdge: number[] = []
    for (let r = 0; r < rows; r++) eastEdge.push(r * cols + (cols - 1))
    const northEdge: number[] = []
    for (let c = cols - 1; c >= 0; c--) northEdge.push((rows - 1) * cols + c)
    const westEdge: number[] = []
    for (let r = rows - 1; r >= 0; r--) westEdge.push(r * cols)

    addEdgeStrip(southEdge)
    addEdgeStrip(eastEdge)
    addEdgeStrip(northEdge)
    addEdgeStrip(westEdge)

    const sGeom = new THREE.BufferGeometry()
    sGeom.setAttribute('position', new THREE.Float32BufferAttribute(skirtPos, 3))
    sGeom.setIndex(skirtIdx)
    sGeom.computeVertexNormals()
    sGeom.computeBoundingSphere()

    return { geometry: geom, skirtGeometry: sGeom }
  }, [terrain, bounds, seaSceneY])

  useEffect(() => {
    return () => {
      geometry.dispose()
      skirtGeometry.dispose()
    }
  }, [geometry, skirtGeometry])

  const fallbackTex = useMemo(() => {
    const data = new Uint8Array([0, 0, 0, 0])
    const tex = new THREE.DataTexture(data, 1, 1, THREE.RGBAFormat)
    tex.needsUpdate = true
    return tex
  }, [])
  useEffect(() => () => fallbackTex.dispose(), [fallbackTex])

  const detailTex = useMemo(() => createGroundMicroDetailTexture(), [])
  useEffect(() => () => detailTex.dispose(), [detailTex])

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
        tex.anisotropy = 8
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
    const fogColorLinear = new THREE.Color('#cfe6f7')
    return new THREE.ShaderMaterial({
      vertexShader: VERTEX_SHADER,
      fragmentShader: FRAGMENT_SHADER,
      transparent: false,
      depthWrite: true,
      side: THREE.FrontSide,
      uniforms: {
        uMinY: { value: terrain.minY },
        uMaxY: { value: terrain.maxY },
        uShowContours: { value: showContours ? 1 : 0 },
        uMapTex: { value: fallbackTex },
        uDetailTex: { value: detailTex },
        uHasMap: { value: 0 },
        uMapOpacity: { value: 0 },
        uMapBounds: {
          value: new THREE.Vector4(terrain.minX, terrain.maxX, terrain.minZ, terrain.maxZ),
        },
        uMapRotRad: { value: 0 },
        uFogColor: { value: fogColorLinear },
        uFogNear: { value: 165.0 },
        uFogFar: { value: 430.0 },
      },
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fallbackTex, detailTex])

  const skirtMaterial = useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: '#2e556e',
        roughness: 0.92,
        metalness: 0.02,
        side: THREE.DoubleSide,
      }),
    [],
  )

  const oceanResources = useMemo(() => {
    const fogColorLinear = new THREE.Color('#cfe6f7')
    const geom = new THREE.PlaneGeometry(1200, 1200, 1, 1)
    const mat = new THREE.ShaderMaterial({
      vertexShader: OCEAN_VERTEX_SHADER,
      fragmentShader: OCEAN_FRAGMENT_SHADER,
      uniforms: {
        uFogColor: { value: fogColorLinear },
        uFogNear: { value: 165.0 },
        uFogFar: { value: 430.0 },
      },
      depthWrite: true,
      side: THREE.FrontSide,
    })
    return { geom, mat }
  }, [])

  useEffect(() => {
    return () => {
      material.dispose()
      skirtMaterial.dispose()
      oceanResources.geom.dispose()
      oceanResources.mat.dispose()
    }
  }, [material, skirtMaterial, oceanResources])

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

  return (
    <group name="tactical-terrain-root">
      <mesh
        name="tactical-terrain-mesh"
        geometry={geometry}
        material={material}
        receiveShadow={false}
        castShadow={false}
      />
      <mesh
        name="tactical-terrain-skirt"
        geometry={skirtGeometry}
        material={skirtMaterial}
        receiveShadow={false}
        castShadow={false}
      />
      <mesh
        name="solara-ocean-plane"
        geometry={oceanResources.geom}
        material={oceanResources.mat}
        position={[0, seaSceneY, 0]}
        rotation={[-Math.PI / 2, 0, 0]}
        receiveShadow={false}
        castShadow={false}
      />
    </group>
  )
}
