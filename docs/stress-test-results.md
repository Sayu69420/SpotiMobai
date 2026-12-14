# Spotibai Memory-Leak & Process Stress Test Results

- **Date:** 2026-12-14T22:44:28.592Z
- **Total Cycles:** 1000 (sampled every 100 cycles with forced GC)
- **Status:** PASS (Flat memory trend after GC, 0 leaked processes)
- **JS Heap (warm-up → final):** 9.54 MB → 9.54 MB (Δ +0.00 MB)
- **DOM Nodes (warm-up → final):** 1125 → 1176 (Δ +51)
- **CDP Event Listeners (warm-up → final):** 469 → 473 (Δ +4)
- **Max Active rAF Loops:** 0
- **Max Live AudioNodes:** 0
- **Leaked `yt-dlp.exe` Processes:** 0 in-app / 0 OS (peak 1)
- **OS `java.exe` Processes:** 0 (zero Java runtime)

| Cycle | Elapsed (s) | JS Heap (MB) | DOM Nodes | CDP Listeners | Hook Listeners | rAF Loops | AudioNodes | yt-dlp |
|------:|------------:|-------------:|----------:|--------------:|---------------:|----------:|-----------:|-------:|
| 0 | 3.3 | 9.54 | 250 | 361 | 322 | 0 | 0 | 1/0 |
| 100 | 7.1 | 9.54 | 1125 | 469 | 334 | 0 | 0 | 0/0 |
| 200 | 10.9 | 9.54 | 1147 | 473 | 343 | 0 | 0 | 0/0 |
| 300 | 15.2 | 9.54 | 1176 | 474 | 361 | 0 | 0 | 0/0 |
| 400 | 18.8 | 9.54 | 1176 | 474 | 364 | 0 | 0 | 0/0 |
| 500 | 22.4 | 9.54 | 1154 | 471 | 369 | 0 | 0 | 0/0 |
| 600 | 26.6 | 9.54 | 1176 | 474 | 389 | 0 | 0 | 0/0 |
| 700 | 30.2 | 9.54 | 1176 | 474 | 392 | 0 | 0 | 0/0 |
| 800 | 33.8 | 9.54 | 1154 | 473 | 398 | 0 | 0 | 0/0 |
| 900 | 38.1 | 9.54 | 1176 | 472 | 418 | 0 | 0 | 0/0 |
| 1000 | 41.7 | 9.54 | 1176 | 473 | 423 | 0 | 0 | 0/0 |
