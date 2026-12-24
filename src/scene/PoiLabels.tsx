import { useFrame } from '@react-three/fiber'
import { useEffect, useMemo, useRef } from 'react'
import * as THREE from 'three'
import type { MapPoi, TerrainGrid, WorldBounds } from '../types/replay'
import { worldToScene } from '../utils/parseReplay'
import { sampleTerrainSceneY } from './TerrainMesh'

export interface PoiLabelsProps {
  pois: MapPoi[]
  bounds: WorldBounds
  terrain: TerrainGrid | null
}

interface PreparedPoiLabel {
  key: string
  position: [number, number, number]
  scale: [number, number, number]
  tier: 'major' | 'minor'
  texture: THREE.CanvasTexture
  material: THREE.SpriteMaterial
}

/** Draws a rounded rectangle path onto a 2D canvas context. */
function drawRoundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.min(r, w * 0.5, h * 0.5)
  ctx.beginPath()
  ctx.moveTo(x + radius, y)
  ctx.lineTo(x + w - radius, y)
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius)
  ctx.lineTo(x + w, y + h - radius)
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h)
  ctx.lineTo(x + radius, y + h)
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius)
  ctx.lineTo(x, y + radius)
  ctx.quadraticCurveTo(x, y, x + radius, y)
  ctx.closePath()
}

/** Generates a crisp uppercase tactical CanvasTexture badge for a map POI. */
function createPoiLabelTexture(name: string, tier: 'major' | 'minor'): {
  texture: THREE.CanvasTexture
  aspect: number
} {
  const isMajor = tier === 'major'
  const label = name.trim().toUpperCase()
  const fontSize = isMajor ? 40 : 28
  const font = `${isMajor ? '700' : '600'} ${fontSize}px system-ui, -apple-system, sans-serif`
  const padX = isMajor ? 30 : 20
  const padY = isMajor ? 16 : 11
  const pipArea = isMajor ? 22 : 0
  const tracking = isMajor ? 3.2 : 2.2

  // Measure tracked text width on a temporary canvas
  const measureCanvas = document.createElement('canvas')
  const measureCtx = measureCanvas.getContext('2d')
  let textW = label.length * fontSize * 0.65
  if (measureCtx) {
    measureCtx.font = font
    let sum = 0
    for (let i = 0; i < label.length; i++) {
      sum += measureCtx.measureText(label[i]).width
      if (i < label.length - 1) sum += tracking
    }
    textW = sum
  }

  const badgeW = Math.ceil(textW + padX * 2 + pipArea)
  const badgeH = Math.ceil(fontSize + padY * 2)
  const margin = 8
  const width = badgeW + margin * 2
  const height = badgeH + margin * 2

  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (ctx) {
    ctx.clearRect(0, 0, width, height)

    // Subtle dark glass badge backing
    drawRoundRect(ctx, margin, margin, badgeW, badgeH, isMajor ? 10 : 7)
    ctx.fillStyle = isMajor ? 'rgba(6, 12, 24, 0.72)' : 'rgba(6, 12, 24, 0.50)'
    ctx.fill()

    // Crisp tactical border
    ctx.strokeStyle = isMajor ? 'rgba(56, 189, 248, 0.54)' : 'rgba(148, 163, 184, 0.28)'
    ctx.lineWidth = isMajor ? 2.2 : 1.5
    ctx.stroke()

    // Small glowing diamond locator pip on major POIs
    let textStartX = margin + padX
    const centerY = height * 0.5
    if (isMajor) {
      const pipX = margin + padX + 5
      ctx.save()
      ctx.translate(pipX, centerY)
      ctx.rotate(Math.PI / 4)
      ctx.fillStyle = '#38bdf8'
      ctx.fillRect(-5, -5, 10, 10)
      ctx.restore()
      textStartX += pipArea
    }

    // Crisp tracked uppercase typography
    ctx.font = font
    ctx.textBaseline = 'middle'
    ctx.textAlign = 'left'
    ctx.shadowColor = isMajor ? 'rgba(56, 189, 248, 0.30)' : 'rgba(0, 0, 0, 0.55)'
    ctx.shadowBlur = isMajor ? 6 : 4
    ctx.fillStyle = isMajor ? '#f8fafc' : '#bae6fd'

    let cursorX = textStartX
    for (let i = 0; i < label.length; i++) {
      const ch = label[i]
      ctx.fillText(ch, cursorX, centerY + 1)
      cursorX += ctx.measureText(ch).width + tracking
    }
  }

  const texture = new THREE.CanvasTexture(canvas)
  texture.colorSpace = THREE.SRGBColorSpace
  texture.minFilter = THREE.LinearFilter
  texture.magFilter = THREE.LinearFilter
  texture.generateMipmaps = false
  texture.needsUpdate = true

  return { texture, aspect: width / Math.max(1, height) }
}

/** Smoothstep helper clamped to [0, 1]. */
function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / Math.max(1e-6, edge1 - edge0)))
  return t * t * (3 - 2 * t)
}

/** Smooth opacity curve by camera distance — fades labels cleanly when zoomed into a clash. */
function evaluateDistanceOpacity(dist: number, tier: 'major' | 'minor'): number {
  if (tier === 'major') {
    if (dist <= 18) return 0.0
    if (dist < 56) return 0.86 * smoothstep(18, 56, dist)
    if (dist <= 150) return 0.86
    if (dist < 255) return 0.86 - 0.58 * smoothstep(150, 255, dist)
    return 0.28
  }
  if (dist <= 24) return 0.0
  if (dist < 52) return 0.68 * smoothstep(24, 52, dist)
  if (dist <= 110) return 0.68
  if (dist < 160) return 0.68 * (1 - smoothstep(110, 160, dist))
  return 0
}

/** Gentle scale multiplier shrinking POI badges on close clash zoom to avoid obscuring players. */
function evaluateDistanceScale(dist: number, tier: 'major' | 'minor'): number {
  const closeMul = tier === 'major' ? 0.52 : 0.48
  const midMul = tier === 'major' ? 0.94 : 0.92
  const farMul = tier === 'major' ? 1.08 : 1.0
  if (dist < 56) {
    return closeMul + (midMul - closeMul) * smoothstep(18, 56, dist)
  }
  if (dist > 150) {
    return midMul + (farMul - midMul) * smoothstep(150, 240, dist)
  }
  return midMul
}

/**
 * Floating 3D Map POI Labels rendered as CanvasTexture THREE.Sprites (zero DOM reflows).
 * Includes automatic terrain elevation clearance and smooth distance-based opacity & scale fading.
 */
export function PoiLabels({ pois, bounds, terrain }: PoiLabelsProps) {
  const spriteRefs = useRef<(THREE.Sprite | null)[]>([])
  const scratchPos = useMemo(() => new THREE.Vector3(), [])

  const items = useMemo<PreparedPoiLabel[]>(() => {
    const out: PreparedPoiLabel[] = []
    for (let i = 0; i < pois.length; i++) {
      const poi = pois[i]
      if (!poi.name || !Number.isFinite(poi.cx) || !Number.isFinite(poi.cz)) continue

      const [sx, , sz] = worldToScene({ x: poi.cx, y: bounds.baseY, z: poi.cz }, bounds)
      const terrainY = terrain ? sampleTerrainSceneY(terrain, bounds, poi.cx, poi.cz) : null
      const clearance = poi.tier === 'major' ? 4.8 : 3.2
      const sy = (terrainY ?? 0.1) + clearance

      const { texture, aspect } = createPoiLabelTexture(poi.name, poi.tier)
      const height = poi.tier === 'major' ? 2.15 : 1.6
      const material = new THREE.SpriteMaterial({
        map: texture,
        transparent: true,
        opacity: poi.tier === 'major' ? 0.86 : 0.68,
        depthWrite: false,
        depthTest: false,
        toneMapped: false,
      })

      out.push({
        key: `${poi.tier}-${poi.name}-${i}`,
        position: [sx, sy, sz],
        scale: [height * aspect, height, 1],
        tier: poi.tier,
        texture,
        material,
      })
    }
    return out
  }, [pois, bounds, terrain])

  // Dispose every generated CanvasTexture and SpriteMaterial on update/unmount
  useEffect(() => {
    return () => {
      for (let i = 0; i < items.length; i++) {
        items[i].texture.dispose()
        items[i].material.dispose()
      }
    }
  }, [items])

  useFrame(({ camera }) => {
    for (let i = 0; i < items.length; i++) {
      const sprite = spriteRefs.current[i]
      if (!sprite) continue
      const item = items[i]
      scratchPos.set(item.position[0], item.position[1], item.position[2])
      const dist = camera.position.distanceTo(scratchPos)
      const op = evaluateDistanceOpacity(dist, item.tier)
      sprite.visible = op > 0.02
      if (sprite.visible) {
        item.material.opacity = op
        const mul = evaluateDistanceScale(dist, item.tier)
        sprite.scale.set(item.scale[0] * mul, item.scale[1] * mul, 1)
      }
    }
  })

  if (items.length === 0) return null

  return (
    <group name="map-poi-labels">
      {items.map((item, idx) => (
        <sprite
          key={item.key}
          ref={(el) => {
            spriteRefs.current[idx] = el
          }}
          position={item.position}
          scale={item.scale}
          material={item.material}
          renderOrder={5}
          frustumCulled={false}
        />
      ))}
    </group>
  )
}
