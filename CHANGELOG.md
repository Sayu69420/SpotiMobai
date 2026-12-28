# Changelog

All notable changes to **Spotibai** are documented in this file.

## [2.0.8] - 2026-12-28

### Pure Rust Core on Windows PC & Android
- **Pure Rust + Tauri v2 Windows Desktop App:** Replaced the ~150 MB Electron runtime with a native Rust + WebView2 Windows app (`apps/desktop-tauri/`) powered by the shared `spotimobai-core` Rust crate (Tokio, Axum, rustls) — zero Electron, zero Node.js, tiny standalone portable `.exe` and NSIS installer.
- **Rust Native Core on Android:** Replaced Java `StreamProxyServer` and `HlsAssembler` with `libspotimobai_core.so` (JNI/NDK across `arm64-v8a`, `armeabi-v7a`, `x86_64`).
- **Live Backgrounds (Windows PC + Android):** Added **LIVE BG** support for looping MP4, WebM, animated GIF, animated WebP, and static images stored natively in Rust with HTTP 206 Range streaming, blur/dim/zoom/speed/auto-pause controls, and WCAG AA Auto Color Sync.
- **Offline Song Downloads (Windows PC + Android):** Added Download buttons across track rows, Now Playing, Home cards, and context menus, backed by Rust's adaptive 1 MiB chunked HTTP 206 Range downloader, persistent `offline-songs/` storage, an always-visible **Offline Downloads** tab in Library, and 100% zero-network offline playback.

### Release Downloads
- Windows Installer: `Spotibai-Setup-2.0.8-x64.exe`
- Windows Portable: `Spotibai-Portable-2.0.8.exe`
- Android APK: `SpotiMobai-2.0.8-android.apk`

---

## [2.0.7-android / PC] - 2026-12-16

### CPU Optimization (idle)
- **Ambient Mesh orbs are static:** removed the infinite float animations and the large
  `blur()` filters from the background orbs. They kept the GPU busy while the app was
  idle. Idle GPU use dropped from about 6.5 % to under 0.5 % on the test laptop.

### Windows downloads renamed
- Installer: `Spotibai-Setup-2.0.7-x64.exe`
- Portable: `Spotibai-Portable-2.0.7.exe`

---

## [2.0.6-android / PC] - 2026-12-16

### CPU Optimization Pass (remaining items)
- **Palette extraction in a Web Worker:** image decode and k-means run off the UI thread, with a main-thread fallback.
- **Long lists virtualized:** search results, local files, Liked Songs, cached songs, artist tracks and queue history render only the visible rows.
- **Smooth-scroll hooks on the shared scheduler:** EQ rulers and home carousels no longer own private animation loops.
- Bench seek scenario now targets the real seek slider.

---

## [2.0.5-android / PC] - 2026-12-16

### CPU Optimization Pass (full)
- **Efficiency Mode (Off / On / Automatic)** in Settings → Appearance. Automatic turns on while the laptop runs on battery (Electron `powerMonitor` on PC, Battery API where available on Android) and turns off when plugged in. Active mode replaces blur with solid tinted surfaces, turns off the ambient mesh, shows a static wave, pauses infinite animations and reduces motion.
- **Shared animation scheduler:** one `requestAnimationFrame` loop for all continuous animations; stops when nothing is animating or the window is hidden.
- **EQ bypass:** the 15-band filter chain is bypassed when every band is flat and restored when any band changes.
- **Battery IPC** in Electron main/preload; new `efficiencyMode` preference (default `off`).
- Added `npm run cpu-bench` (Playwright + `app.getAppMetrics()`, 10 scenarios, per-process average/p95/peak) and updated `PROGRESS.md`.
- **Palette extraction moved to a Web Worker** (image decode + k-means off the UI thread, with a main-thread fallback).
- **Long lists virtualized** (search results, local files, Liked Songs, cached songs, artist tracks, queue history) with a new `VirtualList` component.
- **Smooth-scroll hooks** (EQ rulers, home carousels) now run on the shared animation scheduler instead of private rAF loops.

---

## [2.0.4-android / PC] - 2026-12-16

### CPU Optimization (PC + Android)
- **Seek once on release:** the Now Playing seek bar now only moves the visual handle while dragging and makes one audio seek when released. Keyboard/wheel changes combine into one seek after 150 ms. This removes the CPU spike from dragging through the song.
- **Water wave capped at 30 FPS** and paused when scrolled out of view.
- **Idle AudioContext suspend:** the Web Audio context suspends after 30 s of pause/stop and resumes on play.
- See `PROGRESS.md` for findings, remaining items and the profiling that still needs a packaged Windows run.

---

## [2.0.3-android] - 2026-12-16

### Android Feature Parity
- **Local music on Android:** added the system folder picker (`Local PC` / `Local Files` tab → **Choose Folder**). The app scans the chosen folder for MP3, FLAC, WAV and OGG files, reads title/artist/album/duration, and streams them through the loopback proxy with range seeking.
- **Quick Jump:** added a search button in the mobile header that opens the same command palette as desktop `Ctrl+K`.
- **Volume control:** added a volume slider and mute button to the mobile Now Playing screen.
- **Custom backgrounds:** background image upload now works on Android (file picker, image validation, downscale, local storage) instead of showing a desktop-only message.
- Desktop-only items (global keyboard hotkeys, tray/mini-player window, LAN remote server, opening the cache folder) stay hidden on Android.

---

## [2.0.2-android] - 2026-12-15

### Android Fixes
- Added an **EQ** button on the mobile Now Playing screen. It opens the same 15-band equalizer, audiophile presets, Speed & FX controls, and DSP presets as the desktop player, in a phone-sized sheet.

---

## [2.0.1-android] - 2026-12-15

### Android Release
- Added the **SpotiMobai for Android** APK (`SpotiMobai-2.0.1-android.apk`): Capacitor WebView shell, in-WebView mobile engine, native loopback audio proxy, foreground playback notification, and mobile UI shell.
- Enabled release APK signing with the local debug key so the APK installs as an update over the debug build.

---

## [2.0.1] - 2026-12-15

### Fixes
- Fixed timestamp-seeking buffering and lag for smoother playback transitions.

---

## [2.0.0] - 2026-12-15

### In-Process Multi-Source Audio Engine (Zero Java / Zero Lavalink)
- **Complete Lavalink & Java Removal:** Replaced the external Lavalink v4 JVM server and `jlink`-trimmed JRE 21 with a unified, in-process TypeScript **`AudioSourceService`** hosted directly inside Electron's main process (`EngineHost`) — eliminating all `java.exe` processes, child Node backend servers, and PID files.
- **Primary `youtubei.js` v18.3 Engine:** Added in-process YouTube Music / YouTube search, playlist resolution, artist profiles (`getArtist`), Up Next recommendations, and 48 kHz Opus / AAC direct stream extraction with disk-backed `UniversalCache`, `retrieve_player: false` low-memory mode, and strict in-memory `expire - 15m` URL caching (never persisted to SQLite).
- **Multi-Source Providers (SoundCloud + Spotify Mirroring):**
  - **SoundCloud Public API v2:** Automatic public `client_id` discovery with disk caching, single `401`/`403` auto-refresh, SQ `aac_160k` HLS fMP4 parallel assembly with full HTTP `206 Partial Content` / `Accept-Ranges: bytes` seeking + disk caching (preventing Chromium's 10-second non-seekable fMP4 cutoff), and `yt-dlp` fallback.
  - **Spotify Zero-Config URLs & Optional OAuth Mirroring:** Instant resolution of `open.spotify.com` tracks, albums, playlists, and artists out of the box (plus optional local Client Credentials in **Settings → Sources** for full keyword search & exact ISRCs), matched to YouTube Music via ISRC + duration/version scoring and cached in SQLite via reversible **Migration v2 (`002_spotify_mirror_cache`)**.
  - **Canonical Track IDs (`yt:`, `sc:`, `sp:`, `local:`):** Cross-source track identification with full backward compatibility for legacy bare 11-character YouTube IDs in SQLite.
- **Pinned & Self-Updating `yt-dlp.exe` Failover (`2026.12.12`):** SHA-256 verified bundled `yt-dlp.exe` with automatic HTTP `403`/`410` failover, 2-pass fast extraction (with `--js-runtimes node:<electron>` fallback for JS-gated tracks), `AbortSignal` + `taskkill /t /f` zero-zombie cleanup, and portable-safe in-app self-updater (`<userData>/bin/yt-dlp.exe`).

### Startup Experience, Multi-Source UI & Windows Native Polish
- **Compact `300×350` Discord-Style Frameless Splash:** Redesigned `StartupSplash` for a centered transparent `300×350` window with hover-revealed `×` abort, GPU-only liquid-pulse halo, live engine stages + `scaleX` progress bar, rotating startup tips, `450 ms` anti-flicker floor, smooth opacity reveal, and Offline/Failure view with **Retry**, **Open Offline**, and expandable **Details / Logs** (`300×460`). Verified at 100%, 125%, and 150% DPI.
- **Multi-Source Search, Quick Jump & Settings → Sources:** Added `All | YT Music | Spotify | SoundCloud` (+ `Local PC`) `<LiquidMorphPill>` tabs, non-blocking progressive `All` fan-out, direct URL paste actions (Play, Play Next, Add to Queue, Import Playlist), optional local Spotify credentials + `yt-dlp.exe` updater in **Settings → Integrations → Sources**, and updated TopBar status pill (`Audio Ready` / `Fallback Active` / `Offline`).
- **Windows SMTC Media Controls & Audio Output Device Recovery:** Added `MediaSessionController` (`navigator.mediaSession` metadata, 96/256/512 artwork, `playbackState`, clamped `setPositionState`, and play/pause/prev/next/seekto/stop handlers with leak-free teardown), `AudioContext` `statechange` + `mediaDevices` `devicechange` recovery in `LocalAudioEngine`, and changed fresh-install `minimizeToTray` default to `false`.

### Performance & Packaging Gains (Verified via `npm run bench` & `npm run dist`)
- **Cold Startup Time:** **947 ms p50** / 999 ms p95 (engine boot **74.5 ms p50**) — down from ~8,500 ms (**-89%**).
- **Search & Playback Latency:** YT Music search **323 ms p50**, `All` first results **316 ms p50**, Primary TTFA **395 ms p50**, Pre-Resolved Queue Skip **21.9 ms p50**, Range Proxy Seek **1.4 ms p50**, Cached Artist Profile **1.3 ms p50**.
- **Idle Footprint:** **177.6 MB** private working set across 4 Electron processes (`< 220 MB`), **0.1%** average idle CPU minimized for 30s (`< 1%`), **+0.00 MB** heap delta across 1,000 stress cycles (`npm run stress`).
- **Windows Package Size Reduction:** NSIS Installer **144.78 MB** (down from 248.6 MB, **-103.82 MB / -41.8%**); Zero-Trace Portable `.exe` **132.15 MB** (down from 232.1 MB, **-99.95 MB / -43.1%**).

---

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
