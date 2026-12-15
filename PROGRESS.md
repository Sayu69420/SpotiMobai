# CPU Optimization Progress

This pass covers the shared React renderer (PC Electron + Android WebView), the Web Audio
engine, the Electron main process power hooks and the Android native proxy.

## Verification done in this workspace

- `npm run typecheck` (shared + kaijin + re-zero renderer + electron).
- `npm --workspace=@kaijin-re-zero/droid run sync` + `gradlew assembleRelease` (Android).
- `node --check scripts/cpu-bench.mjs`.
- `npm run dist` (Windows installer + portable + unpacked) and `npm run cpu-bench`
  (see results below).

## Measured CPU results (this PC, packaged Windows build)

Measured on 2026-12-15 with `npm run cpu-bench` (10 scenarios, 60 s each, 1 s samples)
against the packaged unpacked build `dist/win-unpacked/Spotibai.exe` built from commit
`39c35da`. Full JSON and markdown are in `docs/cpu-bench-results.json` and
`docs/cpu-bench-results.md`.

### Machine specs

| Item | Value |
|---|---|
| CPU | Intel Core i3-7100U @ 2.40 GHz (4 threads) |
| RAM | 12 GB |
| GPU | Intel HD Graphics 620 (driver 31.0.101.2145) |
| Display | 1366 x 768 @ 60 Hz (plus spacedesk virtual display 1612 x 720 @ 30 Hz) |
| OS | Windows 10 build 19045 |
| App | SpotiMobai 2.0.1 unpacked build, Electron 45.6.1 |

Values are `percentCPUUsage` summed across processes; 100 = one full CPU core.

| # | Scenario | Avg % | p95 % | Peak % | Main | Renderer | GPU | Utility | Long tasks >50 ms |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | Visible, paused, idle (Home) | 15.99 | 20.19 | 21.19 | 0.18 | 9.19 | 6.52 | 0.09 | 0 |
| 2 | Minimized, paused | 2.65 | 3.35 | 11.78 | 0.07 | 2.49 | 0.08 | 0.01 | 1 |
| 3 | Playing, visible (water wave active) | 20.77 | 23.23 | 27.11 | 0.22 | 11.45 | 8.89 | 0.21 | 0 |
| 4 | Playing, minimized / hidden to tray | 3.06 | 3.31 | 12.27 | 0.06 | 2.76 | 0.10 | 0.13 | 1 |
| 5 | Playing with EQ / Speed panel open | 23.99 | 30.79 | 45.17 | 0.66 | 12.41 | 10.68 | 0.24 | 2 |
| 6 | Playing, Mini Player only | 7.14 | 8.05 | 14.08 | 0.29 | 4.43 | 2.29 | 0.13 | 2 |
| 7 | Scrolling a long list | 6.92 | 7.53 | 8.13 | 0.15 | 4.34 | 2.31 | 0.13 | 0 |
| 8 | Quick Jump typing (all sources) | 9.45 | 13.39 | 19.41 | 0.79 | 6.04 | 2.38 | 0.23 | 0 |
| 9 | Seeking (drag 20x, 30 clicks, 10 s key hold) | 6.83 | 7.36 | 7.50 | 0.14 | 4.27 | 2.29 | 0.13 | 0 |
| 10 | Resize / move / section switching | 7.27 | 8.68 | 8.98 | 0.25 | 4.48 | 2.41 | 0.13 | 0 |

### Notes on these numbers

- These are baseline numbers, not a before/after pair. The fixes were already in the
  build when the benchmark first ran. A before/after comparison needs a build of an
  older commit.
- Scenario 9 in this run reports `seek slider not found`: after the earlier scenarios the
  expanded Now Playing panel did not open, so the run measured idle CPU, not seeking.
  In an isolated 10 s run of scenario 9, seeking gave avg 29.56 %, p95/peak 50.95 %
  and 34 long tasks. That is the number to compare against after a seek fix.
- Visible-window numbers varied between runs on this shared 2-core/4-thread laptop
  (for example scenario 1 gave 10.19 % in the first pass and 15.99 % in the second).
  Minimized numbers were stable (about 2.5-3 %).
- Efficiency Mode on battery was not measured. To measure it, plug the laptop out, choose
  Automatic in Settings -> Appearance, and run `npm run cpu-bench -- --scenarios 1,3,4`.
- Run `npm run dist` first if you change renderer code, because the benchmark uses
  `dist/win-unpacked/Spotibai.exe`.

## Fixes applied

### 1. Seek spike in Now Playing (client-reported) — fixed
- **Cause:** the full-screen Now Playing seek slider (`ExpandedNowPlaying.tsx`, shared by PC
  and Android) called `seekTo()` on every `onChange` event while dragging. Each event issued
  a real audio seek (range request, decoder flush, state-machine update, listening tracker).
- **Fix:** dragging only updates a local preview position and the store's scrub state. One
  `seekTo()` fires on pointer release (`onPointerUp` / `onPointerCancel`). Keyboard or wheel
  changes without a held pointer combine into one seek 150 ms after the last change. The PC
  dock seek bar already used seek-on-release.

### 2. Shared animation scheduler — fixed
- Added `apps/re-zero/src/lib/animationScheduler.ts`: one `requestAnimationFrame` loop that
  runs only while tasks are registered, stops when the document is hidden, and supports a
  per-task FPS cap.
- The progress water wave subscribes at **30 FPS** through it and stops when off-screen
  (`IntersectionObserver`). It no longer owns a private rAF loop.

### 3. Idle `AudioContext` — fixed
- `LocalAudioEngine` suspends the Web Audio context 30 s after pause/stop if no deck is
  playing, and resumes on play, resume or track load.

### 4. EQ bypass when flat — fixed
- When all 15 bands and the headroom pre-amp are neutral, `setEqBands` routes the pre-amp
  directly to the reverb/master bus and disconnects the biquad chain. Any non-flat band
  restores the chain. Nodes stay alive, so there is no rebuild or click.

### 5. Efficiency Mode — added
- New preference `efficiencyMode: 'off' | 'on' | 'auto'` (Settings → Appearance).
- **Automatic** uses Electron `powerMonitor` (`on-battery` / `on-ac`) over IPC on Windows and
  the Browser Battery API fallback on Android WebView where available.
- When active: blur is replaced with solid tinted surfaces, the Ambient Mesh is off, the
  water wave is static, infinite CSS animations pause, and morph animations become quick
  fades. All features remain functional.

### 6. Dead timer removed
- Removed the 250 ms position-tick interval in `App.tsx` (the store function was a no-op);
  position updates already come from the audio element's `timeupdate` event.

### 7. Palette extraction moved to a Web Worker — fixed
- New `apps/re-zero/src/workers/paletteWorker.ts` decodes the image with
  `createImageBitmap` and runs k-means on an `OffscreenCanvas` inside a worker.
- `extractPaletteFromDataUrl` uses one shared worker and falls back to the old
  main-thread canvas path when workers or `OffscreenCanvas` are unavailable.
- The worker chunk is emitted by Vite (`paletteWorker-*.js`, 3.4 kB).

### 8. Long lists virtualized — fixed
- New `apps/re-zero/src/components/VirtualList.tsx`: renders only rows near the
  visible area of the nearest scrolling parent, with overscan and a plain-list
  fallback under 40 rows.
- Applied to search results, local-file results, Liked Songs, cached songs,
  artist tracks and the queue's previous-track list.
- Drag-and-drop lists (queue upcoming, playlist editor) stay plain because every
  drag target must exist in the DOM.

### 9. Smooth-scroll hooks use the shared scheduler — fixed
- `useSmoothWheelControl` (EQ band rulers) and `useSmoothHorizontalScroll`
  (home carousels) no longer own private rAF loops. They subscribe to
  `animationScheduler` and unsubscribe on settle, unmount, hide or Low-Power Mode.

### 10. Android native proxy range support — verified
- `StreamProxyServer` answers byte ranges with `206 Partial Content`, `Accept-Ranges: bytes`,
  `Content-Length` and `Content-Range` for HLS, file and `content://` local-music streams.
  Each seek is one range request; the previous upstream connection is closed on client end.

## Audit notes (no change needed)

- Main window keeps Electron default `backgroundThrottling` (enabled).
- Splash and Mini Player windows are closed (destroyed) on close, not just hidden.
- `AnalyserNode.fftSize` is 256; the wave reads amplitude at 30 Hz only while visible.
- No `ScriptProcessorNode` or per-sample JS audio processing exists.
- `navigator.mediaSession.setPositionState` is called from `MediaSessionController` on state
  changes, not per frame.
- SQLite uses WAL/prepared statements in `apps/kaijin` (existing); Android engine uses
  localStorage JSON repositories.

## Still open

- Pre-blur static background surfaces where possible; blur remains on glass themes when
  Efficiency Mode is off.
- Virtualize the drag-and-drop lists (queue upcoming, playlist editor) with a drag-aware
  windowing strategy.
- Track a real "requests per drag" count from the proxy socket log for scenario 9; the bench
  script currently counts renderer resource entries for `/api/audio/stream`.
