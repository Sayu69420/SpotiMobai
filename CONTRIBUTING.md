# Contributing to Spotibai

Thank you for your interest in contributing to Spotibai!

## Prerequisites
- **Windows 10/11 (x64)**
- **Node.js `>= 22.12.0`** (see `.nvmrc`)
- **Git**

> Java does **not** need to be pre-installed — `npm run setup` automatically downloads pinned Lavalink v4 and builds a minimal trimmed Eclipse Temurin JRE 21 (`jlink`) with SHA-256 verification.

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
- Never commit `.env`, SQLite databases (`data/`), downloaded binaries (`infra/lavalink/.bin/`, `infra/lavalink/jre/`), or signing certificates.

## Running Checks & Tests
```bash
# Type-check all workspaces (shared, backend, renderer, Electron)
npm run typecheck

# Run all unit & integration tests
node --import tsx --test apps/kaijin/tests/*.test.ts apps/re-zero/tests/*.test.ts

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
