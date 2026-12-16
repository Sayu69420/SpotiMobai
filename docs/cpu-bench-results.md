# Spotibai CPU benchmark report

- Date: 2026-12-16T05:42:01.596Z
- App: C:\Users\Admin\Documents\Modified Linux\Spotibai\dist\win-unpacked\Spotibai.exe
- Duration per scenario: 60s
- Machine: Intel(R) Core(TM) i3-7100U CPU @ 2.40GHz (4 cores), 12 GB RAM, Windows_NT 10.0.19045, Node v26.14.0

Values are `percentCPUUsage` summed across processes (100 = one full CPU core).

| # | Scenario | Avg total | p95 total | Peak total | Main | Renderer | GPU | Utility | Long tasks >50ms | Ran |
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
