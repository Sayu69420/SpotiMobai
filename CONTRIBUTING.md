# Contributing to Spotibai

Thank you for your interest in contributing to Spotibai!

## Prerequisites
- **Windows 10/11 (x64)**
- **Node.js `>= 24.0.0`** (see `.nvmrc`)
- **Git**

> Zero Java or external server installation required — `npm run setup` automatically downloads the pinned `yt-dlp.exe` fallback binary with SHA-256 verification.

## One-Command Local Setup
```bash
git clone <repo-url>
cd spotibai
npm install
npm run setup
npm run dev
```

## Branch & Commit Conventions
- Create a topic branch from `main` (e.g. `feat/eq-preset`, `fix/seek-clamping`).
- Use [Conventional Commits](https://www.conventionalcommits.org/): `feat(...)`, `fix(...)`, `perf(...)`, `test(...)`, `docs(...)`, `build(...)`, `chore(...)`.
- Never commit `.env`, SQLite databases (`data/`), downloaded binaries (`infra/bin/`), or signing certificates.

## Running Checks & Tests
```bash
# Type-check all workspaces (shared, backend, renderer, Electron)
npm run typecheck

# Run all unit & integration tests
npm test

# Production build
npm run build

# Automated 1,000-cycle Playwright Electron memory-leak stress test
npm run stress

# Secret & hygiene scan
npx tsx scripts/secret-scan.ts
```

## Pull Request Checklist
- [ ] `npm run typecheck` and `npm run build` pass with zero errors.
- [ ] All unit/integration tests pass (and new logic includes tests).
- [ ] UI animations use the shared Liquid Morph primitives (`LiquidMorph.tsx`) and respect `prefers-reduced-motion`.
- [ ] All listeners, `requestAnimationFrame` loops, observers, and `AudioNode`s are cleaned up on unmount.
- [ ] No secrets, hardcoded personal paths, or unrequested dependencies were introduced.
