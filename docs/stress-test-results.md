# Spotibai Memory-Leak Stress Test Results

- **Date:** 2026-12-14T03:35:04.541Z
- **Total Cycles:** 1000 (sampled every 100 cycles with forced GC)
- **Status:** PASS (Flat memory trend after GC)
- **JS Heap (warm-up → final):** 9.54 MB → 9.54 MB (Δ +0.00 MB)
- **DOM Nodes (warm-up → final):** 1218 → 1620 (Δ +402)
- **CDP Event Listeners (warm-up → final):** 863 → 805 (Δ -58)
- **Max Active rAF Loops:** 0
- **Max Live AudioNodes:** 0
- **Max Lavalink JVM Heap:** N/A (isolated renderer-only run)

| Cycle | Elapsed (s) | JS Heap (MB) | DOM Nodes | CDP Listeners | Hook Listeners | rAF Loops | AudioNodes |
|------:|------------:|-------------:|----------:|--------------:|---------------:|----------:|-----------:|
| 0 | 2.7 | 9.54 | 1004 | 845 | 684 | 0 | 0 |
| 100 | 5.1 | 9.54 | 1218 | 863 | 685 | 0 | 0 |
| 200 | 8.6 | 9.54 | 1082 | 754 | 754 | 0 | 0 |
| 300 | 13.0 | 9.54 | 1252 | 764 | 1011 | 0 | 0 |
| 400 | 16.0 | 9.54 | 1455 | 789 | 1011 | 0 | 0 |
| 500 | 19.0 | 9.54 | 1631 | 805 | 1014 | 0 | 0 |
| 600 | 22.3 | 9.54 | 1818 | 823 | 1011 | 0 | 0 |
| 700 | 26.1 | 9.54 | 1065 | 756 | 1011 | 0 | 0 |
| 800 | 28.4 | 9.54 | 1246 | 774 | 1014 | 0 | 0 |
| 900 | 31.9 | 9.54 | 1433 | 784 | 1275 | 0 | 0 |
| 1000 | 35.6 | 9.54 | 1620 | 805 | 1275 | 0 | 0 |
