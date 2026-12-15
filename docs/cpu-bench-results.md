# Spotibai CPU benchmark report

- Date: 2026-12-15T17:43:19.869Z
- App: C:\Users\Admin\Documents\Modified Linux\Spotibai\dist\win-unpacked\Spotibai.exe
- Duration per scenario: 60s
- Machine: Intel(R) Core(TM) i3-7100U CPU @ 2.40GHz (4 cores), 12 GB RAM, Windows_NT 10.0.19045, Node v26.14.0

Values are `percentCPUUsage` summed across processes (100 = one full CPU core).

| # | Scenario | Avg total | p95 total | Peak total | Main | Renderer | GPU | Utility | Long tasks >50ms |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | Visible, paused, idle (Home) | 15.99 | 20.19 | 21.19 | 0.18 | 9.19 | 6.52 | 0.09 | 0 |
| 2 | Minimized, paused | 2.65 | 3.35 | 11.78 | 0.07 | 2.49 | 0.08 | 0.01 | 1 |
| 3 | Playing, visible (water wave active) | 20.77 | 23.23 | 27.11 | 0.22 | 11.45 | 8.89 | 0.21 | 0 |
| 4 | Playing, minimized / hidden to tray | 3.06 | 3.31 | 12.27 | 0.06 | 2.76 | 0.1 | 0.13 | 1 |
| 5 | Playing with EQ / Speed panel open | 23.99 | 30.79 | 45.17 | 0.66 | 12.41 | 10.68 | 0.24 | 2 |
| 6 | Playing, Mini Player only | 7.14 | 8.05 | 14.08 | 0.29 | 4.43 | 2.29 | 0.13 | 2 |
| 7 | Scrolling a long list | 6.92 | 7.53 | 8.13 | 0.15 | 4.34 | 2.31 | 0.13 | 0 |
| 8 | Quick Jump typing (all sources) | 9.45 | 13.39 | 19.41 | 0.79 | 6.04 | 2.38 | 0.23 | 0 |
| 9 | Seeking (drag 20x, 30 clicks, 10 s key hold) | 6.83 | 7.36 | 7.5 | 0.14 | 4.27 | 2.29 | 0.13 | 0 |
| 10 | Resize / move / section switching | 7.27 | 8.68 | 8.98 | 0.25 | 4.48 | 2.41 | 0.13 | 0 |

## Notes
- scenario 9: seek slider not found