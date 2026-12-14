# Spotibai Audio Engine Benchmark Results

- **Date:** 2026-12-14T22:40:05.040Z
- **Platform:** win32 x64 (10.0.26300)
- **Runtime:** Node v24.23.0 · Electron 45.6.1 (In-Process `youtubei.js` + Bundled `yt-dlp.exe`, Zero Java/Lavalink)
- **Orphan Process Check:** `java.exe` = 0, `yt-dlp.exe` = 0

## Summary Table (All 12 Metrics)

| # | Metric | Target | Measured (p50 / p95 / max) | Status |
|--:|---|---|---|---|
| 1 | **Cold Startup Time** (launch → visible & ready) | < 2.0s p50 / < 3.0s p95 | 947.4ms / 999.4ms / 1010.1ms (n=10) (engine: 74.5ms / 142.6ms / 166ms (n=10)) | PASS |
| 2 | **Search Latency (YT Music)** | < 500ms p50 / < 900ms p95 | 323.2ms / 355.3ms / 368.4ms (n=20) | PASS |
| 3a | **Search Latency (SoundCloud)** | < 1.2s p95 | 439.7ms / 622.3ms / 639.8ms (n=10) | PASS |
| 3b | **Spotify URL Resolve (Zero-Config)** | < 1.2s p95 | 300.8ms / 1984.5ms / 2992.7ms (n=10) | MISS |
| 3c | **`All` Parallel Fan-Out** | < 500ms first / < 1.2s p95 | First: 315.8ms / 418.8ms / 427.5ms (n=10) · Merged: 387.2ms / 534.1ms / 566.5ms (n=10) | MISS |
| 4 | **Time-to-First-Audio (Primary `youtubei.js`)** | < 1.2s p50 / < 2.2s p95 | 395.1ms / 1612.5ms / 2124.3ms (n=18) | PASS |
| 5 | **Time-to-First-Audio (Forced `yt-dlp.exe` Fallback)** | < 3.5s p95 | 2755ms / 5762.5ms / 7016.9ms (n=7) (active after: 0) | MISS |
| 6 | **Pre-Resolved Queue Skip** | < 250ms p50 | 21.9ms / 142.6ms / 151.4ms (n=13) | PASS |
| 7 | **Seek Latency (Range Proxy HTTP 206)** | < 300ms p50 | 1.4ms / 2.4ms / 2.6ms (n=15) | PASS |
| 8 | **Artist Profile Load (Cold vs Cached)** | < 1.0s cold / < 50ms cached | Cold: 516.4ms / 609ms / 625ms (n=10) · Cached: 1.3ms / 5.2ms / 5.6ms (n=10) | PASS |
| 9 | **Idle Memory Footprint (`app.getAppMetrics()` + Private WS)** | < 220 MB total | 177.6 MB private working set (461.8 MB shared WS across 4 procs) | PASS |
| 10 | **Idle CPU (Minimized/Paused 30s)** | < 1% CPU | avg 0.1% / p95 0.3% / max 0.8% | PASS |
| 11 | **Splash Animation Smoothness** | Steady 60 FPS | 161.3 FPS (frame: 5.6ms / 5.7ms / 33.4ms (n=138)) | PASS |
| 12 | **Package Size Delta (vs 248.6 / 232.1 MB Lavalink)** | Smaller installer & portable | NSIS 144.78 MB (-103.82 MB, -41.8%) | Portable 132.15 MB (-99.95 MB, -43.1%) | PASS |

## Idle Memory Breakdown (`app.getAppMetrics()` + Windows Private Working Set)

| Process Type | Service | PID | Private WS (MB) | Shared WS (MB) |
|---|---|---:|---:|---:|
| Browser | — | 19308 | 74.7 | 158.8 |
| GPU | GPU | 3404 | 48.5 | 127.3 |
| Utility | network.mojom.NetworkService | 12540 | 7.4 | 56.5 |
| Tab | — | 11476 | 47.0 | 119.3 |

