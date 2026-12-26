# immortalizer-radar

Live **Soroban RPC State-Archival Radar**, transaction-simulated `ExtendFootprintTtlOp` / `RestoreFootprintOp` & `ForeverEndowment` XDR builder, autonomous **Keeper Worker**, **Webhook Alert Dispatcher**, and SSE API service (`PORT=4002`).

---

## Table of Contents

1. [Overview & Architecture](#overview--architecture)
2. [Core Capabilities](#core-capabilities)
3. [TTL Status Classification](#ttl-status-classification)
4. [REST & SSE API Reference](#rest--sse-api-reference)
5. [Copy-Pasteable `curl` Examples](#copy-pasteable-curl-examples)
6. [Environment Variables](#environment-variables)
7. [Project Structure & Scripts](#project-structure--scripts)
8. [License](#license)

---

## Overview & Architecture

```mermaid
flowchart LR
    RPC["Soroban RPC\n(Mainnet & Testnet)"] -->|"Batched getLedgerEntries\n+ ConfigSettingEntry"| Scanner["sorobanRpc.ts\n(TTL & Live Rent)"]
    Scanner --> Engine["radar.ts\n(15s Scan Loop)"]
    Engine -->|"TTL <= threshold &\nEndowment Active"| Keeper["keeper.ts\n(Extend/Restore + Bounty)"]
    Keeper -->|"simulate + sign +\nsendTransaction"| RPC
    Engine -->|"New Alerts"| Webhooks["webhooks.ts\n(HTTP POST Dispatch)"]
    Engine -->|"Atomic Write"| Store[("store.ts\ndata/state.json")]
    Engine -->|"SSE Stream"| API["index.ts\n(Express REST + SSE :4002)"]
    API -->|"Build & Simulate XDRs"| XDR["xdrBuilder.ts\n(assembleTransaction)"]
```

---

## Core Capabilities

- **Batched Soroban RPC Scanning ([`src/sorobanRpc.ts`](./src/sorobanRpc.ts)):**
  - Fetches `getLatestLedger` once per network scan and batches `getLedgerEntries` requests in chunks of 100 keys.
  - Tracks **Contract Instance**, **WASM Code**, and user-registered **Persistent `ContractData` Storage Keys**.
  - Caches `lastKnownWasmHash` on each watched contract so `RestoreFootprintOp` still includes the WASM code key even after the contract instance has been archived.
- **Live Network Rent Estimation:**
  - Queries `ConfigSettingId::configSettingContractLedgerCostV0` (`writeFee1KbBucketListLow`) and `configSettingStateArchival` (`persistentRentRateDenominator`) from Soroban RPC (cached 5 minutes per network) to compute annual/monthly XLM rent, falling back to a heuristic only if RPC config is unavailable.
- **Simulated Soroban XDR Builder & Tx Submission ([`src/xdrBuilder.ts`](./src/xdrBuilder.ts)):**
  - Uses `rpc.Server.simulateTransaction` + `rpc.assembleTransaction` to populate exact `SorobanTransactionData`, `minResourceFee`, and total transaction fees for `ExtendFootprintTtlOp`, `RestoreFootprintOp`, and `ForeverEndowmentContract` calls (`create_endowment`, `harvest_yield`, `withdraw_principal`, `claim_bump_bounty`).
  - Submits signed XDRs via `sendTransaction` and polls `getTransaction` until `SUCCESS`, `FAILED`, or timeout.
- **Autonomous Keeper Worker ([`src/keeper.ts`](./src/keeper.ts)):**
  - When `KEEPER_SECRET_KEY_TESTNET` / `KEEPER_SECRET_KEY_MAINNET` is configured, automatically builds, simulates, signs, and submits `ExtendFootprintTtlOp` or `RestoreFootprintOp` for endowed contracts below `autoBumpThresholdDays` (with a 5-minute per-contract cooldown), and submits `claim_bump_bounty` when an on-chain endowment contract is configured.
  - Syncs on-chain `ForeverEndowment` state directly from Soroban RPC via `fetchOnChainEndowment`.
- **Webhook Alert Delivery ([`src/webhooks.ts`](./src/webhooks.ts)):**
  - Dispatches JSON `{ event: "radar_alert", alert }` POST payloads with a 5-second timeout to registered webhooks matching the alert severity (`WARN`, `CRITICAL`, `ARCHIVED`, `RESURRECTED`) and optional `ALERT_WEBHOOK_URL`.
- **Optional API Key Protection ([`src/index.ts`](./src/index.ts)):**
  - If `RADAR_API_KEY` is set, all `POST`, `PUT`, and `DELETE` endpoints require `X-API-Key: <key>` or `Authorization: Bearer <key>`.

---

## TTL Status Classification

Assuming `16,615` ledgers/day (`~5.2s` per ledger):

| Status | Condition |
|---|---|
| `IMMORTAL` | `daysRemaining >= 14` and an active Forever Endowment is attached |
| `HEALTHY` | `daysRemaining >= 14` (no active endowment) |
| `EXPIRING_SOON` | `3 <= daysRemaining < 14` |
| `CRITICAL` | `0 < daysRemaining < 3` |
| `ARCHIVED` | `ledgersRemaining <= 0` or previously live entry is missing from ledger |
| `NOT_FOUND` | Entry missing from ledger and never previously observed alive |
| `ERROR` | Soroban RPC request or scan failed (`fetchError` populated) |

---

## REST & SSE API Reference

Base URL: `http://localhost:4002`

| Method & Path | Description |
|---|---|
| `GET /api/health` | Service status, `scanIntervalMs`, `latestLedgers`, `protocolVersions`, `authEnabled`, `endowmentContracts`, and per-network `keeper` status. |
| `GET /api/state?network=mainnet\|testnet` | Watched contracts, live TTL snapshots (including `persistentEntries` and `rentSource`), endowments, and alerts. |
| `POST /api/contracts` | Body: `{ network, contractId, label?, category? }`. Validates `C...` address, adds to watch list, and scans immediately. |
| `DELETE /api/contracts/:id` | Removes watched contract and its snapshot. |
| `POST /api/contracts/:id/xdr` | Body: `{ action: "extend" \| "restore", sourceAccount?, extendToLedgers? }`. Returns simulated XDR (`xdrBase64`, `simulated`, `resourceFeeStroops`, `totalFeeStroops`, `simulationError?`) including instance, WASM (`lastKnownWasmHash`), and registered storage keys. |
| `POST /api/contracts/:id/storage-keys` | Body: `{ keyXdr, label? }`. Validates base64 `xdr.LedgerKey` and tracks its persistent TTL. |
| `DELETE /api/contracts/:id/storage-keys` | Body: `{ keyXdr }`. Stops tracking a persistent storage key. |
| `POST /api/tx/submit` | Body: `{ network, signedXdr }`. Submits signed XDR to Soroban RPC, polls confirmation, and triggers a rescan on `SUCCESS`. |
| `POST /api/endowments/xdr` | Body: `{ network, action: "create" \| "top_up" \| "harvest" \| "harvest_from_vault" \| "withdraw" \| "claim_bounty" \| "execute_bump" \| "update_config", sourceAccount, targetContractId, ... }`. Builds and simulates a `ForeverEndowmentContract` invocation XDR. |
| `GET /api/bounties?network=mainnet\|testnet` | Returns recorded keeper & bounty payout activities and summary stats (`totalBumps`, `totalBountiesXlm`, `uniqueKeepers`). |
| `POST /api/endowments` | Attaches a simulated (or records an `onChain` via `txHash`) Forever Endowment. |
| `POST /api/endowments/:id/harvest` | Simulates 1-month yield harvest & TTL bump on local simulated endowments. |
| `POST /api/endowments/:id/withdraw` | Deactivates a local simulated endowment. |
| `POST /api/simulate-expiry` | Body: `{ watchedId, mode: "critical" \| "archived" }`. Runs a TTL Archival Drill. |
| `GET /api/webhooks` | Lists registered alert webhooks. |
| `POST /api/webhooks` | Body: `{ url, events?: Array<"WARN"\|"CRITICAL"\|"ARCHIVED"\|"RESURRECTED"> }`. Registers an `http(s)://` webhook. |
| `DELETE /api/webhooks/:id` | Deletes a webhook by ID. |
| `GET /api/stream` | Server-Sent Events stream (`connected`, `tick`, `alert`, `endowment_updated`, `bounty_activity`). |

---

## Copy-Pasteable `curl` Examples

```bash
# Health check (includes keeper & endowment contract status)
curl -s http://localhost:4002/api/health | jq

# Scan a Soroban contract on Testnet
curl -s -X POST http://localhost:4002/api/contracts \
  -H "Content-Type: application/json" \
  -d '{"network":"testnet","contractId":"CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC","label":"Testnet XLM SAC"}'

# Build & simulate ExtendFootprintTtlOp XDR
curl -s -X POST http://localhost:4002/api/contracts/testnet%3ACDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC/xdr \
  -H "Content-Type: application/json" \
  -d '{"action":"extend","sourceAccount":"GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5"}'

# Register a Discord/Slack/custom alert webhook
curl -s -X POST http://localhost:4002/api/webhooks \
  -H "Content-Type: application/json" \
  -d '{"url":"https://example.com/webhook","events":["CRITICAL","ARCHIVED","RESURRECTED"]}'
```

---

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `4002` | HTTP server port |
| `SCAN_INTERVAL_MS` | `15000` | Background RPC scan interval in milliseconds |
| `RADAR_API_KEY` | unset | Optional API key; when set, required on all `POST`/`PUT`/`DELETE` routes via `X-API-Key` or `Authorization: Bearer` |
| `ENDOWMENT_CONTRACT_ID_TESTNET` | unset | Deployed `ForeverEndowmentContract` `C...` address on Testnet (public instance: `CBGOIMG7CSLOZS2GGQDUKSHUJH7U6JG3KT4SSGNDTYAOTLHIE4VB5YG7`) |
| `ENDOWMENT_CONTRACT_ID_MAINNET` | unset | Deployed `ForeverEndowmentContract` `C...` address on Mainnet |
| `ENDOWMENT_CONTRACT_ID` | unset | Fallback `ForeverEndowmentContract` `C...` address |
| `KEEPER_SECRET_KEY_TESTNET` | unset | Stellar `S...` secret key for autonomous Testnet keeper transactions |
| `KEEPER_SECRET_KEY_MAINNET` | unset | Stellar `S...` secret key for autonomous Mainnet keeper transactions |
| `KEEPER_LOW_BALANCE_XLM` | `5` | XLM balance threshold below which keeper health triggers a `WARN` alert and webhook |
| `ALERT_WEBHOOK_URL` | unset | Optional global webhook URL receiving all `radar_alert` payloads |

---

## Project Structure & Scripts

```text
src/
├── index.ts        # Express REST & SSE server + optional API key middleware
├── radar.ts        # RadarEngine periodic scan loop & alert/keeper orchestration
├── sorobanRpc.ts   # Batched getLedgerEntries, live rent config, on-chain endowment reader
├── xdrBuilder.ts   # simulateTransaction / assembleTransaction XDR builders & tx submitter
├── keeper.ts       # Autonomous Soroban keeper worker
├── webhooks.ts     # Alert webhook dispatcher
├── store.ts        # Atomic JSON persistence (data/state.json)
├── types.ts        # Shared TypeScript interfaces
└── radar.test.ts   # Node test runner unit tests
```

```bash
npm install
npm run dev     # starts Radar + API on http://localhost:4002 (tsx watch)
npm test        # runs unit tests (tsx --test src/*.test.ts)
npm run build   # compiles TypeScript to dist/
npm start       # runs compiled dist/index.js
```

---

## License

Licensed under the [MIT License](./LICENSE).
