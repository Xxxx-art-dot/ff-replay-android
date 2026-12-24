import type {
  DeathMarkerEvent,
  FeedEntry,
  KillArcEvent,
  ParsedReplay,
  PlayerInfo,
  RawDeadEvent,
  RawEvent,
  RawKillEvent,
  RawPlayerHighlightInfo,
  RawReplayInfo,
  SquadInfo,
  SquadWaypoint,
  Vec3,
  WorldBounds,
} from '../types/replay'
import { getMapLabel, getSquadColor } from './palette'

export function extractTeamId(playerId: number): number {
  return (playerId >>> 24) & 0xff
}

export function worldToScene(pos: Vec3, bounds: WorldBounds): [number, number, number] {
  const sx = (pos.x - bounds.centerX) * bounds.scaleXZ
  const sz = (pos.z - bounds.centerZ) * bounds.scaleXZ
  const sy = Math.max(0.25, (pos.y - bounds.baseY) * bounds.scaleY)
  return [sx, sy, sz]
}

function isValidVec3(v: unknown): v is Vec3 {
  if (!v || typeof v !== 'object') return false
  const c = v as Record<string, unknown>
  return (
    typeof c.x === 'number' &&
    Number.isFinite(c.x) &&
    typeof c.y === 'number' &&
    Number.isFinite(c.y) &&
    typeof c.z === 'number' &&
    Number.isFinite(c.z)
  )
}

function distance3D(a: Vec3, b: Vec3): number {
  const dx = a.x - b.x
  const dy = a.y - b.y
  const dz = a.z - b.z
  return Math.sqrt(dx * dx + dy * dy + dz * dz)
}

function inferTeamNameFromPlayers(playerNames: string[], teamId: number): string {
  const tokenCounts = new Map<string, number>()
  for (const raw of playerNames) {
    // Split on dots, spaces, Hangul filler, underscores, hyphens
    const tokens = raw
      .split(/[\s.\u3164_\-/|]+/)
      .map((t) => t.trim())
      .filter((t) => t.length >= 2 && t.length <= 12 && /^[A-Za-z0-9]+$/.test(t))
    const unique = new Set(tokens.map((t) => t.toUpperCase()))
    for (const tok of unique) {
      tokenCounts.set(tok, (tokenCounts.get(tok) ?? 0) + 1)
    }
  }

  let bestTok: string | null = null
  let bestCount = 1
  for (const [tok, count] of tokenCounts.entries()) {
    if (count > bestCount) {
      bestCount = count
      bestTok = tok
    }
  }

  if (bestTok) return bestTok
  return `Squad #${teamId}`
}

/**
 * Parses a raw ReplayInfo_*.json text (safely stripping UTF-8 BOM if present)
 * into normalized, cross-verified structures ready for 3D rendering.
 */
export function parseReplayJson(rawText: string, fallbackFileName = 'ReplayInfo.json'): ParsedReplay {
  return parseReplayText(rawText, fallbackFileName)
}

export function parseReplayText(rawText: string, fallbackFileName = 'ReplayInfo.json'): ParsedReplay {
  const cleaned = rawText.replace(/^\uFEFF/, '').trim()
  if (!cleaned) {
    throw new Error('The JSON file is empty.')
  }

  // Preserve 64-bit MatchID precision (exceeds JS Number.MAX_SAFE_INTEGER)
  const rawMatchIdMatch = cleaned.match(/"MatchID"\s*:\s*"?(\d+)"?/)
  const exactMatchId = rawMatchIdMatch ? rawMatchIdMatch[1] : null

  let data: RawReplayInfo
  try {
    data = JSON.parse(cleaned) as RawReplayInfo
  } catch (err) {
    throw new Error(`Invalid JSON syntax: ${err instanceof Error ? err.message : String(err)}`)
  }

  if (!data || typeof data !== 'object') {
    throw new Error('Replay JSON must be an object.')
  }

  const events: RawEvent[] = Array.isArray(data.Events) ? data.Events : []
  const phiList: RawPlayerHighlightInfo[] = Array.isArray(data.PlayerHighlightInfos)
    ? data.PlayerHighlightInfos
    : []

  if (events.length === 0 && phiList.length === 0) {
    throw new Error('No Events or PlayerHighlightInfos found in this replay file.')
  }

  // 1. Collect all known player IDs and highlight metadata
  const allPlayerIds = new Set<number>()
  const phiByPid = new Map<number, RawPlayerHighlightInfo>()
  const allCoords: Vec3[] = []

  for (const p of phiList) {
    if (typeof p.PlayerID !== 'number') continue
    allPlayerIds.add(p.PlayerID)
    phiByPid.set(p.PlayerID, p)

    for (const ke of p.KillEvents ?? []) {
      if (isValidVec3(ke.position)) allCoords.push(ke.position)
      if (isValidVec3(ke.beKilledPlayerPos)) allCoords.push(ke.beKilledPlayerPos)
    }
    for (const de of p.DeadEvents ?? []) {
      if (isValidVec3(de.position)) allCoords.push(de.position)
    }
  }

  for (const ev of events) {
    if (typeof ev.PlayerID === 'number') {
      allPlayerIds.add(ev.PlayerID)
    }
  }

  // 2. Resolve PlayerID -> exact PlayerName
  // Verified schema behavior in Free Fire ReplayInfo JSON:
  //   - Event 2 (Highlight): PlayerID -> SParam is that player's exact name
  //   - Event 3 (Kill) & Event 4 (Death) paired at same timestamp:
  //       Event 3 has killer's PlayerID and victim's SParam
  //       Event 4 has victim's PlayerID and killer's SParam
  //   - Event 5 (Booyah): PlayerID -> SParam is winning player's name
  const nameMap = new Map<number, string>()
  const e3ByTime = new Map<number, RawEvent[]>()
  const e4ByTime = new Map<number, RawEvent[]>()
  const teamWipes = new Map<number, { time: number; name: string }>()
  let booyahEvent: RawEvent | null = null

  for (const ev of events) {
    const tKey = Math.round(ev.Time * 1000)
    const sParam = typeof ev.SParam === 'string' ? ev.SParam.trim() : ''

    if (ev.Event === 1) {
      const tid = extractTeamId(ev.PlayerID)
      if (tid > 0 && !teamWipes.has(tid)) {
        teamWipes.set(tid, { time: ev.Time, name: sParam || `Squad #${tid}` })
      }
    } else if (ev.Event === 2) {
      if (sParam) nameMap.set(ev.PlayerID, sParam)
    } else if (ev.Event === 3) {
      const list = e3ByTime.get(tKey) ?? []
      list.push(ev)
      e3ByTime.set(tKey, list)
    } else if (ev.Event === 4) {
      const list = e4ByTime.get(tKey) ?? []
      list.push(ev)
      e4ByTime.set(tKey, list)
    } else if (ev.Event === 5) {
      booyahEvent = ev
      if (sParam && !nameMap.has(ev.PlayerID)) {
        nameMap.set(ev.PlayerID, sParam)
      }
    }
  }

  // Cross-verify paired Event 3 & Event 4 at identical timestamps
  for (const [tKey, kEvents] of e3ByTime.entries()) {
    const vEvents = e4ByTime.get(tKey)
    if (vEvents && kEvents.length === 1 && vEvents.length === 1) {
      const ke = kEvents[0]
      const ve = vEvents[0]
      const killerNameFromE4 = typeof ve.SParam === 'string' ? ve.SParam.trim() : ''
      const victimNameFromE3 = typeof ke.SParam === 'string' ? ke.SParam.trim() : ''
      if (killerNameFromE4 && !nameMap.has(ke.PlayerID)) {
        nameMap.set(ke.PlayerID, killerNameFromE4)
      }
      if (victimNameFromE3 && !nameMap.has(ve.PlayerID)) {
        nameMap.set(ve.PlayerID, victimNameFromE3)
      }
    }
  }

  // Build Players map
  const players: Record<number, PlayerInfo> = {}
  const resolvedNames = nameMap.size
  for (const pid of allPlayerIds) {
    const teamId = extractTeamId(pid)
    const phi = phiByPid.get(pid)
    const hasPositions = Boolean(
      (phi?.KillEvents && phi.KillEvents.some((k) => isValidVec3(k.position))) ||
        (phi?.DeadEvents && phi.DeadEvents.some((d) => isValidVec3(d.position))),
    )
    players[pid] = {
      playerId: pid,
      teamId,
      name: nameMap.get(pid) ?? `Player #${pid & 0xff}`,
      kills: 0,
      deaths: 0,
      deathTimes: [],
      highlightScore: phi?.HighlightScore ?? 0,
      hasPositions,
    }
  }

  // Track used KillEvent/DeadEvent matches to reduce duplicate pairings
  const usedKillEventKeys = new Set<string>()
  const usedDeadEventKeys = new Set<string>()

  function findClosestKillEvent(killerId: number, eventTime: number): { ke: RawKillEvent; key: string } | null {
    const phi = phiByPid.get(killerId)
    const list = phi?.KillEvents
    if (!list || list.length === 0) return null

    let best: { ke: RawKillEvent; key: string; score: number } | null = null
    for (let i = 0; i < list.length; i++) {
      const ke = list[i]
      if (!isValidVec3(ke.position) && !isValidVec3(ke.beKilledPlayerPos)) continue
      const diff = Math.abs((ke.TriggerPoint ?? 0) - eventTime)
      if (diff > 12) continue
      const key = `${killerId}-${i}`
      // Prefer unused events and closer timestamps; give slight preference to kill-finish EventIDs (1,2)
      const usedPenalty = usedKillEventKeys.has(key) ? 5 : 0
      const score = diff + usedPenalty
      if (!best || score < best.score) {
        best = { ke, key, score }
      }
    }
    return best ? { ke: best.ke, key: best.key } : null
  }

  function findClosestDeadEvent(victimId: number, eventTime: number): { de: RawDeadEvent; key: string } | null {
    const phi = phiByPid.get(victimId)
    const list = phi?.DeadEvents
    if (!list || list.length === 0) return null

    let best: { de: RawDeadEvent; key: string; score: number } | null = null
    for (let i = 0; i < list.length; i++) {
      const de = list[i]
      if (!isValidVec3(de.position)) continue
      const diff = Math.abs((de.TriggerPoint ?? 0) - eventTime)
      if (diff > 12) continue
      const key = `${victimId}-${i}`
      const usedPenalty = usedDeadEventKeys.has(key) ? 5 : 0
      const score = diff + usedPenalty
      if (!best || score < best.score) {
        best = { de, key, score }
      }
    }
    return best ? { de: best.de, key: best.key } : null
  }

  // 3. Build KillArcEvents & DeathMarkerEvents by pairing Event 3 & Event 4 at identical timestamps
  const kills: KillArcEvent[] = []
  const deaths: DeathMarkerEvent[] = []
  const handledVictimEvents = new Set<RawEvent>()

  const sortedTimeKeys = Array.from(new Set([...e3ByTime.keys(), ...e4ByTime.keys()])).sort((a, b) => a - b)
  let killSeq = 0
  let deathSeq = 0

  for (const tKey of sortedTimeKeys) {
    const kList = e3ByTime.get(tKey) ?? []
    const vList = e4ByTime.get(tKey) ?? []

    for (let idx = 0; idx < kList.length; idx++) {
      const keRaw = kList[idx]
      const killerId = keRaw.PlayerID
      const killerTeamId = extractTeamId(killerId)
      const killerPlayer = players[killerId]

      // Pair with corresponding Event 4 if available
      let veRaw: RawEvent | undefined
      if (vList.length === 1 && kList.length === 1) {
        veRaw = vList[0]
      } else if (vList.length > 0) {
        const expectedVictimName = (keRaw.SParam ?? '').trim()
        veRaw =
          vList.find(
            (v) =>
              !handledVictimEvents.has(v) &&
              expectedVictimName &&
              nameMap.get(v.PlayerID) === expectedVictimName,
          ) ?? vList.find((v) => !handledVictimEvents.has(v))
      }

      if (veRaw) handledVictimEvents.add(veRaw)

      const victimId = veRaw?.PlayerID ?? -1
      const victimTeamId = victimId >= 0 ? extractTeamId(victimId) : 0
      const victimName =
        (victimId >= 0 ? players[victimId]?.name : undefined) ??
        ((keRaw.SParam ?? '').trim() || 'Unknown')
      const killerName =
        killerPlayer?.name ??
        ((veRaw?.SParam ?? '').trim() || `Player #${killerId & 0xff}`)

      const matchedKE = findClosestKillEvent(killerId, keRaw.Time)
      const matchedDE = victimId >= 0 ? findClosestDeadEvent(victimId, keRaw.Time) : null

      if (matchedKE) usedKillEventKeys.add(matchedKE.key)
      if (matchedDE) usedDeadEventKeys.add(matchedDE.key)

      const killerPos: Vec3 | null =
        matchedKE && isValidVec3(matchedKE.ke.position) ? matchedKE.ke.position : null
      const victimPos: Vec3 | null =
        matchedDE && isValidVec3(matchedDE.de.position)
          ? matchedDE.de.position
          : matchedKE && isValidVec3(matchedKE.ke.beKilledPlayerPos)
            ? matchedKE.ke.beKilledPlayerPos
            : null

      const dist = killerPos && victimPos ? distance3D(killerPos, victimPos) : null
      const deltaY = killerPos && victimPos ? victimPos.y - killerPos.y : null

      const killArc: KillArcEvent = {
        id: `kill-${killSeq++}`,
        time: keRaw.Time,
        highlightTime: matchedKE?.ke.TriggerPoint ?? matchedDE?.de.TriggerPoint ?? null,
        killerId,
        killerName,
        killerTeamId,
        victimId,
        victimName,
        victimTeamId,
        killerPos,
        victimPos,
        weaponDataID: matchedKE?.ke.weaponDataID ?? null,
        distance: dist,
        deltaY,
        eventId: matchedKE?.ke.EventID ?? null,
        group: matchedKE?.ke.Group ?? null,
      }
      kills.push(killArc)

      if (killerPlayer) killerPlayer.kills += 1

      if (veRaw && victimId >= 0) {
        const vp = players[victimId]
        if (vp) {
          vp.deaths += 1
          vp.deathTimes.push(veRaw.Time)
        }
        deaths.push({
          id: `death-${deathSeq++}`,
          time: veRaw.Time,
          victimId,
          victimName,
          victimTeamId,
          killerId,
          killerName,
          killerTeamId,
          pos: victimPos,
          weaponDataID: killArc.weaponDataID,
          eventId: matchedDE?.de.EventID ?? null,
        })
      }
    }

    // Handle unpaired Event 4 deaths (e.g. zone deaths / fall damage / disconnects)
    for (const veRaw of vList) {
      if (handledVictimEvents.has(veRaw)) continue
      const victimId = veRaw.PlayerID
      const victimTeamId = extractTeamId(victimId)
      const vp = players[victimId]
      const victimName = vp?.name ?? `Player #${victimId & 0xff}`
      const matchedDE = findClosestDeadEvent(victimId, veRaw.Time)
      if (matchedDE) usedDeadEventKeys.add(matchedDE.key)

      if (vp) {
        vp.deaths += 1
        vp.deathTimes.push(veRaw.Time)
      }

      deaths.push({
        id: `death-${deathSeq++}`,
        time: veRaw.Time,
        victimId,
        victimName,
        victimTeamId,
        killerId: null,
        killerName: (veRaw.SParam ?? '').trim() || 'Zone / Environment',
        killerTeamId: null,
        pos: matchedDE && isValidVec3(matchedDE.de.position) ? matchedDE.de.position : null,
        weaponDataID: 0,
        eventId: matchedDE?.de.EventID ?? null,
      })
    }
  }

  // 4. Group squads (1..15 or whatever exists in replay)
  const teamIds = new Set<number>()
  for (const p of Object.values(players)) {
    if (p.teamId > 0) teamIds.add(p.teamId)
  }
  for (const tid of teamWipes.keys()) teamIds.add(tid)

  const winnerTeamId = booyahEvent
    ? extractTeamId(booyahEvent.PlayerID)
    : Array.from(teamIds).find((tid) => !teamWipes.has(tid)) ?? null

  const squadMap: Record<number, SquadInfo> = {}
  const waypointsByTeam = new Map<number, SquadWaypoint[]>()

  // Seed waypoints from all PlayerHighlightInfos KillEvents & DeadEvents (rich chronological paths!)
  for (const p of phiList) {
    const tid = extractTeamId(p.PlayerID)
    if (tid <= 0) continue
    const list = waypointsByTeam.get(tid) ?? []
    const pName = players[p.PlayerID]?.name ?? `Player #${p.PlayerID & 0xff}`
    for (const ke of p.KillEvents ?? []) {
      if (isValidVec3(ke.position)) {
        list.push({
          time: ke.TriggerPoint ?? 0,
          pos: ke.position,
          playerId: p.PlayerID,
          playerName: pName,
          kind: 'kill',
        })
      }
    }
    for (const de of p.DeadEvents ?? []) {
      if (isValidVec3(de.position)) {
        list.push({
          time: de.TriggerPoint ?? 0,
          pos: de.position,
          playerId: p.PlayerID,
          playerName: pName,
          kind: 'death',
        })
      }
    }
    waypointsByTeam.set(tid, list)
  }

  // Deduplicate ultra-close consecutive waypoints (< 2s and < 1m) so squad paths read crisply
  function cleanWaypoints(raw: SquadWaypoint[]): SquadWaypoint[] {
    const sorted = [...raw].sort((a, b) => a.time - b.time)
    const out: SquadWaypoint[] = []
    for (const wp of sorted) {
      const prev = out[out.length - 1]
      if (prev && Math.abs(wp.time - prev.time) < 1.5 && distance3D(wp.pos, prev.pos) < 1.5) {
        continue
      }
      out.push(wp)
    }
    return out
  }

  const squads: SquadInfo[] = Array.from(teamIds)
    .sort((a, b) => a - b)
    .map((tid) => {
      const teamPlayers = Object.values(players)
        .filter((p) => p.teamId === tid)
        .sort((a, b) => b.kills - a.kills || a.playerId - b.playerId)
      const wipe = teamWipes.get(tid)
      const isWinner = tid === winnerTeamId
      const inferredName = !wipe
      const name = wipe
        ? wipe.name
        : inferTeamNameFromPlayers(
            teamPlayers.map((p) => p.name),
            tid,
          )
      const totalKills = teamPlayers.reduce((sum, p) => sum + p.kills, 0)
      const totalDeaths = teamPlayers.reduce((sum, p) => sum + p.deaths, 0)
      const info: SquadInfo = {
        teamId: tid,
        name,
        inferredName,
        color: getSquadColor(tid),
        wipeTime: wipe?.time ?? null,
        isWinner,
        totalKills,
        totalDeaths,
        players: teamPlayers,
        waypoints: cleanWaypoints(waypointsByTeam.get(tid) ?? []),
      }
      squadMap[tid] = info
      return info
    })

  // 5. Build chronological Feed (Kills + Squad Wipes + Booyah)
  const feed: FeedEntry[] = []
  for (const k of kills) {
    feed.push({ id: k.id, kind: 'kill', time: k.time, kill: k })
  }
  for (const [tid, wipe] of teamWipes.entries()) {
    feed.push({
      id: `wipe-${tid}`,
      kind: 'wipe',
      time: wipe.time,
      teamId: tid,
      teamName: wipe.name,
    })
  }
  if (booyahEvent && winnerTeamId != null) {
    const winSquad = squadMap[winnerTeamId]
    feed.push({
      id: 'booyah-event',
      kind: 'booyah',
      time: booyahEvent.Time,
      teamId: winnerTeamId,
      teamName: winSquad?.name ?? `Squad #${winnerTeamId}`,
      playerName: (booyahEvent.SParam ?? '').trim() || players[booyahEvent.PlayerID]?.name || 'Champion',
    })
  }
  feed.sort((a, b) => a.time - b.time)

  // 6. Compute world bounds for auto-centering & scaling any Free Fire map
  let minX = Infinity,
    maxX = -Infinity,
    minY = Infinity,
    maxY = -Infinity,
    minZ = Infinity,
    maxZ = -Infinity
  for (const c of allCoords) {
    if (c.x < minX) minX = c.x
    if (c.x > maxX) maxX = c.x
    if (c.y < minY) minY = c.y
    if (c.y > maxY) maxY = c.y
    if (c.z < minZ) minZ = c.z
    if (c.z > maxZ) maxZ = c.z
  }
  if (!Number.isFinite(minX)) {
    minX = -500
    maxX = 500
    minY = 0
    maxY = 100
    minZ = -500
    maxZ = 500
  }

  const spanX = Math.max(100, maxX - minX)
  const spanZ = Math.max(100, maxZ - minZ)
  const spanXZ = Math.max(spanX, spanZ) * 1.12
  const scaleXZ = 120 / spanXZ
  const yRange = Math.max(15, maxY - minY)
  // Exaggerate verticality mildly so terrain elevation differences read unmistakably in 3D
  const scaleY = Math.min(0.28, Math.max(0.14, 24 / yRange))

  const bounds: WorldBounds = {
    minX,
    maxX,
    minY,
    maxY,
    minZ,
    maxZ,
    centerX: (minX + maxX) / 2,
    centerZ: (minZ + maxZ) / 2,
    spanXZ,
    baseY: Math.max(0, minY - 6),
    scaleXZ,
    scaleY,
  }

  const gameTotalTime =
    typeof data.GameTotalTime === 'number' && data.GameTotalTime > 0
      ? data.GameTotalTime
      : Math.max(
          1,
          ...events.map((e) => e.Time || 0),
          ...kills.map((k) => k.time || 0),
        )

  // 7. Build 60-bin kill density histogram for timeline scrubber
  const bins = 60
  const histogram = new Array<number>(bins).fill(0)
  for (const k of kills) {
    const idx = Math.min(bins - 1, Math.max(0, Math.floor((k.time / gameTotalTime) * bins)))
    histogram[idx] += 1
  }

  return {
    metadata: {
      matchId: exactMatchId ?? String(data.MatchID ?? 'Unknown'),
      roomName: (data.RoomName ?? '').trim() || 'Free Fire Custom Room',
      mapId: typeof data.MapID === 'number' ? data.MapID : null,
      mapLabel: getMapLabel(data.MapID),
      playerCount: typeof data.PlayerCount === 'number' ? data.PlayerCount : Object.keys(players).length,
      gameTotalTime,
      matchDateTime: data.MatchDateTime ?? '',
      fileName: data.FileName ?? fallbackFileName,
      roomId: typeof data.RoomId === 'number' ? data.RoomId : null,
      groupMode: typeof data.GroupMode === 'number' ? data.GroupMode : null,
      gameMode: typeof data.GameMode === 'number' ? data.GameMode : null,
    },
    squads,
    squadMap,
    players,
    kills,
    deaths,
    feed,
    winnerTeamId,
    booyahTime: booyahEvent?.Time ?? null,
    bounds,
    histogram,
    stats: {
      totalKillEvents: kills.length,
      totalDeathEvents: deaths.length,
      killsWithCoords: kills.filter((k) => k.killerPos && k.victimPos).length,
      deathsWithCoords: deaths.filter((d) => d.pos).length,
      resolvedNames,
      totalPlayers: Object.keys(players).length,
    },
  }
}
