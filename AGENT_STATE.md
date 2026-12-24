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
