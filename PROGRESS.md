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

Measured on 2026-12-16 with `npm run cpu-bench` (10 scenarios, 60 s each, 1 s samples)
against the packaged unpacked build `dist/win-unpacked/Spotibai.exe` built from commit
`17ccebb` plus the idle fix in `AmbientMesh.tsx` / `globals.css`. Full JSON and markdown
are in `docs/cpu-bench-results.json` and `docs/cpu-bench-results.md`.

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

| # | Scenario | Avg % | p95 % | Peak % | Main | Renderer | GPU | Utility | Long tasks >50 ms | Ran |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---|
| 1 | Visible, paused, idle (Home) | 6.97 | 8.86 | 9.85 | 0.15 | 6.41 | 0.36 | 0.06 | 0 | - |
| 2 | Minimized, paused | 2.61 | 2.86 | 8.18 | 0.06 | 2.52 | 0.02 | 0.01 | 1 | - |
| 3 | Playing, visible (water wave active) | 4.19 | 5.97 | 23.19 | 0.61 | 3.16 | 0.25 | 0.16 | 1 | played |
| 4 | Playing, minimized / hidden to tray | 3.26 | 3.6 | 14.63 | 0.07 | 2.94 | 0.11 | 0.13 | 1 | played |
| 5 | Playing with EQ / Speed panel open | 16.69 | 29.88 | 32.16 | 0.26 | 10.55 | 5.69 | 0.19 | 3 | played |
| 6 | Playing, Mini Player only | 8.39 | 8.86 | 17.8 | 0.17 | 5.07 | 3.02 | 0.13 | 1 | played |
| 7 | Scrolling a long list | 33.73 | 37.07 | 38.28 | 0.5 | 16.16 | 16.81 | 0.26 | 0 | - |
| 8 | Quick Jump typing (all sources) | 30.66 | 44.25 | 47.1 | 1.61 | 14.28 | 14.15 | 0.63 | 40 | - |
| 9 | Seeking (drag 20x, 30 clicks, 10 s key hold) | 34.33 | 41.2 | 49.3 | 0.32 | 18.86 | 14.9 | 0.25 | 72 | played, sought |
| 10 | Resize / move / section switching | 27.97 | 39.31 | 42.58 | 1.11 | 14.9 | 11.68 | 0.28 | 22 | - |

### Notes on these numbers

- Scenario 9 now opens the expanded player and really seeks: the bench confirms a track
  played and that the audio element received seek writes (`currentTime`). This run did
  72 renderer long tasks and peaked at 49.3 % during the drag/click burst.
- The `Ran` column and the report notes say when a scenario did not play or seek. In
  this run every playback scenario played and scenario 9 sought.
- Visible-window numbers still vary on this shared laptop. Scenario 1 idle gave 2.66 %
  (p95 4.45, GPU 0.04) in one full run, 6.97 % (GPU 0.36) in the listed run, and 3.26 %
  in a 12 s check. Before fix 11, idle gave 15.99 % (GPU 6.52). The GPU idle cost is
  now under 0.5 % in all runs.
- Scenario 7 (scrolling) is higher than the older report (33.73 % vs 6.92 %). The older
  full run was affected by leftover mini/window state from earlier scenarios; the
  current script resets window state before each scenario, so these numbers are real
  visible-window numbers.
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

### 10. Bench fixes — done
- Scenario 9 now resets mini mode and overlays before setup, retries opening the expanded
  player, and checks that a track is playing and that audio seeks really happened.
- Scenarios 3-6 and 9 are checked for active playback; the report adds a `Ran` column and
  notes when a scenario did not play or did not seek.
- The held ArrowRight part of scenario 9 now sends repeated key presses for about 9 s.

### 11. Idle Ambient Mesh animation — fixed
- **Evidence:** CDP sampling on the packaged app (paused on Home) showed 18.16 % total
  idle CPU, of which GPU was 11.55 % and renderer 6.27 %. The renderer JS profile was
  96 % idle; all three CSS animations running were `rz-orb-float-1/2/3`. Hiding the orb
  layer from the same session dropped total CPU to 2.63 % (GPU 0.09 %). Stopping all CSS
  animations gave 3.69 %.
- **Cause:** `AmbientMesh` animated three huge `blur-[88px]` orb layers with infinite
  transforms, which forced the compositor to re-blur those layers every frame while idle.
- **Fix:** orbs are now static gradients with no `filter: blur()`, and the orb keyframes
  and classes were removed from `globals.css`. The palette crossfade on track change stays.
  Shared by PC and Android.
- **Result:** idle GPU use dropped from 6.52 % to 0.04-0.36 %; idle total dropped from
  15.99 % to 2.66-6.97 % across runs.

### 12. Android native proxy range support — verified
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
- The bench now counts real audio seek writes for scenario 9; a per-drag request count from
  the proxy socket log is still not recorded.
