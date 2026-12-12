# immortalizer-radar

Live **Soroban RPC State-Archival Radar**, `ExtendFootprintTtlOp` / `RestoreFootprintOp` XDR builder, and Forever Endowment keeper API (`PORT=4002`).

---

## Copy-Pasteable `curl` Examples

```bash
# Health check
curl -s http://localhost:4002/api/health

# Scan any Soroban contract on Testnet
curl -s -X POST http://localhost:4002/api/contracts \
  -H "Content-Type: application/json" \
  -d '{"network":"testnet","contractId":"CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC","label":"Testnet XLM SAC"}'

# Generate real RestoreFootprintOp XDR
curl -s -X POST http://localhost:4002/api/contracts/testnet%3ACDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC/xdr \
  -H "Content-Type: application/json" \
  -d '{"action":"restore"}'
```

## Commands

```bash
npm install
npm run dev     # starts Radar + API on http://localhost:4002
npm run build   # compiles TypeScript to dist/
```

### Environment Variables
- `PORT` — HTTP port (default `4002`)
- `SCAN_INTERVAL_MS` — Radar scan interval in ms (default `15000`)

Licensed under the [MIT License](./LICENSE).
