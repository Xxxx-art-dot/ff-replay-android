/**
 * Offline match storage backed by IndexedDB (`ff-replay-offline`) with
 * graceful in-memory fallback when IndexedDB is unavailable.
 * Stores metadata in a separate `meta` object store so listing matches never loads multi-MB trajectories.
 */
import type { LocalMatchMeta, LocalMatchRecord, OfflineTrajectories } from '../types/offline'
import { parseReplayJson } from '../utils/parseReplay'

const DB_NAME = 'ff-replay-offline'
const DB_VERSION = 1
const STORE_META = 'meta'
const STORE_MATCHES = 'matches'
export const DEMO_MATCH_ID = 'demo-solarus'

const memoryMeta = new Map<string, LocalMatchMeta>()
const memoryMatches = new Map<string, LocalMatchRecord>()

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null)
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION)
      req.onupgradeneeded = () => {
        const db = req.result
        if (!db.objectStoreNames.contains(STORE_META)) {
          db.createObjectStore(STORE_META, { keyPath: 'id' })
        }
        if (!db.objectStoreNames.contains(STORE_MATCHES)) {
          db.createObjectStore(STORE_MATCHES, { keyPath: 'meta.id' })
        }
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
}

export async function saveMatch(rec: LocalMatchRecord): Promise<void> {
  memoryMeta.set(rec.meta.id, rec.meta)
  memoryMatches.set(rec.meta.id, rec)
  const db = await openDb()
  if (!db) return
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction([STORE_META, STORE_MATCHES], 'readwrite')
      tx.objectStore(STORE_META).put(rec.meta)
      tx.objectStore(STORE_MATCHES).put(rec)
      tx.oncomplete = () => {
        db.close()
        resolve()
      }
      tx.onerror = () => {
        db.close()
        resolve()
      }
    } catch {
      db.close()
      resolve()
    }
  })
}

export async function listMatches(): Promise<LocalMatchMeta[]> {
  const db = await openDb()
  if (!db) {
    return Array.from(memoryMeta.values()).sort((a, b) => b.savedAt - a.savedAt)
  }
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_META, 'readonly')
      const req = tx.objectStore(STORE_META).getAll()
      req.onsuccess = () => {
        db.close()
        const items = (req.result as LocalMatchMeta[]) ?? []
        items.sort((a, b) => {
          if (a.isDemo && !b.isDemo) return -1
          if (!a.isDemo && b.isDemo) return 1
          return b.savedAt - a.savedAt
        })
        resolve(items)
      }
      req.onerror = () => {
        db.close()
        resolve(Array.from(memoryMeta.values()).sort((a, b) => b.savedAt - a.savedAt))
      }
    } catch {
      db.close()
      resolve(Array.from(memoryMeta.values()).sort((a, b) => b.savedAt - a.savedAt))
    }
  })
}

export async function loadMatch(id: string): Promise<LocalMatchRecord | null> {
  const db = await openDb()
  if (!db) {
    return memoryMatches.get(id) ?? null
  }
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_MATCHES, 'readonly')
      const req = tx.objectStore(STORE_MATCHES).get(id)
      req.onsuccess = () => {
        db.close()
        resolve((req.result as LocalMatchRecord | undefined) ?? memoryMatches.get(id) ?? null)
      }
      req.onerror = () => {
        db.close()
        resolve(memoryMatches.get(id) ?? null)
      }
    } catch {
      db.close()
      resolve(memoryMatches.get(id) ?? null)
    }
  })
}

export async function deleteMatch(id: string): Promise<void> {
  memoryMeta.delete(id)
  memoryMatches.delete(id)
  const db = await openDb()
  if (!db) return
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction([STORE_META, STORE_MATCHES], 'readwrite')
      tx.objectStore(STORE_META).delete(id)
      tx.objectStore(STORE_MATCHES).delete(id)
      tx.oncomplete = () => {
        db.close()
        resolve()
      }
      tx.onerror = () => {
        db.close()
        resolve()
      }
    } catch {
      db.close()
      resolve()
    }
  })
}

/**
 * Ensures the bundled Solara offline demo match (`./demo-replay.json` + `./demo-trajectories.json`)
 * is seeded in local storage so the app works immediately in Airplane Mode.
 */
export async function ensureDemoMatch(): Promise<void> {
  const existing = await listMatches()
  if (existing.some((m) => m.id === DEMO_MATCH_ID)) return

  const [jsonRes, trajRes] = await Promise.all([
    fetch('./demo-replay.json'),
    fetch('./demo-trajectories.json'),
  ])
  if (!jsonRes.ok) throw new Error('Bundled demo-replay.json missing')
  const replayJsonText = await jsonRes.text()
  const trajectories: OfflineTrajectories | null = trajRes.ok
    ? ((await trajRes.json()) as OfflineTrajectories)
    : null

  const parsed = parseReplayJson(replayJsonText, 'demo-replay.json')
  const meta: LocalMatchMeta = {
    id: DEMO_MATCH_ID,
    name: parsed.metadata.roomName || 'WASK ACADEMY • Solara Demo',
    mapLabel: parsed.metadata.mapLabel || 'Solara',
    playerCount: parsed.metadata.playerCount || 60,
    duration: trajectories?.duration ?? parsed.metadata.gameTotalTime,
    savedAt: Date.now(),
    isDemo: true,
  }
  await saveMatch({ meta, replayJsonText, trajectories })
}
