# SpotiMobai for Android

An Android build of SpotiMobai. It runs the same React renderer as the desktop app inside a
[Capacitor](https://capacitorjs.com) WebView, with the audio engine running in-process in
TypeScript and a small native layer for streaming and media controls.

## Architecture

```text
Android Activity (WebView)
  └─ Re-Zero renderer (React, apps/re-zero)
       └─ MobileShell (touch UI: bottom tabs, mini player, queue & now-playing sheets)
       └─ Mobile engine (apps/re-zero/src/mobile, TypeScript, runs in the WebView)
            ├─ YouTube / YT Music (InnerTube + HTML), SoundCloud, Spotify mirroring
            ├─ Playlists, favorites, history, stats, lyrics (LRCLIB), discovery, artists
            └─ Persistence via localStorage (JSON repositories)
  └─ ReZeroNative Capacitor plugin (Kotlin/Java, apps/droid/android/.../com/SpotiMobai/mobile)
       ├─ Loopback HTTP audio proxy (127.0.0.1) → Range/206 streaming, HLS → m4a assembly
       ├─ CORS-free `/api/fetch` relay for provider HTTP calls
       ├─ PlaybackService: foreground media notification + MediaSession + wake lock
       └─ Image fetch (data URLs), external links, back-button bridge
```

Why a loopback proxy? The WebView cannot play cross-origin audio streams directly (CORS and
opaque redirects), and provider APIs do not send permissive CORS headers. The native proxy is not
CORS-constrained, mirrors the desktop Kaijin bridge's `/api/audio/stream` contract, and lets the
existing renderer/player code work unchanged. Stream URLs are resolved on demand by the WebView
engine (native calls `window.__reZeroResolveStream(...)` and waits for the resolved stream).

## Development (no Android device required)

The mobile runtime can run in a desktop browser against a Vite dev middleware that emulates the
native proxy (audio streaming, HLS assembly, `/api/fetch` relay, SSE-based resolution):

```bash
npm install
npm run dev:mobile        # Vite on http://127.0.0.1:5173
# open http://127.0.0.1:5173/?mobile=1 in Edge/Chrome
npm run test:mobile       # headless Playwright smoke test (search, playback, navigation)
npm run icons:android     # regenerate launcher icons + splash screens from the brand mark
```

`?mobile=1` (sticky per tab) forces the mobile shell in a browser; the native app detects the
Capacitor bridge automatically.

## Building the APK

Prerequisites:

- JDK 21
- Android SDK with `platforms;android-37.0` and `build-tools;37.0.0`
  (Capacitor 9 targets API 37; these are currently in the SDK **canary channel**:
  `sdkmanager --channel=3 --install "platforms;android-37.0" "build-tools;37.0.0"`).
  If you only have API 36, set `compileSdkVersion = 36` in
  `android/variables.gradle` and downgrade `androidx.core` in the same file to a 36-compatible
  version.
- `ANDROID_HOME` (or `ANDROID_SDK_ROOT`) pointing at the SDK

```bash
export ANDROID_HOME=/path/to/Android/Sdk   # Windows: $env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk"
npm run build:android
# APK: apps/droid/android/app/build/outputs/apk/debug/app-debug.apk
adb install -r apps/droid/android/app/build/outputs/apk/debug/app-debug.apk
```

Release builds: open `apps/droid/android` in Android Studio and use *Generate Signed Bundle / APK*,
or run `gradlew.bat assembleRelease` with your own signing config.

## Android-specific notes

- **Playback continues in the background** through a foreground `mediaPlayback` service; the
  notification/lock screen/Bluetooth controls drive the WebView player. Android 13+ asks for the
  notification permission on first launch.
- **No yt-dlp** on Android: YouTube streams come from the InnerTube/HTML fast path, SoundCloud from
  its public API, and Spotify links are mirrored via YouTube Music. If a track can only be played
  through yt-dlp it will fail with a resolve error instead of falling back.
- **Local music:** use **Search → Local PC → Choose Folder** to pick a folder with Android's system picker. The app scans MP3, FLAC, WAV and OGG files and streams them from the picked folder (title/artist/album/duration are read from tags; embedded cover art is not extracted).
- **Audio controls:** the Now Playing screen has an **EQ** button (15-band equalizer, presets, Speed & FX, DSP presets) and a volume slider with mute. **Quick Jump** is available from the search button in the mobile header. Custom background upload works in **Settings → Appearance**.
- Desktop-only settings (global hotkeys, tray, LAN remote, Windows mini player window, opening the
  cache folder) are hidden on mobile; everything else (appearance, playback, sources, Spotify
  credentials, cache, diagnostics, about) is shared with the desktop UI.
- Cleartext HTTP is enabled for the loopback proxy and the WebView's local server; the app only
  talks to `127.0.0.1`/`localhost` and public music APIs over HTTPS.
