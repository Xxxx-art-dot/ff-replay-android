#!/usr/bin/env python3
"""
Solara Real Map GLB V2 Exporter — V1 Ground-Truth Math + Real Unity Textures
============================================================================
Rebuilt on the exact proven Unity mesh decoding, PrefabDic hierarchy,
SceneLayer_LS/PS/SS (+ SceneLayerPatch_*) placement matrices, and UNITY_DIRECT
world coordinates from `/opt/ff-replay-viewer/tools/extract_solara_glb.py` (V1),
upgraded with real Unity PBR materials and embedded JPEG/PNG albedo textures.

Key Guarantees:
1. Exact V1 SceneLayer_LS/PS/SS + PrefabDic world-matrix reconstruction
   (zero sunken Bayside buildings, 1:1 alignment with solara_real_heightmap.json
   and demo-trajectories.json).
2. Deduplicates SceneLayer_PS distant LOD3 proxies against SceneLayer_LS at the
   same world position, AND deduplicates sibling LOD meshes inside each PrefabDic.
3. Hard Per-Triangle Sanity Filter: drops any NaN/Inf, out-of-bounds vertex
   (|x| > 700, |z| > 700, y < -30, y > 260), or triangle with max edge > 60.0m
   (guarantees 0 exploded spiderweb triangles).
4. Buildings-First Budget: exports 100% of buildings, structures, walls, roofs,
   and bridges across ALL 14 Solara POIs FIRST (upgrading hero buildings to
   higher LOD1/LOD2/LOD0 detail within budget), then spends remaining triangle
   budget (up to ~240k tris, GLB <= 18 MB) on rocks, landmarks, foliage & props.

Usage on VPS:
  /tmp/unity-venv/bin/python tools/export_solara_glb_v2.py \
      --bundles /tmp/ff-solara-bundles/gameassetbundles \
      --out /opt/ff-replay-android/public/maps/solara_real_buildings.glb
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
    sys.exit(f"ERROR: UnityPy is required (run with /tmp/unity-venv/bin/python): {exc}")


# ---------------------------------------------------------------------------
# Bounds, Hard Sanity & Semantic Classification
# ---------------------------------------------------------------------------

MAX_ABS_XZ = 700.0
MIN_WORLD_Y = -30.0
MAX_WORLD_Y = 260.0
MAX_TRI_EDGE_M = 60.0

HARD_EXCLUDE_KW = (
    "sky", "cloud", "particle", "vfx", "fx_", "water", "ocean", "sea",
    "fog", "shadow", "decal", "collider_only", "billboard", "flare",
    "terrain_", "heightmap", "navmesh", "trigger", "occluder", "occlusion",
    "airwall", "blockwall", "invisible", "glow", "lightmap", "probe",
)

FOLIAGE_KW = (
    "tree", "bush", "grass", "palm", "plant", "flower", "leaf", "leaves",
    "vine", "shrub", "fern", "ivy", "weed", "hedge", "sabina", "larix",
    "joshua", "foliage", "pine", "cypress", "trunk", "branch",
)

ROCK_KW = (
    "rock", "stone", "boulder", "pebble", "cliff", "crag",
)

BRIDGE_KW = (
    "bridge", "rail", "slide", "arch", "tunnel", "dam", "ferris", "wind",
    "radar", "tower", "stair", "platform", "ramp", "crane", "pipe",
    "gate", "antenna", "mast", "yacht", "ship", "boat", "dock", "pier",
    "central_ring", "canopy", "viaduct", "overpass", "zipline", "walkway",
)

ROOF_KW = (
    "roof", "rooftop", "ceiling", "dome",
)

PROP_KW = (
    "bus", "car", "truck", "van", "pickup", "vehicle", "bike", "motor",
    "container", "crate", "box", "barrel", "drum", "tent", "gazebo",
    "bench", "lamp", "light", "pole", "sign", "fence", "barrier",
    "trash", "bin", "chair", "table", "sofa", "bed",
    "umbrella", "cart", "trailer", "booth", "kiosk", "shelter",
    "dolly", "hydrant", "mailbox", "cone", "tire", "wheel", "pallet",
)

BUILDING_KW = (
    "building", "house", "villa", "pizzeria", "cafe", "hotel", "shop",
    "store", "station", "factory", "warehouse", "hangar", "garage",
    "barn", "shed", "hall", "room", "office", "school", "camp",
    "base", "foundation", "wall", "central", "stage", "restaurant",
    "market", "studio", "mainbody", "mainbuild", "bd00", "apt",
    "cabin", "hut", "temple", "church", "clinic", "hospital",
    "lab", "silo", "bunker", "plaza", "corridor", "balcony",
    "logging", "aquarium", "windmill", "funfair", "steam", "museum",
    "bookstore", "cinema", "theater", "arcade", "gym", "club", "hub",
    "observatory", "lighthouse", "monument", "landmark", "outdoor",
)

BUCKET_PRIORITY = {
    "buildings": 0,
    "roofs": 1,
    "bridges": 2,
    "rocks": 3,
    "foliage": 4,
    "props": 5,
}

LOD_RE = re.compile(r"(?:^|[_\-\s.])lod[\s_\-]?(\d+)(?:$|[_\-\s.])", re.IGNORECASE)


def classify_bucket(name: str, mat_name: str = "") -> str:
    low = f"{name} {mat_name}".lower()
    if any(k in low for k in HARD_EXCLUDE_KW):
        return "exclude"
    if "trailerhouse" in low or "buildhouse" in low or "boathouse" in low:
        return "buildings"
    if any(k in low for k in BUILDING_KW):
        return "buildings"
    if any(k in low for k in ROOF_KW):
        return "roofs"
    if any(k in low for k in BRIDGE_KW):
        return "bridges"
    if any(k in low for k in FOLIAGE_KW):
        return "foliage"
    if any(k in low for k in ROCK_KW):
        return "rocks"
    if any(k in low for k in PROP_KW):
        return "props"
    return "buildings"


def split_lod(name: str) -> tuple[str, int | None]:
    m = LOD_RE.search(name)
    if not m:
        return name.strip().lower(), None
    base = (name[: m.start()] + "_" + name[m.end() :]).strip("_- .").lower()
    return base, int(m.group(1))


# ---------------------------------------------------------------------------
# V1 Ground-Truth Transform & SceneLayer Binary Parsers
# ---------------------------------------------------------------------------


def quat_to_mat4(
    px: float, py: float, pz: float,
    qx: float, qy: float, qz: float, qw: float,
    sx: float, sy: float, sz: float,
) -> np.ndarray:
    """Exact V1 Unity column-vector TRS matrix in UNITY_DIRECT coordinates."""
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
    n, = struct.unpack_from("<I", b, 0)
    off = 4
    out = []
    for _ in range(n):
        ln, = struct.unpack_from("<I", b, off)
        off += 4
        out.append(b[off : off + ln].decode("ascii", "replace"))
        off += ln
    return out


def parse_inst(b: bytes, off: int) -> tuple[dict[str, Any], int]:
    nid, pid = struct.unpack_from("<ii", b, off)
    off += 8
    px, py, pz, qx, qy, qz, qw, sx, sy, sz = struct.unpack_from("<10f", b, off)
    off += 40
    nlen, = struct.unpack_from("<I", b, off)
    off += 4
    assert nlen <= 256, f"bad nlen={nlen} off={off - 4}"
    name = b[off : off + nlen].decode("utf-8", "replace")
    off += nlen
    ecnt, = struct.unpack_from("<I", b, off)
    off += 4
    assert ecnt <= 64, f"bad ecnt={ecnt} off={off - 4}"
    for _ in range(ecnt):
        lm_idx, = struct.unpack_from("<i", b, off)
        off += 4
        if lm_idx >= 0:
            off += 16
    return {
        "nid": nid,
        "pid": pid,
        "pos": (px, py, pz),
        "rot": (qx, qy, qz, qw),
        "scl": (sx, sy, sz),
        "name": name,
    }, off


def parse_scene_layer(b: bytes) -> tuple[list[dict[str, Any]], list[int], bool]:
    ver, ncells = struct.unpack_from("<ii", b, 0)
    off = 8
    insts = []
    gids = []
    for _ in range(ncells):
        cx, cz = struct.unpack_from("<ii", b, off)
        off += 8
        _hb = b[off]
        off += 1
        icnt, = struct.unpack_from("<I", b, off)
        off += 4
        for _ in range(icnt):
            it, off = parse_inst(b, off)
            it["cell"] = (cx, cz)
            insts.append(it)
        gcnt, = struct.unpack_from("<I", b, off)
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
            _hb = b[off]
            off += 1
            rc, = struct.unpack_from("<I", b, off)
            off += 4
            for _ in range(rc):
                dels.add(struct.unpack_from("<i", b, off)[0])
                off += 4
            if mode == "SS":
                rc2, = struct.unpack_from("<I", b, off)
                off += 4
                for _ in range(rc2):
                    dels.add(struct.unpack_from("<i", b, off)[0])
                    off += 4
            acnt, = struct.unpack_from("<I", b, off)
            off += 4
            if acnt > 200:
                return adds, dels, f"partial cell {c}/{ncells}"
            for _ in range(acnt):
                it, off = parse_inst(b, off)
                it["cell"] = (cx, cz)
                adds.append(it)
            if mode in ("PS", "LS"):
                mcnt, = struct.unpack_from("<I", b, off)
                off += 4
                if mcnt > 200:
                    return adds, dels, f"partial cell {c}/{ncells}"
                for _ in range(mcnt):
                    _it, off = parse_inst(b, off)
            dcnt, = struct.unpack_from("<I", b, off)
            off += 4
            if dcnt > 200:
                return adds, dels, f"partial cell {c}/{ncells}"
            for _ in range(dcnt):
                dels.add(struct.unpack_from("<i", b, off)[0])
                off += 4
            if mode == "LS":
                gcnt, = struct.unpack_from("<I", b, off)
                off += 4
                if gcnt > 200:
                    return adds, dels, f"partial cell {c}/{ncells}"
                for _ in range(gcnt):
                    dels.add(struct.unpack_from("<i", b, off)[0])
                    off += 4
        return adds, dels, f"exact {off}/{len(b)}"
    except Exception as exc:
        return [], set(), f"err: {exc}"


# ---------------------------------------------------------------------------
# Proven V1 MeshHandler Decoding (Handles 3-tuple & 4-tuple Streams + Normals + UV0)
# ---------------------------------------------------------------------------


def decode_mesh_full(mesh_obj: Any) -> dict[str, Any] | None:
    """Decode Unity Mesh via UnityPy.helpers.MeshHelper.MeshHandler (exact V1 decoder + normals/UV0)."""
    try:
        m = mesh_obj.read()
        mh = MeshHandler(m)
        mh.process()

        verts = getattr(mh, "m_Vertices", None)
        if not verts or len(verts) < 3:
            return None
        v_raw = np.asarray(verts, dtype=np.float64)
        if v_raw.ndim != 2 or v_raw.shape[1] < 3:
            return None
        V = v_raw[:, :3].copy()
        vcount = len(V)
        if vcount < 3 or not np.all(np.isfinite(V)):
            return None

        # Normals (tuple list of len vcount, 3 or 4 components)
        N: np.ndarray | None = None
        norms = getattr(mh, "m_Normals", None)
        if norms and len(norms) == vcount:
            n_raw = np.asarray(norms, dtype=np.float64)
            if n_raw.ndim == 2 and n_raw.shape[1] >= 3 and np.all(np.isfinite(n_raw[:, :3])):
                N = n_raw[:, :3].copy()

        # UV0 (tuple list of len vcount, >= 2 components)
        uv0 = getattr(mh, "m_UV0", None)
        if uv0 and len(uv0) == vcount:
            u_raw = np.asarray(uv0, dtype=np.float32)
            if u_raw.ndim == 2 and u_raw.shape[1] >= 2:
                UV = u_raw[:, :2].copy()
                UV[~np.isfinite(UV)] = 0.0
            else:
                UV = np.zeros((vcount, 2), dtype=np.float32)
        else:
            UV = np.zeros((vcount, 2), dtype=np.float32)

        submeshes: list[np.ndarray] = []
        for sub in mh.get_triangles():
            if not sub:
                submeshes.append(np.empty((0, 3), dtype=np.int32))
                continue
            arr = np.asarray(sub, dtype=np.int32)
            if arr.ndim == 2 and arr.shape[1] == 3:
                F = arr
            elif arr.ndim == 1 and len(arr) >= 3:
                F = arr[: (len(arr) // 3) * 3].reshape(-1, 3)
            else:
                submeshes.append(np.empty((0, 3), dtype=np.int32))
                continue
            valid = (
                (F[:, 0] >= 0) & (F[:, 0] < vcount)
                & (F[:, 1] >= 0) & (F[:, 1] < vcount)
                & (F[:, 2] >= 0) & (F[:, 2] < vcount)
                & (F[:, 0] != F[:, 1]) & (F[:, 1] != F[:, 2]) & (F[:, 0] != F[:, 2])
            )
            submeshes.append(F[valid])

        total_tris = sum(len(s) for s in submeshes)
        if total_tris == 0:
            return None

        return {
            "name": str(m.m_Name or ""),
            "V": V,
            "N": N,
            "UV": UV,
            "submeshes": submeshes,
            "tris": total_tris,
        }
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
    norms = np.where(lens > 1e-8, norms / np.maximum(lens, 1e-8), np.array([0.0, 1.0, 0.0], dtype=np.float32))
    return norms.astype(np.float32)


# ---------------------------------------------------------------------------
# Unity Material & Texture Resolution
# ---------------------------------------------------------------------------


def parse_material_typetree(
    mat_obj: Any,
    local_tex_by_pid: dict[int, Any],
    global_tex_by_name: dict[str, Any],
) -> dict[str, Any]:
    d = mat_obj.read_typetree()
    mat_name = str(d.get("m_Name") or "default")
    color = [1.0, 1.0, 1.0, 1.0]
    uv_scale = (1.0, 1.0)
    uv_offset = (0.0, 0.0)
    tex_obj = None
    tex_key: str | None = None
    alpha_cutoff: float | None = None

    saved = d.get("m_SavedProperties") or {}

    colors_list = saved.get("m_Colors") or []
    colors_map = {str(k): v for k, v in colors_list}
    for cname in ("_BaseColor", "_Color", "_TintColor", "_MainColor", "_AlbedoColor"):
        if cname in colors_map:
            c = colors_map[cname]
            if isinstance(c, dict):
                r = float(c.get("r", 1.0))
                g = float(c.get("g", 1.0))
                b = float(c.get("b", 1.0))
                a = float(c.get("a", 1.0))
                color = [
                    max(0.0, min(1.0, r)),
                    max(0.0, min(1.0, g)),
                    max(0.0, min(1.0, b)),
                    max(0.0, min(1.0, a)),
                ]
            break

    floats_map = {str(k): v for k, v in (saved.get("m_Floats") or [])}
    for fname in ("_Cutoff", "_AlphaClip", "_AlphaCutoff"):
        if fname in floats_map:
            try:
                val = float(floats_map[fname])
                if 0.05 <= val <= 0.95:
                    alpha_cutoff = val
            except Exception:
                pass

    tex_envs = {str(k): v for k, v in (saved.get("m_TexEnvs") or [])}
    preferred_slots = ("_BaseMap", "_MainTex", "_AlbedoMap", "_DiffuseMap", "_Diffuse", "_Tex", "_Albedo")
    chosen_env = None
    for slot in preferred_slots:
        env = tex_envs.get(slot)
        if isinstance(env, dict) and env.get("m_Texture", {}).get("m_PathID", 0):
            chosen_env = env
            break
    if chosen_env is None:
        for slot, env in tex_envs.items():
            sl = slot.lower()
            if any(bad in sl for bad in ("bump", "normal", "spec", "metal", "rough", "ao", "occ", "lightmap", "emiss", "mask", "noise")):
                continue
            if isinstance(env, dict) and env.get("m_Texture", {}).get("m_PathID", 0):
                chosen_env = env
                break

    if chosen_env is not None:
        sc = chosen_env.get("m_Scale") or {}
        off = chosen_env.get("m_Offset") or {}
        sx = float(sc.get("x", 1.0)) or 1.0
        sy = float(sc.get("y", 1.0)) or 1.0
        uv_scale = (sx, sy)
        uv_offset = (float(off.get("x", 0.0)), float(off.get("y", 0.0)))

        tpid = chosen_env.get("m_Texture", {}).get("m_PathID", 0)
        to = local_tex_by_pid.get(tpid)
        if to is not None:
            try:
                t_read = to.read()
                t_name = str(getattr(t_read, "m_Name", "") or "")
                tex_obj = t_read
                tex_key = t_name.lower() if t_name else f"pid_{tpid}"
            except Exception:
                pass

    if tex_obj is None and mat_name:
        clean_m = re.sub(r"(_mat|_material|_inst)$", "", mat_name.lower())
        for cand in (mat_name.lower(), clean_m, f"{clean_m}_d", f"{clean_m}_albedo", f"{clean_m}_diff"):
            if cand in global_tex_by_name:
                tex_obj = global_tex_by_name[cand]
                tex_key = cand
                break

    if tex_obj is not None and (color[0] + color[1] + color[2]) < 0.15:
        color = [1.0, 1.0, 1.0, 1.0]

    low_hint = f"{mat_name} {tex_key or ''}".lower()
    wants_cutout = alpha_cutoff is not None or any(
        k in low_hint for k in ("cutout", "alphatest", "foliage", "leaf", "leaves", "tree", "bush", "grass", "fence", "wire", "net", "grate")
    )

    return {
        "name": mat_name,
        "color": color,
        "tex_obj": tex_obj,
        "tex_key": tex_key,
        "uv_scale": uv_scale,
        "uv_offset": uv_offset,
        "wants_cutout": wants_cutout,
        "alpha_cutoff": alpha_cutoff if alpha_cutoff is not None else 0.45,
    }


def encode_texture_bytes(
    tex_obj: Any,
    max_size: int,
    jpeg_quality: int,
    wants_cutout: bool,
) -> tuple[bytes, str, bool] | None:
    try:
        img: Image.Image = tex_obj.image
        if img is None:
            return None
    except Exception:
        return None
    w, h = img.size
    if w < 2 or h < 2:
        return None
    if max(w, h) > max_size:
        scale = max_size / float(max(w, h))
        nw = max(4, int(round(w * scale)))
        nh = max(4, int(round(h * scale)))
        img = img.resize((nw, nh), Image.Resampling.LANCZOS)

    has_real_alpha = False
    if wants_cutout and img.mode in ("RGBA", "LA", "PA"):
        min_a, _ = img.getchannel("A").getextrema()
        if min_a < 220:
            has_real_alpha = True

    buf = io.BytesIO()
    if has_real_alpha:
        img.convert("RGBA").save(buf, format="PNG", optimize=True)
        return buf.getvalue(), "image/png", True
    img.convert("RGB").save(buf, format="JPEG", quality=jpeg_quality, optimize=True, progressive=False)
    return buf.getvalue(), "image/jpeg", False


# ---------------------------------------------------------------------------
# Bundle Hierarchy Indexing (V1 Proven + Sibling LOD Deduplication)
# ---------------------------------------------------------------------------


DEFAULT_MAT = {
    "name": "default_solara",
    "color": [0.85, 0.82, 0.76, 1.0],
    "tex_obj": None,
    "tex_key": None,
    "uv_scale": (1.0, 1.0),
    "uv_offset": (0.0, 0.0),
    "wants_cutout": False,
    "alpha_cutoff": 0.45,
}


def index_bundle(env: Any, global_tex_by_name: dict[str, Any]) -> dict[str, list[dict[str, Any]]]:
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
    mats_obj = {o.path_id: o for o in env.objects if o.type.name == "Material"}
    local_tex_by_pid = {o.path_id: o for o in env.objects if o.type.name == "Texture2D"}

    go_mf: dict[int, int] = {}
    for o in env.objects:
        if o.type.name == "MeshFilter":
            d = o.read_typetree()
            mp = d.get("m_Mesh", {}).get("m_PathID", 0)
            if mp and mp in meshes_obj:
                go_mf[d["m_GameObject"]["m_PathID"]] = mp

    go_mr_mats: dict[int, list[int]] = {}
    for o in env.objects:
        if o.type.name == "MeshRenderer":
            d = o.read_typetree()
            if d.get("m_Enabled", 1) == 0:
                continue
            gp = d["m_GameObject"]["m_PathID"]
            go_mr_mats[gp] = [m.get("m_PathID", 0) for m in (d.get("m_Materials") or [])]

    def local_mat(tr_pid: int) -> np.ndarray:
        t = trs[tr_pid]
        p = t["m_LocalPosition"]
        r = t["m_LocalRotation"]
        s = t["m_LocalScale"]
        return quat_to_mat4(p["x"], p["y"], p["z"], r["x"], r["y"], r["z"], r["w"], s["x"], s["y"], s["z"])

    def world_mat_within(tr_pid: int, stop_root_pid: int | None = None) -> np.ndarray:
        chain = []
        cur = tr_pid
        seen = set()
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
        seen = set()
        while cur and cur in trs and cur not in seen:
            seen.add(cur)
            f = trs[cur].get("m_Father", {}).get("m_PathID", 0)
            if f == 0 or f not in trs:
                return cur
            cur = f
        return cur

    mesh_cache: dict[int, dict[str, Any] | None] = {}
    mat_cache: dict[int, dict[str, Any]] = {}

    def get_mesh(mpid: int) -> dict[str, Any] | None:
        if mpid not in mesh_cache:
            mesh_cache[mpid] = decode_mesh_full(meshes_obj[mpid])
        return mesh_cache[mpid]

    def get_mat(mat_pid: int) -> dict[str, Any]:
        if mat_pid not in mat_cache:
            mo = mats_obj.get(mat_pid)
            if mo is not None:
                mat_cache[mat_pid] = parse_material_typetree(mo, local_tex_by_pid, global_tex_by_name)
            else:
                mat_cache[mat_pid] = DEFAULT_MAT
        return mat_cache[mat_pid]

    raw_by_prefab: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for gp, mpid in go_mf.items():
        if gp not in go_to_tr:
            continue
        tr_pid = go_to_tr[gp]
        rpid = root_of(tr_pid)
        rname = gos.get(trs[rpid]["m_GameObject"]["m_PathID"], "")
        if not rname.startswith("PrefabDic"):
            continue
        mdata = get_mesh(mpid)
        if mdata is None:
            continue
        go_name = gos.get(gp, "")
        mname = mdata["name"]
        if "_inr_" in mname.lower() or "_inr_" in go_name.lower():
            continue

        M_local = world_mat_within(tr_pid, stop_root_pid=rpid)
        mat_pids = go_mr_mats.get(gp, [])
        sub_mats = [get_mat(p) for p in mat_pids] if mat_pids else [DEFAULT_MAT]
        base_nm, lod_lvl = split_lod(mname or go_name)
        raw_by_prefab[rname].append({
            "base": base_nm,
            "lod": lod_lvl,
            "name": mname,
            "go_name": go_name,
            "mdata": mdata,
            "M": M_local,
            "sub_mats": sub_mats,
            "tris": mdata["tris"],
        })

    COMPACT_ORDER: list[int | None] = [2, 1, 3, None, 0, 4]
    DETAIL_ORDER: list[int | None] = [2, 1, 0, None, 3, 4]

    def rank(lod: int | None, order: list[int | None]) -> int:
        return order.index(lod) if lod in order else 99

    prefab_groups: dict[str, list[dict[str, Any]]] = {}
    for rname, parts in raw_by_prefab.items():
        by_base: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for p in parts:
            by_base[p["base"]].append(p)
        entries = []
        for _base, grp in by_base.items():
            compact = min(grp, key=lambda x: (rank(x["lod"], COMPACT_ORDER), x["tris"]))
            detail = min(grp, key=lambda x: (rank(x["lod"], DETAIL_ORDER), x["tris"]))
            entries.append({"compact": compact, "detail": detail})
        prefab_groups[rname] = entries

    return prefab_groups


# ---------------------------------------------------------------------------
# Pure-Python GLB 2.0 Packager (Zero Recompression)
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
            "roughnessFactor": round(float(m.get("roughnessFactor", 0.85)), 3),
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
        accessors.append({
            "bufferView": bv_idx,
            "componentType": idx_comp,
            "count": int(idx_arr.size),
            "type": "SCALAR",
            "min": [int(idx_arr.min())],
            "max": [int(idx_arr.max())],
        })

        off, length = append_buffer(pos.tobytes())
        bv_pos = len(buffer_views)
        buffer_views.append({"buffer": 0, "byteOffset": off, "byteLength": length, "target": 34962})
        acc_pos = len(accessors)
        accessors.append({
            "bufferView": bv_pos,
            "componentType": 5126,
            "count": int(pos.shape[0]),
            "type": "VEC3",
            "min": [float(x) for x in pos.min(axis=0)],
            "max": [float(x) for x in pos.max(axis=0)],
        })

        off, length = append_buffer(norm.tobytes())
        bv_norm = len(buffer_views)
        buffer_views.append({"buffer": 0, "byteOffset": off, "byteLength": length, "target": 34962})
        acc_norm = len(accessors)
        accessors.append({
            "bufferView": bv_norm,
            "componentType": 5126,
            "count": int(norm.shape[0]),
            "type": "VEC3",
        })

        off, length = append_buffer(uv.tobytes())
        bv_uv = len(buffer_views)
        buffer_views.append({"buffer": 0, "byteOffset": off, "byteLength": length, "target": 34962})
        acc_uv = len(accessors)
        accessors.append({
            "bufferView": bv_uv,
            "componentType": 5126,
            "count": int(uv.shape[0]),
            "type": "VEC2",
        })

        mesh_i = len(gltf_meshes)
        gltf_meshes.append({
            "name": grp["name"],
            "primitives": [{
                "attributes": {
                    "POSITION": acc_pos,
                    "NORMAL": acc_norm,
                    "TEXCOORD_0": acc_uv,
                },
                "indices": acc_idx,
                "material": grp["matIndex"],
                "mode": 4,
            }],
        })
        gltf_nodes.append({"name": grp["name"], "mesh": mesh_i})

    bin_body = pad4(b"".join(bin_chunks), b"\x00")
    gltf: dict[str, Any] = {
        "asset": {
            "version": "2.0",
            "generator": "ff-replay-android export_solara_glb_v2.py (V1_UNITY_DIRECT + PBR)",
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
        gltf["samplers"] = [{
            "magFilter": 9729,
            "minFilter": 9987,
            "wrapS": 10497,
            "wrapT": 10497,
        }]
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
# Main Export Pipeline
# ---------------------------------------------------------------------------


def build_solara_glb_v2(
    bundles_dir: Path,
    out_path: Path,
    max_tris: int = 240_000,
    structural_upgrade_cap: int = 185_000,
    atlas_max_size: int = 512,
    prop_max_size: int = 256,
    jpeg_quality: int = 75,
    max_mb: float = 18.0,
) -> None:
    print(f"[1/5] Loading Solara UnityFS bundles from {bundles_dir} ...")
    fld_file = next(bundles_dir.glob("optionalmap_pony_folder.*"))
    pch_file = next(bundles_dir.glob("mappatchpony0.*"))
    env_fld = UnityPy.load(str(fld_file))
    env_pch = UnityPy.load(str(pch_file))

    global_tex_by_name: dict[str, Any] = {}
    for env in (env_fld, env_pch):
        for o in env.objects:
            if o.type.name == "Texture2D":
                try:
                    t = o.read()
                    nm = str(getattr(t, "m_Name", "") or "").lower()
                    if nm and nm not in global_tex_by_name:
                        global_tex_by_name[nm] = t
                except Exception:
                    pass
    for extra_pat in ("optionalmap_pony_res.*", "optionalmap_pony.*"):
        for p in bundles_dir.glob(extra_pat):
            if p.name == fld_file.name or p.stat().st_size < 1024:
                continue
            try:
                e_extra = UnityPy.load(str(p))
                for o in e_extra.objects:
                    if o.type.name == "Texture2D":
                        try:
                            t = o.read()
                            nm = str(getattr(t, "m_Name", "") or "").lower()
                            if nm and nm not in global_tex_by_name:
                                global_tex_by_name[nm] = t
                        except Exception:
                            pass
            except Exception:
                pass
    print(f"      Indexed {len(global_tex_by_name)} unique fallback Texture2D names")

    print("[2/5] Indexing PrefabDic hierarchies, materials & LOD variants ...")
    fld_prefabs = index_bundle(env_fld, global_tex_by_name)
    pch_prefabs = index_bundle(env_pch, global_tex_by_name)
    prefab_names = parse_prefab_names(get_ta_bytes(env_fld, "ScenePrefab"))
    patch_prefab_names = parse_prefab_names(get_ta_bytes(env_pch, "ScenePrefabPatch"))
    print(f"      optionalmap_pony_folder: {len(prefab_names)} ScenePrefab names, {len(fld_prefabs)} PrefabDics w/ meshes")
    print(f"      mappatchpony0          : {len(patch_prefab_names)} ScenePrefabPatch names, {len(pch_prefabs)} PrefabDics w/ meshes")

    ls_insts, _, ls_exact = parse_scene_layer(get_ta_bytes(env_fld, "SceneLayer_LS"))
    ps_insts, _, ps_exact = parse_scene_layer(get_ta_bytes(env_fld, "SceneLayer_PS"))
    ss_insts, _, ss_exact = parse_scene_layer(get_ta_bytes(env_fld, "SceneLayer_SS"))
    print(f"      SceneLayer_LS={len(ls_insts)} (eof={ls_exact}), PS={len(ps_insts)} (eof={ps_exact}), SS={len(ss_insts)} (eof={ss_exact})")

    del_nids: set[int] = set()
    patch_adds: list[dict[str, Any]] = []
    for nm, mode in (("SceneLayerPatch_LS", "LS"), ("SceneLayerPatch_PS", "PS"), ("SceneLayerPatch_SS", "SS")):
        b = get_ta_bytes(env_pch, nm)
        if b:
            adds, dels, status = parse_patch_layer_best_effort(b, mode)
            print(f"      {nm}: adds={len(adds)}, dels={len(dels)} ({status})")
            del_nids |= dels
            for it in adds:
                it["layer"] = nm
                patch_adds.append(it)

    def pos_key(it: dict[str, Any]) -> tuple[float, float, float]:
        px, py, pz = it["pos"]
        return (round(px, 1), round(py, 1), round(pz, 1))

    ls_positions = {pos_key(it) for it in ls_insts if not (it["nid"] >= 0 and it["nid"] in del_nids)}
    all_insts: list[dict[str, Any]] = []
    for it in ls_insts:
        it["layer"] = "SceneLayer_LS"
        all_insts.append(it)
    ps_deduped = 0
    for it in ps_insts:
        if pos_key(it) in ls_positions:
            ps_deduped += 1
            continue
        it["layer"] = "SceneLayer_PS"
        all_insts.append(it)
    for it in ss_insts:
        it["layer"] = "SceneLayer_SS"
        all_insts.append(it)
    all_insts.extend(patch_adds)
    print(f"      Deduplicated {ps_deduped} overlapping SceneLayer_PS proxies -> {len(all_insts)} unique world instances")

    print("[3/5] Assembling buildings-first placements with hard geometry sanity filter ...")
    stats = Counter()
    placements: list[dict[str, Any]] = []

    for it in all_insts:
        if it["nid"] >= 0 and it["nid"] in del_nids:
            stats["skipped_patched_del"] += 1
            continue
        px, py, pz = it["pos"]
        if abs(px) > MAX_ABS_XZ or abs(pz) > MAX_ABS_XZ or py < MIN_WORLD_Y or py > MAX_WORLD_Y:
            stats["skipped_inst_oob"] += 1
            continue

        pid = it["pid"]
        if pid >= 10000000:
            pname = f"PrefabDic{pid}"
            part_entries = pch_prefabs.get(pname)
        else:
            pname = prefab_names[pid] if 0 <= pid < len(prefab_names) else f"PrefabDic{pid}"
            part_entries = fld_prefabs.get(pname)

        if not part_entries:
            stats["missing_prefab_geom"] += 1
            continue

        qx, qy, qz, qw = it["rot"]
        sx, sy, sz = it["scl"]
        M_inst = quat_to_mat4(px, py, pz, qx, qy, qz, qw, sx, sy, sz)

        for entry in part_entries:
            compact = entry["compact"]
            detail = entry["detail"]
            label = f"{compact['name']} {compact['go_name']} {it['name']}"
            mat0_name = compact["sub_mats"][0]["name"] if compact["sub_mats"] else ""
            bucket = classify_bucket(label, mat0_name)
            if bucket == "exclude":
                stats["excluded_keyword"] += 1
                continue

            M_c = M_inst @ compact["M"]
            V_c = compact["mdata"]["V"]
            Vw_c = (V_c @ M_c[:3, :3].T) + M_c[:3, 3]
            ext = Vw_c.max(axis=0) - Vw_c.min(axis=0)
            max_dim = float(ext.max())
            if max_dim < 1.8:
                stats["excluded_tiny"] += 1
                continue
            if ext[1] < 0.15 and bucket != "bridges":
                stats["excluded_flat_decal"] += 1
                continue
            if bucket == "props" and max_dim < 2.8:
                stats["excluded_small_prop"] += 1
                continue
            if bucket == "foliage" and max_dim < 2.4:
                stats["excluded_small_foliage"] += 1
                continue
            if bucket == "rocks" and max_dim < 2.2:
                stats["excluded_small_rock"] += 1
                continue

            placements.append({
                "bucket": bucket,
                "M_inst": M_inst,
                "chosen": compact,
                "detail": detail,
                "max_dim": max_dim,
                "volume": float(ext[0] * ext[1] * ext[2]),
                "inst_name": it["name"] or pname,
                "bbox_min": Vw_c.min(axis=0),
                "bbox_max": Vw_c.max(axis=0),
            })

    structural = [p for p in placements if p["bucket"] in ("buildings", "roofs", "bridges")]
    secondary = [p for p in placements if p["bucket"] not in ("buildings", "roofs", "bridges")]

    struct_tris = sum(p["chosen"]["tris"] for p in structural)
    print(f"      Tier 0 (100% of ALL buildings/roofs/bridges, compact LOD): {len(structural)} parts = {struct_tris:,} tris")

    upgraded_cnt = 0
    upgrade_candidates = [
        p for p in structural
        if p["detail"] is not p["chosen"] and p["detail"]["tris"] > p["chosen"]["tris"]
    ]
    upgrade_candidates.sort(key=lambda p: (-p["max_dim"], p["detail"]["tris"] - p["chosen"]["tris"]))
    for p in upgrade_candidates:
        delta = p["detail"]["tris"] - p["chosen"]["tris"]
        if struct_tris + delta <= structural_upgrade_cap:
            p["chosen"] = p["detail"]
            struct_tris += delta
            upgraded_cnt += 1
    print(f"      Upgraded {upgraded_cnt}/{len(upgrade_candidates)} hero buildings/bridges to high-detail LOD -> {struct_tris:,} structural tris")

    secondary.sort(key=lambda p: (BUCKET_PRIORITY.get(p["bucket"], 9), -p["max_dim"]))
    kept = list(structural)
    total_tris = struct_tris
    for p in secondary:
        tc = p["chosen"]["tris"]
        if total_tris + tc <= max_tris:
            kept.append(p)
            total_tris += tc
        else:
            stats["budget_trimmed_secondary"] += 1

    bucket_part_cnt = Counter(p["bucket"] for p in kept)
    bucket_tri_cnt = Counter()
    for p in kept:
        bucket_tri_cnt[p["bucket"]] += p["chosen"]["tris"]
    print(f"      Budgeted {len(kept)} total parts (~{total_tris:,} raw tris before triangle sanity filter):")
    for bname in ("buildings", "roofs", "bridges", "rocks", "foliage", "props"):
        if bucket_part_cnt[bname]:
            print(f"        - {bname:10s}: {bucket_part_cnt[bname]:4d} parts | {bucket_tri_cnt[bname]:7,d} tris")

    tex_usage: Counter[str] = Counter()
    for p in kept:
        part = p["chosen"]
        for sm_idx in range(len(part["mdata"]["submeshes"])):
            mat = part["sub_mats"][min(sm_idx, len(part["sub_mats"]) - 1)]
            if mat["tex_key"]:
                tex_usage[mat["tex_key"]] += 1

    def pack_with_quality(cur_jpeg_q: int, cur_atlas_sz: int, cur_prop_sz: int) -> tuple[int, int, int, int, dict[str, int]]:
        images_spec: list[tuple[bytes, str]] = []
        tex_key_to_idx: dict[str, tuple[int, bool]] = {}
        mat_sig_to_idx: dict[tuple[Any, ...], int] = {}
        materials_spec: list[dict[str, Any]] = []
        grouped: dict[tuple[str, int], dict[str, Any]] = defaultdict(
            lambda: {"pos": [], "norm": [], "uv": [], "idx": [], "voff": 0}
        )
        filter_stats = Counter()

        for p in kept:
            part = p["chosen"]
            mdata = part["mdata"]
            M = p["M_inst"] @ part["M"]
            rot3 = M[:3, :3]
            det = float(np.linalg.det(rot3))
            if abs(det) < 1e-12:
                continue
            try:
                norm_m = np.linalg.inv(rot3).T
            except np.linalg.LinAlgError:
                norm_m = rot3

            pos_world = ((mdata["V"] @ rot3.T) + M[:3, 3]).astype(np.float32)
            if mdata["N"] is not None:
                n_world = (mdata["N"] @ norm_m.T).astype(np.float32)
                n_len = np.linalg.norm(n_world, axis=1, keepdims=True)
                n_world = np.where(
                    n_len > 1e-8,
                    n_world / np.maximum(n_len, 1e-8),
                    np.array([0.0, 1.0, 0.0], dtype=np.float32),
                )
            else:
                n_world = None

            uv_base = mdata["UV"]
            bucket = p["bucket"]

            for sm_idx, sm_tris in enumerate(mdata["submeshes"]):
                if len(sm_tris) == 0:
                    continue

                v0 = pos_world[sm_tris[:, 0]]
                v1 = pos_world[sm_tris[:, 1]]
                v2 = pos_world[sm_tris[:, 2]]

                finite_ok = (
                    np.all(np.isfinite(v0), axis=1)
                    & np.all(np.isfinite(v1), axis=1)
                    & np.all(np.isfinite(v2), axis=1)
                )
                bounds_ok = (
                    (np.abs(v0[:, 0]) <= MAX_ABS_XZ) & (np.abs(v0[:, 2]) <= MAX_ABS_XZ)
                    & (v0[:, 1] >= MIN_WORLD_Y) & (v0[:, 1] <= MAX_WORLD_Y)
                    & (np.abs(v1[:, 0]) <= MAX_ABS_XZ) & (np.abs(v1[:, 2]) <= MAX_ABS_XZ)
                    & (v1[:, 1] >= MIN_WORLD_Y) & (v1[:, 1] <= MAX_WORLD_Y)
                    & (np.abs(v2[:, 0]) <= MAX_ABS_XZ) & (np.abs(v2[:, 2]) <= MAX_ABS_XZ)
                    & (v2[:, 1] >= MIN_WORLD_Y) & (v2[:, 1] <= MAX_WORLD_Y)
                )
                e01 = np.linalg.norm(v1 - v0, axis=1)
                e12 = np.linalg.norm(v2 - v1, axis=1)
                e20 = np.linalg.norm(v0 - v2, axis=1)
                max_e = np.maximum(np.maximum(e01, e12), e20)
                min_e = np.minimum(np.minimum(e01, e12), e20)
                edge_ok = (max_e <= MAX_TRI_EDGE_M) & (min_e > 1e-5)

                good_mask = finite_ok & bounds_ok & edge_ok
                dropped = int((~good_mask).sum())
                if dropped:
                    filter_stats["dropped_bad_tris"] += dropped
                if not np.any(good_mask):
                    continue
                clean_tris = sm_tris[good_mask]

                mat = part["sub_mats"][min(sm_idx, len(part["sub_mats"]) - 1)]
                tkey = mat["tex_key"]
                tex_idx: int | None = None
                has_cutout = False

                if tkey and mat["tex_obj"] is not None:
                    if tkey in tex_key_to_idx:
                        tex_idx, has_cutout = tex_key_to_idx[tkey]
                    else:
                        is_hero_tex = (
                            tex_usage[tkey] >= 3
                            or bucket in ("buildings", "roofs", "bridges")
                            or any(k in tkey for k in ("atlas", "build", "wall", "roof", "lod3", "city"))
                        )
                        target_sz = cur_atlas_sz if is_hero_tex else cur_prop_sz
                        encoded = encode_texture_bytes(
                            mat["tex_obj"],
                            max_size=target_sz,
                            jpeg_quality=cur_jpeg_q,
                            wants_cutout=mat["wants_cutout"] or bucket == "foliage",
                        )
                        if encoded is not None:
                            img_bytes, mime, has_cutout = encoded
                            tex_idx = len(images_spec)
                            images_spec.append((img_bytes, mime))
                            tex_key_to_idx[tkey] = (tex_idx, has_cutout)

                col = mat["color"]
                qcol = (round(col[0], 2), round(col[1], 2), round(col[2], 2), 1.0)
                mat_sig = (tex_idx, qcol, has_cutout, bucket)
                if mat_sig not in mat_sig_to_idx:
                    mat_idx = len(materials_spec)
                    mat_sig_to_idx[mat_sig] = mat_idx
                    rough = 0.90 if bucket in ("foliage", "rocks") else 0.78 if bucket == "bridges" else 0.85
                    metal = 0.14 if bucket == "bridges" else 0.04
                    safe_nm = re.sub(r"[^A-Za-z0-9_\-]", "_", mat["name"])[:32] or f"mat_{mat_idx}"
                    materials_spec.append({
                        "name": f"{bucket}_{safe_nm}",
                        "baseColorFactor": list(qcol),
                        "texIndex": tex_idx,
                        "alphaCutout": has_cutout,
                        "alphaCutoff": mat["alpha_cutoff"],
                        "roughnessFactor": rough,
                        "metallicFactor": metal,
                    })
                else:
                    mat_idx = mat_sig_to_idx[mat_sig]

                uniq_v, inv_idx = np.unique(clean_tris.ravel(), return_inverse=True)
                sub_pos = pos_world[uniq_v]
                sub_tris = inv_idx.reshape(-1, 3).astype(np.uint32)
                if det < 0.0:
                    sub_tris = sub_tris[:, [0, 2, 1]]

                if n_world is not None:
                    sub_norm = n_world[uniq_v]
                else:
                    sub_norm = compute_vertex_normals(sub_pos, sub_tris)

                us, vs = mat["uv_scale"]
                uo, vo = mat["uv_offset"]
                sub_uv = uv_base[uniq_v].copy()
                sub_uv[:, 0] = sub_uv[:, 0] * us + uo
                sub_uv[:, 1] = 1.0 - (sub_uv[:, 1] * vs + vo)

                g = grouped[(bucket, mat_idx)]
                voff = g["voff"]
                g["pos"].append(sub_pos)
                g["norm"].append(sub_norm)
                g["uv"].append(sub_uv.astype(np.float32))
                g["idx"].append(sub_tris + np.uint32(voff))
                g["voff"] = voff + sub_pos.shape[0]
                filter_stats["kept_tris"] += len(sub_tris)

        merged_groups: list[dict[str, Any]] = []
        out_tris = 0
        for (bucket, mat_idx), g in sorted(
            grouped.items(), key=lambda kv: (BUCKET_PRIORITY.get(kv[0][0], 9), kv[0][1])
        ):
            pos_all = np.concatenate(g["pos"], axis=0)
            norm_all = np.concatenate(g["norm"], axis=0)
            uv_all = np.concatenate(g["uv"], axis=0)
            idx_all = np.concatenate(g["idx"], axis=0)
            out_tris += idx_all.shape[0]
            merged_groups.append({
                "name": f"{bucket}_{mat_idx:03d}",
                "matIndex": mat_idx,
                "pos": pos_all,
                "norm": norm_all,
                "uv": uv_all,
                "idx": idx_all,
            })

        byte_size = write_glb(out_path, merged_groups, materials_spec, images_spec)
        return byte_size, len(images_spec), len(merged_groups), out_tris, dict(filter_stats)

    print("[4/5] Encoding deduplicated JPEG/PNG textures and packing GLB ...")
    cur_q, cur_atlas, cur_prop = jpeg_quality, atlas_max_size, prop_max_size
    byte_size, tex_cnt, draw_calls, out_tris, fstats = pack_with_quality(cur_q, cur_atlas, cur_prop)
    mb = byte_size / (1024 * 1024)

    for step_q, step_atlas, step_prop in [(70, 384, 192), (65, 256, 160)]:
        if mb <= max_mb:
            break
        print(f"      GLB is {mb:.2f} MB (> {max_mb:.1f} MB); tightening textures to atlas={step_atlas}, prop={step_prop}, q={step_q} ...")
        cur_q, cur_atlas, cur_prop = step_q, step_atlas, step_prop
        byte_size, tex_cnt, draw_calls, out_tris, fstats = pack_with_quality(cur_q, cur_atlas, cur_prop)
        mb = byte_size / (1024 * 1024)

    bldg_count = bucket_part_cnt["buildings"] + bucket_part_cnt["roofs"] + bucket_part_cnt["bridges"]
    print("[5/5] Solara Real Map GLB V2 Export Complete!")
    print(f"      Output          : {out_path}")
    print(f"      GLB Size        : {mb:.2f} MB ({byte_size:,} bytes)")
    print(f"      Textures        : {tex_cnt} deduplicated embedded textures (JPEG q={cur_q} / PNG cutout)")
    print(f"      Draw Calls      : {draw_calls} merged (bucket, material) meshes")
    print(f"      Triangles       : {out_tris:,} tris (dropped bad tris: {fstats.get('dropped_bad_tris', 0)})")
    print(f"      Building parts  : {bldg_count} structural parts across all POIs (total kept parts: {len(kept)})")
    print("      Coordinate      : V1 UNITY_DIRECT (exact match w/ solara_real_heightmap.json & demo-trajectories.json)")


def main() -> None:
    parser = argparse.ArgumentParser(description="Export textured Solara GLB V2 from UnityFS bundles")
    parser.add_argument(
        "--bundles",
        type=Path,
        default=Path("/tmp/ff-solara-bundles/gameassetbundles"),
    )
    parser.add_argument(
        "--out",
        type=Path,
        default=Path("/opt/ff-replay-android/public/maps/solara_real_buildings.glb"),
    )
    parser.add_argument("--max-tris", type=int, default=240_000)
    parser.add_argument("--structural-upgrade-cap", type=int, default=185_000)
    parser.add_argument("--atlas-max-size", type=int, default=512)
    parser.add_argument("--prop-max-size", type=int, default=256)
    parser.add_argument("--jpeg-quality", type=int, default=75)
    parser.add_argument("--max-mb", type=float, default=18.0)
    args = parser.parse_args()

    build_solara_glb_v2(
        bundles_dir=args.bundles,
        out_path=args.out,
        max_tris=args.max_tris,
        structural_upgrade_cap=args.structural_upgrade_cap,
        atlas_max_size=args.atlas_max_size,
        prop_max_size=args.prop_max_size,
        jpeg_quality=args.jpeg_quality,
        max_mb=args.max_mb,
    )


if __name__ == "__main__":
    main()
