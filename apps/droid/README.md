# SpotiMobai for Android (Rust Native Core + LIVE BG)

An Android build of SpotiMobai powered by a **native Rust core** (`libspotimobai_core.so` via JNI/NDK) hosting the loopback HTTP/206 audio proxy, concurrent HLS assembler, CORS-free HTTP relay, image fetcher, and persistent **LIVE BG** media server, paired with the Re-Zero React UI (`apps/re-zero`) and 48 kHz Web Audio 15-band EQ/DSP.

## Architecture

```text
Android Activity (Capacitor WebView)
  └─ Re-Zero renderer (React, apps/re-zero)
       ├─ MobileShell (touch UI: bottom tabs, mini player, queue & now-playing sheets)
       ├─ ThemeBackdropLayer (GPU-composited LIVE BG <video>/<img> + WCAG AA Auto Color Sync)
       └─ Mobile engine (apps/re-zero/src/mobile, TypeScript)
            ├─ YouTube / YT Music, SoundCloud, Spotify mirroring, LRCLIB lyrics
            └─ Persistence via localStorage (JSON repositories)
  └─ ReZeroNative Capacitor plugin (thin Java shell)
       ├─ RustBridge (JNI) ──▶ libspotimobai_core.so (Rust: Tokio + Axum + Reqwest/rustls)
       │    ├─ Loopback HTTP/206 audio proxy (127.0.0.1:0) + 15-min stream cache + 403/410 refresh retry
       │    ├─ Concurrent HLS (m3u8 -> m4a) assembler with 256 MB LRU disk cache
       │    ├─ Local Android SAF content:// Range/206 streaming via detached POSIX FDs
       │    ├─ CORS-free /api/fetch relay & native image data-URL fetcher
       │    ├─ Persistent LIVE BG storage (<filesDir>/live-backgrounds/) with magic-byte validation
       │    │    & HTTP 206 Range streaming (/api/bg/live/{fileName}) for MP4/WebM/GIF/WebP/PNG/JPEG
       │    └─ Live telemetry endpoint (/api/rust/health)
       └─ PlaybackService: foreground media notification + MediaSession + wake lock
```

## LIVE BG Feature

Open **Settings → Appearance → Live & Custom Background**:
- Upload looping **MP4 / WebM** videos (up to 100 MB) or animated/static **GIF / WebP / PNG / JPEG** images (up to 25 MB).
- On Android, files are imported directly from the Android system picker (`ACTION_OPEN_DOCUMENT`) into Rust native storage via a detached POSIX file descriptor — zero WebView memory bloat and no `localStorage` 5 MB limit.
- Served over HTTP 206 Range requests (`http://127.0.0.1:<port>/api/bg/live/<fileName>`) with `Access-Control-Allow-Origin: *` for seamless looping and deterministic k-means WCAG AA Auto Color Sync from sampled video frames.
- Controls include **Live Motion (LIVE BG)** toggle, **Playback Speed** (`0.25×`–`2.00×`), **Auto-Pause When Backgrounded**, Position X/Y, Zoom, Blur, and Readability Dim Scrim.

## Building the Rust Core & APK

Prerequisites:
- Rust stable (`rustup`) with Android targets:
  ```bash
  rustup target add aarch64-linux-android armv7-linux-androideabi x86_64-linux-android
  cargo install cargo-ndk --locked
  ```
- JDK 21, Android SDK (`platforms;android-37.0`, `build-tools;37.0.0`), and Android NDK (`ndk;28.2.13676358`)

Build commands:
```bash
npm install
npm run build:rust:android   # compiles libspotimobai_core.so for arm64-v8a, armeabi-v7a, x86_64
npm run build:android        # builds Rust core + React web bundle + Capacitor sync + debug APK
# APK: apps/droid/android/app/build/outputs/apk/debug/app-debug.apk
adb install -r apps/droid/android/app/build/outputs/apk/debug/app-debug.apk
```

Development in desktop browser (with full Live BG dev proxy parity):
```bash
npm run dev:mobile
# open http://127.0.0.1:5173/?mobile=1
```
