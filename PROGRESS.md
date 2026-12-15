# CPU Optimization Progress

This pass targets the shared React renderer (PC Electron + Android WebView) and the
Android native audio proxy. The client-reported spike was **seeking on the progress bar**.

## How this was checked

- Code-level profiling by reading the hot paths (seek handlers, player store, water-wave
  loop, `AudioContext` lifecycle, native proxy).
- `tsc --noEmit` for the renderer, plus `npm --workspace=@kaijin-re-zero/droid run sync`
  and `gradlew assembleRelease` for the Android package.
- **Not done here:** packaged-app CPU profiling with `app.getAppMetrics()`, a 60 s
  per-scenario CPU bench, and Windows power-saver runs. Those need a packaged Windows
  build and the reference machine; numbers must be recorded before/after on that machine.

## Findings and fixes

### 1. Seek spike in Now Playing (client-reported) — fixed
- **Cause:** the full-screen Now Playing seek slider (`ExpandedNowPlaying.tsx`, shared by
  PC and Android) called `seekTo()` on every `onChange` event while dragging. Each event
  issued a real audio seek (range request, decoder flush, state-machine update, listening
  tracker / persistence work).
- **Fix:** dragging now only updates a local preview position and the store's scrub state
  (`setScrubbing`), which moves the handle, fill and time label. One `seekTo()` fires on
  pointer release (`onPointerUp` / `onPointerCancel`). Keyboard or wheel changes without a
  held pointer combine into one seek 150 ms after the last change. The desktop dock seek
  bar already used seek-on-release.

### 2. Water-wave animation loop — fixed
- **Cause:** `ProgressWaterWave.tsx` ran a `requestAnimationFrame` loop at the display
  refresh rate (60/120 Hz), reading the `AnalyserNode` and drawing two wave paths plus a
  gradient on every frame, even when the canvas was scrolled out of view.
- **Fix:** the loop is capped to 30 FPS (frame timestamps below 33 ms skip the draw and
  amplitude read). An `IntersectionObserver` stops the loop while the canvas is off-screen.
  The existing `visibilitychange`, low-power, performance and reduced-motion gates stay.

### 3. Idle `AudioContext` — fixed
- **Cause:** the Web Audio graph stayed `running` while paused, keeping the audio thread
  active.
- **Fix:** `LocalAudioEngine` suspends the context 30 s after a pause or stop if no deck is
  playing. Resume, play and track load clear the timer and resume the context if it is
  suspended.

### 4. Native Android proxy range support — verified
- `StreamProxyServer` already answers byte ranges with `206 Partial Content`,
  `Accept-Ranges: bytes`, `Content-Length` and `Content-Range` for HLS, file and the new
  `content://` local-music streams. Each seek opens one range request and the previous
  upstream connection is closed when its client socket ends.

## Remaining gaps (not changed in this pass)

- No packaged-app CPU benchmark script (`npm run cpu-bench`) or recorded before/after
  numbers yet. Add it on the Windows reference machine.
- EQ bypass when all bands are flat: the graph still routes through the 15 biquad nodes.
  Needs a safe rewiring path tested for clicks before changing.
- Efficiency Mode setting (Off / On / Automatic with battery detection) is not added.
- Virtualization for very long lists, blur/backdrop reduction, and moving palette
  extraction to a worker are still open.
- Android-only `content://` seek performance was not measured on a device.
