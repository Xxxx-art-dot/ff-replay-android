/**
 * Pure TypeScript on-device Free Fire .bin telemetry decoder.
 * Ported 1:1 from verified BIN_SCHEMA.md & tools/reference_extract_trajectories.py.
 * Runs identically inside Web Workers (Android Capacitor WebView) and Node.js parity tests.
 *
 * Verified opcodes decoded:
 * - 0x0006: 60-player position ticks (~13 Hz -> 2 Hz + instant state transitions, rec[13]==8 knocked)
 * - 0x0275: Safe Zone keyframes (phase, cx, cz, r, nx, nz, nr, subphase, dpsBase, dpsMax)
 * - 0x02b0: Map scene string (auto-detects solarus / MapID 29, etc.)
 * - 0x0251: Weapon definition overrides + 38 verified static weapon IDs (zero guessing)
 * - 0x02dd + 0x02e0: Gloo Walls (kind=2) & Tactical Shields (kind=468), exact quaternion yaw
 *   rot = 2*atan2(qy, qw) with deployer-facing perpendicular fallback, exact destroy tEnd
 * - 0x02a8: ShowDamage — PvP gunfire/headshot/shield hits (IsHealing==0) + healing aura ticks (IsHealing==1)
 * - 0x028b + 0x026b: KnockDown (HeadShot==1) & Dead (HitBodyPart==1) events
 * - 0x02a0 + 0x02a1: Throwable projectile launches & detonation impacts
 * - 0x029a: Airdrop deployments (position, duration, standard vs super airdrop)
 * - 0x0285 + 0x0286: StartReload & StopReload indicators
 * - 0x028c: KnockRevive events (fl=1, playerId = v[1])
 * - 0x02ed + 0x02cf: Static/placed explosive mines/oil-drums (13-varint batch records, 22/22 matched to 0x02cf breaks)
 * - 0x02ab: Vehicle explosions (exact world x, y, z)
 * - 0x026a: Safe Zone damage tick counter
 */
import type {
  DeathEvent,
  ExplosionEvent,
  HealingEvent,
  KnockEvent,
  LandmineEvent,
  OfflineTrajectories,
  ReloadEvent,
  ReviveEvent,
} from '../types/offline.ts'
import type {
  AirdropEvent,
  GlooWallEvent,
  HeadshotEvent,
  SafeZoneKeyframe,
  ShotTracerEvent,
  TerrainGrid,
  ThrowableEvent,
  TrajectorySample,
} from '../types/replay.ts'

const TERRAIN_MIN_VALID_Y = 0.0
const TERRAIN_MAX_VALID_Y = 95.0
const TERRAIN_MAX_ABS_VY = 3.5
const TERRAIN_BOUNDS_PAD_RATIO = 0.04
const TERRAIN_BOUNDS_ROUND_M = 5.0
const TERRAIN_PERCENTILE = 0.08
const TERRAIN_IDW_K = 8
const TERRAIN_MEDIAN_RADIUS = 1
const TERRAIN_SMOOTH_PASSES = 3
const TERRAIN_SMOOTH_VISITED_ALPHA = 0.45
const TERRAIN_SMOOTH_UNVISITED_ALPHA = 0.75

/** 38 strictly verified Free Fire weaponDataID mappings (zero guessing on unmapped IDs). */
export const STATIC_WEAPON_FALLBACK: Record<string, string> = {
  '-40': 'Finisher',
  '0': 'Zone / Utility',
  '13': 'VSS',
  '18': 'SKS',
  '21': 'Kar98k',
  '23': 'M79',
  '30': 'M60',
  '32': 'P90',
  '41': 'M1887',
  '45': 'M82B',
  '46': 'AUG',
  '48': 'Woodpecker',
  '49': 'Vector',
  '50': 'MAG-7',
  '54': 'Kord',
  '57': 'Kingfisher',
  '58': 'Mini Uzi',
  '60': 'MP5',
  '61': 'GoldM60-I',
  '75': 'M24',
  '89': 'AC80',
  '122': 'GoldM60-II',
  '123': 'GoldM60-III',
  '149': 'ThrowingKnife',
  '150': 'Bizon',
  '181': 'Trogon',
  '197': 'VSK94',
  '601': 'Grenade',
  '631': 'M249',
  '635': 'AWM',
  '805': 'M24',
  '812': 'SeaGull',
  '814': 'Skorp (EVO3)',
  '21006': 'Winchester',
  '30805': 'SeaGull',
  '30806': 'EVO3-FFWS',
  '30907': 'EVO3-Lv1',
  '30909': 'SeaGull-Lv1',
}

const MAP_KEY_PATTERNS: ReadonlyArray<readonly [string, string]> = [
  ['solarus', 'solarus'],
  ['solara', 'solarus'],
  ['bermuda', 'bermuda'],
  ['purgatory', 'purgatory'],
  ['kalahari', 'kalahari'],
  ['nexterra', 'nexterra'],
  ['alpine', 'alpine'],
]

const VERIFIED_MAP_IDS: Record<string, number> = {
  solarus: 29,
}

const POW2: number[] = []
for (let i = 0; i < 56; i++) POW2.push(Math.pow(2, i))

const sharedF32Buf = new ArrayBuffer(4)
const sharedF32View = new DataView(sharedF32Buf)
const utf8Decoder = new TextDecoder('utf-8', { fatal: false })

function u32ToF32(u: number): number {
  sharedF32View.setUint32(0, u >>> 0, true)
  return sharedF32View.getFloat32(0, true)
}

function roundN(v: number, digits: number): number {
  const f = digits === 1 ? 10 : digits === 2 ? 100 : digits === 3 ? 1000 : Math.pow(10, digits)
  return Math.round(v * f) / f
}

/**
 * Overflow-safe unsigned varint reader (supports up to 53-bit JS safe integers cleanly,
 * avoiding 32-bit signed bitwise truncation on large IDs or IEEE-754 bit patterns >= 0x80000000).
 */
function readVarint(buf: Uint8Array, startPos: number, endPos: number): [number, number] | null {
  let pos = startPos
  let val = 0
  let shift = 0
  while (pos < endPos && shift < 70) {
    const b = buf[pos++]
    if (shift < 28) {
      val += (b & 0x7f) << shift
    } else if (shift < 53) {
      val += (b & 0x7f) * POW2[shift]
    }
    if ((b & 0x80) === 0) {
      return [val, pos]
    }
    shift += 7
  }
  return null
}

export function zigzagDecode(v: number): number {
  if (v >= 0 && v <= 0xffffffff) {
    const u = v >>> 0
    return (u >>> 1) ^ -(u & 1)
  }
  const half = Math.floor(v / 2)
  return v % 2 === 1 ? -half - 1 : half
}

function readStrZz(buf: Uint8Array, startPos: number, endPos: number): [string, number] | null {
  const r = readVarint(buf, startPos, endPos)
  if (!r) return null
  const ln = Math.floor(r[0] / 2)
  const pos = r[1]
  if (ln < 0 || pos + ln > endPos) return null
  const str = utf8Decoder.decode(buf.subarray(pos, pos + ln))
  return [str, pos + ln]
}

function cleanWeaponName(raw: string): string {
  let cleaned = raw.replace(/（.*?）|\(.*?\)/g, '')
  let ascii = ''
  for (let i = 0; i < cleaned.length; i++) {
    const code = cleaned.charCodeAt(i)
    if (code >= 32 && code < 127) ascii += cleaned[i]
  }
  cleaned = ascii.replace(/-+/g, '-').replace(/^[\s\-_]+|[\s\-_]+$/g, '')
  return cleaned || raw.trim()
}

function parseVarintsExact(
  buf: Uint8Array,
  startPos: number,
  endPos: number,
): { vs: number[]; full: boolean } {
  let pos = startPos
  const vs: number[] = []
  while (pos < endPos) {
    const r = readVarint(buf, pos, endPos)
    if (!r) return { vs, full: false }
    vs.push(r[0])
    pos = r[1]
  }
  return { vs, full: pos === endPos }
}

function percentileSorted(vals: number[], q: number): number {
  if (vals.length === 1) return vals[0]
  const pos = q * (vals.length - 1)
  const lo = Math.floor(pos)
  const hi = Math.min(vals.length - 1, lo + 1)
  return vals[lo] + (vals[hi] - vals[lo]) * (pos - lo)
}

function idwFill(
  grid: Array<number | null>,
  visited: Uint8Array,
  cols: number,
  rows: number,
  clampMin: number,
  clampMax: number,
  k = TERRAIN_IDW_K,
): number[] {
  const out = grid.map((v) => (v === null ? 0 : v))
  const maxRad = Math.max(cols, rows)

  for (let r = 0; r < rows; r++) {
    const rowOff = r * cols
    for (let c = 0; c < cols; c++) {
      const idx = rowOff + c
      if (visited[idx]) continue

      const candidates: Array<[number, number]> = []
      let stopRad = maxRad
      let rad = 1
      while (rad <= stopRad) {
        const rLo = Math.max(0, r - rad)
        const rHi = Math.min(rows - 1, r + rad)
        const cLo = Math.max(0, c - rad)
        const cHi = Math.min(cols - 1, c + rad)

        for (const rr of [r - rad, r + rad]) {
          if (rr >= 0 && rr < rows) {
            const roff = rr * cols
            for (let cc = cLo; cc <= cHi; cc++) {
              const j = roff + cc
              if (visited[j]) {
                const dr = rr - r
                const dc = cc - c
                candidates.push([dr * dr + dc * dc, out[j]])
              }
            }
          }
        }
        for (let rr = rLo; rr <= rHi; rr++) {
          if (rr === r - rad || rr === r + rad) continue
          const roff = rr * cols
          for (const cc of [c - rad, c + rad]) {
            if (cc >= 0 && cc < cols) {
              const j = roff + cc
              if (visited[j]) {
                const dr = rr - r
                const dc = cc - c
                candidates.push([dr * dr + dc * dc, out[j]])
              }
            }
          }
        }

        if (candidates.length >= k && stopRad === maxRad) {
          candidates.sort((a, b) => a[0] - b[0])
          const kthD = Math.ceil(Math.sqrt(candidates[k - 1][0]))
          stopRad = Math.min(maxRad, Math.max(rad + 1, kthD))
        }
        rad++
      }

      if (candidates.length === 0) {
        out[idx] = clampMin
        continue
      }
      candidates.sort((a, b) => a[0] - b[0])
      let num = 0
      let den = 0
      const lim = Math.min(k, candidates.length)
      for (let i = 0; i < lim; i++) {
        const [d2, h] = candidates[i]
        const w = 1 / (d2 + 0.25)
        num += w * h
        den += w
      }
      const val = den > 0 ? num / den : clampMin
      out[idx] = Math.max(clampMin, Math.min(clampMax, val))
    }
  }
  return out
}

function buildTerrainGrid(
  groundSamples: Array<[number, number, number]>,
  gridSize = 64,
): TerrainGrid | undefined {
  if (groundSamples.length === 0) return undefined
  const size = Math.max(8, Math.min(128, Math.trunc(gridSize)))
  const cols = size
  const rows = size

  let rawMinX = Infinity
  let rawMaxX = -Infinity
  let rawMinZ = Infinity
  let rawMaxZ = -Infinity
  for (let i = 0; i < groundSamples.length; i++) {
    const s = groundSamples[i]
    if (s[0] < rawMinX) rawMinX = s[0]
    if (s[0] > rawMaxX) rawMaxX = s[0]
    if (s[2] < rawMinZ) rawMinZ = s[2]
    if (s[2] > rawMaxZ) rawMaxZ = s[2]
  }

  const padX = Math.max(10, (rawMaxX - rawMinX) * TERRAIN_BOUNDS_PAD_RATIO)
  const padZ = Math.max(10, (rawMaxZ - rawMinZ) * TERRAIN_BOUNDS_PAD_RATIO)
  const minX = Math.floor((rawMinX - padX) / TERRAIN_BOUNDS_ROUND_M) * TERRAIN_BOUNDS_ROUND_M
  const maxX = Math.ceil((rawMaxX + padX) / TERRAIN_BOUNDS_ROUND_M) * TERRAIN_BOUNDS_ROUND_M
  const minZ = Math.floor((rawMinZ - padZ) / TERRAIN_BOUNDS_ROUND_M) * TERRAIN_BOUNDS_ROUND_M
  const maxZ = Math.ceil((rawMaxZ + padZ) / TERRAIN_BOUNDS_ROUND_M) * TERRAIN_BOUNDS_ROUND_M
  const spanX = Math.max(1, maxX - minX)
  const spanZ = Math.max(1, maxZ - minZ)

  const totalCells = rows * cols
  const buckets = new Map<number, number[]>()
  for (let i = 0; i < groundSamples.length; i++) {
    const [x, y, z] = groundSamples[i]
    let c = Math.trunc(((x - minX) / spanX) * (cols - 1) + 0.5)
    let r = Math.trunc(((z - minZ) / spanZ) * (rows - 1) + 0.5)
    if (c < 0) c = 0
    else if (c >= cols) c = cols - 1
    if (r < 0) r = 0
    else if (r >= rows) r = rows - 1
    const idx = r * cols + c
    let arr = buckets.get(idx)
    if (!arr) {
      arr = []
      buckets.set(idx, arr)
    }
    arr.push(y)
  }

  const rawGrid: Array<number | null> = new Array(totalCells).fill(null)
  const visited = new Uint8Array(totalCells)
  let clampMin = Infinity
  let clampMax = -Infinity
  let visitedCount = 0

  for (const [idx, ys] of buckets.entries()) {
    ys.sort((a, b) => a - b)
    const h = percentileSorted(ys, TERRAIN_PERCENTILE)
    rawGrid[idx] = h
    visited[idx] = 1
    visitedCount++
    if (h < clampMin) clampMin = h
    if (h > clampMax) clampMax = h
  }
  if (visitedCount === 0) return undefined

  let grid = idwFill(rawGrid, visited, cols, rows, clampMin, clampMax)

  // 3x3 median filter
  const medR = TERRAIN_MEDIAN_RADIUS
  const medGrid = grid.slice()
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const nbrs: number[] = []
      for (let dr = -medR; dr <= medR; dr++) {
        const rr = r + dr
        if (rr >= 0 && rr < rows) {
          const roff = rr * cols
          for (let dc = -medR; dc <= medR; dc++) {
            const cc = c + dc
            if (cc >= 0 && cc < cols) nbrs.push(grid[roff + cc])
          }
        }
      }
      nbrs.sort((a, b) => a - b)
      medGrid[r * cols + c] = nbrs[nbrs.length >> 1]
    }
  }
  grid = medGrid

  // 5x5 outlier clamp (> 8m above neighbor median)
  const clampGrid = grid.slice()
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const nbrs: number[] = []
      for (let dr = -2; dr <= 2; dr++) {
        const rr = r + dr
        if (rr >= 0 && rr < rows) {
          const roff = rr * cols
          for (let dc = -2; dc <= 2; dc++) {
            const cc = c + dc
            if (cc >= 0 && cc < cols) nbrs.push(grid[roff + cc])
          }
        }
      }
      nbrs.sort((a, b) => a - b)
      const localMed = nbrs[nbrs.length >> 1]
      const idx = r * cols + c
      if (grid[idx] > localMed + 8.0) clampGrid[idx] = localMed + 4.0
    }
  }
  grid = clampGrid

  const kernel: ReadonlyArray<readonly [number, number, number]> = [
    [-1, -1, 1],
    [-1, 0, 2],
    [-1, 1, 1],
    [0, -1, 2],
    [0, 1, 2],
    [1, -1, 1],
    [1, 0, 2],
    [1, 1, 1],
  ]
  for (let pass = 0; pass < TERRAIN_SMOOTH_PASSES; pass++) {
    const nxt = grid.slice()
    for (let r = 0; r < rows; r++) {
      const rowOff = r * cols
      for (let c = 0; c < cols; c++) {
        const idx = rowOff + c
        let wsum = 0
        let vsum = 0
        for (let ki = 0; ki < kernel.length; ki++) {
          const [dr, dc, kw] = kernel[ki]
          const rr = r + dr
          const cc = c + dc
          if (rr >= 0 && rr < rows && cc >= 0 && cc < cols) {
            vsum += grid[rr * cols + cc] * kw
            wsum += kw
          }
        }
        if (wsum > 0) {
          const avg = vsum / wsum
          const alpha = visited[idx] ? TERRAIN_SMOOTH_VISITED_ALPHA : TERRAIN_SMOOTH_UNVISITED_ALPHA
          nxt[idx] = grid[idx] * (1 - alpha) + avg * alpha
        }
      }
    }
    grid = nxt
  }

  const heights = new Array<number>(totalCells)
  let minY = Infinity
  let maxY = -Infinity
  for (let i = 0; i < totalCells; i++) {
    const h = roundN(grid[i], 1)
    heights[i] = h
    if (h < minY) minY = h
    if (h > maxY) maxY = h
  }

  return {
    cols,
    rows,
    minX: roundN(minX, 1),
    maxX: roundN(maxX, 1),
    minZ: roundN(minZ, 1),
    maxZ: roundN(maxZ, 1),
    minY,
    maxY,
    heights,
  }
}

type RawPt = [number, number, number, number]

function bisectLeftPts(pts: RawPt[], t: number): number {
  let lo = 0
  let hi = pts.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (pts[mid][0] < t) lo = mid + 1
    else hi = mid
  }
  return lo
}

function interpolatePos(pts: RawPt[] | undefined, t: number, maxGap = 2.5): [number, number, number] | null {
  if (!pts || pts.length === 0) return null
  const idx = bisectLeftPts(pts, t)
  if (idx === 0) {
    const [t0, x0, y0, z0] = pts[0]
    return Math.abs(t0 - t) <= maxGap ? [x0, y0, z0] : null
  }
  if (idx >= pts.length) {
    const [t0, x0, y0, z0] = pts[pts.length - 1]
    return Math.abs(t0 - t) <= maxGap ? [x0, y0, z0] : null
  }
  const [t0, x0, y0, z0] = pts[idx - 1]
  const [t1, x1, y1, z1] = pts[idx]
  const d0 = t - t0
  const d1 = t1 - t
  if (d0 > maxGap && d1 > maxGap) return null
  if (d0 <= maxGap && d1 <= maxGap && t1 > t0) {
    const a = d0 / (t1 - t0)
    return [x0 + a * (x1 - x0), y0 + a * (y1 - y0), z0 + a * (z1 - z0)]
  }
  return d0 <= d1 ? [x0, y0, z0] : [x1, y1, z1]
}

function detectMapFrom02b0(buf: Uint8Array, pStart: number, pEnd: number): { key: string | null; raw: string | null } {
  let rawStr: string | null = null
  if (pEnd - pStart >= 10) {
    const sr = readStrZz(buf, pStart + 7, pEnd)
    if (sr && sr[0]) {
      rawStr = sr[0]
      const low = sr[0].toLowerCase()
      for (const [token, key] of MAP_KEY_PATTERNS) {
        if (low.includes(token)) return { key, raw: rawStr }
      }
    }
  }
  const rawAll = utf8Decoder.decode(buf.subarray(pStart, pEnd)).toLowerCase()
  for (const [token, key] of MAP_KEY_PATTERNS) {
    if (rawAll.includes(token)) return { key, raw: rawStr ?? rawAll }
  }
  return { key: null, raw: rawStr }
}

export interface DecodeOptions {
  hz?: number
  gridSize?: number
  onProgress?: (pct: number, stage: string) => void
}

export function decodeBin(buf: Uint8Array, options: DecodeOptions = {}): OfflineTrajectories {
  const hz = options.hz ?? 2.0
  const gridSize = options.gridSize ?? 64
  const onProgress = options.onProgress

  const minDt = 1.0 / Math.max(0.5, Math.min(10.0, hz))
  const n = buf.byteLength
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)

  let off = 0
  let maxTs = 0
  let lastPct = -1

  const report = (pct: number, stage: string) => {
    if (!onProgress) return
    const clamped = Math.max(0, Math.min(100, Math.trunc(pct)))
    if (clamped !== lastPct) {
      lastPct = clamped
      onProgress(clamped, stage)
    }
  }

  report(0, 'Scanning .bin packets…')

  const tracks = new Map<number, TrajectorySample[]>()
  const rawTracks = new Map<number, RawPt[]>()
  const lastEmitT = new Map<number, number>()
  const lastState = new Map<number, number>()
  const lastGroundCheck = new Map<number, [number, number]>()
  const zones: SafeZoneKeyframe[] = []
  const weapons: Record<string, string> = { ...STATIC_WEAPON_FALLBACK }
  const groundSamples: Array<[number, number, number]> = []

  let detectedMapKey: string | null = null
  let detectedMapString: string | null = null

  interface RawGlooSpawn {
    id: number
    tStart: number
    x: number
    y: number
    z: number
    qy: number
    qw: number
    ownerId: number
    teamId: number
    kind: number
    hp: number
  }

  const glooSpawns: RawGlooSpawn[] = []
  const glooDestroys = new Map<number, number>()
  const rawShots: Array<[number, number, number, number, number, number]> = []
  const healing: HealingEvent[] = []
  const reloads: ReloadEvent[] = []
  const rawRevives: Array<[number, number]> = []
  const knocks: KnockEvent[] = []
  const deathsBin: DeathEvent[] = []
  const throwLaunches = new Map<number, [number, number, number, number, number, number]>()
  const throwImpacts = new Map<number, [number, number, number, number]>()
  const headshots: HeadshotEvent[] = []
  const airdrops: AirdropEvent[] = []

  // Static & placed explosive hazards from 0x02ed (matched 22/22 by oid with 0x02cf OILDRUMS_BROKEN)
  const hazardSpawns = new Map<number, { t: number; x: number; y: number; z: number; ownerId?: number }>()
  const brokenHazards = new Map<number, number>()
  const explosions: ExplosionEvent[] = []

  let zoneDmgCount = 0
  let healingTickCount = 0
  let headshotKnockCount = 0
  let headshotKillCount = 0
  let vehicleExplodeCount = 0
  let posPackets = 0
  let rawSamples = 0
  let packetIdx = 0

  const recVals = new Array<number>(19)

  while (off + 10 <= n) {
    const ts = dv.getFloat32(off + 1, true)
    const opcode = dv.getUint16(off + 5, false)
    const flags = buf[off + 7]
    const plen = dv.getUint16(off + 8, true)

    if (!(ts >= 0 && ts <= 7200) || Number.isNaN(ts) || off + 10 + plen > n) {
      break
    }
    if (ts > maxTs) maxTs = ts

    const pStart = off + 10
    const pEnd = pStart + plen
    off = pEnd

    if ((++packetIdx & 2047) === 0 && n > 0) {
      report(Math.floor((off / n) * 82), 'Decoding telemetry packets…')
    }

    if (opcode === 0x02b0 && detectedMapKey === null) {
      const det = detectMapFrom02b0(buf, pStart, pEnd)
      if (det.raw && !detectedMapString) detectedMapString = det.raw
      if (det.key) detectedMapKey = det.key
      continue
    }

    if (opcode === 0x0251 && plen >= 10 && buf[pStart + 1] === 0x00 && buf[pStart + 2] === 0x02) {
      const fc = readVarint(buf, pStart + 3, pEnd)
      if (fc) {
        const widR = readStrZz(buf, fc[1], pEnd)
        if (widR && /^\d+$/.test(widR[0])) {
          const wnR = readStrZz(buf, widR[1], pEnd)
          if (wnR) {
            const clean = cleanWeaponName(wnR[0])
            if (clean && !(widR[0] in weapons)) {
              weapons[widR[0]] = clean
            }
          }
        }
      }
      continue
    }

    if (opcode === 0x0251 && plen >= 16 && buf[pStart + 1] === 0x03 && buf[pStart + 2] === 0x02) {
      const fc = readVarint(buf, pStart + 3, pEnd)
      if (fc) {
        const skinIdR = readStrZz(buf, fc[1], pEnd)
        if (skinIdR) {
          const snameR = readStrZz(buf, skinIdR[1], pEnd)
          if (snameR) {
            const regR = readStrZz(buf, snameR[1], pEnd)
            if (regR) {
              const gapR = readStrZz(buf, regR[1], pEnd)
              if (gapR) {
                const baseWidR = readStrZz(buf, gapR[1], pEnd)
                if (baseWidR && /^\d+$/.test(baseWidR[0])) {
                  const baseLabel = cleanWeaponName(snameR[0].split(' - ')[0])
                  if (baseLabel && !(baseWidR[0] in weapons)) {
                    weapons[baseWidR[0]] = baseLabel
                  }
                }
              }
            }
          }
        }
      }
      continue
    }

    if (opcode === 0x0006 && plen >= 2) {
      const cr = readVarint(buf, pStart + 1, pEnd)
      if (!cr) continue
      const cntRaw = cr[0]
      if (cntRaw % 2 !== 0) continue
      const cnt = cntRaw >> 1
      let pos = cr[1]
      const recs: Array<[number, number, number, number, number]> = []
      let ok = true
      for (let i = 0; i < cnt; i++) {
        for (let k = 0; k < 19; k++) {
          const r = readVarint(buf, pos, pEnd)
          if (!r) {
            ok = false
            break
          }
          recVals[k] = r[0]
          pos = r[1]
        }
        if (!ok) break
        const slot = recVals[0]
        const x = zigzagDecode(recVals[1]) / 1000.0
        const y = zigzagDecode(recVals[2]) / 1000.0
        const z = zigzagDecode(recVals[3]) / 1000.0
        if (y > 600.0) continue
        const state = recVals[13] === 8 ? 1 : 0
        recs.push([slot, x, y, z, state])
      }
      if (!ok) continue
      posPackets++
      for (let i = 0; i < recs.length; i++) {
        const [slot, x, y, z, state] = recs[i]
        rawSamples++
        let rList = rawTracks.get(slot)
        if (!rList) {
          rList = []
          rawTracks.set(slot, rList)
        }
        rList.push([ts, x, y, z])

        const prevGc = lastGroundCheck.get(slot)
        lastGroundCheck.set(slot, [ts, y])
        if (prevGc !== undefined && y >= TERRAIN_MIN_VALID_Y && y <= TERRAIN_MAX_VALID_Y) {
          const dt = ts - prevGc[0]
          const isAirborneStep =
            dt >= 0.01 && dt <= 2.0 && Math.abs(y - prevGc[1]) / dt > TERRAIN_MAX_ABS_VY
          if (!isAirborneStep) {
            groundSamples.push([x, y, z])
          }
        }

        const prevT = lastEmitT.get(slot) ?? -999.0
        const prevSt = lastState.get(slot) ?? -1
        if (ts - prevT >= minDt || state !== prevSt) {
          let tList = tracks.get(slot)
          if (!tList) {
            tList = []
            tracks.set(slot, tList)
          }
          tList.push([roundN(ts, 2), roundN(x, 1), roundN(y, 1), roundN(z, 1), state])
          lastEmitT.set(slot, ts)
          lastState.set(slot, state)
        }
      }
    } else if (opcode === 0x0275) {
      const { vs, full } = parseVarintsExact(buf, pStart, pEnd)
      if (full && vs.length === 15) {
        const durS = Math.max(0, (vs[9] - vs[8]) / 1000.0)
        const sub = vs[7]
        zones.push({
          phase: vs[0],
          subphase: sub,
          t0: roundN(ts, 2),
          t1: roundN(ts + durS, 2),
          cx: roundN(zigzagDecode(vs[1]) / 1000.0, 2),
          cz: roundN(zigzagDecode(vs[2]) / 1000.0, 2),
          r: vs[3],
          nx: roundN(zigzagDecode(vs[4]) / 1000.0, 2),
          nz: roundN(zigzagDecode(vs[5]) / 1000.0, 2),
          nr: vs[6],
          shrinking: sub === 2 || sub === 7,
          dpsBase: roundN(u32ToF32(vs[13]), 1),
          dpsMax: roundN(u32ToF32(vs[14]), 1),
        })
      }
    } else if (opcode === 0x02dd && flags === 0) {
      const { vs, full } = parseVarintsExact(buf, pStart, pEnd)
      if (full && vs.length === 18) {
        const ownerId = vs[15]
        const teamId = ((ownerId >>> 0) >>> 24) & 0xff
        glooSpawns.push({
          id: vs[0],
          tStart: ts,
          x: zigzagDecode(vs[4]) / 1000.0,
          y: zigzagDecode(vs[5]) / 1000.0,
          z: zigzagDecode(vs[6]) / 1000.0,
          qy: zigzagDecode(vs[8]) / 1000.0,
          qw: zigzagDecode(vs[10]) / 1000.0,
          ownerId,
          teamId,
          kind: vs[2],
          hp: vs[3],
        })
      }
    } else if (opcode === 0x02e0 && flags === 0) {
      const { vs, full } = parseVarintsExact(buf, pStart, pEnd)
      if (full && vs.length >= 1) {
        glooDestroys.set(vs[0], ts)
      }
    } else if (opcode === 0x02a8 && flags === 0) {
      const { vs, full } = parseVarintsExact(buf, pStart, pEnd)
      if (full && vs.length === 14 && vs[0] > 0 && vs[1] > 0) {
        if (vs[5] === 1) {
          healingTickCount++
          healing.push({
            t: roundN(ts, 2),
            playerId: vs[1],
            amount: vs[2],
          })
        } else {
          const shd = vs.length > 12 && vs[12] > 0 ? vs[12] : 0
          rawShots.push([ts, vs[0], vs[1], vs[2], vs[3], shd])
        }
      }
    } else if (opcode === 0x028b && flags === 0) {
      const r0 = readVarint(buf, pStart, pEnd)
      if (r0) {
        const r1 = readVarint(buf, r0[1], pEnd)
        if (r1) {
          const r2 = readStrZz(buf, r1[1], pEnd)
          if (r2) {
            let pos = r2[1]
            const fvals: number[] = []
            for (let k = 0; k < 6; k++) {
              const rv = readVarint(buf, pos, pEnd)
              if (!rv) break
              fvals.push(rv[0])
              pos = rv[1]
            }
            if (fvals.length === 6) {
              const isHs = fvals[5] === 1
              const weaponId = zigzagDecode(fvals[0])
              knocks.push({
                t: roundN(ts, 2),
                killerId: r1[0],
                victimId: r0[0],
                headshot: isHs,
                weaponId,
              })
              if (isHs) {
                headshots.push({
                  t: roundN(ts, 2),
                  killerId: r1[0],
                  victimId: r0[0],
                  kind: 'knock',
                })
                headshotKnockCount++
              }
            }
          }
        }
      }
    } else if (opcode === 0x026b && flags === 0) {
      const r0 = readVarint(buf, pStart, pEnd)
      if (r0) {
        const r1 = readVarint(buf, r0[1], pEnd)
        if (r1) {
          const r2 = readStrZz(buf, r1[1], pEnd)
          if (r2) {
            const r3 = readVarint(buf, r2[1], pEnd)
            if (r3) {
              const r4 = readVarint(buf, r3[1], pEnd)
              const isHs = Boolean(r4 && r4[0] === 1)
              const weaponId = zigzagDecode(r3[0])
              deathsBin.push({
                t: roundN(ts, 2),
                killerId: r1[0],
                victimId: r0[0],
                headshot: isHs,
                weaponId,
              })
              if (isHs) {
                headshots.push({
                  t: roundN(ts, 2),
                  killerId: r1[0],
                  victimId: r0[0],
                  kind: 'kill',
                })
                headshotKillCount++
              }
            }
          }
        }
      }
    } else if (opcode === 0x029a && flags === 0) {
      const { vs, full } = parseVarintsExact(buf, pStart, pEnd)
      if (full && vs.length >= 3) {
        airdrops.push({
          t: roundN(ts, 2),
          x: roundN(zigzagDecode(vs[0]) / 1000.0, 1),
          y: roundN(zigzagDecode(vs[1]) / 1000.0, 1),
          z: roundN(zigzagDecode(vs[2]) / 1000.0, 1),
          duration: vs.length > 3 ? vs[3] : 10,
          airdropType: vs.length > 4 ? vs[4] : 0,
        })
      }
    } else if (opcode === 0x02ab && flags === 0) {
      vehicleExplodeCount++
      const { vs, full } = parseVarintsExact(buf, pStart, pEnd)
      if (full && vs.length >= 4) {
        explosions.push({
          t: roundN(ts, 2),
          x: roundN(zigzagDecode(vs[1]) / 1000.0, 1),
          y: roundN(zigzagDecode(vs[2]) / 1000.0, 1),
          z: roundN(zigzagDecode(vs[3]) / 1000.0, 1),
          kind: 'vehicle',
        })
      }
    } else if (opcode === 0x02a0 && flags === 0) {
      const { vs, full } = parseVarintsExact(buf, pStart, pEnd)
      if (full && vs.length >= 10) {
        const pid = vs[0]
        const ptype = vs[1]
        const x0 = zigzagDecode(vs[3]) / 1000.0
        const y0 = zigzagDecode(vs[4]) / 1000.0
        const z0 = zigzagDecode(vs[5]) / 1000.0
        const teamId = ((vs[9] >>> 0) >>> 24) & 0xff
        throwLaunches.set(pid, [ts, ptype, teamId, x0, y0, z0])
      }
    } else if (opcode === 0x02a1 && flags === 0) {
      const { vs, full } = parseVarintsExact(buf, pStart, pEnd)
      if (full && vs.length >= 5) {
        throwImpacts.set(vs[0], [ts, vs[2], vs[3], vs[4]])
      }
    } else if (opcode === 0x026a && flags === 0) {
      const { vs, full } = parseVarintsExact(buf, pStart, pEnd)
      if (full && vs.length === 8 && vs[0] === vs[1] && vs[4] === 1) {
        zoneDmgCount++
      }
    } else if (opcode === 0x0285 && flags === 0) {
      // S2C_RUDP_StartReload_Res: [0] PlayerID, [1] f32 ReloadSpeed
      const { vs, full } = parseVarintsExact(buf, pStart, pEnd)
      if (full && vs.length >= 2 && vs[0] > 0) {
        reloads.push({ t: roundN(ts, 2), playerId: vs[0], phase: 'start' })
      }
    } else if (opcode === 0x0286 && flags === 0) {
      // S2C_RUDP_StopReload_Res: [0] PlayerID, [1] RemainingAmmo
      const { vs, full } = parseVarintsExact(buf, pStart, pEnd)
      if (full && vs.length >= 2 && vs[0] > 0) {
        reloads.push({ t: roundN(ts, 2), playerId: vs[0], phase: 'end' })
      }
    } else if (opcode === 0x028c) {
      // KNOCK_REVIVE (fl=1): [0] seq/id, [1] revived PlayerID
      const { vs, full } = parseVarintsExact(buf, pStart, pEnd)
      if (full && vs.length >= 2 && vs[1] > 255) {
        rawRevives.push([ts, vs[1]])
      }
    } else if (opcode === 0x02ed) {
      // LANDMINE_ADD / static world explosive hazards:
      // Batch format (fl=3): v[0] = count*2, followed by count * 13-varint records:
      // [idx, oid, zz_x, zz_y, zz_z, qx, qy, qz, qw, kind, radiusF32, 0, 0]
      // Single mid-match mine placement fallback: 13-varint record without count prefix.
      const { vs, full } = parseVarintsExact(buf, pStart, pEnd)
      if (full && vs.length >= 14 && vs[0] % 2 === 0 && 1 + (vs[0] >> 1) * 13 === vs.length) {
        const cnt = vs[0] >> 1
        for (let i = 0; i < cnt; i++) {
          const base = 1 + i * 13
          const oid = vs[base + 1]
          const x = roundN(zigzagDecode(vs[base + 2]) / 1000.0, 1)
          const y = roundN(zigzagDecode(vs[base + 3]) / 1000.0, 1)
          const z = roundN(zigzagDecode(vs[base + 4]) / 1000.0, 1)
          hazardSpawns.set(oid, { t: roundN(ts, 2), x, y, z })
        }
      } else if (full && vs.length === 13) {
        const oid = vs[1]
        const x = roundN(zigzagDecode(vs[2]) / 1000.0, 1)
        const y = roundN(zigzagDecode(vs[3]) / 1000.0, 1)
        const z = roundN(zigzagDecode(vs[4]) / 1000.0, 1)
        hazardSpawns.set(oid, { t: roundN(ts, 2), x, y, z })
      }
    } else if (opcode === 0x02cf && flags === 0) {
      // OILDRUMS_BROKEN: [0] oid (matches 0x02ed rec[1] 22/22 = 100%), [1] breaker PID, [2] state (1=hit, 2=explode)
      const { vs, full } = parseVarintsExact(buf, pStart, pEnd)
      if (full && vs.length >= 2) {
        const oid = vs[0]
        const st = vs.length > 2 ? vs[2] : 2
        const hzItem = hazardSpawns.get(oid)
        if (st === 2 || !brokenHazards.has(oid)) {
          if (st === 2) {
            brokenHazards.set(oid, roundN(ts, 2))
            if (hzItem) {
              explosions.push({
                t: roundN(ts, 2),
                x: hzItem.x,
                y: hzItem.y,
                z: hzItem.z,
                kind: 'barrel',
              })
            }
          }
        }
      }
    }
  }

  report(84, 'Resolving Gloo Walls, tracers & throwables…')

  // Finalize Gloo Walls / tactical shields with exact quaternion yaw or perpendicular deployer fallback
  const glooWalls: GlooWallEvent[] = []
  for (let i = 0; i < glooSpawns.length; i++) {
    const gw = glooSpawns[i]
    const fallbackEnd = Math.min(gw.tStart + (gw.kind === 468 ? 12.0 : 60.0), maxTs)
    let tEnd = glooDestroys.get(gw.id) ?? fallbackEnd
    if (tEnd < gw.tStart) tEnd = gw.tStart

    let rot = 0
    const qNorm = Math.hypot(gw.qy, gw.qw)
    if (qNorm > 0.2) {
      rot = 2.0 * Math.atan2(gw.qy, gw.qw)
    } else {
      const ownerSlot = gw.ownerId & 0xff
      const ownerPos = interpolatePos(rawTracks.get(ownerSlot), gw.tStart, 3.0)
      if (ownerPos) {
        rot = Math.atan2(gw.x - ownerPos[0], gw.z - ownerPos[2])
      }
    }

    glooWalls.push({
      id: gw.id,
      tStart: roundN(gw.tStart, 2),
      tEnd: roundN(tEnd, 2),
      x: roundN(gw.x, 1),
      y: roundN(gw.y, 1),
      z: roundN(gw.z, 1),
      rot: roundN(rot, 3),
      teamId: gw.teamId,
      kind: gw.kind,
      hp: gw.hp,
    })
  }

  // Finalize PvP shot tracers interpolated from raw ~13 Hz 0x0006 samples
  const shots: ShotTracerEvent[] = []
  let headshotHitCount = 0
  for (let i = 0; i < rawShots.length; i++) {
    const [ts, fromId, toId, dmg, hzCode, shd] = rawShots[i]
    const fSlot = fromId & 0xff
    const tSlot = toId & 0xff
    const p1 = interpolatePos(rawTracks.get(fSlot), ts)
    if (!p1) continue
    const p2 = interpolatePos(rawTracks.get(tSlot), ts)
    if (!p2) continue
    const shot: ShotTracerEvent = {
      t: roundN(ts, 2),
      fromId,
      toId,
      dmg,
      hz: hzCode,
      x1: roundN(p1[0], 1),
      y1: roundN(p1[1], 1),
      z1: roundN(p1[2], 1),
      x2: roundN(p2[0], 1),
      y2: roundN(p2[1], 1),
      z2: roundN(p2[2], 1),
    }
    if (hzCode === 1) {
      shot.hs = true
      headshotHitCount++
    }
    if (shd > 0) {
      shot.shd = shd
    }
    shots.push(shot)
  }

  headshots.sort((a, b) => a.t - b.t)

  // Finalize revives with interpolated world coordinates
  const revives: ReviveEvent[] = []
  for (let i = 0; i < rawRevives.length; i++) {
    const [ts, pid] = rawRevives[i]
    const pos = interpolatePos(rawTracks.get(pid & 0xff), ts, 5.0)
    const rev: ReviveEvent = {
      t: roundN(ts, 2),
      reviverId: null,
      playerId: pid,
    }
    if (pos) {
      rev.x = roundN(pos[0], 1)
      rev.y = roundN(pos[1], 1)
      rev.z = roundN(pos[2], 1)
    }
    revives.push(rev)
  }

  // Finalize landmines / explosive map hazards
  const landmines: LandmineEvent[] = []
  for (const [oid, hzItem] of hazardSpawns.entries()) {
    const tEnd = brokenHazards.get(oid)
    landmines.push({
      t: hzItem.t,
      x: hzItem.x,
      y: hzItem.y,
      z: hzItem.z,
      ownerId: hzItem.ownerId,
      tEnd,
    })
  }
  explosions.sort((a, b) => a.t - b.t)

  // Finalize matched throwable projectiles
  const throwables: ThrowableEvent[] = []
  const sortedPids = Array.from(throwLaunches.keys()).sort((a, b) => a - b)
  for (let i = 0; i < sortedPids.length; i++) {
    const pid = sortedPids[i]
    const launch = throwLaunches.get(pid)!
    const imp = throwImpacts.get(pid)
    if (!imp) continue
    const [t0, ptype, teamId, x0, y0, z0] = launch
    const [rawT1, rx1, ry1, rz1] = imp
    if (rx1 === 0 && ry1 === 0 && rz1 === 0) continue
    const x1 = zigzagDecode(rx1) / 1000.0
    const y1 = zigzagDecode(ry1) / 1000.0
    const z1 = zigzagDecode(rz1) / 1000.0
    const t1 = rawT1 < t0 ? t0 : rawT1
    throwables.push({
      id: pid,
      type: ptype,
      tStart: roundN(t0, 2),
      tEnd: roundN(t1, 2),
      teamId,
      x0: roundN(x0, 1),
      y0: roundN(y0, 1),
      z0: roundN(z0, 1),
      x1: roundN(x1, 1),
      y1: roundN(y1, 1),
      z1: roundN(z1, 1),
    })
  }

  report(92, 'Building fallback ground heightmap…')
  const terrain = buildTerrainGrid(groundSamples, gridSize)

  const detectedMapId =
    detectedMapKey && detectedMapKey in VERIFIED_MAP_IDS
      ? VERIFIED_MAP_IDS[detectedMapKey]
      : null

  const sortedSlots = Array.from(tracks.keys()).sort((a, b) => a - b)
  const playersOut: Record<string, TrajectorySample[]> = {}
  let emittedSamples = 0
  for (let i = 0; i < sortedSlots.length; i++) {
    const slot = sortedSlots[i]
    const pts = tracks.get(slot)!
    playersOut[String(slot)] = pts
    emittedSamples += pts.length
  }

  const sortedWeaponKeys = Object.keys(weapons).sort((a, b) => Number(a) - Number(b))
  const sortedWeapons: Record<string, string> = {}
  for (let i = 0; i < sortedWeaponKeys.length; i++) {
    const k = sortedWeaponKeys[i]
    sortedWeapons[k] = weapons[k]
  }

  report(100, 'Telemetry ready')

  return {
    version: 1,
    sampleRateHz: hz,
    duration: roundN(maxTs, 2),
    mapId: detectedMapId,
    mapKey: detectedMapKey,
    mapString: detectedMapString,
    stats: {
      posPackets,
      rawSamples,
      emittedSamples,
      playerCount: sortedSlots.length,
      zoneCount: zones.length,
      weaponCount: sortedWeaponKeys.length,
      glooWallCount: glooWalls.length,
      shotCount: shots.length,
      throwableCount: throwables.length,
      zoneDmgCount,
      headshotHitCount,
      headshotKnockCount,
      headshotKillCount,
      healingTickCount,
      airdropCount: airdrops.length,
      vehicleExplodeCount,
    },
    players: playersOut,
    zones,
    terrain,
    weapons: sortedWeapons,
    glooWalls,
    shots,
    throwables,
    headshots,
    airdrops,
    healing,
    reloads,
    revives,
    knocks,
    deathsBin,
    landmines,
    explosions,
  }
}
