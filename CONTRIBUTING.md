# Contributing to `immortalizer-radar`

Thank you for contributing to **Soroban Immortalizer**! This repository is open to external contributors, including **Drips Wave** and **Stellar Development Foundation (SDF)** ecosystem builders.

---

## Prerequisites

- **Node.js** `v20+` & **npm**

## Local Development Workflow

```bash
npm install
npm run dev     # starts Radar + API on http://localhost:4002
npm test        # runs unit tests (tsx --test src/*.test.ts)
npm run build   # compiles TypeScript to dist/
```

> **ESM / `NodeNext` Convention:** `immortalizer-radar` uses `"module": "NodeNext"` and `"type": "module"`. Always use `.js` extensions on relative TypeScript imports (e.g., `import { ... } from './sorobanRpc.js'`).

## High-Value Contribution Areas

- **Database Persistence:** Add a PostgreSQL / TimescaleDB storage adapter as an alternative to `data/state.json`.
- **Automated Contract Discovery:** Watch Soroban `InvokeHostFunctionOp` contract deployments to auto-discover new contracts.
- **Keeper Fee & Retry Tuning:** Improve dynamic fee bumping, multi-key batching, and keeper health metrics.
- **Additional Alert Channels:** Native Slack Block Kit, Discord Embed, Telegram Bot, or PagerDuty formatters in `src/webhooks.ts`.

## Pull Request Guidelines

1. Use **Conventional Commits** (`feat:`, `fix:`, `test:`, `docs:`, `ci:`, `chore:`).
2. Add or update unit tests in `src/*.test.ts` for any new RPC, XDR, or webhook logic.
3. Ensure `npm run build` and `npm test` pass with zero errors before opening a PR.
4. Never commit `.env` or `data/state.json`.
