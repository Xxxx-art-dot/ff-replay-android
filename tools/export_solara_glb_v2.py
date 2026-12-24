#!/usr/bin/env python3
"""
Solara Real Map GLB V2 Exporter (Textured + Higher-Detail LODs + Foliage/Rocks)
================================================================================
Extracts real Free Fire Solara buildings, roofs, bridges, landmarks, trees, and
rocks from UnityFS asset bundles with real Unity materials, diffuse textures
(_MainTex / _BaseMap + _Color + UV scale/offset), and exact UNITY_DIRECT
world-space alignment.

Optimized for mobile Android WebGL:
- Prefers LOD1 / LOD2 over LOD3 (and deduplicates sibling LOD levels so each
  object is exported once at its best mobile LOD).
- Deduplicates shared Unity Texture2D & Material assets across all bundles.
- Resizes textures cleanly (max 512x512 for shared/building atlases, 256x256
  for props) and embeds opaque textures as JPEG (quality 75) and alpha-cutout
  textures (e.g., tree leaves, fences) as PNG with glTF alphaMode=MASK.
- Merges world-transformed geometry by (bucket, material) so draw calls stay
  mobile-friendly while keeping target size (~10-22 MB) and triangles
  (~160k-260k tris).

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
import os
import re
import struct
import sys
from collections import defaultdict
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image

try:
    import UnityPy
except ImportError as exc:
    sys.exit(
        f"ERROR: UnityPy is required (run with /tmp/unity-venv/bin/python): {exc}"
    )

# ---------------------------------------------------------------------------
# Filtering & Semantic Bucketing Constants
# ---------------------------------------------------------------------------

SOLARA_WORLD_LIMIT = 920.0  # Reject stray prefabs outside Solara island bounds

EXCLUDE_KEYWORDS = (
    "collider",
    "collision",
    "navmesh",
    "trigger",
    "occluder",
    "occlusion",
    "shadowcaster",
    "shadow_only",
    "lightmap",
    "skybox",
    "waterplane",
    "ocean",
    "seabed",
    "terrain_",
    "heightmap",
    "decal",
    "vfx",
    "particle",
    "effect",
    "fx_",
    "glow",
    "volume",
    "fog",
    "invisible",
    "airwall",
    "blockwall",
    "probe",
    "lod_cull",
)

LOD_REGEX = re.compile(r"(?:^|[_\-\s.])lod[\s_\-]?(\d+)(?:$|[_\-\s.])", re.IGNORECASE)

BUCKET_PRIORITY = {
    "buildings": 0,
    "roofs": 1,
    "bridges": 2,
    "rocks": 3,
    "foliage": 4,
    "props": 5,
}


def classify_bucket(name: str, mat_name: str = "") -> str:
    low = f"{name} {mat_name}".lower()
    if any(k in low for k in ("bridge", "viaduct", "overpass", "zipline", "walkway", "ramp")):
        return "bridges"
    if any(k in low for k in ("roof", "rooftop", "ceiling", "dome", "canopy")):
        return "roofs"
    if any(
        k in low
        for k in (
            "tree",
            "leaf",
            "leaves",
            "foliage",
            "bush",
            "shrub",
            "palm",
            "pine",
            "hedge",
            "plant",
            "fern",
            "flower",
            "vine",
            "branch",
            "trunk",
            "cypress",
        )
    ):
        return "foliage"
    if any(k in low for k in ("rock", "cliff", "boulder", "stone", "crag", "mountain", "hill")):
        return "rocks"
    if any(
        k in low
        for k in (
            "build",
            "house",
            "villa",
            "tower",
            "factory",
            "warehouse",
            "hangar",
            "station",
            "hall",
            "hotel",
            "lab",
            "hub",
            "club",
            "arena",
            "stadium",
            "wall",
            "floor",
            "stair",
            "balcony",
            "arch",
            "pillar",
            "column",
            "struct",
            "arch_",
            "city",
            "mall",
            "plaza",
            "dock",
            "garage",
            "shed",
            "cabin",
            "barn",
            "office",
            "shop",
            "cafe",
            "church",
            "temple",
            "gate",
            "fort",
            "bunker",
            "observatory",
            "waterfall",
            "monument",
            "landmark",
            "lighthouse",
            "silo",
            "tank",
            "pipe",
            "crane",
        )
    ):
        return "buildings"
    return "props"


def is_excluded_name(name: str) -> bool:
    low = name.lower()
    return any(k in low for k in EXCLUDE_KEYWORDS)


def parse_lod_level(name: str) -> tuple[str, int | None]:
    """Returns (base_name_without_lod, lod_int_or_None)."""
    m = LOD_REGEX.search(name)
    if not m:
        return name.strip().lower(), None
    lod_num = int(m.group(1))
    base = (name[: m.start()] + "_" + name[m.end() :]).strip("_-. ").lower()
    return base, lod_num


def preferred_lod_rank(lod: int | None, bucket: str) -> int:
    """Lower rank is better. Prefer LOD1/LOD2 over LOD3; allow LOD0 for landmarks/buildings."""
    if bucket in ("buildings", "roofs", "bridges"):
        order = {1: 0, 2: 1, 0: 2, None: 3, 3: 4, 4: 5}
    elif bucket in ("foliage", "rocks"):
        order = {1: 0, 2: 1, 3: 2, None: 3, 0: 4, 4: 5}
    else:
        order = {2: 0, 1: 1, 3: 2, None: 3, 0: 4, 4: 5}
    return order.get(lod, 10)


# ---------------------------------------------------------------------------
# Unity Transform Math (Exact UNITY_DIRECT World Space)
# ---------------------------------------------------------------------------


def compose_trs(pos: Any, rot: Any, scl: Any) -> np.ndarray:
    """Build 4x4 column-vector TRS matrix in Unity's native coordinate space."""
    px = float(getattr(pos, "x", 0.0))
    py = float(getattr(pos, "y", 0.0))
    pz = float(getattr(pos, "z", 0.0))

    qx = float(getattr(rot, "x", 0.0))
    qy = float(getattr(rot, "y", 0.0))
    qz = float(getattr(rot, "z", 0.0))
    qw = float(getattr(rot, "w", 1.0))
    qlen = math.sqrt(qx * qx + qy * qy + qz * qz + qw * qw)
    if qlen > 1e-8:
        qx, qy, qz, qw = qx / qlen, qy / qlen, qz / qlen, qw / qlen
    else:
        qx, qy, qz, qw = 0.0, 0.0, 0.0, 1.0

    sx = float(getattr(scl, "x", 1.0))
    sy = float(getattr(scl, "y", 1.0))
    sz = float(getattr(scl, "z", 1.0))

    xx, yy, zz = qx * qx, qy * qy, qz * qz
    xy, xz, yz = qx * qy, qx * qz, qy * qz
    wx, wy, wz = qw * qx, qw * qy, qw * qz

    m = np.eye(4, dtype=np.float64)
    m[0, 0] = (1.0 - 2.0 * (yy + zz)) * sx
    m[0, 1] = (2.0 * (xy - wz)) * sy
    m[0, 2] = (2.0 * (xz + wy)) * sz
    m[0, 3] = px

    m[1, 0] = (2.0 * (xy + wz)) * sx
    m[1, 1] = (1.0 - 2.0 * (xx + zz)) * sy
    m[1, 2] = (2.0 * (yz - wx)) * sz
    m[1, 3] = py

    m[2, 0] = (2.0 * (xz - wy)) * sx
    m[2, 1] = (2.0 * (yz + wx)) * sy
    m[2, 2] = (1.0 - 2.0 * (xx + yy)) * sz
    m[2, 3] = pz
    return m


def safe_pptr_read(pptr: Any) -> Any | None:
    if pptr is None:
        return None
    try:
        pid = getattr(pptr, "path_id", 0)
        if not pid:
            return None
        return pptr.read()
    except Exception:
        return None


def safe_pptr_key(pptr: Any) -> tuple[str, int] | None:
    if pptr is None:
        return None
    pid = getattr(pptr, "path_id", 0)
    if not pid:
        return None
    try:
        af = getattr(pptr, "assets_file", None)
        fname = getattr(af, "name", "") if af is not None else ""
        return (str(fname), int(pid))
    except Exception:
        return ("", int(pid))


# ---------------------------------------------------------------------------
# UnityPy Mesh Extraction (Positions, Normals, UV0, Submesh Triangles)
# ---------------------------------------------------------------------------


def extract_mesh_data(mesh_obj: Any) -> dict[str, Any] | None:
    """
    Extract raw Unity-space vertices, normals, uv0, and per-submesh triangles
    from a UnityPy Mesh object. Uses MeshHandler when available (exact raw
    Unity coordinates, no X-flip) with OBJ fallback (undoing OBJ X-flip).
    """
    try:
        from UnityPy.export.MeshExporter import MeshHandler

        mh = MeshHandler(mesh_obj)
        mh.process()
        verts = getattr(mh, "m_Vertices", None)
        if not verts or len(verts) < 9:
            return None
        v_arr = np.asarray(verts, dtype=np.float32)
        stride = 3 if len(v_arr) % 3 == 0 else 4
        if len(v_arr) % 3 == 0 and getattr(mh, "m_VertexCount", 0) * 3 == len(v_arr):
            stride = 3
        elif getattr(mh, "m_VertexCount", 0) > 0:
            stride = len(v_arr) // mh.m_VertexCount
        pos = (v_arr[:, :3] if v_arr.ndim >= 2 and v_arr.shape[1] >= 3 else v_arr.reshape(-1, stride if stride >= 3 else 3)[:, :3]).copy()
        vcount = pos.shape[0]
        if vcount < 3:
            return None

        # Normals
        norms_raw = getattr(mh, "m_Normals", None)
        if norms_raw and len(norms_raw) >= vcount * 3:
            n_stride = len(norms_raw) // vcount
            norms = np.asarray(norms_raw, dtype=np.float32).reshape(vcount, -1)[:, :3].copy()
        else:
            norms = None

        # UV0
        uv_raw = getattr(mh, "m_UV0", None)
        if uv_raw and len(uv_raw) >= vcount * 2:
            u_stride = len(uv_raw) // vcount
            uvs = np.asarray(uv_raw, dtype=np.float32).reshape(vcount, -1)[:, :2].copy()
        else:
            uvs = np.zeros((vcount, 2), dtype=np.float32)

        # Per-submesh triangles
        submeshes: list[np.ndarray] = []
        raw_tris = mh.get_triangles()
        if isinstance(raw_tris, list) and len(raw_tris) > 0:
            for sm in raw_tris:
                if not sm:
                    submeshes.append(np.empty((0, 3), dtype=np.uint32))
                    continue
                arr = np.asarray(sm, dtype=np.uint32)
                if arr.ndim == 1:
                    n_tri = (arr.size // 3) * 3
                    arr = arr[:n_tri].reshape(-1, 3)
                else:
                    arr = arr.reshape(-1, 3)
                # Filter out-of-range indices defensively
                valid = (arr < vcount).all(axis=1)
                submeshes.append(arr[valid])
        if not submeshes or sum(s.shape[0] for s in submeshes) == 0:
            return None

        return {"pos": pos, "norm": norms, "uv": uvs, "submeshes": submeshes}
    except Exception:
        pass

    # Fallback: parse mesh.export() OBJ string and undo UnityPy's OBJ -X flip
    try:
        obj_text = mesh_obj.export()
        if not obj_text or not isinstance(obj_text, str):
            return None
        vs: list[tuple[float, float, float]] = []
        vns: list[tuple[float, float, float]] = []
        vts: list[tuple[float, float]] = []
        submesh_faces: list[list[tuple[tuple[int, int, int], ...]]] = [[]]
        for line in obj_text.splitlines():
            if line.startswith("v "):
                parts = line.split()
                if len(parts) >= 4:
                    # Undo UnityPy OBJ exporter X-negation to restore UNITY_DIRECT
                    vs.append((-float(parts[1]), float(parts[2]), float(parts[3])))
            elif line.startswith("vn "):
                parts = line.split()
                if len(parts) >= 4:
                    vns.append((-float(parts[1]), float(parts[2]), float(parts[3])))
            elif line.startswith("vt "):
                parts = line.split()
                if len(parts) >= 3:
                    vts.append((float(parts[1]), float(parts[2])))
            elif line.startswith("g ") or line.startswith("usemtl "):
                if submesh_faces[-1]:
                    submesh_faces.append([])
            elif line.startswith("f "):
                parts = line.split()[1:]
                if len(parts) < 3:
                    continue
                poly = []
                for p in parts:
                    toks = p.split("/")
                    vi = int(toks[0]) - 1
                    ti = int(toks[1]) - 1 if len(toks) > 1 and toks[1] else -1
                    ni = int(toks[2]) - 1 if len(toks) > 2 and toks[2] else -1
                    poly.append((vi, ti, ni))
                for k in range(1, len(poly) - 1):
                    # Flip winding back after undoing X negation
                    submesh_faces[-1].append((poly[0], poly[k + 1], poly[k]))

        if not vs:
            return None

        # Flatten unique (vi, ti, ni) tuples into unified vertex buffer
        vert_map: dict[tuple[int, int, int], int] = {}
        out_pos: list[tuple[float, float, float]] = []
        out_norm: list[tuple[float, float, float]] = []
        out_uv: list[tuple[float, float]] = []
        has_norm = len(vns) > 0
        submeshes_out: list[np.ndarray] = []

        for faces in submesh_faces:
            if not faces:
                continue
            tris: list[tuple[int, int, int]] = []
            for tri in faces:
                idx3 = []
                for key in tri:
                    vi, ti, ni = key
                    if vi < 0 or vi >= len(vs):
                        break
                    idx = vert_map.get(key)
                    if idx is None:
                        idx = len(out_pos)
                        vert_map[key] = idx
                        out_pos.append(vs[vi])
                        out_uv.append(vts[ti] if 0 <= ti < len(vts) else (0.0, 0.0))
                        if has_norm:
                            out_norm.append(vns[ni] if 0 <= ni < len(vns) else (0.0, 1.0, 0.0))
                    idx3.append(idx)
                if len(idx3) == 3:
                    tris.append((idx3[0], idx3[1], idx3[2]))
            if tris:
                submeshes_out.append(np.asarray(tris, dtype=np.uint32))

        if not out_pos or not submeshes_out:
            return None
        return {
            "pos": np.asarray(out_pos, dtype=np.float32),
            "norm": np.asarray(out_norm, dtype=np.float32) if has_norm else None,
            "uv": np.asarray(out_uv, dtype=np.float32),
            "submeshes": submeshes_out,
        }
    except Exception:
        return None


def compute_vertex_normals(pos: np.ndarray, tris: np.ndarray) -> np.ndarray:
    """Fast vectorized smooth vertex normals fallback."""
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
# Unity Material & Texture2D Extraction + Deduplication
# ---------------------------------------------------------------------------


def _iter_saved_props(container: Any):
    """Yield (prop_name, value) pairs across UnityPy dict/list variations."""
    if container is None:
        return
    if isinstance(container, dict):
        for k, v in container.items():
            yield str(k), v
    elif isinstance(container, (list, tuple)):
        for item in container:
            if isinstance(item, (list, tuple)) and len(item) == 2:
                yield str(item[0]), item[1]
            else:
                k = getattr(item, "first", None) or getattr(item, "key", None)
                v = getattr(item, "second", None) or getattr(item, "value", None)
                if k is not None:
                    yield str(k), v


def parse_unity_material(
    mat_obj: Any,
    tex_by_key: dict[tuple[str, int], Any],
    tex_by_name: dict[str, Any],
) -> dict[str, Any]:
    """Extract baseColorFactor, diffuse Texture2D, UV scale/offset, and alpha cutout flag."""
    mat_name = str(getattr(mat_obj, "m_Name", "") or getattr(mat_obj, "name", "") or "default")
    shader_name = ""
    try:
        sh = safe_pptr_read(getattr(mat_obj, "m_Shader", None))
        if sh is not None:
            shader_name = str(getattr(sh, "m_Name", "") or getattr(sh, "name", "") or "")
    except Exception:
        pass

    color = [1.0, 1.0, 1.0, 1.0]
    uv_scale = (1.0, 1.0)
    uv_offset = (0.0, 0.0)
    tex_obj = None
    tex_key: str | None = None
    alpha_cutoff: float | None = None

    saved = getattr(mat_obj, "m_SavedProperties", None)
    if saved is not None:
        # 1. Extract base tint color (_BaseColor, _Color, _TintColor)
        colors_map = dict(_iter_saved_props(getattr(saved, "m_Colors", None)))
        for cname in ("_BaseColor", "_Color", "_TintColor", "_MainColor", "_AlbedoColor"):
            if cname in colors_map:
                c = colors_map[cname]
                r = float(getattr(c, "r", c[0] if isinstance(c, (list, tuple)) else 1.0))
                g = float(getattr(c, "g", c[1] if isinstance(c, (list, tuple)) else 1.0))
                b = float(getattr(c, "b", c[2] if isinstance(c, (list, tuple)) else 1.0))
                a = float(getattr(c, "a", c[3] if isinstance(c, (list, tuple)) and len(c) > 3 else 1.0))
                # Clamp HDR tint values into valid glTF [0, 1] baseColorFactor
                color = [
                    max(0.0, min(1.0, r)),
                    max(0.0, min(1.0, g)),
                    max(0.0, min(1.0, b)),
                    max(0.0, min(1.0, a)),
                ]
                break

        # 2. Extract cutoff float if present
        floats_map = dict(_iter_saved_props(getattr(saved, "m_Floats", None)))
        for fname in ("_Cutoff", "_AlphaClip", "_AlphaCutoff"):
            if fname in floats_map:
                try:
                    val = float(floats_map[fname])
                    if 0.05 <= val <= 0.95:
                        alpha_cutoff = val
                except Exception:
                    pass

        # 3. Extract diffuse texture (_BaseMap, _MainTex, _AlbedoMap, _Diffuse)
        tex_envs = dict(_iter_saved_props(getattr(saved, "m_TexEnvs", None)))
        preferred_slots = (
            "_BaseMap",
            "_MainTex",
            "_AlbedoMap",
            "_DiffuseMap",
            "_Diffuse",
            "_Tex",
            "_Albedo",
        )
        chosen_env = None
        for slot in preferred_slots:
            if slot in tex_envs:
                env = tex_envs[slot]
                t_pptr = getattr(env, "m_Texture", None)
                if t_pptr is not None and getattr(t_pptr, "path_id", 0):
                    chosen_env = env
                    break

        if chosen_env is None:
            # Fallback: first non-normal/non-mask Texture2D slot
            for slot, env in tex_envs.items():
                sl = slot.lower()
                if any(bad in sl for bad in ("bump", "normal", "spec", "metal", "rough", "ao", "occ", "lightmap", "emiss", "mask", "noise")):
                    continue
                t_pptr = getattr(env, "m_Texture", None)
                if t_pptr is not None and getattr(t_pptr, "path_id", 0):
                    chosen_env = env
                    break

        if chosen_env is not None:
            t_pptr = getattr(chosen_env, "m_Texture", None)
            sc = getattr(chosen_env, "m_Scale", None)
            off = getattr(chosen_env, "m_Offset", None)
            if sc is not None:
                sx = float(getattr(sc, "x", 1.0)) or 1.0
                sy = float(getattr(sc, "y", 1.0)) or 1.0
                uv_scale = (sx, sy)
            if off is not None:
                uv_offset = (float(getattr(off, "x", 0.0)), float(getattr(off, "y", 0.0)))

            # Try direct PPtr resolution, then global bundle index fallback
            t_read = safe_pptr_read(t_pptr)
            if t_read is None:
                pk = safe_pptr_key(t_pptr)
                if pk and pk in tex_by_key:
                    t_read = tex_by_key[pk]
            if t_read is not None:
                t_name = str(getattr(t_read, "m_Name", "") or getattr(t_read, "name", "") or "")
                tex_obj = t_read
                tex_key = t_name.lower() if t_name else f"pid_{getattr(t_pptr, 'path_id', 0)}"

    # Name-based fallback texture lookup if PPtr crossed bundle boundaries
    if tex_obj is None and mat_name:
        clean_m = re.sub(r"(_mat|_material|_inst)$", "", mat_name.lower())
        for candidate in (mat_name.lower(), clean_m, f"{clean_m}_d", f"{clean_m}_albedo", f"{clean_m}_diff"):
            if candidate in tex_by_name:
                tex_obj = tex_by_name[candidate]
                tex_key = candidate
                break

    low_hint = f"{mat_name} {shader_name} {tex_key or ''}".lower()
    wants_cutout = alpha_cutoff is not None or any(
        k in low_hint
        for k in ("cutout", "alphatest", "foliage", "leaf", "leaves", "tree", "bush", "grass", "fence", "wire", "net", "grate")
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
    """
    Decode Unity Texture2D -> resize cleanly -> encode as JPEG (opaque) or
    PNG (only when real transparency exists for foliage/fences).
    Returns (encoded_bytes, mime_type, has_alpha_cutout).
    """
    try:
        img: Image.Image = tex_obj.image
        if img is None:
            return None
    except Exception:
        return None

    w, h = img.size
    if w < 2 or h < 2:
        return None

    # Downscale while preserving aspect ratio (power-of-two friendly max_size)
    if max(w, h) > max_size:
        scale = max_size / float(max(w, h))
        nw = max(4, int(round(w * scale)))
        nh = max(4, int(round(h * scale)))
        img = img.resize((nw, nh), Image.Resampling.LANCZOS)

    # Detect whether texture actually uses meaningful alpha transparency
    has_real_alpha = False
    if wants_cutout and img.mode in ("RGBA", "LA", "PA"):
        alpha_band = img.getchannel("A")
        min_a, _ = alpha_band.getextrema()
        if min_a < 235:
            has_real_alpha = True

    buf = io.BytesIO()
    if has_real_alpha:
        rgba = img.convert("RGBA")
        rgba.save(buf, format="PNG", optimize=True)
        return buf.getvalue(), "image/png", True
    else:
        rgb = img.convert("RGB")
        rgb.save(buf, format="JPEG", quality=jpeg_quality, optimize=True, progressive=False)
        return buf.getvalue(), "image/jpeg", False


# ---------------------------------------------------------------------------
# Pure-Python GLB 2.0 Binary Packager (Exact JPEG/PNG + PBR + Alpha Mask)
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
    """
    Pack merged meshes, PBR materials, and embedded JPEG/PNG images directly
    into a valid glTF 2.0 binary (.glb) file with zero recompression overhead.
    """
    bin_chunks: list[bytes] = []
    bin_offset = 0

    def append_buffer(raw: bytes) -> tuple[int, int]:
        nonlocal bin_offset
        # 4-byte align every bufferView per glTF 2.0 spec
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

    # 1. Embed images & textures
    for img_bytes, mime in images_spec:
        off, length = append_buffer(img_bytes)
        bv_idx = len(buffer_views)
        buffer_views.append({"buffer": 0, "byteOffset": off, "byteLength": length})
        img_idx = len(gltf_images)
        gltf_images.append({"bufferView": bv_idx, "mimeType": mime})
        gltf_textures.append({"sampler": 0, "source": img_idx})

    # 2. Build PBR materials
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

    # 3. Pack merged meshes & nodes
    for grp in merged_groups:
        pos = np.ascontiguousarray(grp["pos"], dtype=np.float32)
        norm = np.ascontiguousarray(grp["norm"], dtype=np.float32)
        uv = np.ascontiguousarray(grp["uv"], dtype=np.float32)
        idx = np.ascontiguousarray(grp["idx"], dtype=np.uint32)

        # Indices (use UINT16 when vertex count fits for smaller GLB!)
        if pos.shape[0] < 65535:
            idx_arr = idx.astype(np.uint16)
            idx_comp = 5123  # UNSIGNED_SHORT
        else:
            idx_arr = idx.astype(np.uint32)
            idx_comp = 5125  # UNSIGNED_INT

        # BufferView + Accessor for indices
        off, length = append_buffer(idx_arr.tobytes())
        bv_idx = len(buffer_views)
        buffer_views.append(
            {"buffer": 0, "byteOffset": off, "byteLength": length, "target": 34963}
        )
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

        # POSITION
        off, length = append_buffer(pos.tobytes())
        bv_pos = len(buffer_views)
        buffer_views.append(
            {"buffer": 0, "byteOffset": off, "byteLength": length, "target": 34962}
        )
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

        # NORMAL
        off, length = append_buffer(norm.tobytes())
        bv_norm = len(buffer_views)
        buffer_views.append(
            {"buffer": 0, "byteOffset": off, "byteLength": length, "target": 34962}
        )
        acc_norm = len(accessors)
        accessors.append(
            {
                "bufferView": bv_norm,
                "componentType": 5126,
                "count": int(norm.shape[0]),
                "type": "VEC3",
            }
        )

        # TEXCOORD_0
        off, length = append_buffer(uv.tobytes())
        bv_uv = len(buffer_views)
        buffer_views.append(
            {"buffer": 0, "byteOffset": off, "byteLength": length, "target": 34962}
        )
        acc_uv = len(accessors)
        accessors.append(
            {
                "bufferView": bv_uv,
                "componentType": 5126,
                "count": int(uv.shape[0]),
                "type": "VEC2",
            }
        )

        mesh_i = len(gltf_meshes)
        gltf_meshes.append(
            {
                "name": grp["name"],
                "primitives": [
                    {
                        "attributes": {
                            "POSITION": acc_pos,
                            "NORMAL": acc_norm,
                            "TEXCOORD_0": acc_uv,
                        },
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
            "generator": "ff-replay-android export_solara_glb_v2.py (UNITY_DIRECT)",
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
            {
                "magFilter": 9729,  # LINEAR
                "minFilter": 9987,  # LINEAR_MIPMAP_LINEAR
                "wrapS": 10497,     # REPEAT
                "wrapT": 10497,     # REPEAT
            }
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
# Main Bundle Scanner & Scene Builder
# ---------------------------------------------------------------------------


def collect_bundle_files(bundles_dir: Path) -> list[Path]:
    if bundles_dir.is_file():
        return [bundles_dir]
    files: list[Path] = []
    for p in sorted(bundles_dir.rglob("*")):
        if p.is_file() and p.stat().st_size > 256:
            files.append(p)
    return files


def build_solara_glb_v2(
    bundles_dir: Path,
    out_path: Path,
    max_tris: int = 240_000,
    atlas_max_size: int = 512,
    prop_max_size: int = 256,
    jpeg_quality: int = 75,
    max_mb: float = 22.0,
) -> None:
    bundle_files = collect_bundle_files(bundles_dir)
    if not bundle_files:
        sys.exit(f"ERROR: No bundle files found under {bundles_dir}")

    print(f"[1/5] Loading {len(bundle_files)} UnityFS bundle files from {bundles_dir} ...")
    env = UnityPy.load(str(bundles_dir))

    tex_by_key: dict[tuple[str, int], Any] = {}
    tex_by_name: dict[str, Any] = {}
    transforms: dict[tuple[str, int], Any] = {}
    mesh_filters_by_go: dict[tuple[str, int], Any] = {}
    mesh_renderers: list[Any] = []
    lod_groups: list[Any] = []

    obj_counts: dict[str, int] = defaultdict(int)
    for obj in env.objects:
        tname = obj.type.name
        obj_counts[tname] += 1
        key = (str(getattr(obj.assets_file, "name", "")), int(obj.path_id))
        try:
            if tname == "Texture2D":
                data = obj.read()
                tex_by_key[key] = data
                nm = str(getattr(data, "m_Name", "") or getattr(data, "name", "") or "").lower()
                if nm and nm not in tex_by_name:
                    tex_by_name[nm] = data
            elif tname == "Transform":
                transforms[key] = obj.read()
            elif tname == "MeshFilter":
                mf = obj.read()
                go_k = safe_pptr_key(getattr(mf, "m_GameObject", None))
                if go_k:
                    mesh_filters_by_go[go_k] = mf
            elif tname == "MeshRenderer":
                mesh_renderers.append(obj.read())
            elif tname == "LODGroup":
                lod_groups.append(obj.read())
        except Exception:
            continue

    print(
        f"      Indexed {obj_counts['Texture2D']} Texture2D, {obj_counts['Material']} Material, "
        f"{obj_counts['Mesh']} Mesh, {len(mesh_renderers)} MeshRenderer, {len(lod_groups)} LODGroup"
    )

    # ------------------------------------------------------------------
    # Resolve LODGroup renderer exclusions (pick best mobile LOD per group)
    # ------------------------------------------------------------------
    rejected_renderers: set[tuple[str, int]] = set()
    for lg in lod_groups:
        lods = getattr(lg, "m_LODs", None) or []
        if len(lods) <= 1:
            continue
        # Gather renderers per LOD level
        level_renderers: list[list[tuple[str, int]]] = []
        go = safe_pptr_read(getattr(lg, "m_GameObject", None))
        go_name = str(getattr(go, "m_Name", "") or "") if go is not None else ""
        bucket_hint = classify_bucket(go_name)

        for lvl in lods:
            rlist: list[tuple[str, int]] = []
            for r_entry in getattr(lvl, "renderers", None) or []:
                rk = safe_pptr_key(getattr(r_entry, "renderer", None))
                if rk:
                    rlist.append(rk)
            level_renderers.append(rlist)

        non_empty = [idx for idx, rlist in enumerate(level_renderers) if rlist]
        if len(non_empty) <= 1:
            continue
        # Pick best LOD according to mobile priority (prefer LOD1/LOD2 over LOD3/LOD0)
        best_lvl = min(non_empty, key=lambda idx: preferred_lod_rank(idx, bucket_hint))
        keep_set = set(level_renderers[best_lvl])
        for idx in non_empty:
            if idx != best_lvl:
                for rk in level_renderers[idx]:
                    if rk not in keep_set:
                        rejected_renderers.add(rk)

    # ------------------------------------------------------------------
    # Compute world transform cache for every Transform (exact UNITY_DIRECT)
    # ------------------------------------------------------------------
    world_mat_cache: dict[tuple[str, int], np.ndarray] = {}

    def get_world_matrix(t_key: tuple[str, int], depth: int = 0) -> np.ndarray:
        cached = world_mat_cache.get(t_key)
        if cached is not None:
            return cached
        tr = transforms.get(t_key)
        if tr is None or depth > 32:
            return np.eye(4, dtype=np.float64)
        local = compose_trs(
            getattr(tr, "m_LocalPosition", None),
            getattr(tr, "m_LocalRotation", None),
            getattr(tr, "m_LocalScale", None),
        )
        father_k = safe_pptr_key(getattr(tr, "m_Father", None))
        if father_k and father_k in transforms and father_k != t_key:
            parent_m = get_world_matrix(father_k, depth + 1)
            world = parent_m @ local
        else:
            world = local
        world_mat_cache[t_key] = world
        return world

    # Map GameObject -> Transform key for fast lookup
    go_to_transform: dict[tuple[str, int], tuple[str, int]] = {}
    for tk, tr in transforms.items():
        gk = safe_pptr_key(getattr(tr, "m_GameObject", None))
        if gk:
            go_to_transform[gk] = tk

    # ------------------------------------------------------------------
    # [2/5] Gather candidate MeshRenderer instances & deduplicate sibling LODs
    # ------------------------------------------------------------------
    print("[2/5] Resolving scene hierarchy, LOD preferences, and materials ...")
    mesh_cache: dict[tuple[str, int], dict[str, Any] | None] = {}
    mat_cache: dict[tuple[str, int], dict[str, Any]] = {}

    candidates: list[dict[str, Any]] = []
    for mr in mesh_renderers:
        if getattr(mr, "m_Enabled", 1) == 0:
            continue
        mr_key = (str(getattr(mr.assets_file, "name", "")), int(mr.path_id))
        if mr_key in rejected_renderers:
            continue

        go_pptr = getattr(mr, "m_GameObject", None)
        go_key = safe_pptr_key(go_pptr)
        if not go_key:
            continue
        mf = mesh_filters_by_go.get(go_key)
        if mf is None:
            continue

        go = safe_pptr_read(go_pptr)
        if go is not None and getattr(go, "m_IsActive", True) is False:
            continue
        go_name = str(getattr(go, "m_Name", "") or "") if go is not None else ""

        mesh_pptr = getattr(mf, "m_Mesh", None)
        mesh_key = safe_pptr_key(mesh_pptr)
        if not mesh_key:
            continue
        mesh_obj = safe_pptr_read(mesh_pptr)
        if mesh_obj is None:
            continue
        mesh_name = str(getattr(mesh_obj, "m_Name", "") or getattr(mesh_obj, "name", "") or "")
        combined_name = f"{go_name} {mesh_name}".strip()
        if is_excluded_name(combined_name):
            continue

        tk = go_to_transform.get(go_key)
        world_m = get_world_matrix(tk) if tk else np.eye(4, dtype=np.float64)
        wx, wy, wz = float(world_m[0, 3]), float(world_m[1, 3]), float(world_m[2, 3])
        if abs(wx) > SOLARA_WORLD_LIMIT or abs(wz) > SOLARA_WORLD_LIMIT:
            continue

        if mesh_key not in mesh_cache:
            mesh_cache[mesh_key] = extract_mesh_data(mesh_obj)
        mdata = mesh_cache[mesh_key]
        if mdata is None:
            continue

        # Compute approximate world bounding box & radius
        pos_local = mdata["pos"]
        corners = np.array(
            [
                [pos_local[:, 0].min(), pos_local[:, 1].min(), pos_local[:, 2].min(), 1.0],
                [pos_local[:, 0].max(), pos_local[:, 1].max(), pos_local[:, 2].max(), 1.0],
            ],
            dtype=np.float64,
        )
        wc = (world_m @ corners.T).T[:, :3]
        span = np.abs(wc[1] - wc[0])
        radius = float(np.linalg.norm(span) * 0.5)
        if radius < 0.45:  # Skip tiny clutter (<45cm)
            continue

        center = (wc[0] + wc[1]) * 0.5
        if abs(center[0]) > SOLARA_WORLD_LIMIT or abs(center[2]) > SOLARA_WORLD_LIMIT:
            continue

        # Resolve submesh materials
        mr_mats = getattr(mr, "m_Materials", None) or []
        sub_mats: list[dict[str, Any]] = []
        for mp in mr_mats:
            mk = safe_pptr_key(mp)
            if mk and mk in mat_cache:
                sub_mats.append(mat_cache[mk])
                continue
            m_obj = safe_pptr_read(mp)
            if m_obj is not None:
                parsed = parse_unity_material(m_obj, tex_by_key, tex_by_name)
                if mk:
                    mat_cache[mk] = parsed
                sub_mats.append(parsed)
            else:
                sub_mats.append(
                    {
                        "name": "default_mat",
                        "color": [0.82, 0.80, 0.76, 1.0],
                        "tex_obj": None,
                        "tex_key": None,
                        "uv_scale": (1.0, 1.0),
                        "uv_offset": (0.0, 0.0),
                        "wants_cutout": False,
                        "alpha_cutoff": 0.45,
                    }
                )
        if not sub_mats:
            sub_mats.append(
                {
                    "name": "default_mat",
                    "color": [0.82, 0.80, 0.76, 1.0],
                    "tex_obj": None,
                    "tex_key": None,
                    "uv_scale": (1.0, 1.0),
                    "uv_offset": (0.0, 0.0),
                    "wants_cutout": False,
                    "alpha_cutoff": 0.45,
                }
            )

        bucket = classify_bucket(combined_name, sub_mats[0]["name"])
        base_nm, lod_lvl = parse_lod_level(mesh_name or go_name)
        tri_count = sum(sm.shape[0] for sm in mdata["submeshes"])
        if tri_count == 0:
            continue

        candidates.append(
            {
                "go_name": go_name,
                "mesh_name": mesh_name,
                "base_key": (base_nm, round(float(center[0]) / 2.0), round(float(center[1]) / 2.0), round(float(center[2]) / 2.0)),
                "lod": lod_lvl,
                "bucket": bucket,
                "world_m": world_m,
                "mdata": mdata,
                "sub_mats": sub_mats,
                "radius": radius,
                "tris": tri_count,
            }
        )

    # Deduplicate overlapping LOD siblings at the same world location
    by_spatial_base: dict[tuple[Any, ...], list[dict[str, Any]]] = defaultdict(list)
    for c in candidates:
        by_spatial_base[c["base_key"]].append(c)

    selected: list[dict[str, Any]] = []
    for grp_list in by_spatial_base.values():
        if len(grp_list) == 1:
            selected.append(grp_list[0])
            continue
        has_lod_tag = any(item["lod"] is not None for item in grp_list)
        if has_lod_tag:
            best = min(
                grp_list,
                key=lambda item: (preferred_lod_rank(item["lod"], item["bucket"]), item["tris"]),
            )
            selected.append(best)
        else:
            selected.extend(grp_list)

    print(
        f"      Selected {len(selected)} unique world instances "
        f"({sum(c['tris'] for c in selected):,} raw tris before mobile budget cap)"
    )

    # ------------------------------------------------------------------
    # [3/5] Apply Mobile Triangle Budget (~160k-260k tris), prioritizing
    #       buildings/roofs/bridges -> rocks/landmarks -> trees -> props
    # ------------------------------------------------------------------
    selected.sort(
        key=lambda c: (
            BUCKET_PRIORITY.get(c["bucket"], 5),
            -c["radius"],  # Largest landmarks/buildings/trees first
        )
    )

    kept: list[dict[str, Any]] = []
    total_tris = 0
    bucket_tris: dict[str, int] = defaultdict(int)
    for c in selected:
        if total_tris + c["tris"] > max_tris:
            # Always let major buildings/bridges/roofs in up to +15% soft ceiling
            if c["bucket"] in ("buildings", "roofs", "bridges") and total_tris + c["tris"] <= int(max_tris * 1.12):
                pass
            else:
                continue
        kept.append(c)
        total_tris += c["tris"]
        bucket_tris[c["bucket"]] += c["tris"]

    print(f"[3/5] Budgeted {len(kept)} instances -> {total_tris:,} triangles:")
    for bname, btris in sorted(bucket_tris.items(), key=lambda kv: BUCKET_PRIORITY.get(kv[0], 9)):
        print(f"      - {bname:10s}: {btris:7,d} tris")

    # ------------------------------------------------------------------
    # [4/5] Deduplicate Textures & Materials and Merge Geometry by (bucket, mat)
    # ------------------------------------------------------------------
    tex_usage: dict[str, int] = defaultdict(int)
    for c in kept:
        for sm_idx in range(len(c["mdata"]["submeshes"])):
            mat = c["sub_mats"][min(sm_idx, len(c["sub_mats"]) - 1)]
            if mat["tex_key"]:
                tex_usage[mat["tex_key"]] += 1

    def pack_with_quality(cur_jpeg_q: int, cur_atlas_sz: int, cur_prop_sz: int) -> tuple[int, int, int, int]:
        images_spec: list[tuple[bytes, str]] = []
        tex_key_to_idx: dict[str, tuple[int, bool]] = {}
        mat_sig_to_idx: dict[tuple[Any, ...], int] = {}
        materials_spec: list[dict[str, Any]] = []

        # Group buffers by (bucket, mat_idx)
        grouped: dict[tuple[str, int], dict[str, list[np.ndarray]]] = defaultdict(
            lambda: {"pos": [], "norm": [], "uv": [], "idx": [], "voff": [0]}
        )

        for c in kept:
            mdata = c["mdata"]
            world_m = c["world_m"]
            rot3 = world_m[:3, :3]
            det = float(np.linalg.det(rot3))
            try:
                norm_m = np.linalg.inv(rot3).T
            except np.linalg.LinAlgError:
                norm_m = rot3

            pos_local = mdata["pos"].astype(np.float64)
            pos_world = (pos_local @ rot3.T + world_m[:3, 3]).astype(np.float32)

            if mdata["norm"] is not None:
                n_world = (mdata["norm"].astype(np.float64) @ norm_m.T).astype(np.float32)
                n_len = np.linalg.norm(n_world, axis=1, keepdims=True)
                n_world = np.where(n_len > 1e-8, n_world / np.maximum(n_len, 1e-8), np.array([0.0, 1.0, 0.0], dtype=np.float32))
            else:
                n_world = None

            uv_base = mdata["uv"]
            bucket = c["bucket"]

            for sm_idx, sm_tris in enumerate(mdata["submeshes"]):
                if sm_tris.shape[0] == 0:
                    continue
                mat = c["sub_mats"][min(sm_idx, len(c["sub_mats"]) - 1)]
                tkey = mat["tex_key"]
                tex_idx: int | None = None
                has_cutout = False

                if tkey and mat["tex_obj"] is not None:
                    if tkey in tex_key_to_idx:
                        tex_idx, has_cutout = tex_key_to_idx[tkey]
                    else:
                        is_shared_atlas = (
                            tex_usage[tkey] >= 3
                            or bucket in ("buildings", "roofs", "bridges")
                            or any(k in tkey for k in ("atlas", "build", "wall", "roof", "road", "ground", "city"))
                        )
                        target_sz = cur_atlas_sz if is_shared_atlas else cur_prop_sz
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

                # Quantize baseColorFactor for clean material deduplication
                col = mat["color"]
                qcol = (
                    round(col[0], 2),
                    round(col[1], 2),
                    round(col[2], 2),
                    1.0,
                )
                mat_sig = (tex_idx, qcol, has_cutout, bucket)
                if mat_sig not in mat_sig_to_idx:
                    mat_idx = len(materials_spec)
                    mat_sig_to_idx[mat_sig] = mat_idx
                    rough = 0.90 if bucket in ("foliage", "rocks") else 0.78 if bucket == "bridges" else 0.85
                    metal = 0.14 if bucket == "bridges" else 0.04
                    safe_nm = re.sub(r"[^A-Za-z0-9_\-]", "_", mat["name"])[:32] or f"mat_{mat_idx}"
                    materials_spec.append(
                        {
                            "name": f"{bucket}_{safe_nm}",
                            "baseColorFactor": list(qcol),
                            "texIndex": tex_idx,
                            "alphaCutout": has_cutout,
                            "alphaCutoff": mat["alpha_cutoff"],
                            "roughnessFactor": rough,
                            "metallicFactor": metal,
                        }
                    )
                else:
                    mat_idx = mat_sig_to_idx[mat_sig]

                # Slice only vertices used by this submesh to avoid duplicating unused verts
                uniq_v, inv_idx = np.unique(sm_tris.ravel(), return_inverse=True)
                sub_pos = pos_world[uniq_v]
                sub_tris = inv_idx.reshape(-1, 3).astype(np.uint32)
                if det < 0.0:
                    sub_tris = sub_tris[:, [0, 2, 1]]

                if n_world is not None:
                    sub_norm = n_world[uniq_v]
                else:
                    sub_norm = compute_vertex_normals(sub_pos, sub_tris)

                # Apply Unity material UV tiling/offset AND flip V for glTF top-left origin
                us, vs = mat["uv_scale"]
                uo, vo = mat["uv_offset"]
                sub_uv = uv_base[uniq_v].copy()
                sub_uv[:, 0] = sub_uv[:, 0] * us + uo
                sub_uv[:, 1] = 1.0 - (sub_uv[:, 1] * vs + vo)

                g = grouped[(bucket, mat_idx)]
                voff = g["voff"][0]
                g["pos"].append(sub_pos)
                g["norm"].append(sub_norm)
                g["uv"].append(sub_uv.astype(np.float32))
                g["idx"].append(sub_tris + np.uint32(voff))
                g["voff"][0] = voff + sub_pos.shape[0]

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
            merged_groups.append(
                {
                    "name": f"{bucket}_{mat_idx:03d}",
                    "matIndex": mat_idx,
                    "pos": pos_all,
                    "norm": norm_all,
                    "uv": uv_all,
                    "idx": idx_all,
                }
            )

        byte_size = write_glb(out_path, merged_groups, materials_spec, images_spec)
        return byte_size, len(images_spec), len(merged_groups), out_tris

    print("[4/5] Encoding deduplicated JPEG/PNG textures and packing GLB ...")
    cur_q = jpeg_quality
    cur_atlas = atlas_max_size
    cur_prop = prop_max_size
    byte_size, tex_cnt, draw_calls, out_tris = pack_with_quality(cur_q, cur_atlas, cur_prop)
    mb = byte_size / (1024 * 1024)

    # Auto-tune texture compression if GLB exceeds mobile size ceiling (>22 MB)
    if mb > max_mb:
        print(f"      Initial GLB is {mb:.2f} MB (> {max_mb:.1f} MB); tightening mobile texture compression ...")
        cur_q = max(68, cur_q - 6)
        cur_atlas = min(cur_atlas, 384)
        cur_prop = min(cur_prop, 192)
        byte_size, tex_cnt, draw_calls, out_tris = pack_with_quality(cur_q, cur_atlas, cur_prop)
        mb = byte_size / (1024 * 1024)

    print("[5/5] Solara Real Map GLB V2 Export Complete!")
    print(f"      Output       : {out_path}")
    print(f"      GLB Size     : {mb:.2f} MB ({byte_size:,} bytes)")
    print(f"      Textures     : {tex_cnt} deduplicated embedded textures (JPEG q={cur_q} / PNG cutout)")
    print(f"      Draw Calls   : {draw_calls} merged (bucket, material) meshes")
    print(f"      Triangles    : {out_tris:,} tris")
    print("      Coordinate   : UNITY_DIRECT (exact alignment with Solara heightmap & .bin coords)")


# UnityPy path_id compat
from UnityPy.classes import MeshRenderer as _UPyMR
for _c in reversed(_UPyMR.__mro__):
    if _c is not object and not hasattr(_c, "path_id"):
        _c.path_id = property(lambda self: getattr(getattr(self, "object_reader", None), "path_id", getattr(self, "m_PathID", 0)))
        break

def main() -> None:
    parser = argparse.ArgumentParser(description="Export textured Solara GLB V2 from UnityFS bundles")
    parser.add_argument(
        "--bundles",
        type=Path,
        default=Path("/tmp/ff-solara-bundles/gameassetbundles"),
        help="Path to extracted Solara gameassetbundles directory",
    )
    parser.add_argument(
        "--out",
        type=Path,
        default=Path("/opt/ff-replay-android/public/maps/solara_real_buildings.glb"),
        help="Output GLB path",
    )
    parser.add_argument("--max-tris", type=int, default=240000, help="Target triangle cap (default: 240000)")
    parser.add_argument("--atlas-max-size", type=int, default=512, help="Max dim for shared/building textures")
    parser.add_argument("--prop-max-size", type=int, default=256, help="Max dim for prop textures")
    parser.add_argument("--jpeg-quality", type=int, default=75, help="JPEG quality (72-78 recommended)")
    parser.add_argument("--max-mb", type=float, default=22.0, help="Soft MB size cap before tightening")
    args = parser.parse_args()

    build_solara_glb_v2(
        bundles_dir=args.bundles,
        out_path=args.out,
        max_tris=args.max_tris,
        atlas_max_size=args.atlas_max_size,
        prop_max_size=args.prop_max_size,
        jpeg_quality=args.jpeg_quality,
        max_mb=args.max_mb,
    )


if __name__ == "__main__":
    main()
