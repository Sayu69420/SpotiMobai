# CPU Optimization Progress

This pass covers the shared React renderer (PC Electron + Android WebView), the Web Audio
engine, the Electron main process power hooks and the Android native proxy.

## Verification done in this workspace

- `npm run typecheck` (shared + kaijin + re-zero renderer + electron).
- `npm --workspace=@kaijin-re-zero/droid run sync` + `gradlew assembleRelease` (Android).
- `node --check scripts/cpu-bench.mjs`.

## Not measured here (needs the packaged Windows build on the reference machine)

This workspace has no packaged Windows installer/unpacked build and no reference laptop
profile, so no before/after CPU percentages are recorded. Run:

```bash
npm run dist                 # build the production installer + win-unpacked
npm run cpu-bench            # 10 scenarios, 60 s each, writes docs/cpu-bench-results.{json,md}
```

Then run scenarios 1, 3 and 4 again with Windows power-saver mode on. The script samples
`app.getAppMetrics()` once per second and reports average, p95 and peak CPU per process
type plus renderer long tasks over 50 ms.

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

- Record before/after numbers with `npm run cpu-bench` on the reference machine and add the
  machine specs (CPU, RAM, GPU, refresh rate, Windows version) to this file.
- Pre-blur static background surfaces where possible; blur remains on glass themes when
  Efficiency Mode is off.
- Virtualize the drag-and-drop lists (queue upcoming, playlist editor) with a drag-aware
  windowing strategy.
- Track a real "requests per drag" count from the proxy socket log for scenario 9; the bench
  script currently counts renderer resource entries for `/api/audio/stream`.
