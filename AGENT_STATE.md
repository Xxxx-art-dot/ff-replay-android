# AGENT_STATE.md — FF Replay 3D (Standalone Offline Android App)

## 1. Project Goal & Architecture
- **Location**: `/opt/ff-replay-android/`
- **App ID / Name**: `com.ffreplay.offline3d` — `FF Replay 3D`
- **Goal**: 100% standalone offline Android app (zero server/FastAPI/VPS calls, Airplane-Mode ready) that decodes Free Fire `ReplayInfo_*.json` + `ReplayInfo_*.bin` directly on-device via a TypeScript Web Worker, stores matches in IndexedDB, and renders full 60-player 3D replays on the real Solara Unity low-poly mesh.
- **Stack**: Vite 8 (`base: './'`), React 19, TypeScript 7, Tailwind CSS v4 (system fonts only), Three.js `0.188`, `@react-three/fiber` v9, `@react-three/drei` v10, Capacitor v7 (`@capacitor/android`, `@capacitor/app`, `@capacitor/screen-orientation`, `@capacitor/status-bar`).

## 2. Folder Layout
```
ff-replay-android/
├── capacitor.config.json          # appId: com.ffreplay.offline3d, webDir: dist
├── vite.config.ts                 # base: './', ES module worker bundling
├── .github/workflows/build-apk.yml # Node 20 + Java 21 APK CI -> FF-Replay-3D-offline.apk
├── android/                       # Capacitor Android native project (compileSdk 35)
├── public/
│   ├── demo-replay.json           # Bundled Solara tournament JSON (436 KB)
│   ├── demo-trajectories.json     # Bundled 60P 2Hz + full combat telemetry (2.40 MB)
│   └── maps/
│       ├── solara_real_buildings.glb  # Textured UnityFS Solara V2: 687 buildings + 133 bridges + 108 trees + rocks/props (15.60 MB, 247.9k tris, 41 textures, 66 draw calls)
│       ├── solara_real_heightmap.json # Real 128x128 Unity terrain elevation grid (108 KB)
│       ├── solarus.png                # 1536x1536 aligned Solara top-down texture
│       ├── solarus_pois.json          # 14 official Garena Solara POI landmarks
│       └── config.json                # Relative ./maps/solarus.png bounds (-710..770)
├── tools/
│   ├── export_solara_glb_v2.py    # UnityPy Solara GLB V2 textured exporter (LOD1/LOD2 + JPEG/PNG + UNITY_DIRECT)
│   ├── parity.test.ts             # 18-metric Node parity verifier vs Python reference
│   └── reference_extract_trajectories.py
└── src/
    ├── App.tsx                    # 3-screen state machine (Hub -> Decoding -> Player) + WebGL unmount
    ├── bin/decoder.ts             # Pure TS on-device .bin decoder (overflow-safe varint/zigzag)
    ├── workers/binParser.worker.ts # Web Worker posting 0-100% progress
    ├── storage/localMatches.ts    # IndexedDB (`ff-replay-offline`) + bundled demo seeder
    ├── platform/native.ts         # Landscape lock, immersive StatusBar & Android hardware back button
    ├── scene/
    │   ├── ReplayScene3D.tsx      # Graphics V2 daylight sky dome, ACESFilmic sRGB, warm sun + hemi lighting
    │   ├── RealBuildingsLayer.tsx # Textured Unity PBR / sunlit fallback + 1-tap Solid / 45% X-Ray / Wireframe
    │   ├── TerrainMesh.tsx        # 128x128 heightmap + unsharp solarus.png + tiled procedural micro-detail + fog
    │   ├── PlayerCharacters.tsx   # 60 sculpted tactical soldiers (helmet, visor, vest, backpack, rifle, sleek spec ring + nameplate)
    │   ├── CombatLayers.tsx       # Curved frosted ribbed PBR Gloo Walls + squad base strip, hex 468 shields, arcs, tracers, zones
    │   ├── CameraRig.tsx          # Spectate (behind-shoulder + killer switch), Drone, Tactical Map
    │   ├── HeatmapOverlay.tsx     # 256x256 clash density terrain overlay
    │   └── PoiLabels.tsx          # Floating Solara POI landmark sprites
    └── components/
        ├── HubScreen.tsx          # Phone storage .json/.bin picker + IndexedDB library + bundled demo
        ├── DecodingScreen.tsx     # On-device worker progress bar + cancel
        └── PlayerHud.tsx          # FF-style landscape HUD (2D minimap, ALIVE/KILLS/ZONE, player card, transport, X-Ray, layers, squad stats)
```

## 3. Verified Parity & Build Commands
- **Parity check** (`18/18 PASS`): `npm run parity` (`60` players, `14,135` posPackets, `65,227` emittedSamples, `12` zones, `150` HS hits / `41` HS knocks / `28` HS kills, `862` gloo walls, `3,132` shots, `604` heals, `104` throwables, `7` airdrops, `2,210` reloads, `5` revives, `96` mines/hazards, `21` barrel+vehicle explosions, `38` weapons).
- **Solara Textured GLB V2 (run on VPS)**: `/tmp/unity-venv/bin/python tools/export_solara_glb_v2.py --bundles /tmp/ff-solara-bundles/gameassetbundles --out /opt/ff-replay-android/public/maps/solara_real_buildings.glb  # Textured UnityFS Solara V2: 687 buildings + 133 bridges + 108 trees + rocks/props (15.60 MB, 247.9k tris, 41 textures, 66 draw calls)
- **Web + Capacitor sync**: `npm run build && npx cap sync android` (do NOT run `./gradlew` on VPS).
- **APK Compilation**: GitHub Actions `.github/workflows/build-apk.yml` uploads `FF-Replay-3D-offline.apk`.

## 4. Latest Verified On-Device Bugfixes
- **GLB Exporter (`tools/export_solara_glb_v2.py`)**: Rebuilt on V1 `extract_solara_glb.py` ground-truth `SceneLayer_LS/PS/SS` + `PrefabDic*` transforms + `MeshHandler` decoding (handles 3/4-tuple streams, normals, UV0), deduplicating `SceneLayer_PS` proxies against `SceneLayer_LS` and sibling LODs. Hard per-triangle filter (`|x|,|z|<=700`, `-30<=y<=260`, max edge `<=60m`) guarantees `0` exploded triangles (`max_edge=59.85m`), `14/14` (`100%`) POIs populated (`518` structural building/roof/bridge parts + `181` rocks/foliage/props = `699` parts, `239,621` tris, `100.0%` textured across `43` embedded JPEG/PNG textures, `15.12 MB`, median grid-cell `building_min_y - terrain_y = -0.25m`).
- **Camera & Linear Terrain/Ocean (`CameraRig.tsx`, `TerrainMesh.tsx`, `RealBuildingsLayer.tsx`, `parseReplay.ts`, `App.tsx`)**: Removed coastal `Math.max(0.25/0.02)` Y-clamping mismatch so Bayside buildings sit 1:1 on terrain; added perimeter outer skirt + sunlit Mediterranean ocean plane at sea level; enforced per-frame `camera.position.y >= terrainY + 3.0` and `target.y >= terrainY + 1.0` in Drone & Spectate with `maxPolarAngle = 0.46*PI`; defaulted building display mode to `Solid`.
- **Characters, Trails & Weapon #6 (`PlayerCharacters.tsx`, `CombatLayers.tsx`)**: Brightened sculpted tactical khaki/slate soldier gear + ambient emissive lift + bolder squad shoulder/helmet accents; clamped trail vertices to `Math.max(sample.y, terrainY + 0.35)`; verified `weaponDataID == 6` remains honestly unmapped per `BIN_SCHEMA.md` §8.3 (`skin_id == 0`, absent from `0x0251`, zero guessing).
