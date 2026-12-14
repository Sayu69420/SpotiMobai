# Spotibai

**Spotibai** is a standalone, minimalist Windows desktop music player built with Electron, React, TypeScript, Web Audio API, SQLite, and a bundled local **Lavalink v4** track resolver.

---

## Key Features
- **Standalone Zero-Dependency Windows App:** Runs 100% locally with a bundled `jlink`-trimmed Eclipse Temurin JRE 21, Lavalink v4 JAR, and self-contained local bridge — no Node.js or Java pre-installation required.
- **Audiophile 48 kHz Dual-Deck Web Audio Engine:** Spotify-style `0–12s` equal-power crossfade, 15-band EQ with 16 documented audiophile presets in collapsible groups, pop-free gain ramping, automatic anti-clipping pre-amp headroom + `-1 dBTP` soft-knee limiter, LUFS loudness normalization, Speed/Pitch/Room-Reverb studio, and Windows output device picker (`setSinkId`).
- **Fluid Liquid Morph UI:** GPU-composited Liquid Morph transitions across views, Speed ↔ EQ panels, and Settings sections; audio-reactive Canvas water-wave progress bar; custom right-click song context menu; 7 procedural surface textures; and custom background uploads with deterministic k-means WCAG AA (`>= 4.5:1`) auto color sync.
- **Accurate Listening Stats & Crash-Safe Session Persistence:** Pause/buffer/seek-aware listening tracker with a documented 50% play-counting rule, versioned reversible SQLite migrations with automatic pre-migration backups, and paused-at-position session restore.
- **Artist Profiles & Discovery:** Click any artist name to view top tracks, albums, and cached popularity rankings.
- **Low-Power Gaming Mode:** Automatically pauses animations, shaders, and background UI timers when alt-tabbed or minimized so games see zero FPS drops.
- **Installer + Zero-Trace Portable `.exe`:** Available as both a standard NSIS Windows installer (`%APPDATA%\Spotibai`) and a zero-trace portable `.exe` (`<folder>\data\`).

---

## Standalone Audio Architecture
Spotibai uses **Lavalink v4 strictly as a local loopback (`127.0.0.1`) REST track search/resolution engine** (with a per-install random password and `-Xms128m -Xmx512m` heap limit):

```
Electron Renderer (React + PlayerStateMachine)
  └── LocalAudioEngine (48 kHz Dual-Deck Web Audio API)
        ├── Deck A / Deck B (equal-power cos/sin crossfade)
        ├── Speed / Pitch Worklet / Synthetic Room Reverb
        ├── Auto-Headroom Pre-Amp -> 15-Band BiquadFilter EQ -> -1 dBTP Limiter
        ├── Perceptual Volume GainNode -> AnalyserNode (Water Wave) -> setSinkId()
        └── HTTP 206 Bounded Stream <- Local Fastify Bridge (127.0.0.1:4789)
              ├── Local Lossless Files (.flac / .wav / .mp3)
              ├── Local Disk LRU Media Cache
              └── Lavalink v4 REST (127.0.0.1:2333, bundled jlink JRE 21)
```

---

## Download (Windows x64)
Download pre-built Windows binaries from the [GitHub Releases](https://github.com/jikuxtoku/Spotibai/releases) page:
- **Installer:** `Spotibai-<version>-x64.exe` (Start Menu + Desktop shortcuts, stores user data in `%APPDATA%\Spotibai`)
- **Portable:** `Spotibai-Portable-<version>.exe` (runs from any folder or USB drive, stores all data in `data\` next to the executable, leaves nothing in `%APPDATA%` or Registry)
- **Checksums:** Verify downloads against `SHA256SUMS.txt` attached to each release.

---

## System Requirements
- **End Users (Pre-built Releases):** Windows 10/11 (64-bit). No Node.js or Java required.
- **Building from Source:** Windows 10/11 (64-bit), **Node.js `>= 22.12.0`** (`.nvmrc`), and **Git**.

---

## Build from Source (One-Command Setup)
```bash
git clone https://github.com/jikuxtoku/Spotibai.git
cd Spotibai
npm install
npm run setup   # downloads pinned Lavalink v4 + builds trimmed JRE 21 with SHA-256 verification
npm run dev     # starts Lavalink, local backend bridge, and Electron desktop app
npm run dist    # builds NSIS installer + Portable .exe + SHA256SUMS.txt in dist/
```

---

## Technical Documentation

### EQ Preset Sources
Spotibai ships **16 audiophile 15-band EQ presets** (25 Hz – 16 kHz) organized into 3 collapsible groups (*Reference & Studio*, *Tonal & Mood*, *Genres & Speech*), defined in `packages/shared/src/constants.ts`:
- **Reference & Studio:** Flat / Reference (0 dB baseline), Harman Target (2018 over-ear preference curve), Studio Monitor (nearfield midrange neutrality), Warm / Analog (gentle low-mid shelf & 12–16 kHz tape roll-off).
- **Tonal & Mood:** V-Shape, Vocal Clarity (2–4 kHz presence lift), Bass Boost (clean sub-bass 25–100 Hz shelf), Treble Detail (6.3–16 kHz air), Late Night (ISO 226 Fletcher-Munson low-volume loudness compensation).
- **Genres & Speech:** Acoustic, Classical, Jazz, Electronic, Rock, Hip-Hop, Podcast / Spoken Word.

### Play-Counting Rule (`ListeningTracker`)
- **Time Listened** accumulates strictly while the player state machine is in `playing` state, excluding time spent paused, buffering, or skipped over by seeking.
- **Total Plays** increments **at most once per playthrough** only after real accumulated listening time reaches **>= 50%** of the track's duration (or `>= 30s` for streams).

### Artist Popularity Ranking Formula
Lavalink does not expose native popularity scores. Spotibai combines available YouTube view counts (parsed via InnerTube metadata) with the user's local play count:
- `popularityScore = log10(viewCount + 1) * 18 + userPlays * 12` (when view count is available)
- Sort options whose underlying metric is unavailable for an artist are automatically hidden rather than faked.

---

## Troubleshooting
- **Port 2333 already in use:** Spotibai automatically detects loopback port conflicts and falls back to the next available loopback port (`2334–2353` or ephemeral). You can also inspect the active port in **Settings → Diagnostics**.
- **Windows SmartScreen ("Windows protected your PC"):** Unsigned open-source builds trigger SmartScreen until signed with an EV/OV code-signing certificate. Click **More info → Run anyway**, or verify the file hash against `SHA256SUMS.txt`. To sign builds in CI, provide `CSC_LINK` and `CSC_KEY_PASSWORD` secrets.

---

## Project Structure
```text
├── apps/
│   ├── kaijin/        # Local Fastify/Socket.io bridge, SQLite migrations & Lavalink REST client
│   └── re-zero/       # Electron shell & React/TypeScript/Web Audio desktop UI
├── packages/
│   └── shared/        # Shared Zod schemas, audiophile EQ presets & metadata sanitizers
├── infra/lavalink/    # Lavalink v4 config (application.yml) & checksum-verified launcher
├── scripts/           # setup.ts, build-jre.ts, dev.ts, prepare-dist.ts, dist.ts, stress-test.ts
├── tests/memlab/      # MemLab memory-leak detection scenarios
└── .github/workflows/ # Tag-based Windows release workflow (release.yml)
```

---

## Disclaimer & License
- **Terms of Service Disclaimer:** Spotibai is a local media player and audio DSP client. Users are solely responsible for complying with the Terms of Service and copyright laws of any music sources or streams they configure.
- **License:** MIT — see [`LICENSE`](LICENSE) and [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
