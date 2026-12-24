#!/usr/bin/env python3
"""Extract compact 2-4 Hz 3D player trajectories and Safe Zone keyframes from Free Fire .bin replays.

Uses verified framing & decoders documented in BIN_SCHEMA.md:
  - 10-byte packet header: [1B chan][4B f32LE ts][2B u16BE op][1B flags][2B u16LE len][payload]
  - Opcode 0x0006: player position batch (slot = PlayerID & 0xFF, zigzag xyz / 1000.0, state rec[13])
  - Opcode 0x0275: Safe Zone phase keyframes (cx, cz, r, nx, nz, nr, subphase, dps)
  - Opcode 0x02dd (fl=0) + 0x02e0: Gloo Wall / tactical shield spawns & destroys
  - Opcode 0x02a8 (fl=0): PvP hit/damage tracers (IsHealing==0 only; adds hs & shd; world y kept exact)
  - Opcode 0x028b (fl=0) + 0x026b (fl=0): headshot knocks (HeadShot==1) & kills (HitBodyPart==1)
  - Opcode 0x029a (fl=0): airdrop deployments (S2C_RUDP_AirDrop_Start)
  - Opcode 0x02ab (fl=0): vehicle explode counter (stats.vehicleExplodeCount)
  - Opcode 0x02a0 + 0x02a1: throwable projectile launches & impacts
  - Opcode 0x026a (fl=0): Safe Zone damage tick counter (stats.zoneDmgCount)

Usage:
  python3 tools/extract_trajectories.py <input.bin> <output.json> [--hz 2] [--grid 64]
"""

from __future__ import annotations

import argparse
import json
import math
import struct
from bisect import bisect_left
from collections import defaultdict
from pathlib import Path
from typing import Any

# Ground-floor elevation bounds (world meters) used when constructing the terrain grid.
# Filters out lobby/spawn island (>600m), parachuting/zipline/jump-pad spikes (>95m),
# and invalid negative coordinates (<0m). Real combat events p99 = ~79.7m.
TERRAIN_MIN_VALID_Y = 0.0
TERRAIN_MAX_VALID_Y = 95.0
TERRAIN_MAX_ABS_VY = 3.5
TERRAIN_BOUNDS_PAD_RATIO = 0.04
TERRAIN_BOUNDS_ROUND_M = 5.0
TERRAIN_PERCENTILE = 0.08
TERRAIN_IDW_K = 8
TERRAIN_MEDIAN_RADIUS = 1  # 3x3 median removes isolated single-cell spikes
TERRAIN_SMOOTH_PASSES = 3
TERRAIN_SMOOTH_VISITED_ALPHA = 0.45
TERRAIN_SMOOTH_UNVISITED_ALPHA = 0.75

# Verified weapon names from two strictly cross-checked sources:
#   1) Free Fire .bin opcode 0x0251 overrides:
#      - sub=0: 30, 61, 122, 123, 149, 812, 814 (internal codename EVO3), 30805, 30806, 30907, 30909
#      - sub=3: 181 (skin 907104526 "Trogon - ...")
#   2) Exact-timestamp (dt <= 0.08s) .bin 0x028b/0x026b gun-skin IDs cross-verified against
#      0xMe/ItemID2 (assets/data/itemData.json, 35,321 items) and 0x0268[5] zigzag(weaponDataID):
#      13 (VSS), 18 (SKS), 21 (Kar98k), 23 (M79), 32 (P90), 41 (M1887), 45 (M82B), 46 (AUG),
#      48 (Woodpecker), 49 (Vector), 50 (MAG-7), 54 (Kord), 57 (Kingfisher), 58 (Mini Uzi),
#      60 (MP5), 75 (M24), 89 (AC80), 150 (Bizon), 181 (Trogon), 197 (VSK94), 601 (Grenade),
#      631 (M249), 635 (AWM), 805 (M24), 814 (Skorp / EVO3), 21006 (Winchester).
#   3) 0: Zone / Utility (environmental/utility fallback)
#   4) -40 (raw=79): Finisher — verified 9/9 (100%) in demo.bin 0x026a + 3/3 KillEvents:
#      standing attacker (rec[13]==0) at 0.39-1.29m dealing exact remaining knocked HP
#      (56-198; sum with prior knocked dmg = 170-200) to knocked victim (rec[13]==8),
#      0/9 ShowDamage (0x02a8) gun tracers, 0x026b Dead within 2-35 ms.
# Unverified IDs (809, 815, 8, 6, 55, 99, -31, 21002, etc.) stay honestly unmapped.
# Note on -31 (raw=61, 120 hits in 0x026a+0x02a8, 10 KillEvents): ambiguous across
# 0.3-103.5m with mixed 25-dmg AoE bursts + 12/120 buff=644 DoT ticks (4-5 dmg/s).
STATIC_WEAPON_FALLBACK: dict[str, str] = {
    "-40": "Finisher",
    "0": "Zone / Utility",
    "13": "VSS",
    "18": "SKS",
    "21": "Kar98k",
    "23": "M79",
    "30": "M60",
    "32": "P90",
    "41": "M1887",
    "45": "M82B",
    "46": "AUG",
    "48": "Woodpecker",
    "49": "Vector",
    "50": "MAG-7",
    "54": "Kord",
    "57": "Kingfisher",
    "58": "Mini Uzi",
    "60": "MP5",
    "61": "GoldM60-I",
    "75": "M24",
    "89": "AC80",
    "122": "GoldM60-II",
    "123": "GoldM60-III",
    "149": "ThrowingKnife",
    "150": "Bizon",
    "181": "Trogon",
    "197": "VSK94",
    "601": "Grenade",
    "631": "M249",
    "635": "AWM",
    "805": "M24",
    "812": "SeaGull",
    "814": "Skorp (EVO3)",
    "21006": "Winchester",
    "30805": "SeaGull",
    "30806": "EVO3-FFWS",
    "30907": "EVO3-Lv1",
    "30909": "SeaGull-Lv1",
}

# Verified Free Fire map key detection patterns from opcode 0x02b0 scene paths
# (e.g. "OB49/CSH/modes/Solarush1024_512.ff_extend" at t=0.629s in demo.bin).
MAP_KEY_PATTERNS: tuple[tuple[str, str], ...] = (
    ("solarus", "solarus"),
    ("solara", "solarus"),
    ("bermuda", "bermuda"),
    ("purgatory", "purgatory"),
    ("kalahari", "kalahari"),
    ("nexterra", "nexterra"),
    ("alpine", "alpine"),
)

# Only assign MapID integers explicitly verified from real Free Fire replay metadata.
VERIFIED_MAP_IDS: dict[str, int] = {
    "solarus": 29,
}


def read_varint(buf: bytes, pos: int) -> tuple[int, int] | None:
    val = 0
    shift = 0
    n = len(buf)
    while pos < n and shift < 70:
        b = buf[pos]
        pos += 1
        val |= (b & 0x7F) << shift
        if not (b & 0x80):
            return val, pos
        shift += 7
    return None


def _read_str_zz(buf: bytes, pos: int) -> tuple[str, int] | None:
    r = read_varint(buf, pos)
    if r is None:
        return None
    ln_raw, pos = r
    ln = ln_raw >> 1
    if ln < 0 or pos + ln > len(buf):
        return None
    return buf[pos : pos + ln].decode("utf-8", errors="replace"), pos + ln


def _clean_weapon_name(raw: str) -> str:
    """Strip localized non-ASCII parenthetical tags while keeping ASCII weapon identifiers."""
    import re
    cleaned = re.sub(r"（.*?）|\(.*?\)", "", raw)
    cleaned = "".join(ch for ch in cleaned if 32 <= ord(ch) < 127)
    cleaned = re.sub(r"-+", "-", cleaned).strip(" -_")
    return cleaned or raw.strip()


def zigzag_decode(v: int) -> int:
    return (v >> 1) ^ -(v & 1)


def u32_to_f32(u: int) -> float:
    return struct.unpack("<f", struct.pack("<I", u & 0xFFFFFFFF))[0]


def _percentile_sorted(vals: list[float], q: float) -> float:
    if len(vals) == 1:
        return vals[0]
    pos = q * (len(vals) - 1)
    lo = int(pos)
    hi = min(len(vals) - 1, lo + 1)
    return vals[lo] + (vals[hi] - vals[lo]) * (pos - lo)


def _round_down(val: float, step: float) -> float:
    return math.floor(val / step) * step


def _round_up(val: float, step: float) -> float:
    return math.ceil(val / step) * step


def _idw_fill(
    grid: list[float | None],
    visited: list[bool],
    cols: int,
    rows: int,
    clamp_min: float,
    clamp_max: float,
    k: int = TERRAIN_IDW_K,
) -> list[float]:
    """Fill unvisited cells using k-nearest visited neighbors via expanding ring IDW."""
    out = [0.0 if v is None else v for v in grid]
    max_rad = max(cols, rows)

    for r in range(rows):
        row_off = r * cols
        for c in range(cols):
            idx = row_off + c
            if visited[idx]:
                continue

            # Expanding Chebyshev ring search; once >= k candidates are found, expand one
            # extra ring so diagonal corners slightly outside the initial square aren't missed.
            candidates: list[tuple[float, float]] = []
            stop_rad = max_rad
            rad = 1
            while rad <= stop_rad:
                r_lo = max(0, r - rad)
                r_hi = min(rows - 1, r + rad)
                c_lo = max(0, c - rad)
                c_hi = min(cols - 1, c + rad)

                # Top and bottom edges of ring
                for rr in (r - rad, r + rad):
                    if 0 <= rr < rows:
                        roff = rr * cols
                        for cc in range(c_lo, c_hi + 1):
                            j = roff + cc
                            if visited[j]:
                                dr = rr - r
                                dc = cc - c
                                candidates.append((float(dr * dr + dc * dc), out[j]))

                # Left and right interior edges of ring
                for rr in range(r_lo, r_hi + 1):
                    if rr == r - rad or rr == r + rad:
                        continue
                    roff = rr * cols
                    for cc in (c - rad, c + rad):
                        if 0 <= cc < cols:
                            j = roff + cc
                            if visited[j]:
                                dr = rr - r
                                dc = cc - c
                                candidates.append((float(dr * dr + dc * dc), out[j]))

                if len(candidates) >= k and stop_rad == max_rad:
                    # Wait until rad * rad exceeds the current k-th squared distance
                    candidates.sort(key=lambda item: item[0])
                    kth_d = math.ceil(math.sqrt(candidates[k - 1][0]))
                    stop_rad = min(max_rad, max(rad + 1, kth_d))
                rad += 1

            if not candidates:
                out[idx] = clamp_min
                continue

            candidates.sort(key=lambda item: item[0])
            num = 0.0
            den = 0.0
            for d2, h in candidates[:k]:
                # Inverse-distance-squared weighting with slight softening for smooth blends
                w = 1.0 / (d2 + 0.25)
                num += w * h
                den += w
            val = num / den if den > 0.0 else clamp_min
            out[idx] = max(clamp_min, min(clamp_max, val))

    return out


def build_terrain_grid(
    ground_samples: list[tuple[float, float, float]],
    grid_size: int = 64,
) -> dict[str, Any] | None:
    """Build a compact smoothed ground-floor TerrainGrid from (x, y, z) ground samples."""
    if not ground_samples:
        return None

    size = max(8, min(128, int(grid_size)))
    cols = size
    rows = size

    xs = [s[0] for s in ground_samples]
    zs = [s[2] for s in ground_samples]
    raw_min_x, raw_max_x = min(xs), max(xs)
    raw_min_z, raw_max_z = min(zs), max(zs)

    pad_x = max(10.0, (raw_max_x - raw_min_x) * TERRAIN_BOUNDS_PAD_RATIO)
    pad_z = max(10.0, (raw_max_z - raw_min_z) * TERRAIN_BOUNDS_PAD_RATIO)
    min_x = _round_down(raw_min_x - pad_x, TERRAIN_BOUNDS_ROUND_M)
    max_x = _round_up(raw_max_x + pad_x, TERRAIN_BOUNDS_ROUND_M)
    min_z = _round_down(raw_min_z - pad_z, TERRAIN_BOUNDS_ROUND_M)
    max_z = _round_up(raw_max_z + pad_z, TERRAIN_BOUNDS_ROUND_M)

    span_x = max(1.0, max_x - min_x)
    span_z = max(1.0, max_z - min_z)

    # Bin samples to grid vertex coordinates so PlaneGeometry(w, d, cols-1, rows-1) matches 1:1
    buckets: dict[int, list[float]] = defaultdict(list)
    for x, y, z in ground_samples:
        c = int((x - min_x) / span_x * (cols - 1) + 0.5)
        r = int((z - min_z) / span_z * (rows - 1) + 0.5)
        if c < 0:
            c = 0
        elif c >= cols:
            c = cols - 1
        if r < 0:
            r = 0
        elif r >= rows:
            r = rows - 1
        buckets[r * cols + c].append(y)

    total_cells = rows * cols
    raw_grid: list[float | None] = [None] * total_cells
    visited = [False] * total_cells
    visited_vals: list[float] = []

    for idx, ys in buckets.items():
        ys.sort()
        h = _percentile_sorted(ys, TERRAIN_PERCENTILE)
        raw_grid[idx] = h
        visited[idx] = True
        visited_vals.append(h)

    if not visited_vals:
        return None

    clamp_min = min(visited_vals)
    clamp_max = max(visited_vals)

    grid = _idw_fill(raw_grid, visited, cols, rows, clamp_min, clamp_max)

    # 3x3 median filter to eliminate isolated parachute / zipline / tower cone spikes
    med_r = TERRAIN_MEDIAN_RADIUS
    med_grid = grid[:]
    for r in range(rows):
        for c in range(cols):
            nbrs: list[float] = []
            for dr in range(-med_r, med_r + 1):
                rr = r + dr
                if 0 <= rr < rows:
                    roff = rr * cols
                    for dc in range(-med_r, med_r + 1):
                        cc = c + dc
                        if 0 <= cc < cols:
                            nbrs.append(grid[roff + cc])
            nbrs.sort()
            med_grid[r * cols + c] = nbrs[len(nbrs) // 2]
    grid = med_grid

    # Second pass: 3x3 median specifically clamping any residual outlier cell > 8m above neighbor median
    clamp_grid = grid[:]
    for r in range(rows):
        for c in range(cols):
            nbrs = []
            for dr in range(-2, 3):
                rr = r + dr
                if 0 <= rr < rows:
                    roff = rr * cols
                    for dc in range(-2, 3):
                        cc = c + dc
                        if 0 <= cc < cols:
                            nbrs.append(grid[roff + cc])
            nbrs.sort()
            local_med = nbrs[len(nbrs) // 2]
            idx = r * cols + c
            if grid[idx] > local_med + 8.0:
                clamp_grid[idx] = local_med + 4.0
    grid = clamp_grid

    # Gentle Gaussian smoothing (3 passes, [1,2,1; 2,4,2; 1,2,1] / 16 kernel)
    kernel = (
        (-1, -1, 1.0), (-1, 0, 2.0), (-1, 1, 1.0),
        (0, -1, 2.0),                (0, 1, 2.0),
        (1, -1, 1.0),  (1, 0, 2.0),  (1, 1, 1.0),
    )
    for _ in range(TERRAIN_SMOOTH_PASSES):
        nxt = grid[:]
        for r in range(rows):
            row_off = r * cols
            for c in range(cols):
                idx = row_off + c
                wsum = 0.0
                vsum = 0.0
                for dr, dc, kw in kernel:
                    rr = r + dr
                    cc = c + dc
                    if 0 <= rr < rows and 0 <= cc < cols:
                        vsum += grid[rr * cols + cc] * kw
                        wsum += kw
                if wsum > 0.0:
                    avg = vsum / wsum
                    alpha = TERRAIN_SMOOTH_VISITED_ALPHA if visited[idx] else TERRAIN_SMOOTH_UNVISITED_ALPHA
                    nxt[idx] = grid[idx] * (1.0 - alpha) + avg * alpha
        grid = nxt

    heights = [round(v, 1) for v in grid]
    min_y = min(heights)
    max_y = max(heights)

    return {
        "cols": cols,
        "rows": rows,
        "minX": round(min_x, 1),
        "maxX": round(max_x, 1),
        "minZ": round(min_z, 1),
        "maxZ": round(max_z, 1),
        "minY": min_y,
        "maxY": max_y,
        "heights": heights,
    }


def _parse_varints_exact(pl: bytes) -> tuple[list[int], bool]:
    pos = 0
    vs: list[int] = []
    n = len(pl)
    while pos < n:
        r = read_varint(pl, pos)
        if r is None:
            return vs, False
        vs.append(r[0])
        pos = r[1]
    return vs, pos == n


def _interpolate_pos(
    samples: list[tuple[float, float, float, float]],
    ts_list: list[float],
    t: float,
    max_gap: float = 2.5,
) -> tuple[float, float, float] | None:
    """Linearly interpolate world (x, y, z) at time t from raw 0x0006 samples within +-max_gap seconds."""
    if not samples:
        return None
    idx = bisect_left(ts_list, t)
    if idx == 0:
        t0, x0, y0, z0 = samples[0]
        return (x0, y0, z0) if abs(t0 - t) <= max_gap else None
    if idx >= len(samples):
        t0, x0, y0, z0 = samples[-1]
        return (x0, y0, z0) if abs(t0 - t) <= max_gap else None
    t0, x0, y0, z0 = samples[idx - 1]
    t1, x1, y1, z1 = samples[idx]
    d0 = t - t0
    d1 = t1 - t
    if d0 > max_gap and d1 > max_gap:
        return None
    # Avoid interpolating across large silent/revive gaps; snap to the nearby side
    if d0 <= max_gap and d1 <= max_gap and t1 > t0:
        a = d0 / (t1 - t0)
        return (x0 + a * (x1 - x0), y0 + a * (y1 - y0), z0 + a * (z1 - z0))
    if d0 <= d1:
        return (x0, y0, z0)
    return (x1, y1, z1)


def _detect_map_key(pl: bytes) -> str | None:
    """Detect canonical map key from opcode 0x02b0 scene path (e.g. OB49/CSH/modes/Solarush1024_512.ff_extend)."""
    # Preferred: zigzag-prefixed UTF-8 string starting at offset 7 when present
    if len(pl) >= 10:
        sr = _read_str_zz(pl, 7)
        if sr is not None and sr[0]:
            low = sr[0].lower()
            for token, key in MAP_KEY_PATTERNS:
                if token in low:
                    return key
    low_raw = pl.lower()
    for token, key in MAP_KEY_PATTERNS:
        if token.encode("ascii") in low_raw:
            return key
    return None


def extract_from_bytes(
    data: bytes,
    hz: float = 2.0,
    grid_size: int = 64,
    map_id: int | None = None,
    map_key: str | None = None,
) -> dict[str, Any]:
    """Parse raw .bin bytes and return a compact JSON-serializable trajectory + terrain + combat dict."""
    min_dt = 1.0 / max(0.5, min(10.0, hz))
    off = 0
    n = len(data)
    max_ts = 0.0

    # Per-slot sampled track: list of [t, x, y, z, state]
    # state: 0 = alive, 1 = knocked (rec[13] == 8)
    tracks: dict[int, list[list[float | int]]] = defaultdict(list)
    # Full-rate (~13 Hz) raw samples kept in memory only for precise shot-tracer interpolation
    raw_tracks: dict[int, list[tuple[float, float, float, float]]] = defaultdict(list)
    last_emit_t: dict[int, float] = {}
    last_state: dict[int, int] = {}
    last_ground_check: dict[int, tuple[float, float]] = {}
    zones: list[dict[str, Any]] = []
    weapons: dict[str, str] = dict(STATIC_WEAPON_FALLBACK)
    ground_samples: list[tuple[float, float, float]] = []

    detected_map_key: str | None = map_key.strip().lower() if map_key else None
    detected_map_id: int | None = map_id

    # Verified Phase 5A / FF_DEOBF combat telemetry accumulators
    gloo_spawns: list[dict[str, Any]] = []
    gloo_destroys: dict[int, float] = {}
    raw_shots: list[tuple[float, int, int, int, int, int]] = []
    throw_launches: dict[int, tuple[float, int, int, float, float, float]] = {}
    throw_impacts: dict[int, tuple[float, int, int, int]] = {}
    headshots: list[dict[str, Any]] = []
    airdrops: list[dict[str, Any]] = []
    zone_dmg_count = 0
    healing_tick_count = 0
    headshot_knock_count = 0
    headshot_kill_count = 0
    vehicle_explode_count = 0

    pos_packets = 0
    raw_samples = 0

    while off + 10 <= n:
        ts = struct.unpack_from("<f", data, off + 1)[0]
        opcode = struct.unpack_from(">H", data, off + 5)[0]
        flags = data[off + 7]
        plen = struct.unpack_from("<H", data, off + 8)[0]
        if not (0.0 <= ts <= 7200.0) or math.isnan(ts) or off + 10 + plen > n:
            break
        if ts > max_ts:
            max_ts = ts

        pl = data[off + 10 : off + 10 + plen]
        off += 10 + plen

        if opcode == 0x02b0 and detected_map_key is None:
            mk = _detect_map_key(pl)
            if mk is not None:
                detected_map_key = mk
            continue

        if opcode == 0x0251 and len(pl) >= 10 and pl[1] == 0x00 and pl[2] == 0x02:
            fc = read_varint(pl, 3)
            if fc is not None:
                wid_r = _read_str_zz(pl, fc[1])
                if wid_r is not None and wid_r[0].isdigit():
                    wn_r = _read_str_zz(pl, wid_r[1])
                    if wn_r is not None:
                        clean_name = _clean_weapon_name(wn_r[0])
                        if clean_name and wid_r[0] not in weapons:
                            weapons[wid_r[0]] = clean_name
            continue

        if opcode == 0x0251 and len(pl) >= 16 and pl[1] == 0x03 and pl[2] == 0x02:
            fc = read_varint(pl, 3)
            if fc is not None:
                skin_id_r = _read_str_zz(pl, fc[1])
                if skin_id_r is not None:
                    sname_r = _read_str_zz(pl, skin_id_r[1])
                    if sname_r is not None:
                        reg_r = _read_str_zz(pl, sname_r[1])
                        if reg_r is not None:
                            gap_r = _read_str_zz(pl, reg_r[1])
                            if gap_r is not None:
                                base_wid_r = _read_str_zz(pl, gap_r[1])
                                if base_wid_r is not None and base_wid_r[0].isdigit():
                                    base_label = _clean_weapon_name(sname_r[0].split(" - ")[0])
                                    if base_label and base_wid_r[0] not in weapons:
                                        weapons[base_wid_r[0]] = base_label
            continue

        if opcode == 0x0006 and len(pl) >= 2:
            cr = read_varint(pl, 1)
            if cr is None:
                continue
            cnt_raw, pos = cr
            if cnt_raw % 2 != 0:
                continue
            cnt = cnt_raw >> 1
            recs: list[tuple[int, float, float, float, int]] = []
            ok = True
            for _ in range(cnt):
                vals: list[int] = []
                for _k in range(19):
                    r = read_varint(pl, pos)
                    if r is None:
                        ok = False
                        break
                    vals.append(r[0])
                    pos = r[1]
                if not ok:
                    break
                slot = vals[0]
                x = zigzag_decode(vals[1]) / 1000.0
                y = zigzag_decode(vals[2]) / 1000.0
                z = zigzag_decode(vals[3]) / 1000.0
                # Filter out pre-drop spawn island altitude (> 600m) so real map verticality stays clean
                if y > 600.0:
                    continue
                state = 1 if vals[13] == 8 else 0
                recs.append((slot, x, y, z, state))
            if not ok:
                continue
            pos_packets += 1
            for slot, x, y, z, state in recs:
                raw_samples += 1
                raw_tracks[slot].append((ts, x, y, z))
                prev_gc = last_ground_check.get(slot)
                last_ground_check[slot] = (ts, y)
                if prev_gc is not None and TERRAIN_MIN_VALID_Y <= y <= TERRAIN_MAX_VALID_Y:
                    dt = ts - prev_gc[0]
                    is_airborne_step = 0.01 <= dt <= 2.0 and (abs(y - prev_gc[1]) / dt) > TERRAIN_MAX_ABS_VY
                    if not is_airborne_step:
                        ground_samples.append((x, y, z))
                prev_t = last_emit_t.get(slot, -999.0)
                prev_st = last_state.get(slot, -1)
                # Always emit on first sample, >= min_dt elapsed, or immediate state transition (e.g. knock!)
                if (ts - prev_t) >= min_dt or state != prev_st:
                    tracks[slot].append([round(ts, 2), round(x, 1), round(y, 1), round(z, 1), state])
                    last_emit_t[slot] = ts
                    last_state[slot] = state

        elif opcode == 0x0275:
            vs, full = _parse_varints_exact(pl)
            if len(vs) == 15 and full:
                dur_s = max(0.0, (vs[9] - vs[8]) / 1000.0)
                sub = vs[7]
                cx = round(zigzag_decode(vs[1]) / 1000.0, 2)
                cz = round(zigzag_decode(vs[2]) / 1000.0, 2)
                cr_m = vs[3]
                nx = round(zigzag_decode(vs[4]) / 1000.0, 2)
                nz = round(zigzag_decode(vs[5]) / 1000.0, 2)
                nr_m = vs[6]
                # subphase 2 (normal shrink) & 7 (moving final shrink) animate blue zone towards white zone
                shrinking = sub in (2, 7)
                zones.append(
                    {
                        "phase": vs[0],
                        "subphase": sub,
                        "t0": round(ts, 2),
                        "t1": round(ts + dur_s, 2),
                        "cx": cx,
                        "cz": cz,
                        "r": cr_m,
                        "nx": nx,
                        "nz": nz,
                        "nr": nr_m,
                        "shrinking": shrinking,
                        "dpsBase": round(u32_to_f32(vs[13]), 1),
                        "dpsMax": round(u32_to_f32(vs[14]), 1),
                    }
                )

        elif opcode == 0x02dd and flags == 0:
            vs, full = _parse_varints_exact(pl)
            if full and len(vs) == 18:
                wall_id = vs[0]
                kind = vs[2]
                hp = vs[3]
                wx = zigzag_decode(vs[4]) / 1000.0
                wy = zigzag_decode(vs[5]) / 1000.0
                wz = zigzag_decode(vs[6]) / 1000.0
                qy = zigzag_decode(vs[8]) / 1000.0
                qw = zigzag_decode(vs[10]) / 1000.0
                rot = 2.0 * math.atan2(qy, qw)
                team_id = (vs[15] >> 24) & 0xFF
                gloo_spawns.append(
                    {
                        "id": wall_id,
                        "tStart": ts,
                        "x": wx,
                        "y": wy,
                        "z": wz,
                        "rot": rot,
                        "teamId": team_id,
                        "kind": kind,
                        "hp": hp,
                    }
                )

        elif opcode == 0x02e0 and flags == 0:
            vs, full = _parse_varints_exact(pl)
            if full and len(vs) >= 1:
                gloo_destroys[vs[0]] = ts

        elif opcode == 0x02a8 and flags == 0:
            vs, full = _parse_varints_exact(pl)
            if full and len(vs) == 14 and vs[0] > 0 and vs[1] > 0:
                if vs[5] == 1:
                    # IsHealing == 1: treatment/heal tick, not gunfire
                    healing_tick_count += 1
                else:
                    shd = int(vs[12]) if len(vs) > 12 and vs[12] > 0 else 0
                    raw_shots.append((ts, vs[0], vs[1], vs[2], vs[3], shd))

        elif opcode == 0x028b and flags == 0:
            # [0] PlayerID, [1] KillerID, [2] zz-str KillerName, [3] zz I32 WeaponDataID,
            # [4] U8 KnockedDownCount, [5] U8 KillerKnockDownCount, [6] U64 CurrentHP,
            # [7] U32 SkinID, [8] BOOL HeadShot
            r0 = read_varint(pl, 0)
            if r0 is not None:
                r1 = read_varint(pl, r0[1])
                if r1 is not None:
                    r2 = _read_str_zz(pl, r1[1])
                    if r2 is not None:
                        pos = r2[1]
                        fvals: list[int] = []
                        for _ in range(6):
                            rv = read_varint(pl, pos)
                            if rv is None:
                                break
                            fvals.append(rv[0])
                            pos = rv[1]
                        # fvals[0]=[3] WeaponDataID .. fvals[5]=[8] HeadShot
                        if len(fvals) == 6 and fvals[5] == 1:
                            headshots.append(
                                {
                                    "t": round(ts, 2),
                                    "killerId": r1[0],
                                    "victimId": r0[0],
                                    "kind": "knock",
                                }
                            )
                            headshot_knock_count += 1

        elif opcode == 0x026b and flags == 0:
            # [0] PlayerID, [1] KillerID, [2] zz-str KillerName, [3] zz I32 WeaponDataID,
            # [4] U8 HitBodyPart (1 = HEADSHOT)
            r0 = read_varint(pl, 0)
            if r0 is not None:
                r1 = read_varint(pl, r0[1])
                if r1 is not None:
                    r2 = _read_str_zz(pl, r1[1])
                    if r2 is not None:
                        r3 = read_varint(pl, r2[1])
                        if r3 is not None:
                            r4 = read_varint(pl, r3[1])
                            if r4 is not None and r4[0] == 1:
                                headshots.append(
                                    {
                                        "t": round(ts, 2),
                                        "killerId": r1[0],
                                        "victimId": r0[0],
                                        "kind": "kill",
                                    }
                                )
                                headshot_kill_count += 1

        elif opcode == 0x029a and flags == 0:
            # S2C_RUDP_AirDrop_Start: [0..2] zigzag/1000 (x,y,z), [3] duration, [4] airdropType
            vs, full = _parse_varints_exact(pl)
            if full and len(vs) >= 3:
                ax = zigzag_decode(vs[0]) / 1000.0
                ay = zigzag_decode(vs[1]) / 1000.0
                az = zigzag_decode(vs[2]) / 1000.0
                dur = int(vs[3]) if len(vs) > 3 else 10
                atype = int(vs[4]) if len(vs) > 4 else 0
                airdrops.append(
                    {
                        "t": round(ts, 2),
                        "x": round(ax, 1),
                        "y": round(ay, 1),
                        "z": round(az, 1),
                        "duration": dur,
                        "airdropType": atype,
                    }
                )

        elif opcode == 0x02ab and flags == 0:
            vehicle_explode_count += 1

        elif opcode == 0x02a0 and flags == 0:
            vs, full = _parse_varints_exact(pl)
            if full and len(vs) >= 10:
                pid = vs[0]
                ptype = vs[1]
                x0 = zigzag_decode(vs[3]) / 1000.0
                y0 = zigzag_decode(vs[4]) / 1000.0
                z0 = zigzag_decode(vs[5]) / 1000.0
                team_id = (vs[9] >> 24) & 0xFF
                throw_launches[pid] = (ts, ptype, team_id, x0, y0, z0)

        elif opcode == 0x02a1 and flags == 0:
            vs, full = _parse_varints_exact(pl)
            if full and len(vs) >= 5:
                throw_impacts[vs[0]] = (ts, vs[2], vs[3], vs[4])

        elif opcode == 0x026a and flags == 0:
            vs, full = _parse_varints_exact(pl)
            if full and len(vs) == 8 and vs[0] == vs[1] and vs[4] == 1:
                zone_dmg_count += 1

    # Finalize Gloo Walls / tactical shields with exact destroy timestamps
    gloo_walls: list[dict[str, Any]] = []
    for gw in gloo_spawns:
        t_start = gw["tStart"]
        fallback_end = min(t_start + (12.0 if gw["kind"] == 468 else 60.0), max_ts)
        t_end = gloo_destroys.get(gw["id"], fallback_end)
        if t_end < t_start:
            t_end = t_start
        gloo_walls.append(
            {
                "id": gw["id"],
                "tStart": round(t_start, 2),
                "tEnd": round(t_end, 2),
                "x": round(gw["x"], 1),
                "y": round(gw["y"], 1),
                "z": round(gw["z"], 1),
                "rot": round(gw["rot"], 3),
                "teamId": gw["teamId"],
                "kind": gw["kind"],
                "hp": gw["hp"],
            }
        )

    # Finalize PvP shot tracers interpolated from raw ~13 Hz 0x0006 samples.
    # Exact interpolated world Y is preserved (no chest offset applied here).
    raw_ts_index: dict[int, list[float]] = {
        slot: [s[0] for s in pts] for slot, pts in raw_tracks.items()
    }
    shots: list[dict[str, Any]] = []
    headshot_hit_count = 0
    for ts, from_id, to_id, dmg, hz_code, shd in raw_shots:
        f_slot = from_id & 0xFF
        t_slot = to_id & 0xFF
        p1 = _interpolate_pos(raw_tracks.get(f_slot, ()), raw_ts_index.get(f_slot, ()), ts)
        if p1 is None:
            continue
        p2 = _interpolate_pos(raw_tracks.get(t_slot, ()), raw_ts_index.get(t_slot, ()), ts)
        if p2 is None:
            continue
        shot: dict[str, Any] = {
            "t": round(ts, 2),
            "fromId": from_id,
            "toId": to_id,
            "dmg": dmg,
            "hz": hz_code,
            "x1": round(p1[0], 1),
            "y1": round(p1[1], 1),
            "z1": round(p1[2], 1),
            "x2": round(p2[0], 1),
            "y2": round(p2[1], 1),
            "z2": round(p2[2], 1),
        }
        if hz_code == 1:
            shot["hs"] = True
            headshot_hit_count += 1
        if shd > 0:
            shot["shd"] = shd
        shots.append(shot)

    headshots.sort(key=lambda h: h["t"])

    # Finalize matched throwable projectiles (skipping unmatched and zero (0,0,0) impacts)
    throwables: list[dict[str, Any]] = []
    for pid, (t0, ptype, team_id, x0, y0, z0) in sorted(throw_launches.items()):
        imp = throw_impacts.get(pid)
        if imp is None:
            continue
        t1, rx1, ry1, rz1 = imp
        if rx1 == 0 and ry1 == 0 and rz1 == 0:
            continue
        x1 = zigzag_decode(rx1) / 1000.0
        y1 = zigzag_decode(ry1) / 1000.0
        z1 = zigzag_decode(rz1) / 1000.0
        if t1 < t0:
            t1 = t0
        throwables.append(
            {
                "id": pid,
                "type": ptype,
                "tStart": round(t0, 2),
                "tEnd": round(t1, 2),
                "teamId": team_id,
                "x0": round(x0, 1),
                "y0": round(y0, 1),
                "z0": round(z0, 1),
                "x1": round(x1, 1),
                "y1": round(y1, 1),
                "z1": round(z1, 1),
            }
        )

    terrain = build_terrain_grid(ground_samples, grid_size=grid_size)
    if detected_map_id is None and detected_map_key is not None:
        detected_map_id = VERIFIED_MAP_IDS.get(detected_map_key)
    emitted_samples = sum(len(v) for v in tracks.values())
    result: dict[str, Any] = {
        "version": 1,
        "sampleRateHz": hz,
        "duration": round(max_ts, 2),
        "mapId": detected_map_id,
        "mapKey": detected_map_key,
        "stats": {
            "posPackets": pos_packets,
            "rawSamples": raw_samples,
            "emittedSamples": emitted_samples,
            "playerCount": len(tracks),
            "zoneCount": len(zones),
            "weaponCount": len(weapons),
            "glooWallCount": len(gloo_walls),
            "shotCount": len(shots),
            "throwableCount": len(throwables),
            "zoneDmgCount": zone_dmg_count,
            "headshotHitCount": headshot_hit_count,
            "headshotKnockCount": headshot_knock_count,
            "headshotKillCount": headshot_kill_count,
            "healingTickCount": healing_tick_count,
            "airdropCount": len(airdrops),
            "vehicleExplodeCount": vehicle_explode_count,
        },
        "players": {str(slot): pts for slot, pts in sorted(tracks.items())},
        "zones": zones,
        "weapons": dict(sorted(weapons.items(), key=lambda kv: int(kv[0]))),
        "glooWalls": gloo_walls,
        "shots": shots,
        "throwables": throwables,
        "headshots": headshots,
        "airdrops": airdrops,
    }
    if terrain is not None:
        result["terrain"] = terrain
    return result


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("bin_path")
    ap.add_argument("out_json")
    ap.add_argument("--hz", type=float, default=2.0, help="Target sample rate per player (default: 2 Hz)")
    ap.add_argument("--grid", type=int, default=64, help="Terrain heightmap grid resolution (default: 64 -> 64x64)")
    ap.add_argument("--map-id", type=int, default=None, help="Optional override for numeric Free Fire MapID")
    ap.add_argument("--map-key", default=None, help="Optional override for canonical map key (e.g. solarus, bermuda)")
    args = ap.parse_args()

    data = Path(args.bin_path).read_bytes()
    result = extract_from_bytes(
        data,
        hz=args.hz,
        grid_size=args.grid,
        map_id=args.map_id,
        map_key=args.map_key,
    )
    out = Path(args.out_json)
    out.parent.mkdir(parents=True, exist_ok=True)
    # Compact JSON (no indentation) for minimal payload size
    out.write_text(json.dumps(result, separators=(",", ":")), encoding="utf-8")
    st = result["stats"]
    terrain_msg = ""
    if "terrain" in result:
        t = result["terrain"]
        terrain_msg = (
            f", terrain {t['cols']}x{t['rows']} "
            f"X[{t['minX']},{t['maxX']}] Z[{t['minZ']},{t['maxZ']}] Y[{t['minY']},{t['maxY']}]"
        )
    print(
        f"Wrote {out} ({out.stat().st_size:,} bytes) | "
        f"map={result['mapKey']} (id={result['mapId']}), "
        f"{st['playerCount']} players, {st['emittedSamples']:,} samples (from {st['rawSamples']:,} raw), "
        f"{st['zoneCount']} zone keyframes, {st['glooWallCount']} glooWalls, {st['shotCount']:,} shots "
        f"({st['headshotHitCount']} hs, {st['healingTickCount']} heal skipped), "
        f"{st['headshotKnockCount']} hsKnocks, {st['headshotKillCount']} hsKills, "
        f"{st['airdropCount']} airdrops, {st['vehicleExplodeCount']} vehExplodes, "
        f"{st['throwableCount']} throwables, {st['zoneDmgCount']:,} zoneDmg ticks{terrain_msg}"
    )


if __name__ == "__main__":
    main()
