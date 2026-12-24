# BIN_SCHEMA.md — Free Fire Custom Room Replay Binary Format

Verified directly against `ReplayInfo_2127500113607620608_2026-11-30-21-28-49.bin` (`27,036,375` bytes) and cross-validated against `ReplayInfo_2127500113607620608_2026-11-30-21-28-49-yy2uj4.json` via `tools/analyze_bin.py`.

---

## 1. Framing Layer (100.0000% Verified)
- **File coverage**: `27,036,375 / 27,036,375` bytes (`100.0000%`)
- **Total packets**: `197,041` across `153` unique opcodes
- **Timestamp range**: `0.070s` → `1093.137s`
- **Compression**: None detected at packet framing level (0 zlib/gzip/LZ4 prefix hits across all packets).

Each packet has a fixed **10-byte header**:

| Offset | Size | Type | Meaning |
| :--- | :--- | :--- | :--- |
| `0` | 1 | `uint8` | Channel (`0x00` for standard replay packets) |
| `1` | 4 | `float32 LE` | Packet timestamp in seconds (monotonic) |
| `5` | 2 | `uint16 BE` | Opcode (e.g. `0x0006`, `0x0265`, `0x0275`) |
| `7` | 1 | `uint8` | Flags / sub-channel (`0x00`..`0x0e`) |
| `8` | 2 | `uint16 LE` | Payload length `N` in bytes |
| `10` | `N` | `bytes` | Payload (compact sequential varint/zigzag stream — **not** field-tagged Protobuf) |

> **Important correction from initial hypothesis**: Payloads use **sequential positional varints + zigzag encoding** (not standard field-number-tagged Google Protobuf), though 32-bit floats in certain opcodes (`0x0268`, `0x0275`) are stored as raw IEEE-754 `uint32` bit patterns encoded as unsigned varints.

---

## 2. Verified Key Opcodes

| Opcode | Count | Flags | Time Range | Role |
| :--- | ---: | :--- | :--- | :--- |
| `0x0006` | `14,135` | `0x08` | `1.05s..1093.1s` | **Player Position Tick Batch** (~13 Hz, 100% parsed, `214,263` samples across all **60/60** players) |
| `0x0007` | `14,410` | `0x08` | `1.06s..1093.1s` | Companion player state/aim tick (carries full `PlayerID` varints) |
| `0x0265` | `50` | `0x00` | `0.69s..50.45s` | Player spawn / profile record (remaining 10 initial profiles are bundled inside `0x0263`) |
| `0x0263` | `618` | `0x00` | `0.66s..441.21s` | Bundled snapshot container (embeds initial `0x0265` spawn records like `CRUYF.WASK`) |
| `0x0275` | `12` | `0x00` | `1.45s..1084.91s` | **Safe Zone Phase Keyframe** (100% parsed, `12/12` packets, exact `±0.04s` timing match) |
| `0x0268` | `726` | `0x02,0x03` | `85.86s..1093.10s` | Real-time combat/highlight event (matches JSON `EventID`/`Group`, e.g. `70/16` death, `1/65` kill, `2/130` knock; float32-as-varint positions) |
| `0x028b` | `242` | `0x00,0x01,0x0e` | `82.17s..1060.49s` | Real-time knock/elimination banner (`victimPID`, `killerPID`, UTF-8 killer name) |
| `0x02ca` | `1,612` | `0x03` | `..1093s` | Player status/damage interaction event |
| `0x0269` | `14,232` | `0x00` | `1.91s..1093s` | High-frequency player state/item tick |
| `0x056c` | `43,717` | `0x07` | `1.50s..1093s` | World / prop / loot state sync |

---

## 3. Exact `0x0006` Position Tick Layout (100.0000% Parsed)
Header inside payload:
- Byte `0`: `uint8` (`0x00` on all `14,135` packets)
- Next varint: `count_zz = count * 2` (always even; actual player record count = `count_zz >> 1`)

Followed by `count` records of **exactly 19 unsigned varints** each:

| Index | Encoding | Meaning |
| :--- | :--- | :--- |
| `0` | varint | **`slot = PlayerID & 0xFF`** (`1..61`, 60 unique players — 100% match to JSON!) |
| `1` | zigzag / `1000.0` | **World `X` (meters)** |
| `2` | zigzag / `1000.0` | **World `Y` elevation (meters)** (`~1400m` lobby island, `~300m` airplane/parachute, `10..145m` terrain) |
| `3` | zigzag / `1000.0` | **World `Z` (meters)** |
| `4..6` | varint | Velocity / facing components |
| `7..12` | varint | Animation / aim / movement sub-parameters |
| `13` | varint | **Player posture/state code** (`8` = **KNOCKED** — verified on `114/126` = `90.5%` samples 1s before `DeadEvent`; `0` idle, `1/2/11` moving/jumping) |
| `14..16` | varint | Packed orientation/direction `float32` bit patterns (unit-length vector when active) |
| `17..18` | varint | Extra flags (`0` on `99.99%` of samples) |

Trailer after all `count` records: **2 varints** `(0, tick_seq)` where `tick_seq` increments monotonically (e.g., `+12` per tick).

---

## 4. Exact `0x0275` Safe Zone Layout (12/12 Packets Parsed)
Every `0x0275` payload decodes cleanly to **exactly 15 unsigned varints**:

| Index | Encoding | Meaning |
| :--- | :--- | :--- |
| `0` | varint | Zone phase index (`0..5`) |
| `1, 2` | zigzag / `1000.0` | Current zone center `(cx, cz)` in meters |
| `3` | raw varint | Current zone radius in meters (`850 → 500 → 250 → 125 → 45 → 45`) |
| `4, 5` | zigzag / `1000.0` | Next (white) zone center `(nx, nz)` in meters |
| `6` | raw varint | Next zone radius in meters (`500 → 250 → 125 → 45 → 45 → 0`) |
| `7` | varint | Sub-phase (`0` lobby, `1` wait, `2` shrinking, `6/7` moving final zone) |
| `8, 9` | varint (ms) | Phase start/end relative to match start (`duration = (v[9] - v[8]) / 1000.0`; matches next packet timestamp to `±0.04s`!) |
| `10..11` | varint | Reserved (`0`) |
| `12` | IEEE-754 `f32` bits | Zone modifier (`0.0` / `1.5`) |
| `13, 14` | IEEE-754 `f32` bits | Zone DPS base & max (`1→3`, `2→6`, `6→12`, `12→32`, `24→50`) |

**Decoded Match Zone Progression:**
- `P0.0` (`1.45s → 51.45s`): `(0,0) r=850m`
- `P0.1` (`94.92s → 234.92s`): wait → white `(171.2, 197.4) r=500m`
- `P0.2` (`234.90s → 454.90s`): shrink to `(171.2, 197.4) r=500m`
- `P1.1` (`454.93s → 524.93s`): wait → white `(276.9, 407.5) r=250m`
- `P1.2` (`524.89s → 644.89s`): shrink to `(276.9, 407.5) r=250m`
- `P2.1` (`644.91s → 689.91s`): wait → white `(342.3, 507.6) r=125m`
- `P2.2` (`689.90s → 799.90s`): shrink to `(342.3, 507.6) r=125m`
- `P3.1` (`799.89s → 829.89s`): wait → white `(338.5, 448.7) r=45m`
- `P3.2` (`829.89s → 934.89s`): shrink to `(338.5, 448.7) r=45m`
- `P4.6` (`934.88s → 964.88s`): wait → moving `(293.1, 370.9) r=45m`
- `P4.7` (`964.89s → 1084.89s`): moving shrink to `(293.1, 370.9) r=45m`
- `P5.1` (`1084.91s → 1114.91s`): final close toward `(322.6, 354.4) r=0m`

---

## 5. Quantitative Accuracy Validation (`706` Ground-Truth Events)
Compared nearest `0x0006` sample against every `KillEvent` (`580`) and `DeadEvent` (`126`) in `ReplayInfo_*.json`:

| Metric | 3D Euclidean Error |
| :--- | ---: |
| **Min** | **`0.0000 m`** |
| **P25** | **`0.0076 m`** |
| **Median** | **`0.3137 m`** (target `< 5.0 m` — **16× better**) |
| **P75** | **`1.0672 m`** |
| **P90** | **`2.1013 m`** |
| **P95** | **`5.6475 m`** |
| **Max** | `54.0484 m` (rare high-speed vehicle/parachute/finish-delay outliers) |

---

## 6. Known Gaps / Future Work
- Exact meaning of `0x0006` fields `4..12` and `14..16` (likely facing angles/velocity/anim state) not needed for 3D position rendering.
- Initial `10` spawn profiles inside bundled `0x0263` packets are not decoded directly (names & IDs already resolved from JSON + `0x0006`).
- Dead/Revived windows are accurately derived by combining JSON `DeadEvents` with gaps `> 5s` in the player's `0x0006` position stream (e.g., `PID=201326648` died `t=108.64s`, silent `111.63s → 171.83s`, revived parachuting at `y=298.2m`).
- Exact mapping of `0x0006` `rec[13]` minor values (`3, 5, 10, 13, 15, 16, 27`) beyond `8 = KNOCKED`.

---

## 7. Phase 5A Combat Telemetry Analysis (`tools/analyze_combat_opcodes.py`)

Strict quantitative separation against `ReplayInfo_*.json` (`Event 3/4`, `136` paired kill/death events, ±2.0s fight windows):

### 7.1 `VERIFIED` Combat Opcodes

| Opcode | Count | Fight Enrich | Verified Layout & Quantitative Proof |
| :--- | ---: | ---: | :--- |
| **`0x02dd` (`fl=0`)** | `862` | `1.44×` | **Gloo Wall / Tactical Shield Spawn** (100% 18 varints): `v[0]`=wall ID (`1..862`), `v[2]`=type (`2`: `808` standard Gloo Walls, lifetime P75=`60.00s` max=`60.05s`; `468`: `54` short-lived shields, med=`3.27s`), `v[3]`=max durability (`700/1100/1400/1800`), `v[4..6]`=`zigzag/1000` `(x,y,z)` (`med` dist from owner `2.07m`), `v[8],v[10]`=**unit quaternion `(qy,qw)=zigzag/1000`** (`hypot=0.9994..1.0008`, `rot=2*atan2(qy,qw)` gives **`dot(player->wall, forward) = +1.000`**, P25=`0.998`, P75=`1.000`!), `v[15]`=owner `PlayerID` (`teamId = v[15] >> 24`). |
| **`0x02e0`** | `852` | `1.37×` | **Gloo Wall / Shield Destroy**: `v[0]`=wall ID. **`852/852` (`100.0%`)** match `0x02dd[0]` IDs (`1..862`), providing exact `tEnd` timestamps. |
| **`0x02a8`** | `3,742` | `3.10×` | **PvP Hit / Damage Event** (100% 14 varints, 100% valid PID pairs): `v[0]`=attacker `PlayerID`, `v[1]`=victim `PlayerID`, `v[2]`=damage delta, `v[3]`=raw `hitZone` code (`0/1/2/3/13`), `v[4]`=**`zigzag_encode(weaponDataID)`** (`1628→814`, `1270→635`, `300→150`, `61→-31`). Matches **`105/136` (`77.2%`)** of `Event 3/4` pairs exact killer→victim within `[-6s, +0.5s]`; median cumulative damage before death = **`191`** (`~200 HP`). |
| **`0x026a` (`fl=0`)** | `9,130` | `1.56×` | **All Damage Ledger (PvP + Safe Zone)**: `v[0]`=attacker `PlayerID`, `v[1]`=victim `PlayerID`, `v[2]`=damage, `v[4]`=weapon ID (`1` = Zone), `v[7]`=hitZone. Contains `3,116` exact 4-tuple `(t,att,vic,dmg)` overlaps with `0x02a8` (median death sum **`202`**) plus **`5,922` exact Safe Zone ticks** (`v[0]==v[1]`, `v[4]==1`, dmg `{1,2,6,12,24,32}` matching `0x0275` DPS table `1→3, 2→6, 6→12, 12→32, 24→50`!). |
| **`0x02a0` + `0x02a1`** | `107` / `105` | `1.46×` | **Throwable Projectile Launch & Impact**: `0x02a0`: `v[0]`=proj ID, `v[1]`=numeric subtype (`601`=Grenade, `23`=M79, plus unmapped `617/624/196/608`), `v[3..5]`=launch `(x,y,z)` (`1.1–1.7m` from `v[9]` owner PID), `v[6..8]`=velocity. `0x02a1`: matching `v[0]`/`v[1]` + impact `(x,y,z)` (`v[2..4]`). **`104/105` paired** with non-zero end coords; flight `0.00–4.52s` (med `1.39s`), dist `0.1–113.0m` (med `15.8m`), **`36/105`** trigger attacker `0x02a8` damage within `±0.35s`. |
| **`0x0251` + `0x028b`/`0x026b`** | — | — | **Verified Weapon Resolution (`37` mappings, `28/37` demo kill IDs = `507/580` kills / `87.4%`)**: `0x0268[5]` is **`zigzag_encode(weaponDataID)`** (`814→1628`, `635→1270`, `-31→61`, `-40→79`). Exact-timestamp (`dt ≤ 0.08s`) `0x028b`/`0x026b` gun-skin IDs cross-verified against `0xMe/ItemID2` (`itemData.json`, `35,321` items) resolve `635: AWM`, `814: Skorp (EVO3)`, `21: Kar98k`, `150: Bizon`, `89: AC80`, `45: M82B`, `75/805: M24`, `13: VSS`, `58: Mini Uzi`, `50: MAG-7`, `60: MP5`, `48: Woodpecker`, `197: VSK94`, `601: Grenade`, `46: AUG`, `181: Trogon`, `23: M79`, `32: P90`, `41: M1887`, `18: SKS`, `21006: Winchester`, `49: Vector`, `54: Kord`, `57: Kingfisher`, `631: M249`. |

### 7.2 `UNRESOLVED` Gaps (Require `dump.cs` / Client Metadata)
- **Direct absolute Player `HP` / `EP` / `Armor` (0–200/230)**: No broadcast field reliably drops to `0` before death (`0x0286` ranges `0..200` but is sparse and omits dying players).
- **`0x02a8[3]` / `0x026a[7]` `hitZone` semantic names** (`0, 1, 2, 3, 13` — head/torso/limb/shield mapping unknown).
- **Remaining `9/37` demo kill `weaponDataID`s**: `809` (31k), `-31` (10k), `21002` (9k), `815` (6k), `8` (5k), `6` (4k), `-40` (3k), `99` (3k), `55` (2k).
- **Remaining throwable subtype names** (`617`, `624`, `196`, `608` — note `601`=`Grenade` and `23`=`M79` are now verified!).
- **`0x02dd[2] == 468`** exact tactical shield/skill subclass name (`54` short-lived `3.27s` shields).
- **World props / vehicles / airdrops (`0x02e7`, `0x02d5`) & `0x02da` skill VFX** (`VFX_FIREBOY_SKILL_02_MIDDLE`).
- **`0x0023` (`461` packets)**: Moving 3-object linear group (`~5.5 m/s`, `3m` spacing) — not static Gloo Walls.

---

## 8. `redzedx64/FF_DEOBF` Structural Schema Cross-Reference (`104/136` `0x02xx+` Opcodes Mapped)

Every `RUDP_*` replay opcode `>= 0x0200` maps cleanly via **`msg_id = opcode - 0x0200`** against `FF_DEOBF/ref.bin` (`1,883` named classes, `2,059` field layouts).

### 8.1 Newly Verified Class & Field Mappings

| Opcode | `msg_id` | `FF_DEOBF` Class Name | Confirmed Key Fields & Proof |
| :--- | ---: | :--- | :--- |
| **`0x02a8`** | `168` | `S2C_RUDP_ShowDamage_Res` (`14/14` exact!) | `[0] DamagerID`, `[1] DerivedID`, `[2] DamageValue`, **`[3] BodyPart` (`1` = HEADSHOT)**, `[4] WeaponDataID` (zigzag), **`[5] IsHealing` (`604` healing ticks separated from gunfire!)**, `[6] BuffType`, `[7] SelfForReplay`, **`[12] ShieldDamageValue` (`200` shield hits)**. |
| **`0x026a`** | `106` | `S2C_RUDP_TakeDamage_Res` (`8/8` exact!) | `[0] DamagerID`, `[1] BeDamagedID`, `[2] DamageValue`, `[3] ShieldDamageValue`, `[4] WeaponID` (`1`=Zone), `[5] BuffID`, `[6] SpecialHitType`, `[7] HitBodyPart`. |
| **`0x028b`** | `139` | `S2C_RUDP_KnockDown_Res` (`176/176` `fl=0`) | `[0] PlayerID`, `[1] KillerID`, `[2] KillerName`, `[3] WeaponDataID` (zigzag), `[6] CurrentHP` (knock cap `200/150/100/50`), `[7] SkinID`, **`[8] HeadShot` (`41` knocks)**, `[9] RealDamage`, `[10] ShieldDamage`. |
| **`0x026b`** | `107` | `S2C_RUDP_Dead_Res` (`140/140` `fl=0`) | `[0] PlayerID`, `[1] KillerID`, `[2] KillerName`, `[3] WeaponDataID`, **`[4] HitBodyPart` (`1` = `28` headshot kills!)**. |
| **`0x02dd` / `0x02e0`** | `221`/`224` | `RUDP_ADD_ICEWALL` / `S2C_RUDP_Remove_Icewall_Res` | Confirms Gloo Wall spawn (`WallType=2` std vs `468` shield) & destroy ID (`852/852`). |
| **`0x02a0` / `0x02a1`** | `160`/`161` | `S2C_RUDP_ProjectileThrow_Res` / `ProjectileExplode_Res` | `601`=Grenade (`39×`, max dmg `374`), `23`=M79 (`6×`, max dmg `196`), `617` (`30×`, max dmg `5` low-dmg utility), `624` (`12×`, max `106`), `608` (`6×`, max `214`), `196` (`8×`, max `44`), `905415` (`4×`, `0` dmg). |
| **`0x02a2` / `0x02a3`** | `162`/`163` | `S2C_RUDP_StartGrenade_Res` / `StopGrenade_Res` | Pin pull (`82`) & throw release (`81`). |
| **`0x0285` / `0x0286`** | `133`/`134` | `S2C_RUDP_StartReload_Res` / `StopReload_Res` | **Solves `0x0286` mystery:** `[0] PlayerID, [1] RemainingAmmo` (`0..200`) — NOT HP! `0x0285` = `ReloadSpeed` (`f32`). |
| **`0x029a`** | `154` | `S2C_RUDP_AirDrop_Start` (`7/7`) | `[0..2] Position` (`zigzag/1000`), `[3] Duration` (`10s`), `[4] AirdropType` (`0`=std ×5, `2`=special ×2). |
| **`0x0293`/`0x0280`/`0x02ab`** | `147`/`128`/`171` | `InitVehicleState` / `VehicleDead` / `VehicleExplode` | `43` spawned vehicles at match start (`t=1.38–1.43s`), `4` exact vehicle explosions `(x,y,z)` (`0x02ab`). |
| **`0x02e7` / `0x02e8`** | `231`/`232` | `RUDP_ADD_CONTAINER` / `DEL_CONTAINER` | Loot/deathbox containers (`259`/`403`). |
| **`0x02da` / `0x02dc`** | `218`/`220` | `RUDP_MISSILE_FIRE` / `MISSILE_EXPLODE` | Skill/launcher missiles (`608` / `9`). |
| **`0x028c` / `0x02cf` / `0x02ed`** | `140`/`207`/`237` | `KNOCK_REVIVE` / `OILDRUMS_BROKEN` / `LANDMINE_ADD` | `5` revives, `22` oil drums, `4` landmines. |

### 8.2 Quantitative Proof: `BodyPart == 1` = `HEADSHOT` (`100.0%`)
Cross-checked `0x028b.HeadShot` vs the victim's immediately preceding `0x02a8.BodyPart` (`IsHealing == 0`, `[-0.15s, +0.05s]`):
- **`0x028b.HeadShot == 1` → `0x02a8.BodyPart == 1` on `41 / 41` knocks (`100.0%`, `0` exceptions!)**
- **`0x028b.HeadShot == 0` → `0x02a8.BodyPart` = `{2: 59, 13: 36, 3: 27, 0: 8}` (`0` hits on `1`!)**
- Damage distribution confirms `4.1×` headshot multiplier: `BodyPart=1` median **`70`** (`P25=62`, max `824`) vs `BodyPart=2` median **`17`**, `BodyPart=3` median **`16`**.

### 8.3 Confirmed Remaining Unresolved Gaps
- **Live continuous Player `HP` / `EP` / `Armor` (`0–200/230`)**: Confirmed absent as a continuous broadcast opcode (`0x0286` is `StopReload.RemainingAmmo`; `0x028b.CurrentHP` only emits knock-cap HP `200/150/100/50` on knockdown).
- **Remaining `9/37` demo kill `weaponDataID`s** (`809, -31, 21002, 815, 8, 6, -40, 99, 55`): ALL have `skin_id == 0` in `0x028b`, so `itemData.json` cannot identify them honestly.
- **Exact names for throwable `DataID`s `617/624/608/196/905415`** (`601`=Grenade and `23`=M79 are verified) and **`0x02dd` `WallType=468`**.
- **Low-level `0x00xx` MUDP packets** (including `0x0023` moving 3-object linear group) — not listed in `FF_DEOBF` `RUDP_*` table.

---

## 9. Phase 7 Forensic Additions (`0x02b0` Map String, `-40` Finisher, `-31` Unresolved)

- **Map Scene Path (`0x02b0`, `t=0.629s`, `fl=0`, `len=50`)**: Zigzag string at offset 7 = **`OB49/CSH/modes/Solarush1024_512.ff_extend`** → auto-detects `mapKey = "solarus"`, `mapId = 29` inside `tools/extract_trajectories.py`.
- **`-40` (`raw = 79 = 0x4f`) → PROVEN `"Finisher"` (`9/9` `0x026a` hits, `3/3` `KillEvents`)**:
  - `9/9` victim already knocked (`rec[13] == 8`, prior `0x028b` `-2.47s` to `-8.25s` earlier)
  - `9/9` standing attacker (`rec[13] == 0`) at point-blank **`0.39m – 1.29m`**
  - `9/9` zero `0x02a8` (`ShowDamage`) tracers
  - `9/9` single fatal `0x026a` hit (`HitBodyPart = 0`) dealing exact remaining knocked HP (`56..198`; sum with prior dmg `170..200`) → `0x026b` `Dead` within **`2–35 ms`**
- **`-31` (`raw = 61 = 0x3d`) → UNRESOLVED (Left unmapped as `Weapon #-31`)**:
  - `120` `0x026a` + `120` `0x02a8` hits (`10` `KillEvents` = `4` knocks + `3` assists + `3` kill credits), `HitBodyPart = 0`.
  - Most hits deal `25` total dmg (95× `25`, 16× `5+20` shield, 2× `10+15`, 1× `0+25`) and hit multi-player clusters with simultaneous Gloo Wall breaks, **but** distance spans **`0.3m – 103.5m`** (`med=5.2m, p90=52.3m`) and `12/120` carry `buff=644` (`4–5 dmg/s` DoT ticks). Matches multiple distinct active skills unambiguously without a string name in `.bin` or `ItemID2`, so left honestly unmapped.



