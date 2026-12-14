# MemLab Leak-Detection Scenarios

These scenarios follow Meta's [MemLab](https://facebook.github.io/memlab/) `{ url, action, back }` contract to detect detached DOM nodes and retained closures across key UI transitions.

## Running
1. Start the renderer dev server:
   ```bash
   npm --workspace=@kaijin-re-zero/re-zero run dev:renderer
   ```
2. Run any scenario:
   ```bash
   npx memlab run --scenario tests/memlab/artist-profile.cjs
   npx memlab run --scenario tests/memlab/settings-sections.cjs
   npx memlab run --scenario tests/memlab/eq-speed-morph.cjs
   ```
