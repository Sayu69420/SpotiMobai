# SpotiMobai

**SpotiMobai** is a standalone, minimalist Windows desktop music player built with Electron, React, TypeScript, Web Audio API, SQLite, and an **in-process multi-source audio engine** (`youtubei.js` + SoundCloud + Spotify mirroring + bundled `yt-dlp.exe` fallback) — zero Java and zero external server processes required.

---

> **Android build:** the same React UI also ships as an Android app in [`apps/droid`](apps/droid/README.md) (Capacitor WebView + in-WebView mobile engine + native loopback audio proxy and media notification).

## Key Features
- **Instant Startup & Zero External Dependencies:** Runs 100% in-process inside Electron with `youtubei.js` and a bundled checksum-verified `yt-dlp.exe` fallback — no Java, no JVM, and no Node.js pre-installation required, cold-starting in under 2 seconds.
- **Multi-Source Search & Direct URL Playback (YT Music, Spotify, SoundCloud & Local PC):** Parallel fan-out search (`All | YT Music | Spotify | SoundCloud`), instant direct URL paste for tracks, albums, and playlists, zero-config Spotify URL mirroring (plus optional local Spotify OAuth credentials for keyword search & exact ISRCs), and local lossless library scanning (`.flac`/`.wav`/`.mp3`).
- **Discord-Style Compact Startup Splash:** Frameless transparent `300×350` splash window with live initialization stages, subtle rotating tips, silky handoff to the main window, and an **Open Offline** mode for local library & stats.
- **Windows Native Media Controls & Output Device Recovery:** Full Windows SMTC volume-flyout & lock-screen controls (`navigator.mediaSession`) with live artwork and seek/skip handlers, automatic audio output device recovery on headphone unplug or Bluetooth switch, and system tray controls (`Minimize to tray on close` off by default for fresh installs).
- **Audiophile 48 kHz Dual-Deck Web Audio Engine:** Spotify-style `0–12s` equal-power crossfade, 15-band EQ with 16 documented audiophile presets in collapsible groups, pop-free gain ramping, automatic anti-clipping pre-amp headroom + `-1 dBTP` soft-knee limiter, LUFS loudness normalization, Speed/Pitch/Room-Reverb studio, and Windows output device picker (`setSinkId`).
- **Fluid Liquid Morph UI:** GPU-composited Liquid Morph transitions across views, Speed ↔ EQ panels, and Settings sections; audio-reactive Canvas water-wave progress bar; custom right-click song context menu; Quick Jump (`Ctrl+K`) with inline actions & non-interrupting queueing; dedicated transparent Mini Player; 7 procedural surface textures; and custom background uploads with deterministic k-means WCAG AA (`>= 4.5:1`) auto color sync.
- **Accurate Listening Stats & Crash-Safe Session Persistence:** Pause/buffer/seek-aware listening tracker with a documented 50% play-counting rule, versioned reversible SQLite migrations with automatic pre-migration backups, and paused-at-position session restore.
- **Artist Profiles & Discovery:** Click any artist name to view top tracks, albums/releases, and cached popularity rankings powered by YouTube Music metadata.
- **Low-Power Gaming Mode:** Automatically pauses animations, shaders, and background UI timers when alt-tabbed or minimized so games see zero FPS drops.
- **Installer + Zero-Trace Portable `.exe`:** Available as both a standard NSIS Windows installer (`%APPDATA%\SpotiMobai`) and a zero-trace portable `.exe` (`<folder>\data\`).

---

## Standalone In-Process Audio Architecture
SpotiMobai hosts the entire multi-source audio engine, SQLite database, and CORS-safe loopback Range/206 stream proxy **directly inside Electron's main process** (zero JVM, zero child Node servers):

```text
Electron Renderer (React + PlayerStateMachine + Windows SMTC)
  └── LocalAudioEngine (48 kHz Dual-Deck Web Audio API + Device Recovery)
        ├── Deck A / Deck B (equal-power cos/sin crossfade)
        ├── Speed / Pitch Worklet / Synthetic Room Reverb
        ├── Auto-Headroom Pre-Amp -> 15-Band BiquadFilter EQ -> -1 dBTP Limiter
        ├── Perceptual Volume GainNode -> AnalyserNode (Water Wave) -> setSinkId()
        └── HTTP 206 Bounded Range Proxy <- In-Process Electron Main Engine (127.0.0.1)
              ├── Local Lossless Files (.flac / .wav / .mp3) & Disk LRU Media Cache
              ├── SQLite (better-sqlite3 N-API: library, playlists, stats, mirror cache)
              └── Multi-Source AudioSourceService
                    ├── YouTube Music / YouTube (youtubei.js in-process)
                    ├── SoundCloud (public API v2 with cached client_id auto-refresh)
                    ├── Spotify (zero-config URL/embed + optional OAuth -> YT Music mirror)
                    └── Bundled yt-dlp.exe (SHA-256 verified fallback & self-updater)
```

---

## Download
Download pre-built binaries from the [GitHub Releases](https://github.com/Sayu69420/SpotiMobai/releases) page:
- **Android:** `SpotiMobai-<version>-android.apk` (sideload on Android 8.0+, minSdk 26; signed with the debug key for sideload updates)

### Windows x64
- **Installer:** `SpotiMobai-<version>-x64.exe` (Start Menu + Desktop shortcuts, stores user data in `%APPDATA%\SpotiMobai`)
- **Portable:** `SpotiMobai-Portable-<version>.exe` (runs from any folder or USB drive, stores all data — SQLite DB, caches, and self-updated `bin/yt-dlp.exe` — in `data\` next to the executable, leaving nothing in `%APPDATA%` or Registry)
- **Checksums:** Verify downloads against `SHA256SUMS.txt` attached to each release.

---

## System Requirements
- **End Users (Pre-built Releases):** Windows 10/11 (64-bit). Zero Java and zero Node.js required.
- **Building from Source:** Windows 10/11 (64-bit), **Node.js `24`** (`.nvmrc`), and **Git**. No Java / JDK required.

---

## Build from Source (One-Command Setup)
```bash
git clone https://github.com/Sayu69420/SpotiMobai.git
cd SpotiMobai
npm install
npm run setup   # downloads pinned yt-dlp.exe (SHA-256 verified) & creates local .env
npm run dev     # starts Vite renderer & Electron desktop app with in-process audio engine
npm run dist    # builds NSIS installer + Portable .exe + SHA256SUMS.txt in dist/
```

Additional developer commands:
```bash
npm run setup -- --check  # verifies Node.js, .env, and yt-dlp.exe SHA-256 integrity
npm run typecheck         # full TypeScript verification across all workspaces
npm test                  # unit & integration test suite
npm run bench             # startup, search, stream, seek, memory & CPU benchmarks
npm run cpu-bench         # packaged-app CPU benchmark across 10 scenarios (see PROGRESS.md)
npm run stress            # 1,000-cycle Electron memory-leak stress test
```

---

## Technical Documentation

### EQ Preset Sources
SpotiMobai ships **16 audiophile 15-band EQ presets** (25 Hz – 16 kHz) organized into 3 collapsible groups (*Reference & Studio*, *Tonal & Mood*, *Genres & Speech*), defined in `packages/shared/src/constants.ts`:
- **Reference & Studio:** Flat / Reference (0 dB baseline), Harman Target (2018 over-ear preference curve), Studio Monitor (nearfield midrange neutrality), Warm / Analog (gentle low-mid shelf & 12–16 kHz tape roll-off).
- **Tonal & Mood:** V-Shape, Vocal Clarity (2–4 kHz presence lift), Bass Boost (clean sub-bass 25–100 Hz shelf), Treble Detail (6.3–16 kHz air), Late Night (ISO 226 Fletcher-Munson low-volume loudness compensation).
- **Genres & Speech:** Acoustic, Classical, Jazz, Electronic, Rock, Hip-Hop, Podcast / Spoken Word.

### Play-Counting Rule (`ListeningTracker`)
- **Time Listened** accumulates strictly while the player state machine is in `playing` state, excluding time spent paused, buffering, or skipped over by seeking.
- **Total Plays** increments **at most once per playthrough** only after real accumulated listening time reaches **>= 50%** of the track's duration (or `>= 30s` for streams).

### Artist Popularity Ranking Formula
SpotiMobai combines YouTube Music play/view counts (parsed via InnerTube metadata) with the user's local play count:
- `popularityScore = log10(viewCount + 1) * 18 + userPlays * 12` (when play/view count is available)
- Sort options whose underlying metric is unavailable for an artist are automatically hidden rather than faked.

---

## Troubleshooting
- **Playback fallback or outdated extractor (`yt-dlp.exe`):** SpotiMobai uses `youtubei.js` as its primary resolver and automatically falls back to the bundled `yt-dlp.exe` if an upstream stream returns HTTP 403/410. You can check for and apply SHA-256 verified updates anytime under **Settings → Integrations → Sources → Check / Update Audio Engine** (stored in `%APPDATA%\SpotiMobai\bin\` or `<portable>\data\bin\`).
- **Spotify keyword search vs. URL paste:** Pasting any `open.spotify.com` track, album, playlist, or artist URL works out of the box with zero configuration. To enable full Spotify keyword search and exact ISRC matching, add optional Spotify Client Credentials under **Settings → Integrations → Sources** (stored locally only).
- **Local audio proxy port conflict:** If loopback port `4789` is already in use, SpotiMobai automatically binds an available `127.0.0.1` ephemeral port and routes the renderer to it transparently.
- **Audio device unplugged / switched:** SpotiMobai monitors `devicechange` and `AudioContext` state changes and falls back automatically to the Windows default output device without stalling playback.
- **Windows SmartScreen ("Windows protected your PC"):** Unsigned open-source builds trigger SmartScreen until signed with an EV/OV code-signing certificate. Click **More info → Run anyway**, or verify the file hash against `SHA256SUMS.txt`. To sign builds in CI, provide `CSC_LINK` and `CSC_KEY_PASSWORD` secrets.

---

## Project Structure
```text
├── apps/
│   ├── kaijin/        # Multi-source audio engine, SQLite migrations & loopback Range proxy
│   └── re-zero/       # Electron shell (in-process engine host) & React/Web Audio desktop UI
├── packages/
│   └── shared/        # Shared Zod schemas, canonical track IDs, EQ presets & sanitizers
├── infra/bin/         # Git-ignored pinned yt-dlp.exe (downloaded & SHA-256 verified by setup)
├── scripts/           # setup.ts, dev.ts, prepare-dist.ts, dist.ts, bench.ts, stress-test.ts, secret-scan.ts
├── tests/memlab/      # MemLab memory-leak detection scenarios
└── .github/workflows/ # Tag-based Windows release workflow (release.yml)
```

---

## Disclaimer & License
- **Terms of Service Disclaimer:** SpotiMobai is a local media player and audio DSP client. Users are solely responsible for complying with the Terms of Service and copyright laws of any music sources or streams they configure.
- **License:** MIT — see [`LICENSE`](LICENSE) and [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
