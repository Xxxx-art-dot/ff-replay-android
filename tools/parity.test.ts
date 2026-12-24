/**
 * Node parity test for src/bin/decoder.ts against the verified Python reference output.
 * Usage:
 *   node --experimental-strip-types tools/parity.test.ts [optional_path_to_bin]
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { decodeBin } from '../src/bin/decoder.ts'
import type { ReplayTrajectories } from '../src/types/replay.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const projectRoot = path.resolve(__dirname, '..')

const candidateBins = [
  process.argv[2],
  '/opt/ff-replay-viewer/ReplayInfo_2127500113607620608_2026-11-30-21-28-49.bin',
  '/home/antigravity/ff-replay-viewer/scratch/demo.bin',
].filter((p): p is string => Boolean(p && fs.existsSync(p)))

if (candidateBins.length === 0) {
  console.error('FAIL: No ReplayInfo .bin file found for parity check.')
  process.exit(1)
}

const binPath = candidateBins[0]
const vpsPythonRef = '/opt/ff-replay-viewer/public/demo-trajectories.json'
const refJsonPath = fs.existsSync(vpsPythonRef)
  ? vpsPythonRef
  : path.join(projectRoot, 'public', 'demo-trajectories.json')

const t0 = performance.now()
const rawBuf = fs.readFileSync(binPath)
const decoded = decodeBin(new Uint8Array(rawBuf.buffer, rawBuf.byteOffset, rawBuf.byteLength), {
  hz: 2.0,
  gridSize: 64,
})
const dtMs = Math.round(performance.now() - t0)

const ref = JSON.parse(fs.readFileSync(refJsonPath, 'utf-8')) as ReplayTrajectories

interface CheckRow {
  metric: string
  expected: string | number
  actual: string | number
  pass: boolean
}

const rows: CheckRow[] = [
  {
    metric: 'mapKey / mapId',
    expected: `${ref.mapKey}:${ref.mapId}`,
    actual: `${decoded.mapKey}:${decoded.mapId}`,
    pass: decoded.mapKey === ref.mapKey && decoded.mapId === ref.mapId,
  },
  {
    metric: 'playerCount',
    expected: ref.stats.playerCount,
    actual: decoded.stats.playerCount,
    pass: decoded.stats.playerCount === ref.stats.playerCount && decoded.stats.playerCount === 60,
  },
  {
    metric: 'posPackets',
    expected: ref.stats.posPackets,
    actual: decoded.stats.posPackets,
    pass: decoded.stats.posPackets === ref.stats.posPackets,
  },
  {
    metric: 'rawSamples',
    expected: ref.stats.rawSamples,
    actual: decoded.stats.rawSamples,
    pass: decoded.stats.rawSamples === ref.stats.rawSamples,
  },
  {
    metric: 'emittedSamples',
    expected: ref.stats.emittedSamples,
    actual: decoded.stats.emittedSamples,
    pass: decoded.stats.emittedSamples === ref.stats.emittedSamples,
  },
  {
    metric: 'zoneCount',
    expected: ref.stats.zoneCount,
    actual: decoded.stats.zoneCount,
    pass: decoded.stats.zoneCount === ref.stats.zoneCount && decoded.stats.zoneCount === 12,
  },
  {
    metric: 'headshotHitCount',
    expected: ref.stats.headshotHitCount ?? 150,
    actual: decoded.stats.headshotHitCount ?? 0,
    pass: decoded.stats.headshotHitCount === (ref.stats.headshotHitCount ?? 150),
  },
  {
    metric: 'headshotKnockCount',
    expected: ref.stats.headshotKnockCount ?? 41,
    actual: decoded.stats.headshotKnockCount ?? 0,
    pass: decoded.stats.headshotKnockCount === (ref.stats.headshotKnockCount ?? 41),
  },
  {
    metric: 'headshotKillCount',
    expected: ref.stats.headshotKillCount ?? 28,
    actual: decoded.stats.headshotKillCount ?? 0,
    pass: decoded.stats.headshotKillCount === (ref.stats.headshotKillCount ?? 28),
  },
  {
    metric: 'glooWallCount',
    expected: ref.stats.glooWallCount ?? 862,
    actual: decoded.stats.glooWallCount ?? 0,
    pass: decoded.stats.glooWallCount === (ref.stats.glooWallCount ?? 862),
  },
  {
    metric: 'shotCount (clean PvP)',
    expected: ref.stats.shotCount ?? 3132,
    actual: decoded.stats.shotCount ?? 0,
    pass: decoded.stats.shotCount === (ref.stats.shotCount ?? 3132),
  },
  {
    metric: 'healingTickCount',
    expected: ref.stats.healingTickCount ?? 604,
    actual: decoded.stats.healingTickCount ?? 0,
    pass: decoded.stats.healingTickCount === (ref.stats.healingTickCount ?? 604),
  },
  {
    metric: 'throwableCount',
    expected: ref.stats.throwableCount ?? 104,
    actual: decoded.stats.throwableCount ?? 0,
    pass: decoded.stats.throwableCount === (ref.stats.throwableCount ?? 104),
  },
  {
    metric: 'airdropCount',
    expected: ref.stats.airdropCount ?? 7,
    actual: decoded.stats.airdropCount ?? 0,
    pass: decoded.stats.airdropCount === (ref.stats.airdropCount ?? 7),
  },
  {
    metric: 'vehicleExplodeCount',
    expected: ref.stats.vehicleExplodeCount ?? 4,
    actual: decoded.stats.vehicleExplodeCount ?? 0,
    pass: decoded.stats.vehicleExplodeCount === (ref.stats.vehicleExplodeCount ?? 4),
  },
  {
    metric: 'zoneDmgCount',
    expected: ref.stats.zoneDmgCount ?? 5922,
    actual: decoded.stats.zoneDmgCount ?? 0,
    pass: decoded.stats.zoneDmgCount === (ref.stats.zoneDmgCount ?? 5922),
  },
]

// Per-player sample count + max positional rounding delta check
let maxPosDiff = 0
let mismatchedTrackCounts = 0
for (const [slot, refPts] of Object.entries(ref.players)) {
  const actPts = decoded.players[slot]
  if (!actPts || actPts.length !== refPts.length) {
    mismatchedTrackCounts++
    continue
  }
  for (let i = 0; i < refPts.length; i++) {
    const dx = Math.abs(actPts[i][1] - refPts[i][1])
    const dy = Math.abs(actPts[i][2] - refPts[i][2])
    const dz = Math.abs(actPts[i][3] - refPts[i][3])
    maxPosDiff = Math.max(maxPosDiff, dx, dy, dz)
  }
}

rows.push({
  metric: 'perSlotSampleCountMismatch',
  expected: 0,
  actual: mismatchedTrackCounts,
  pass: mismatchedTrackCounts === 0,
})
rows.push({
  metric: 'maxPosDiffMeters (tie-round)',
  expected: '<= 0.11',
  actual: maxPosDiff.toFixed(3),
  pass: maxPosDiff <= 0.11,
})

console.log(`\n=== TS .bin Decoder Parity Report (${path.basename(binPath)}, ${dtMs} ms) ===`)
let allPass = true
for (const r of rows) {
  const tag = r.pass ? 'PASS' : 'FAIL'
  if (!r.pass) allPass = false
  console.log(`  [${tag}] ${r.metric.padEnd(28)} expected=${String(r.expected).padEnd(12)} actual=${r.actual}`)
}

console.log('\n=== Offline Extra Opcodes Decoded ===')
console.log(`  healing (0x02a8 IsHealing=1): ${decoded.healing?.length ?? 0}`)
console.log(`  reloads (0x0285 + 0x0286)   : ${decoded.reloads?.length ?? 0}`)
console.log(`  revives (0x028c)            : ${decoded.revives?.length ?? 0}`)
console.log(`  knocks (0x028b)             : ${decoded.knocks?.length ?? 0}`)
console.log(`  deathsBin (0x026b)          : ${decoded.deathsBin?.length ?? 0}`)
console.log(`  landmines/hazards (0x02ed)  : ${decoded.landmines?.length ?? 0}`)
console.log(`  explosions (0x02cf+0x02ab)  : ${decoded.explosions?.length ?? 0}`)
console.log(`  weapons resolved            : ${Object.keys(decoded.weapons ?? {}).length}`)

if (!allPass) {
  console.error('\nPARITY CHECK FAILED!')
  process.exit(1)
}
console.log('\nALL PARITY CHECKS PASSED (100% match)!')
