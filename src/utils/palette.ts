/** 15 high-contrast, colorblind-friendly distinct esports squad colors */
export const SQUAD_COLORS: readonly string[] = [
  '#ef4444', // 1 - Crimson Red
  '#f59e0b', // 2 - Solar Amber
  '#22d3ee', // 3 - Tactical Cyan
  '#10b981', // 4 - Emerald
  '#3b82f6', // 5 - Electric Blue
  '#f472b6', // 6 - Coral Pink
  '#84cc16', // 7 - Acid Lime
  '#f97316', // 8 - Blaze Orange
  '#14b8a6', // 9 - Teal
  '#eab308', // 10 - Gold
  '#38bdf8', // 11 - Sky Blue
  '#fb7185', // 12 - Rose
  '#4ade80', // 13 - Mint Green
  '#a3e635', // 14 - Chartreuse
  '#e879f9', // 15 - Magenta (bright accent for final squad)
]

export function getSquadColor(teamId: number): string {
  if (teamId >= 1 && teamId <= SQUAD_COLORS.length) {
    return SQUAD_COLORS[teamId - 1]
  }
  return SQUAD_COLORS[Math.abs(teamId) % SQUAD_COLORS.length]
}

export function getMapLabel(mapId: number | null | undefined): string {
  if (mapId == null) return 'Unknown Map'
  const known: Record<number, string> = {
    1: 'Bermuda',
    2: 'Purgatory',
    3: 'Kalahari',
    4: 'Bermuda Remastered',
    5: 'Alpine',
    6: 'Nexterra',
  }
  return known[mapId] ? `${known[mapId]} (#${mapId})` : `Map #${mapId}`
}

const FALLBACK_WEAPONS: Record<string, string> = {
  '0': 'Zone / Utility',
  '30': 'M60',
  '61': 'GoldM60-I',
  '122': 'GoldM60-II',
  '123': 'GoldM60-III',
  '149': 'ThrowingKnife',
  '812': 'SeaGull',
  '814': 'EVO3',
  '30805': 'SeaGull',
  '30806': 'EVO3-FFWS',
  '30907': 'EVO3-Lv1',
  '30909': 'SeaGull-Lv1',
}

export function formatWeaponLabel(
  weaponDataID: number | null | undefined,
  weapons?: Record<string, string> | null,
): string {
  if (weaponDataID == null) return 'Unknown'
  const key = String(weaponDataID)
  if (weapons && weapons[key]) return weapons[key]
  if (FALLBACK_WEAPONS[key]) return FALLBACK_WEAPONS[key]
  if (weaponDataID === 0) return 'Zone / Utility'
  if (weaponDataID < 0) return `Special #${weaponDataID}`
  return `Weapon #${weaponDataID}`
}

export function formatTime(seconds: number, withDecimals = false): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0)
  const mins = Math.floor(safe / 60)
  const secs = Math.floor(safe % 60)
  const tenths = Math.floor((safe - Math.floor(safe)) * 10)
  const mm = String(mins).padStart(2, '0')
  const ss = String(secs).padStart(2, '0')
  return withDecimals ? `${mm}:${ss}.${tenths}` : `${mm}:${ss}`
}

export function formatNumber(n: number): string {
  return n.toLocaleString('en-US')
}
