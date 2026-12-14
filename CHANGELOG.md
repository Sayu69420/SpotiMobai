# Changelog

All notable changes to **Spotibai** are documented in this file.

## [1.0.0] - 2026-12-14

### Architecture & Standalone Audio Engine
- **Zero-Discord Standalone Architecture:** Completely removed all Discord bot, voice channel, RPC, dependencies, settings, and credentials. Spotibai now runs 100% locally with **Lavalink v4** used solely via REST for track search/resolution and **Web Audio API (48 kHz dual-deck)** for local speaker playback.
- **Bundled JRE 21 & Managed Lavalink Lifecycle:** Automatically starts and stops a local loopback-only (`127.0.0.1`) Lavalink v4 server using a `jlink`-trimmed Eclipse Temurin JDK 21 runtime (`-Xms128m -Xmx512m`), per-install random password, automatic port-conflict fallback, and PID-tracked crash-orphan cleanup.
- **Single Player State Machine (`PlayerStateMachine`):** Centralized `idle → loading → buffering → playing ⇄ paused → ended / error` state machine with monotonic `sessionId` guards, pre-buffering, auto-recovery, and `AnalyserNode` amplitude output.
- **Crash-Safe Session Persistence:** Automatically saves active track, exact timestamp, queue, volume, EQ preset, speed/FX, and theme on a throttled cadence and via `sendBeacon` on app close, restoring paused at the exact position without auto-playing.

### Motion, Controls & Audiophile DSP
- **Liquid Morph Transition System:** Built reusable GPU-composited `<LiquidMorphView>`, `<LiquidMorphPill>`, and `<LiquidCollapse>` primitives with interruption safety and `prefers-reduced-motion` fallbacks across views, Speed ↔ EQ tabs, and Settings sections.
- **Silky Speed & FX Scroll Wheel:** Flipped wheel/drag direction (right increases, left decreases) with frame-rate-independent 60/120 FPS spring inertia, magnetic detent snapping, and throttled audio commits.
- **15-Band Audiophile EQ & Perceptual Volume:** Added 16 documented audiophile EQ presets in 3 collapsible Liquid Morph groups (+ custom presets), pop-free `linearRampToValueAtTime` gain transitions, automatic anti-clipping headroom pre-amp + `-1 dBTP` limiter, leak-free pointer-capture faders, and an always-visible compact inline volume slider (logarithmic/perceptual curve, mute memory, wheel support, zero hover pop-out or layout shift).
- **Audio-Reactive Water Wave Progress Bar:** Added a 2× DPR-capped Canvas 2D liquid wave across the filled playback bar that reacts to live audio amplitude, calms to 0 Hz when paused, and pauses when hidden or unfocused.
- **Compact Frameless Startup Splash Window & Strict Lavalink Readiness Gate:** Dedicated `420×300` centered frameless transparent splash window that keeps the main window hidden until Lavalink passes a 3-stage verification (process bound → authenticated `/v4/info` HTTP 200 with loaded source managers → `/api/health` `lavalinkConnected: true`), with Retry and expandable View Logs on failure.
- **Dedicated Transparent Mini Player & App-Wide DPI Surface Audit:** Moved the Mini Player into its own frameless transparent always-on-top window bridged via IPC to the main window's active Web Audio engine (zero grey outer box, clean inset rounded progress bar), and resolved subpixel DPI border bleed, double range tracks, and corner clipping across all overlays.

### Discovery, Library, Stats & Theming
- **Accurate Listening Stats & Versioned SQLite Migrations:** Fixed `Time Listened` to record only real elapsed listening time (excluding paused, buffering, and seek-skipped spans), enforced the documented 50% play-counting rule (with an accessible hover/focus info tooltip), added versioned reversible SQLite migrations with automatic pre-migration backups, and redesigned the 4 stat cards with layered glass depth, theme-synced glows, consistent `tabular-nums`, and staggered `IntersectionObserver` scroll-reveal.
- **Artist Profiles:** Clicking any artist name opens a cached Artist Profile with an unclipped ambient-tinted hero header (verified at 100%/125%/150% Windows DPI scaling), top tracks, albums, play/shuffle-all, and a documented popularity ranking that hides unavailable sort metrics.
- **Quick Jump (`Ctrl+K`) Non-Interrupting Track Actions & Right-Click Context Menu:** Right-clicking any track in Quick Jump opens the animated portal `TrackContextMenu` cleanly above the modal (two-stage `Esc`, Add to Playlist submenu + New Playlist, Like/Unlike, Go to Artist, Play Next, Add to Queue, Copy Link), alongside inline hover action buttons, clickable artist links, and `Shift+Enter` / `Alt+Enter` multi-queue shortcuts that never interrupt active playback.
- **Procedural Textures & Custom Backgrounds with WCAG AA Auto Color Sync:** Added 7 lightweight procedural surface textures and safe custom background uploads (magic-byte validation, 15 MB cap, automatic 2560px downscaling, isolated storage) with deterministic k-means palette extraction and guaranteed `>= 4.5:1` WCAG AA contrast enforcement.

### QA, Packaging & Open-Source Readiness
- **Automated Memory-Leak Stress Suite (`npm run stress`):** 1,000-cycle Playwright Electron stress test with `--expose-gc`, CDP DOM/listener counters, dev-mode live resource telemetry (`Ctrl+Shift+D`), and MemLab scenarios — verified **+0.00 MB** heap delta after GC.
- **Windows NSIS Installer & Zero-Trace Portable `.exe`:** Self-contained Windows x64 builds bundling Electron, the backend (`ELECTRON_RUN_AS_NODE`), Lavalink v4 JAR, and trimmed JRE 21 — requires no pre-installed Node.js or Java, with code-signing env var readiness and SHA-256 checksums.
- **Open-Source Release:** MIT `LICENSE`, `THIRD_PARTY_NOTICES.md`, `CONTRIBUTING.md`, `.env.example`, `.nvmrc`, checksum-verified `npm run setup`, and tag-based GitHub Actions release workflow.
