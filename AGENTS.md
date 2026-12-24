# AGENTS.md

Before making any edits in this project, **always read `AGENT_STATE.md` and `BIN_SCHEMA.md` first** to restore full architectural and binary protocol context.

## Strict Project Rules
1. **100% Offline Standalone Android App**: Never introduce server/API/VPS `fetch()` calls, external Google Fonts, or remote CDN dependencies. All assets must use relative `./...` paths so Capacitor's local Android WebView works in Airplane Mode.
2. **Zero Guessing on Telemetry**: Only decode and label `.bin` opcodes and `weaponDataID` mappings that are quantitatively verified in `BIN_SCHEMA.md`.
3. **Never Run `./gradlew` on Low-RAM VPS**: Build the production web bundle (`npm run build`) and sync Capacitor (`npx cap sync android`) locally/on VPS, and let GitHub Actions (`.github/workflows/build-apk.yml`) compile `FF-Replay-3D-offline.apk`.
4. **Keep `AGENT_STATE.md` Updated**: After completing any milestone, concisely update `AGENT_STATE.md`.
