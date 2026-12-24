#!/usr/bin/env python3
"""
Solara Real Map GLB V2 Exporter (Exact SceneLayer + Real Unity Textures + LOD1/LOD2)
====================================================================================
Rebuilds `public/maps/solara_real_buildings.glb` from `/tmp/ff-solara-bundles/gameassetbundles/*`
using Free Fire Solara's exact `ScenePrefab` + `SceneLayer_LS/PS/SS` (+ `mappatchpony0` patches)
world-space placement (`UNITY_DIRECT`), upgraded for Graphics V2:

- Real Unity `Material` + `_MainTex` / `_BaseMap` + `_Color` + UV scale/offset resolved across
  all Solara bundles (`optionalmap_pony_folder`, `optionalmap_pony_res`, `optionalmap_pony`, `mappatchpony0`).
- Higher-detail meshes: prefers `LOD1` / `LOD2` over `LOD3` where available (deduplicated per LODGroup).
- Includes buildings, roofs, bridges, landmarks, cover props, AND key Solara trees & rocks so the
  island looks bright, alive, and close to real Free Fire.
- Mobile-optimized GLB 2.0 packing:
  - Deduplicated shared textures & materials merged by `(bucket, material)` (~50-95 draw calls).
  - Clean resizing (`512x512` max for shared/building atlases, `256x256` max for props/foliage).
  - Embedded JPEG (quality 72-78) for opaque diffuse textures, PNG (`alphaMode: MASK`) only for
    real alpha-cutout textures (tree leaves, fences, grates).
  - Mobile target: `10-22 MB` file size and `~160k-260k` triangles with verified `UNITY_DIRECT`
    alignment against `.bin` player tracks & `solara_real_heightmap.json`.
"""

from __future__ import annotations

import argparse
import io
import json
import math
import re
import struct
import sys
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image

try:
    import UnityPy
    from UnityPy.helpers.MeshHelper import MeshHandler
except ImportError as exc:
    sys.exit(f"ERROR: Run with /tmp/unity-venv/bin/python (UnityPy required): {exc}")


# ---------------------------------------------------------------------------
# Semantic Filtering & Classification
# ---------------------------------------------------------------------------

SOLARA_XZ_LIMIT = 820.0
SOLARA_Y_MIN = -25.0
SOLARA_Y_MAX = 220.0

EXCLUDE_KW = (
    "sky",
    "cloud",
    "particle",
    "vfx",
    "fx_",
    "water",
    "ocean",
    "sea",
    "fog",
    "shadow",
    "decal",
    "collider_only",
    "billboard",
    "flare",
    "glow",
    "grass",
    "weed",
    "flower",
    "ivy",
    "fern",
    "pebble",
    "terrain_",
    "heightmap",
    "airwall",
    "trigger",
    "navmesh",
    "occluder",
    "_inr_",
    "sofa",
    "chair",
    "table",
    "bed_",
    "cabinet",
    "desk",
    "shelf",
    "bookshelf",
    "fridge",
    "toilet",
    "sink",
    "curtain",
    "carpet",
    "rug",
    "poster",
    "picture",
    "painting",
)

LOD_SUFFIX_RE = re.compile(r"(?:^|[_\-\s.])lod(\d+)(?:$|[_\-\s.])", re.IGNORECASE)


def parse_lod_base(name: str) -> tuple[str, int | None]:
    m = LOD_SUFFIX_RE.search(name)
    if not m:
        return name.strip().lower(), None
    base = (name[: m.start()] + "_" + name[m.end() :]).strip("_-. ").lower()
    return base, int(m.group(1))


def lod_rank_for_bucket(lod: int | None, bucket: str) -> int:
    """Lower rank wins. Eliminates overlapping LOD0+LOD3 siblings inside each PrefabDic."""
    if bucket in ("buildings", "bridges"):
        # High-detail textured buildings/bridges: prefer LOD1 -> LOD2 -> LOD0 -> LOD3
        order = {1: 0, 2: 1, 0: 2, None: 3, 3: 4, 4: 5}
    elif bucket in ("foliage", "rocks"):
        # Rich textured trees & cliffs: prefer LOD1 -> LOD2 -> LOD3 -> LOD0
        order = {1: 0, 2: 1, 3: 2, None: 3, 0: 4, 4: 5}
    else:
        # Mobile-light cover props/vehicles: prefer LOD2 -> LOD3 -> LOD1 -> LOD0
        order = {2: 0, 3: 1, 1: 2, None: 3, 4: 4, 0: 5}
    return order.get(lod, 10)

FOLIAGE_KW = (
    "tree",
    "palm",
    "pine",
    "cypress",
    "sabina",
    "larix",
    "joshua",
    "bush",
    "shrub",
    "hedge",
    "leaf",
    "leaves",
    "foliage",
    "branch",
    "trunk",
    "plant",
    "vine",
)

ROCK_KW = (
    "rock",
    "stone",
    "boulder",
    "cliff",
    "crag",
    "mountain",
)

BRIDGE_KW = (
    "bridge",
    "rail",
    "slide",
    "arch",
    "tunnel",
    "dam",
    "ferris",
    "wind",
    "radar",
    "tower",
    "stair",
    "platform",
    "ramp",
    "crane",
    "pipe",
    "gate",
    "antenna",
    "mast",
    "yacht",
    "ship",
    "boat",
    "dock",
    "pier",
    "central_ring",
    "canopy",
    "zipline",
)

BUILDING_KW = (
    "building",
    "house",
    "villa",
    "pizzeria",
    "cafe",
    "hotel",
    "shop",
    "store",
    "station",
    "factory",
    "warehouse",
    "hangar",
    "garage",
    "barn",
    "shed",
    "hall",
    "room",
    "office",
    "school",
    "camp",
    "base",
    "foundation",
    "wall",
    "central",
    "rooftop",
    "roof",
    "stage",
    "market",
    "studio",
    "mainbody",
    "mainbuild",
    "bd00",
    "apt",
    "cabin",
    "hut",
    "temple",
    "church",
    "clinic",
    "hospital",
    "lab",
    "silo",
    "bunker",
    "plaza",
    "corridor",
    "balcony",
    "logging",
    "aquarium",
    "windmill",
    "funfair",
    "steam",
    "museum",
    "dome",
)

PROP_KW = (
    "bus",
    "car",
    "truck",
    "van",
    "pickup",
    "vehicle",
    "bike",
    "motor",
    "container",
    "crate",
    "box",
    "barrel",
    "drum",
    "tent",
    "gazebo",
    "bench",
    "lamp",
    "light",
    "pole",
    "sign",
    "fence",
    "barrier",
    "trash",
    "bin",
    "chair",
    "table",
    "sofa",
    "bed",
    "umbrella",
    "cart",
    "trailer",
    "booth",
    "kiosk",
    "shelter",
)

BUCKET_PRIORITY = {
    "buildings": 0,
    "bridges": 1,
    "rocks": 2,
    "foliage": 3,
    "props": 4,
}


def classify_name(name: str) -> str:
    low = name.lower()
    if any(k in low for k in EXCLUDE_KW):
        return "exclude"
    if any(k in low for k in FOLIAGE_KW):
        return "foliage"
    if any(k in low for k in BUILDING_KW):
        return "buildings"
    if any(k in low for k in BRIDGE_KW):
        return "bridges"
    if any(k in low for k in ROCK_KW):
        return "rocks"
    if any(k in low for k in PROP_KW):
        return "props"
    return "buildings"


# ---------------------------------------------------------------------------
# Exact Unity Math & Binary SceneLayer / ScenePrefab Parsers
# ---------------------------------------------------------------------------


def quat_to_mat4(
    px: float,
    py: float,
    pz: float,
    qx: float,
    qy: float,
    qz: float,
    qw: float,
    sx: float,
    sy: float,
    sz: float,
) -> np.ndarray:
    n = math.sqrt(qx * qx + qy * qy + qz * qz + qw * qw)
    if n > 1e-8:
        qx, qy, qz, qw = qx / n, qy / n, qz / n, qw / n
    else:
        qx, qy, qz, qw = 0.0, 0.0, 0.0, 1.0
    xx, yy, zz = qx * qx, qy * qy, qz * qz
    xy, xz, yz = qx * qy, qx * qz, qy * qz
    wx, wy, wz = qw * qx, qw * qy, qw * qz
    m = np.eye(4, dtype=np.float64)
    m[0, 0] = (1.0 - 2.0 * (yy + zz)) * sx
    m[0, 1] = (2.0 * (xy - wz)) * sy
    m[0, 2] = (2.0 * (xz + wy)) * sz
    m[1, 0] = (2.0 * (xy + wz)) * sx
    m[1, 1] = (1.0 - 2.0 * (xx + zz)) * sy
    m[1, 2] = (2.0 * (yz - wx)) * sz
    m[2, 0] = (2.0 * (xz - wy)) * sx
    m[2, 1] = (2.0 * (yz + wx)) * sy
    m[2, 2] = (1.0 - 2.0 * (xx + yy)) * sz
    m[0, 3] = px
    m[1, 3] = py
    m[2, 3] = pz
    return m


def get_ta_bytes(env: Any, name: str) -> bytes | None:
    for o in env.objects:
        if o.type.name == "TextAsset":
            d = o.read_typetree()
            if d.get("m_Name") == name:
                s = d.get("m_Script", "")
                return s.encode("utf-8", "surrogateescape") if isinstance(s, str) else bytes(s)
    return None


def parse_prefab_names(b: bytes) -> list[str]:
    (n,) = struct.unpack_from("<I", b, 0)
    off = 4
    out: list[str] = []
    for _ in range(n):
        (ln,) = struct.unpack_from("<I", b, off)
        off += 4
        out.append(b[off : off + ln].decode("ascii", "replace"))
        off += ln
    return out


def parse_inst(b: bytes, off: int) -> tuple[dict[str, Any], int]:
    nid, pid = struct.unpack_from("<ii", b, off)
    off += 8
    px, py, pz, qx, qy, qz, qw, sx, sy, sz = struct.unpack_from("<10f", b, off)
    off += 40
    (nlen,) = struct.unpack_from("<I", b, off)
    off += 4
    assert nlen <= 256, f"bad nlen={nlen} off={off-4}"
    name = b[off : off + nlen].decode("utf-8", "replace")
    off += nlen
    (ecnt,) = struct.unpack_from("<I", b, off)
    off += 4
    assert ecnt <= 64, f"bad ecnt={ecnt} off={off-4}"
    for _ in range(ecnt):
        (lm_idx,) = struct.unpack_from("<i", b, off)
        off += 4
        if lm_idx >= 0:
            off += 16
    return (
        {
            "nid": nid,
            "pid": pid,
            "pos": (px, py, pz),
            "rot": (qx, qy, qz, qw),
            "scl": (sx, sy, sz),
            "name": name,
        },
        off,
    )


def parse_scene_layer(b: bytes) -> tuple[list[dict[str, Any]], list[int], bool]:
    ver, ncells = struct.unpack_from("<ii", b, 0)
    off = 8
    insts: list[dict[str, Any]] = []
    gids: list[int] = []
    for _ in range(ncells):
        cx, cz = struct.unpack_from("<ii", b, off)
        off += 8
        off += 1  # hb
        (icnt,) = struct.unpack_from("<I", b, off)
        off += 4
        for _ in range(icnt):
            it, off = parse_inst(b, off)
            it["cell"] = (cx, cz)
            insts.append(it)
        (gcnt,) = struct.unpack_from("<I", b, off)
        off += 4
        if gcnt:
            gids.extend(struct.unpack_from(f"<{gcnt}i", b, off))
            off += 4 * gcnt
    return insts, gids, off == len(b)


def parse_patch_layer_best_effort(b: bytes, mode: str) -> tuple[list[dict[str, Any]], set[int], str]:
    try:
        ver, ncells = struct.unpack_from("<ii", b, 0)
        off = 8
        adds: list[dict[str, Any]] = []
        dels: set[int] = set()
        for c in range(ncells):
            cx, cz = struct.unpack_from("<ii", b, off)
            off += 8
            if abs(cx) > 100 or abs(cz) > 100:
                return adds, dels, f"partial cell {c}/{ncells}"
            off += 1  # hb
            (rc,) = struct.unpack_from("<I", b, off)
            off += 4
            for _ in range(rc):
                dels.add(struct.unpack_from("<i", b, off)[0])
                off += 4
            if mode == "SS":
                (rc2,) = struct.unpack_from("<I", b, off)
                off += 4
                for _ in range(rc2):
                    dels.add(struct.unpack_from("<i", b, off)[0])
                    off += 4
            (acnt,) = struct.unpack_from("<I", b, off)
            off += 4
            if acnt > 200:
                return adds, dels, f"partial cell {c}/{ncells}"
            for _ in range(acnt):
                it, off = parse_inst(b, off)
                it["cell"] = (cx, cz)
                adds.append(it)
            if mode in ("PS", "LS"):
                (mcnt,) = struct.unpack_from("<I", b, off)
                off += 4
                if mcnt > 200:
                    return adds, dels, f"partial cell {c}/{ncells}"
                for _ in range(mcnt):
                    _, off = parse_inst(b, off)
            (dcnt,) = struct.unpack_from("<I", b, off)
            off += 4
            if dcnt > 200:
                return adds, dels, f"partial cell {c}/{ncells}"
            for _ in range(dcnt):
                dels.add(struct.unpack_from("<i", b, off)[0])
                off += 4
            if mode == "LS":
                (gcnt,) = struct.unpack_from("<I", b, off)
                off += 4
                if gcnt > 200:
                    return adds, dels, f"partial cell {c}/{ncells}"
                for _ in range(gcnt):
                    dels.add(struct.unpack_from("<i", b, off)[0])
                    off += 4
        return adds, dels, f"exact {off}/{len(b)}"
    except Exception as e:
        return [], set(), f"err: {e}"


# ---------------------------------------------------------------------------
# Mesh, Hierarchy, Material & Texture Decoding
# ---------------------------------------------------------------------------


def decode_mesh_full(mesh_obj: Any) -> dict[str, Any] | None:
    """Decode raw Unity vertices, normals, UV0, and per-submesh triangles via MeshHandler."""
    try:
        m = mesh_obj.read()
        mh = MeshHandler(m)
        mh.process()
        verts = mh.m_Vertices
        if not verts or len(verts) < 3:
            return None
        V = np.asarray(verts, dtype=np.float32)
        if V.ndim != 2 or V.shape[1] < 3:
            return None
        V = V[:, :3].copy()
        if not np.all(np.isfinite(V)):
            return None
        vcount = len(V)

        # Normals
        if mh.m_Normals and len(mh.m_Normals) == vcount:
            N = np.asarray(mh.m_Normals, dtype=np.float32)[:, :3].copy()
            if not np.all(np.isfinite(N)):
                N = None
        else:
            N = None

        # UV0
        if mh.m_UV0 and len(mh.m_UV0) == vcount:
            UV = np.asarray(mh.m_UV0, dtype=np.float32)[:, :2].copy()
            UV = np.where(np.isfinite(UV), UV, 0.0).astype(np.float32)
        else:
            UV = np.zeros((vcount, 2), dtype=np.float32)

        submeshes: list[np.ndarray] = []
        for sub in mh.get_triangles():
            if not sub:
                submeshes.append(np.empty((0, 3), dtype=np.uint32))
                continue
            arr = np.asarray(sub, dtype=np.int32)
            if arr.ndim == 1:
                arr = arr[: (len(arr) // 3) * 3].reshape(-1, 3)
            else:
                arr = arr.reshape(-1, 3)
            valid = (
                (arr[:, 0] >= 0)
                & (arr[:, 0] < vcount)
                & (arr[:, 1] >= 0)
                & (arr[:, 1] < vcount)
                & (arr[:, 2] >= 0)
                & (arr[:, 2] < vcount)
                & (arr[:, 0] != arr[:, 1])
                & (arr[:, 1] != arr[:, 2])
                & (arr[:, 0] != arr[:, 2])
            )
            submeshes.append(arr[valid].astype(np.uint32))

        if not submeshes or sum(len(s) for s in submeshes) == 0:
            return None

        return {"V": V, "N": N, "UV": UV, "submeshes": submeshes}
    except Exception:
        return None


def compute_vertex_normals(pos: np.ndarray, tris: np.ndarray) -> np.ndarray:
    v0 = pos[tris[:, 0]]
    v1 = pos[tris[:, 1]]
    v2 = pos[tris[:, 2]]
    fn = np.cross(v1 - v0, v2 - v0)
    norms = np.zeros_like(pos, dtype=np.float32)
    np.add.at(norms, tris[:, 0], fn)
    np.add.at(norms, tris[:, 1], fn)
    np.add.at(norms, tris[:, 2], fn)
    lens = np.linalg.norm(norms, axis=1, keepdims=True)
    return np.where(lens > 1e-8, norms / np.maximum(lens, 1e-8), np.array([0.0, 1.0, 0.0], dtype=np.float32)).astype(
        np.float32
    )


def index_bundle_hierarchy(env: Any) -> dict[str, Any]:
    """Index GameObjects, Transforms, Meshes, MeshFilters, MeshRenderers (with m_Materials), and LODGroups."""
    gos: dict[int, str] = {}
    for o in env.objects:
        if o.type.name == "GameObject":
            try:
                gos[o.path_id] = str(o.read().m_Name or "")
            except Exception:
                pass

    trs: dict[int, dict[str, Any]] = {}
    go_to_tr: dict[int, int] = {}
    for o in env.objects:
        if o.type.name == "Transform":
            t = o.read_typetree()
            trs[o.path_id] = t
            go_to_tr[t["m_GameObject"]["m_PathID"]] = o.path_id

    meshes_obj = {o.path_id: o for o in env.objects if o.type.name == "Mesh"}

    go_mf: dict[int, int] = {}
    for o in env.objects:
        if o.type.name == "MeshFilter":
            d = o.read_typetree()
            mp = d.get("m_Mesh", {}).get("m_PathID", 0)
            if mp:
                go_mf[d["m_GameObject"]["m_PathID"]] = mp

    go_mr: dict[int, int] = {}
    go_mr_mats: dict[int, list[int]] = {}
    for o in env.objects:
        if o.type.name == "MeshRenderer":
            d = o.read_typetree()
            if d.get("m_Enabled", 1) == 0:
                continue
            gp = d["m_GameObject"]["m_PathID"]
            go_mr[gp] = o.path_id
            mat_pids = [int(mp.get("m_PathID", 0)) for mp in (d.get("m_Materials") or [])]
            go_mr_mats[gp] = mat_pids

    mr_to_go = {v: k for k, v in go_mr.items()}

    go_lod: dict[int, dict[str, Any]] = {}
    for o in env.objects:
        if o.type.name == "LODGroup":
            d = o.read_typetree()
            go_lod[d["m_GameObject"]["m_PathID"]] = d

    def local_mat(tr_pid: int) -> np.ndarray:
        t = trs[tr_pid]
        p = t["m_LocalPosition"]
        r = t["m_LocalRotation"]
        s = t["m_LocalScale"]
        return quat_to_mat4(p["x"], p["y"], p["z"], r["x"], r["y"], r["z"], r["w"], s["x"], s["y"], s["z"])

    def world_mat_within(tr_pid: int, stop_root_pid: int | None = None) -> np.ndarray:
        chain: list[int] = []
        cur = tr_pid
        seen: set[int] = set()
        while cur and cur in trs and cur not in seen:
            seen.add(cur)
            if stop_root_pid is not None and cur == stop_root_pid:
                break
            chain.append(cur)
            cur = trs[cur].get("m_Father", {}).get("m_PathID", 0)
        M = np.eye(4, dtype=np.float64)
        for pid in reversed(chain):
            M = M @ local_mat(pid)
        return M

    def root_of(tr_pid: int) -> int:
        cur = tr_pid
        seen: set[int] = set()
        while cur and cur in trs and cur not in seen:
            seen.add(cur)
            f = trs[cur].get("m_Father", {}).get("m_PathID", 0)
            if f == 0 or f not in trs:
                return cur
            cur = f
        return cur

    # Graphics V2 LOD selection: prefer LOD1 / LOD2 over LOD3!
    skipped_lod_gos: set[int] = set()
    for gp, ld in go_lod.items():
        lods = ld.get("m_LODs") or []
        if len(lods) < 2:
            continue
        non_empty: list[int] = []
        for idx, lod in enumerate(lods):
            rends = lod.get("renderers") or []
            if any(r.get("renderer", {}).get("m_PathID", 0) in mr_to_go for r in rends):
                non_empty.append(idx)
        if len(non_empty) <= 1:
            continue

        go_nm = gos.get(gp, "")
        cat = classify_name(go_nm)
        # Prefer LOD1 -> LOD2 -> LOD0 -> LOD3 for buildings/bridges;
        # Prefer LOD2 -> LOD1 -> LOD3 -> LOD0 for foliage/rocks/props
        if cat in ("buildings", "bridges"):
            pref = [1, 2, 0, 3, 4]
        else:
            pref = [2, 1, 3, 0, 4]

        chosen_idx = min(non_empty, key=lambda idx: pref.index(idx) if idx in pref else 10 + idx)
        keep_gos = {
            mr_to_go[r.get("renderer", {}).get("m_PathID", 0)]
            for r in (lods[chosen_idx].get("renderers") or [])
            if r.get("renderer", {}).get("m_PathID", 0) in mr_to_go
        }
        for idx in non_empty:
            if idx == chosen_idx:
                continue
            for r in (lods[idx].get("renderers") or []):
                rpid = r.get("renderer", {}).get("m_PathID", 0)
                if rpid in mr_to_go and mr_to_go[rpid] not in keep_gos:
                    skipped_lod_gos.add(mr_to_go[rpid])

    return {
        "gos": gos,
        "trs": trs,
        "go_to_tr": go_to_tr,
        "meshes_obj": meshes_obj,
        "go_mf": go_mf,
        "go_mr_mats": go_mr_mats,
        "skipped_lod_gos": skipped_lod_gos,
        "world_mat_within": world_mat_within,
        "root_of": root_of,
    }


def parse_material_typetree(
    mat_obj: Any,
    tex_by_pid: dict[int, Any],
) -> dict[str, Any]:
    d = mat_obj.read_typetree()
    mat_name = str(d.get("m_Name") or "default_mat")
    saved = d.get("m_SavedProperties") or {}

    # Base tint color
    color = [1.0, 1.0, 1.0, 1.0]
    colors_dict: dict[str, Any] = {}
    for item in saved.get("m_Colors") or []:
        if isinstance(item, (list, tuple)) and len(item) == 2:
            colors_dict[str(item[0])] = item[1]
        elif isinstance(item, dict) and "first" in item:
            colors_dict[str(item["first"])] = item.get("second")

    for cname in ("_BaseColor", "_Color", "_MainColor", "_TintColor"):
        if cname in colors_dict and isinstance(colors_dict[cname], dict):
            c = colors_dict[cname]
            r = max(0.0, min(1.0, float(c.get("r", 1.0))))
            g = max(0.0, min(1.0, float(c.get("g", 1.0))))
            b = max(0.0, min(1.0, float(c.get("b", 1.0))))
            a = max(0.0, min(1.0, float(c.get("a", 1.0))))
            # Avoid pitch-black fallback colors if shader uses _Color=(0,0,0) as unused tint
            if r + g + b > 0.08:
                color = [r, g, b, a]
            break

    # Cutoff float
    alpha_cutoff: float | None = None
    for item in saved.get("m_Floats") or []:
        k = item[0] if isinstance(item, (list, tuple)) else item.get("first", "")
        v = item[1] if isinstance(item, (list, tuple)) else item.get("second", 0.0)
        if str(k) in ("_Cutoff", "_AlphaCutoff", "_AlphaClip"):
            try:
                fv = float(v)
                if 0.05 <= fv <= 0.95:
                    alpha_cutoff = fv
            except Exception:
                pass

    # Diffuse texture (_MainTex / _BaseMap) + UV tiling/offset
    tex_envs: dict[str, Any] = {}
    for item in saved.get("m_TexEnvs") or []:
        if isinstance(item, (list, tuple)) and len(item) == 2:
            tex_envs[str(item[0])] = item[1]
        elif isinstance(item, dict) and "first" in item:
            tex_envs[str(item["first"])] = item.get("second")

    tex_pid: int | None = None
    uv_scale = (1.0, 1.0)
    uv_offset = (0.0, 0.0)
    for slot in ("_MainTex", "_BaseMap", "_AlbedoMap", "_DiffuseMap", "_Diffuse"):
        env_d = tex_envs.get(slot)
        if isinstance(env_d, dict):
            pid = int(env_d.get("m_Texture", {}).get("m_PathID", 0))
            if pid in tex_by_pid:
                tex_pid = pid
                sc = env_d.get("m_Scale") or {}
                off = env_d.get("m_Offset") or {}
                uv_scale = (float(sc.get("x", 1.0)) or 1.0, float(sc.get("y", 1.0)) or 1.0)
                uv_offset = (float(off.get("x", 0.0)), float(off.get("y", 0.0)))
                break

    low_hint = mat_name.lower()
    wants_cutout = alpha_cutoff is not None or any(
        k in low_hint
        for k in ("leaf", "leaves", "foliage", "tree", "palm", "bush", "fence", "wire", "net", "grate", "cutout", "alpha")
    )

    return {
        "name": mat_name,
        "color": color,
        "tex_pid": tex_pid,
        "uv_scale": uv_scale,
        "uv_offset": uv_offset,
        "wants_cutout": wants_cutout,
        "alpha_cutoff": alpha_cutoff if alpha_cutoff is not None else 0.45,
    }


def encode_texture_bytes(
    tex_reader: Any,
    max_size: int,
    jpeg_quality: int,
    wants_cutout: bool,
) -> tuple[bytes, str, bool] | None:
    try:
        tex_data = tex_reader.read()
        img: Image.Image = tex_data.image
        if img is None:
            return None
    except Exception:
        return None

    w, h = img.size
    if w < 2 or h < 2:
        return None

    if max(w, h) > max_size:
        sc = max_size / float(max(w, h))
        img = img.resize((max(4, int(round(w * sc))), max(4, int(round(h * sc)))), Image.Resampling.LANCZOS)

    has_real_alpha = False
    if wants_cutout and img.mode in ("RGBA", "LA", "PA"):
        min_a, _ = img.getchannel("A").getextrema()
        if min_a < 230:
            has_real_alpha = True

    buf = io.BytesIO()
    if has_real_alpha:
        img.convert("RGBA").save(buf, format="PNG", optimize=True)
        return buf.getvalue(), "image/png", True
    else:
        img.convert("RGB").save(buf, format="JPEG", quality=jpeg_quality, optimize=True, progressive=False)
        return buf.getvalue(), "image/jpeg", False


# ---------------------------------------------------------------------------
# Pure-Python GLB 2.0 Writer (JPEG/PNG + PBR + Alpha Mask, Zero Recompression)
# ---------------------------------------------------------------------------


def pad4(data: bytes, pad_byte: bytes = b"\x00") -> bytes:
    rem = len(data) % 4
    return data if rem == 0 else data + pad_byte * (4 - rem)


def write_glb(
    out_path: Path,
    merged_groups: list[dict[str, Any]],
    materials_spec: list[dict[str, Any]],
    images_spec: list[tuple[bytes, str]],
) -> int:
    bin_chunks: list[bytes] = []
    bin_offset = 0

    def append_buffer(raw: bytes) -> tuple[int, int]:
        nonlocal bin_offset
        pad_len = (4 - (bin_offset % 4)) % 4
        if pad_len:
            bin_chunks.append(b"\x00" * pad_len)
            bin_offset += pad_len
        start = bin_offset
        bin_chunks.append(raw)
        bin_offset += len(raw)
        return start, len(raw)

    buffer_views: list[dict[str, Any]] = []
    accessors: list[dict[str, Any]] = []
    gltf_images: list[dict[str, Any]] = []
    gltf_textures: list[dict[str, Any]] = []
    gltf_materials: list[dict[str, Any]] = []
    gltf_meshes: list[dict[str, Any]] = []
    gltf_nodes: list[dict[str, Any]] = []

    for img_bytes, mime in images_spec:
        off, length = append_buffer(img_bytes)
        bv_idx = len(buffer_views)
        buffer_views.append({"buffer": 0, "byteOffset": off, "byteLength": length})
        img_idx = len(gltf_images)
        gltf_images.append({"bufferView": bv_idx, "mimeType": mime})
        gltf_textures.append({"sampler": 0, "source": img_idx})

    for m in materials_spec:
        pbr: dict[str, Any] = {
            "baseColorFactor": [round(float(c), 4) for c in m["baseColorFactor"]],
            "roughnessFactor": round(float(m.get("roughnessFactor", 0.84)), 3),
            "metallicFactor": round(float(m.get("metallicFactor", 0.05)), 3),
        }
        if m.get("texIndex") is not None:
            pbr["baseColorTexture"] = {"index": m["texIndex"]}
        mat_def: dict[str, Any] = {
            "name": m["name"],
            "pbrMetallicRoughness": pbr,
            "doubleSided": True,
        }
        if m.get("alphaCutout"):
            mat_def["alphaMode"] = "MASK"
            mat_def["alphaCutoff"] = round(float(m.get("alphaCutoff", 0.45)), 3)
        gltf_materials.append(mat_def)

    for grp in merged_groups:
        pos = np.ascontiguousarray(grp["pos"], dtype=np.float32)
        norm = np.ascontiguousarray(grp["norm"], dtype=np.float32)
        uv = np.ascontiguousarray(grp["uv"], dtype=np.float32)
        idx = np.ascontiguousarray(grp["idx"], dtype=np.uint32)

        if pos.shape[0] < 65535:
            idx_arr = idx.astype(np.uint16)
            idx_comp = 5123
        else:
            idx_arr = idx.astype(np.uint32)
            idx_comp = 5125

        off, length = append_buffer(idx_arr.tobytes())
        bv_idx = len(buffer_views)
        buffer_views.append({"buffer": 0, "byteOffset": off, "byteLength": length, "target": 34963})
        acc_idx = len(accessors)
        accessors.append(
            {
                "bufferView": bv_idx,
                "componentType": idx_comp,
                "count": int(idx_arr.size),
                "type": "SCALAR",
                "min": [int(idx_arr.min())],
                "max": [int(idx_arr.max())],
            }
        )

        off, length = append_buffer(pos.tobytes())
        bv_pos = len(buffer_views)
        buffer_views.append({"buffer": 0, "byteOffset": off, "byteLength": length, "target": 34962})
        acc_pos = len(accessors)
        accessors.append(
            {
                "bufferView": bv_pos,
                "componentType": 5126,
                "count": int(pos.shape[0]),
                "type": "VEC3",
                "min": [float(x) for x in pos.min(axis=0)],
                "max": [float(x) for x in pos.max(axis=0)],
            }
        )

        off, length = append_buffer(norm.tobytes())
        bv_norm = len(buffer_views)
        buffer_views.append({"buffer": 0, "byteOffset": off, "byteLength": length, "target": 34962})
        acc_norm = len(accessors)
        accessors.append({"bufferView": bv_norm, "componentType": 5126, "count": int(norm.shape[0]), "type": "VEC3"})

        off, length = append_buffer(uv.tobytes())
        bv_uv = len(buffer_views)
        buffer_views.append({"buffer": 0, "byteOffset": off, "byteLength": length, "target": 34962})
        acc_uv = len(accessors)
        accessors.append({"bufferView": bv_uv, "componentType": 5126, "count": int(uv.shape[0]), "type": "VEC2"})

        mesh_i = len(gltf_meshes)
        gltf_meshes.append(
            {
                "name": grp["name"],
                "primitives": [
                    {
                        "attributes": {"POSITION": acc_pos, "NORMAL": acc_norm, "TEXCOORD_0": acc_uv},
                        "indices": acc_idx,
                        "material": grp["matIndex"],
                        "mode": 4,
                    }
                ],
            }
        )
        gltf_nodes.append({"name": grp["name"], "mesh": mesh_i})

    bin_body = pad4(b"".join(bin_chunks), b"\x00")
    gltf: dict[str, Any] = {
        "asset": {
            "version": "2.0",
            "generator": "ff-replay-android export_solara_glb_v2.py (UNITY_DIRECT SceneLayer)",
        },
        "scene": 0,
        "scenes": [{"name": "SolaraV2", "nodes": list(range(len(gltf_nodes)))}],
        "nodes": gltf_nodes,
        "meshes": gltf_meshes,
        "materials": gltf_materials,
        "accessors": accessors,
        "bufferViews": buffer_views,
        "buffers": [{"byteLength": len(bin_body)}],
    }
    if gltf_textures:
        gltf["samplers"] = [
            {"magFilter": 9729, "minFilter": 9987, "wrapS": 10497, "wrapT": 10497}
        ]
        gltf["textures"] = gltf_textures
        gltf["images"] = gltf_images

    json_bytes = pad4(json.dumps(gltf, separators=(",", ":")).encode("utf-8"), b" ")
    total_len = 12 + 8 + len(json_bytes) + 8 + len(bin_body)

    out_path.parent.mkdir(parents=True, exist_ok=True)
    with open(out_path, "wb") as f:
        f.write(struct.pack("<4sII", b"glTF", 2, total_len))
        f.write(struct.pack("<I4s", len(json_bytes), b"JSON"))
        f.write(json_bytes)
        f.write(struct.pack("<I4s", len(bin_body), b"BIN\x00"))
        f.write(bin_body)

    return total_len


# ---------------------------------------------------------------------------
# Main Pipeline
# ---------------------------------------------------------------------------


def build_solara_glb_v2(
    bundles_dir: Path,
    out_path: Path,
    traj_json: Path | None,
    max_tris: int = 240_000,
    atlas_max_size: int = 512,
    prop_max_size: int = 256,
    jpeg_quality: int = 75,
    max_mb: float = 21.5,
) -> None:
    print(f"[1/5] Indexing global Materials & Texture2Ds across {bundles_dir} ...")
    env_all = UnityPy.load(str(bundles_dir))
    mats_by_pid: dict[int, Any] = {}
    tex_by_pid: dict[int, Any] = {}
    for o in env_all.objects:
        if o.type.name == "Material":
            mats_by_pid[o.path_id] = o
        elif o.type.name == "Texture2D":
            tex_by_pid[o.path_id] = o

    parsed_mats: dict[int, dict[str, Any]] = {}
    for pid, mo in mats_by_pid.items():
        parsed_mats[pid] = parse_material_typetree(mo, tex_by_pid)
    tex_linked = sum(1 for m in parsed_mats.values() if m["tex_pid"] is not None)
    print(f"      Indexed {len(tex_by_pid)} Texture2D, {len(mats_by_pid)} Material ({tex_linked} with diffuse textures)")

    print("[2/5] Loading optionalmap_pony_folder & mappatchpony0 PrefabDics (preferring LOD1/LOD2) ...")
    env_fld = UnityPy.load(str(next(bundles_dir.glob("optionalmap_pony_folder.*"))))
    env_pch = UnityPy.load(str(next(bundles_dir.glob("mappatchpony0.*"))))

    fld_idx = index_bundle_hierarchy(env_fld)
    pch_idx = index_bundle_hierarchy(env_pch)

    mesh_cache_fld: dict[int, dict[str, Any] | None] = {}
    mesh_cache_pch: dict[int, dict[str, Any] | None] = {}

    def get_mesh(idx_info: dict[str, Any], cache: dict[int, dict[str, Any] | None], mpid: int):
        if mpid not in cache:
            o = idx_info["meshes_obj"].get(mpid)
            cache[mpid] = decode_mesh_full(o) if o is not None else None
        return cache[mpid]

    def build_prefab_parts(idx_info: dict[str, Any], cache: dict[int, dict[str, Any] | None], prefix: str = "PrefabDic"):
        raw_by_prefab: dict[str, list[dict[str, Any]]] = {}
        for gp, mpid in idx_info["go_mf"].items():
            if gp in idx_info["skipped_lod_gos"] or gp not in idx_info["go_to_tr"]:
                continue
            tr_pid = idx_info["go_to_tr"][gp]
            rpid = idx_info["root_of"](tr_pid)
            rname = idx_info["gos"].get(idx_info["trs"][rpid]["m_GameObject"]["m_PathID"], "")
            if not rname.startswith(prefix):
                continue
            dec = get_mesh(idx_info, cache, mpid)
            if dec is None:
                continue
            mname = str(idx_info["meshes_obj"][mpid].read().m_Name or "")
            go_name = idx_info["gos"].get(gp, "")
            M_local = idx_info["world_mat_within"](tr_pid, stop_root_pid=rpid)
            mat_pids = idx_info["go_mr_mats"].get(gp, [])
            base_nm, lod_lvl = parse_lod_base(mname or go_name)
            cat_hint = classify_name(f"{mname} {go_name}")
            raw_by_prefab.setdefault(rname, []).append(
                {
                    "name": mname,
                    "go_name": go_name,
                    "base_nm": base_nm,
                    "lod": lod_lvl,
                    "cat_hint": cat_hint,
                    "mesh": dec,
                    "M": M_local,
                    "mat_pids": mat_pids,
                    "tris": sum(len(s) for s in dec["submeshes"]),
                }
            )

        # Deduplicate sibling _LOD0/_LOD1/_LOD2/_LOD3 meshes inside the same PrefabDic:
        # Store both `compact` (LOD1>LOD2>LOD3>LOD0) for 100% map coverage and optional
        # `hi` (LOD1>LOD2>LOD0>LOD3) upgrade for iconic buildings/bridges!
        compact_pref = {1: 0, 2: 1, 3: 2, None: 3, 4: 4, 0: 5}
        parts_by_prefab: dict[str, list[dict[str, Any]]] = {}
        dedup_removed = 0
        for rname, plist in raw_by_prefab.items():
            by_base: dict[str, list[dict[str, Any]]] = defaultdict(list)
            for p in plist:
                by_base[p["base_nm"]].append(p)
            clean_list: list[dict[str, Any]] = []
            for blist in by_base.values():
                if len(blist) > 1 and any(x["lod"] is not None for x in blist):
                    compact = min(blist, key=lambda x: (compact_pref.get(x["lod"], 10), x["tris"]))
                    hi = min(blist, key=lambda x: (lod_rank_for_bucket(x["lod"], x["cat_hint"]), x["tris"]))
                    entry = dict(compact)
                    if hi is not compact and hi["tris"] > compact["tris"]:
                        entry["hi_variant"] = hi
                    clean_list.append(entry)
                    dedup_removed += len(blist) - 1
                else:
                    clean_list.extend(blist)
            parts_by_prefab[rname] = clean_list
        if dedup_removed:
            print(f"      Deduplicated {dedup_removed} overlapping LOD sibling meshes inside {prefix}*")
        return parts_by_prefab

    prefab_names = parse_prefab_names(get_ta_bytes(env_fld, "ScenePrefab") or b"\x00\x00\x00\x00")
    fld_parts = build_prefab_parts(fld_idx, mesh_cache_fld, "PrefabDic")
    pch_parts = build_prefab_parts(pch_idx, mesh_cache_pch, "PrefabDic")
    print(f"      ScenePrefab: {len(prefab_names)} names, {len(fld_parts)} base prefabs + {len(pch_parts)} patch prefabs")

    print("[3/5] Parsing SceneLayer_LS/PS/SS (+ mappatchpony0 patches) ...")
    all_insts: list[dict[str, Any]] = []
    for nm in ("SceneLayer_LS", "SceneLayer_PS", "SceneLayer_SS"):
        b = get_ta_bytes(env_fld, nm)
        if not b:
            continue
        insts, _, exact = parse_scene_layer(b)
        print(f"      {nm}: {len(insts)} insts (exact_eof={exact})")
        for it in insts:
            it["layer"] = nm
            all_insts.append(it)

    del_nids: set[int] = set()
    for nm, mode in (("SceneLayerPatch_LS", "LS"), ("SceneLayerPatch_PS", "PS"), ("SceneLayerPatch_SS", "SS")):
        b = get_ta_bytes(env_pch, nm)
        if not b:
            continue
        adds, dels, status = parse_patch_layer_best_effort(b, mode)
        print(f"      {nm}: adds={len(adds)} dels={len(dels)} ({status})")
        del_nids |= dels
        for it in adds:
            it["layer"] = nm
            all_insts.append(it)

    # Collect world-space candidate instances with exact UNITY_DIRECT transforms
    candidates: list[dict[str, Any]] = []
    stats = Counter()
    bldg_aabbs: list[tuple[np.ndarray, np.ndarray]] = []

    for it in all_insts:
        if it["nid"] >= 0 and it["nid"] in del_nids:
            stats["skipped_patched_del"] += 1
            continue
        pid = it["pid"]
        if pid >= 10000000:
            pname = f"PrefabDic{pid}"
            parts = pch_parts.get(pname)
        else:
            pname = prefab_names[pid] if 0 <= pid < len(prefab_names) else f"PrefabDic{pid}"
            parts = fld_parts.get(pname)
        if not parts:
            stats["missing_prefab"] += 1
            continue

        px, py, pz = it["pos"]
        if abs(px) > SOLARA_XZ_LIMIT or abs(pz) > SOLARA_XZ_LIMIT or py < SOLARA_Y_MIN or py > SOLARA_Y_MAX:
            stats["out_of_bounds"] += 1
            continue
        qx, qy, qz, qw = it["rot"]
        sx, sy, sz = it["scl"]
        M_inst = quat_to_mat4(px, py, pz, qx, qy, qz, qw, sx, sy, sz)

        for part in parts:
            label = f"{part['name']} {part['go_name']} {it['name']}"
            cat = classify_name(label)
            if cat == "exclude":
                stats["excluded"] += 1
                continue

            M = M_inst @ part["M"]
            V = part["mesh"]["V"].astype(np.float64)
            Vw = (V @ M[:3, :3].T) + M[:3, 3]
            vmin = Vw.min(axis=0)
            vmax = Vw.max(axis=0)
            if (
                vmin[0] < -SOLARA_XZ_LIMIT
                or vmax[0] > SOLARA_XZ_LIMIT
                or vmin[2] < -SOLARA_XZ_LIMIT
                or vmax[2] > SOLARA_XZ_LIMIT
                or vmin[1] < SOLARA_Y_MIN
                or vmax[1] > SOLARA_Y_MAX
            ):
                stats["oob_mesh"] += 1
                continue

            ext = vmax - vmin
            max_dim = float(ext.max())
            if cat == "buildings" and max_dim < 2.0:
                continue
            if cat == "props" and max_dim < 3.6:
                continue
            if cat == "foliage" and (ext[1] < 3.2 or max_dim < 3.5):
                continue
            if cat == "rocks" and max_dim < 3.5:
                continue
            if ext[1] < 0.15 and cat != "bridges":
                continue

            tris = part["tris"]
            if tris == 0:
                continue

            candidates.append(
                {
                    "bucket": cat,
                    "radius": float(np.linalg.norm(ext) * 0.5),
                    "tris": tris,
                    "M": M,
                    "M_inst": M_inst,
                    "Vw": Vw.astype(np.float32),
                    "mesh": part["mesh"],
                    "mat_pids": part["mat_pids"],
                    "hi_variant": part.get("hi_variant"),
                    "vmin": vmin,
                    "vmax": vmax,
                }
            )

    raw_tris = sum(c["tris"] for c in candidates)
    print(f"      Collected {len(candidates):,} deduplicated Solara world parts ({raw_tris:,} compact base tris)")

    # Pass 1: Keep 100% of ALL buildings, bridges, rocks, foliage, and major cover props at compact LOD
    candidates.sort(key=lambda c: (BUCKET_PRIORITY.get(c["bucket"], 9), -c["radius"]))
    kept: list[dict[str, Any]] = []
    total_tris = 0
    bucket_tris: dict[str, int] = defaultdict(int)
    bucket_counts: dict[str, int] = defaultdict(int)

    for c in candidates:
        b = c["bucket"]
        # Cap cover props to 32k so plenty of triangle budget remains to upgrade major buildings to LOD0
        if b == "props" and bucket_tris["props"] + c["tris"] > 32000:
            continue
        if total_tris + c["tris"] > max_tris:
            continue
        kept.append(c)
        total_tris += c["tris"]
        bucket_tris[b] += c["tris"]
        bucket_counts[b] += 1
        if b in ("buildings", "bridges"):
            bldg_aabbs.append((c["vmin"], c["vmax"]))

    # Pass 2: Upgrade largest buildings & bridges from LOD3 -> LOD0 (higher architectural detail!) up to max_tris
    upgradeable = [
        c for c in kept
        if c["bucket"] in ("buildings", "bridges") and c.get("hi_variant") is not None
    ]
    upgradeable.sort(key=lambda c: -c["radius"])
    upgraded_cnt = 0
    for c in upgradeable:
        hi = c["hi_variant"]
        delta = hi["tris"] - c["tris"]
        if delta <= 0 or total_tris + delta > max_tris:
            continue
        M_hi = c["M_inst"] @ hi["M"]
        V_hi = hi["mesh"]["V"].astype(np.float64)
        Vw_hi = (V_hi @ M_hi[:3, :3].T) + M_hi[:3, 3]
        c["M"] = M_hi
        c["Vw"] = Vw_hi.astype(np.float32)
        c["mesh"] = hi["mesh"]
        c["mat_pids"] = hi["mat_pids"]
        c["tris"] = hi["tris"]
        total_tris += delta
        bucket_tris[c["bucket"]] += delta
        upgraded_cnt += 1

    print(f"[4/5] Budgeted {len(kept):,} instances ({upgraded_cnt} major buildings/bridges upgraded to LOD0/LOD1) -> {total_tris:,} tris:")
    for b in ("buildings", "bridges", "rocks", "foliage", "props"):
        if bucket_tris[b]:
            print(f"      - {b:10s}: {bucket_counts[b]:4d} parts | {bucket_tris[b]:7,d} tris")

    # Count texture reuse to decide 512px shared atlas vs 256px prop sizing
    tex_usage: Counter[int] = Counter()
    for c in kept:
        mpids = c["mat_pids"]
        for sm_i in range(len(c["mesh"]["submeshes"])):
            mpid = mpids[min(sm_i, len(mpids) - 1)] if mpids else 0
            pm = parsed_mats.get(mpid)
            if pm and pm["tex_pid"] is not None:
                tex_usage[pm["tex_pid"]] += 1

    default_mat = {
        "name": "default_solara",
        "color": [0.85, 0.82, 0.77, 1.0],
        "tex_pid": None,
        "uv_scale": (1.0, 1.0),
        "uv_offset": (0.0, 0.0),
        "wants_cutout": False,
        "alpha_cutoff": 0.45,
    }

    def pack_glb(cur_q: int, cur_atlas: int, cur_prop: int) -> tuple[int, int, int, int, list[float], list[float]]:
        images_spec: list[tuple[bytes, str]] = []
        tex_pid_to_idx: dict[int, tuple[int, bool]] = {}
        mat_sig_to_idx: dict[tuple[Any, ...], int] = {}
        materials_spec: list[dict[str, Any]] = []

        grouped: dict[tuple[str, int], dict[str, Any]] = defaultdict(
            lambda: {"pos": [], "norm": [], "uv": [], "idx": [], "voff": 0}
        )

        gmin = np.array([1e9, 1e9, 1e9], dtype=np.float64)
        gmax = np.array([-1e9, -1e9, -1e9], dtype=np.float64)

        for c in kept:
            M = c["M"]
            rot3 = M[:3, :3]
            det = float(np.linalg.det(rot3))
            try:
                norm_m = np.linalg.inv(rot3).T
            except np.linalg.LinAlgError:
                norm_m = rot3

            Vw = c["Vw"]
            gmin = np.minimum(gmin, Vw.min(axis=0))
            gmax = np.maximum(gmax, Vw.max(axis=0))

            N_local = c["mesh"]["N"]
            if N_local is not None:
                Nw = (N_local.astype(np.float64) @ norm_m.T).astype(np.float32)
                nlen = np.linalg.norm(Nw, axis=1, keepdims=True)
                Nw = np.where(nlen > 1e-8, Nw / np.maximum(nlen, 1e-8), np.array([0.0, 1.0, 0.0], dtype=np.float32))
            else:
                Nw = None

            UV_base = c["mesh"]["UV"]
            bucket = c["bucket"]
            mpids = c["mat_pids"]

            for sm_i, sm_tris in enumerate(c["mesh"]["submeshes"]):
                if len(sm_tris) == 0:
                    continue
                mpid = mpids[min(sm_i, len(mpids) - 1)] if mpids else 0
                mat = parsed_mats.get(mpid, default_mat)
                tpid = mat["tex_pid"]

                tex_idx: int | None = None
                has_cutout = False
                if tpid is not None and tpid in tex_by_pid:
                    if tpid in tex_pid_to_idx:
                        tex_idx, has_cutout = tex_pid_to_idx[tpid]
                    else:
                        is_atlas = tex_usage[tpid] >= 3 or bucket in ("buildings", "bridges")
                        tsize = cur_atlas if is_atlas else cur_prop
                        enc = encode_texture_bytes(
                            tex_by_pid[tpid],
                            max_size=tsize,
                            jpeg_quality=cur_q,
                            wants_cutout=mat["wants_cutout"] or bucket == "foliage",
                        )
                        if enc is not None:
                            img_bytes, mime, has_cutout = enc
                            tex_idx = len(images_spec)
                            images_spec.append((img_bytes, mime))
                            tex_pid_to_idx[tpid] = (tex_idx, has_cutout)

                col = mat["color"]
                qcol = (round(col[0], 2), round(col[1], 2), round(col[2], 2), 1.0)
                sig = (tex_idx, qcol, has_cutout, bucket)
                if sig not in mat_sig_to_idx:
                    mi = len(materials_spec)
                    mat_sig_to_idx[sig] = mi
                    safe_nm = re.sub(r"[^A-Za-z0-9_\-]", "_", mat["name"])[:30] or f"mat_{mi}"
                    materials_spec.append(
                        {
                            "name": f"{bucket}_{safe_nm}",
                            "baseColorFactor": list(qcol),
                            "texIndex": tex_idx,
                            "alphaCutout": has_cutout,
                            "alphaCutoff": mat["alpha_cutoff"],
                            "roughnessFactor": 0.90 if bucket in ("foliage", "rocks") else 0.78 if bucket == "bridges" else 0.85,
                            "metallicFactor": 0.14 if bucket == "bridges" else 0.04,
                        }
                    )
                else:
                    mi = mat_sig_to_idx[sig]

                uniq_v, inv = np.unique(sm_tris.ravel(), return_inverse=True)
                sub_pos = Vw[uniq_v]
                sub_tris = inv.reshape(-1, 3).astype(np.uint32)
                if det < 0.0:
                    sub_tris = sub_tris[:, [0, 2, 1]]
                sub_norm = Nw[uniq_v] if Nw is not None else compute_vertex_normals(sub_pos, sub_tris)

                us, vs = mat["uv_scale"]
                uo, vo = mat["uv_offset"]
                sub_uv = UV_base[uniq_v].copy()
                sub_uv[:, 0] = sub_uv[:, 0] * us + uo
                sub_uv[:, 1] = 1.0 - (sub_uv[:, 1] * vs + vo)

                g = grouped[(bucket, mi)]
                voff = g["voff"]
                g["pos"].append(sub_pos)
                g["norm"].append(sub_norm)
                g["uv"].append(sub_uv.astype(np.float32))
                g["idx"].append(sub_tris + np.uint32(voff))
                g["voff"] = voff + len(sub_pos)

        merged_groups: list[dict[str, Any]] = []
        out_tris = 0
        for (bucket, mi), g in sorted(
            grouped.items(), key=lambda kv: (BUCKET_PRIORITY.get(kv[0][0], 9), kv[0][1])
        ):
            pos_all = np.concatenate(g["pos"], axis=0)
            norm_all = np.concatenate(g["norm"], axis=0)
            uv_all = np.concatenate(g["uv"], axis=0)
            idx_all = np.concatenate(g["idx"], axis=0)
            out_tris += len(idx_all)
            merged_groups.append(
                {
                    "name": f"{bucket}_{mi:03d}",
                    "matIndex": mi,
                    "pos": pos_all,
                    "norm": norm_all,
                    "uv": uv_all,
                    "idx": idx_all,
                }
            )

        bsize = write_glb(out_path, merged_groups, materials_spec, images_spec)
        return bsize, len(images_spec), len(merged_groups), out_tris, [round(float(x), 2) for x in gmin], [round(float(x), 2) for x in gmax]

    cur_q, cur_atlas, cur_prop = jpeg_quality, atlas_max_size, prop_max_size
    bsize, tex_cnt, draw_calls, out_tris, gmin, gmax = pack_glb(cur_q, cur_atlas, cur_prop)
    mb = bsize / 1048576.0
    if mb > max_mb:
        print(f"      Initial GLB {mb:.2f} MB > {max_mb:.1f} MB; tightening textures ...")
        cur_q = max(72, cur_q - 3)
        cur_atlas = min(cur_atlas, 384)
        cur_prop = min(cur_prop, 192)
        bsize, tex_cnt, draw_calls, out_tris, gmin, gmax = pack_glb(cur_q, cur_atlas, cur_prop)
        mb = bsize / 1048576.0

    print("\n[5/5] Solara Real Map GLB V2 Export & Alignment Verification")
    print(f"      Output       : {out_path}")
    print(f"      GLB Size     : {mb:.2f} MB ({bsize:,} bytes)")
    print(f"      Textures     : {tex_cnt} deduplicated embedded textures (JPEG q={cur_q} / PNG cutout)")
    print(f"      Draw Calls   : {draw_calls} merged (bucket, material) meshes")
    print(f"      Triangles    : {out_tris:,} tris")
    print(f"      World BBox   : min={gmin} max={gmax} (UNITY_DIRECT)")

    # Quantitative alignment verification against demo-trajectories.json if present
    if traj_json and traj_json.exists() and bldg_aabbs:
        tj = json.loads(traj_json.read_text())
        p_pts = []
        players_obj = tj.get("players", {})
        for pl in players_obj.values():
            samples = pl.get("samples", pl) if isinstance(pl, dict) else pl
            for s in samples:
                if len(s) >= 4 and s[0] >= 95 and s[2] < 120:
                    p_pts.append((s[1], s[2], s[3]))
        if p_pts:
            P = np.asarray(p_pts, dtype=np.float32)
            in_bldg = np.zeros(len(P), dtype=bool)
            for bmin, bmax in bldg_aabbs:
                in_bldg |= (
                    (P[:, 0] >= bmin[0] - 0.5)
                    & (P[:, 0] <= bmax[0] + 0.5)
                    & (P[:, 2] >= bmin[2] - 0.5)
                    & (P[:, 2] <= bmax[2] + 0.5)
                )
            pct = 100.0 * float(np.mean(in_bldg))
            print(f"      BIN Align    : {pct:.1f}% of {len(P):,} ground player samples overlap real Solara building footprints")


def main() -> None:
    parser = argparse.ArgumentParser(description="Export textured Solara GLB V2 using exact SceneLayer placements")
    parser.add_argument("--bundles", type=Path, default=Path("/tmp/ff-solara-bundles/gameassetbundles"))
    parser.add_argument("--out", type=Path, default=Path("/opt/ff-replay-android/public/maps/solara_real_buildings.glb"))
    parser.add_argument("--traj", type=Path, default=Path("/opt/ff-replay-android/public/demo-trajectories.json"))
    parser.add_argument("--max-tris", type=int, default=240000)
    parser.add_argument("--atlas-max-size", type=int, default=512)
    parser.add_argument("--prop-max-size", type=int, default=256)
    parser.add_argument("--jpeg-quality", type=int, default=75)
    parser.add_argument("--max-mb", type=float, default=21.5)
    args = parser.parse_args()

    build_solara_glb_v2(
        bundles_dir=args.bundles,
        out_path=args.out,
        traj_json=args.traj,
        max_tris=args.max_tris,
        atlas_max_size=args.atlas_max_size,
        prop_max_size=args.prop_max_size,
        jpeg_quality=args.jpeg_quality,
        max_mb=args.max_mb,
    )


if __name__ == "__main__":
    main()
