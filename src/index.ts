import crypto from 'node:crypto';
import { xdr } from '@stellar/stellar-sdk';
import cors from 'cors';
import express from 'express';
import { getKeeperStatus } from './keeper.js';
import { RadarEngine, SCAN_INTERVAL_MS } from './radar.js';
import { LEDGERS_PER_DAY, scanContractTtl } from './sorobanRpc.js';
import { loadState, saveState } from './store.js';
import { ForeverEndowment, NetworkId, RadarAlert, WatchedContract, WebhookConfig } from './types.js';
import {
  buildEndowmentContractXdr,
  buildTtlMaintenanceXdr,
  getEndowmentContractId,
  submitSignedXdr,
} from './xdrBuilder.js';

const PORT = Number(process.env.PORT || 4002);

const state = loadState();
const radar = new RadarEngine(state);

const app = express();
app.use(cors());
app.use(express.json());

// Optional API key protection for mutating endpoints
app.use((req, res, next) => {
  const apiKey = process.env.RADAR_API_KEY?.trim();
  if (!apiKey || req.method === 'GET' || req.method === 'OPTIONS') {
    next();
    return;
  }
  const headerKey = req.header('x-api-key')?.trim();
  const authHeader = req.header('authorization')?.trim();
  const bearerKey = authHeader?.toLowerCase().startsWith('bearer ')
    ? authHeader.slice(7).trim()
    : undefined;

  if (headerKey === apiKey || bearerKey === apiKey) {
    next();
    return;
  }
  res.status(401).json({ error: 'Unauthorized: valid API key required' });
});

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'immortalizer-radar',
    scanIntervalMs: SCAN_INTERVAL_MS,
    latestLedgers: state.latestLedgers,
    protocolVersions: state.protocolVersions,
    lastScanAt: state.lastScanAt,
    watchedContracts: state.contracts.length,
    activeEndowments: state.endowments.filter((e) => e.active).length,
    authEnabled: Boolean(process.env.RADAR_API_KEY?.trim()),
    endowmentContracts: {
      mainnet: getEndowmentContractId('mainnet'),
      testnet: getEndowmentContractId('testnet'),
    },
    keeper: {
      mainnet: getKeeperStatus('mainnet'),
      testnet: getKeeperStatus('testnet'),
    },
  });
});

app.get('/api/state', (req, res) => {
  const network = (req.query.network === 'testnet' ? 'testnet' : 'mainnet') as NetworkId;
  const contracts = state.contracts.filter((c) => c.network === network);
  const snapshots: Record<string, (typeof state.snapshots)[string]> = {};
  for (const c of contracts) {
    if (state.snapshots[c.id]) {
      snapshots[c.id] = state.snapshots[c.id];
    }
  }
  const endowments = state.endowments.filter((e) => e.network === network);
  const alerts = state.alerts.filter((a) => a.network === network);

  res.json({
    network,
    scanIntervalMs: SCAN_INTERVAL_MS,
    latestLedger: state.latestLedgers[network],
    protocolVersion: state.protocolVersions[network],
    lastScanAt: state.lastScanAt[network],
    contracts,
    snapshots,
    endowments,
    alerts,
  });
});

app.post('/api/contracts', async (req, res) => {
  try {
    const network: NetworkId = req.body.network === 'testnet' ? 'testnet' : 'mainnet';
    const contractId = String(req.body.contractId || '').trim();
    const label = String(req.body.label || `Contract ${contractId.slice(0, 6)}`).trim();
    const category = (req.body.category || 'Custom') as WatchedContract['category'];

    if (!/^C[A-Z2-7]{55}$/.test(contractId)) {
      res.status(400).json({ error: 'Valid Soroban contract ID (C...) required' });
      return;
    }

    const id = `${network}:${contractId}`;
    const existing = state.contracts.find((c) => c.id === id);
    if (existing) {
      res.json({ contract: existing, snapshot: state.snapshots[id] || null });
      return;
    }

    const contract: WatchedContract = {
      id,
      network,
      contractId,
      label,
      category,
      addedAt: new Date().toISOString(),
    };
    state.contracts.unshift(contract);

    const hasEndowment = state.endowments.some((e) => e.watchedId === id && e.active);
    const snapshot = await scanContractTtl(contract, hasEndowment);
    state.snapshots[id] = snapshot;
    saveState(state);

    res.status(201).json({ contract, snapshot });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to scan contract' });
  }
});

app.delete('/api/contracts/:id', (req, res) => {
  const id = decodeURIComponent(req.params.id);
  state.contracts = state.contracts.filter((c) => c.id !== id);
  delete state.snapshots[id];
  saveState(state);
  res.json({ ok: true });
});

app.post('/api/contracts/:id/xdr', async (req, res) => {
  try {
    const id = decodeURIComponent(req.params.id);
    const contract = state.contracts.find((c) => c.id === id);
    if (!contract) {
      res.status(404).json({ error: 'Contract not found' });
      return;
    }

    const action = req.body.action === 'restore' ? 'restore' : 'extend';
    const sourceAccount = req.body.sourceAccount ? String(req.body.sourceAccount).trim() : undefined;
    const extendToLedgers = Number(req.body.extendToLedgers || 535680);
    const snap = state.snapshots[id];

    const built = await buildTtlMaintenanceXdr({
      network: contract.network,
      action,
      contractId: contract.contractId,
      wasmHash: snap?.wasmHash ?? contract.lastKnownWasmHash,
      extraStorageKeys: contract.storageKeys?.map((k) => k.keyXdr),
      sourceAccount,
      extendToLedgers,
    });

    res.json(built);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to build XDR' });
  }
});

app.post('/api/contracts/:id/storage-keys', async (req, res) => {
  try {
    const id = decodeURIComponent(req.params.id);
    const contract = state.contracts.find((c) => c.id === id);
    if (!contract) {
      res.status(404).json({ error: 'Contract not found' });
      return;
    }

    const keyXdr = String(req.body.keyXdr || '').trim();
    const label = req.body.label ? String(req.body.label).trim() : undefined;
    try {
      xdr.LedgerKey.fromXDR(keyXdr, 'base64');
    } catch {
      res.status(400).json({ error: 'Invalid base64 LedgerKey XDR' });
      return;
    }

    contract.storageKeys ||= [];
    if (!contract.storageKeys.some((k) => k.keyXdr === keyXdr)) {
      contract.storageKeys.push({ keyXdr, label });
    }

    const hasEndowment = state.endowments.some((e) => e.watchedId === id && e.active);
    const snapshot = await scanContractTtl(contract, hasEndowment, state.snapshots[id]);
    state.snapshots[id] = snapshot;
    saveState(state);

    res.status(201).json({ contract, snapshot });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to add storage key' });
  }
});

app.delete('/api/contracts/:id/storage-keys', async (req, res) => {
  const id = decodeURIComponent(req.params.id);
  const contract = state.contracts.find((c) => c.id === id);
  if (!contract) {
    res.status(404).json({ error: 'Contract not found' });
    return;
  }
  const keyXdr = String(req.body.keyXdr || '').trim();
  contract.storageKeys = (contract.storageKeys || []).filter((k) => k.keyXdr !== keyXdr);

  const hasEndowment = state.endowments.some((e) => e.watchedId === id && e.active);
  const snapshot = await scanContractTtl(contract, hasEndowment, state.snapshots[id]);
  state.snapshots[id] = snapshot;
  saveState(state);

  res.json({ contract, snapshot });
});

app.post('/api/tx/submit', async (req, res) => {
  try {
    const network: NetworkId = req.body.network === 'mainnet' ? 'mainnet' : 'testnet';
    const signedXdr = String(req.body.signedXdr || '').trim();
    if (!signedXdr) {
      res.status(400).json({ error: 'signedXdr is required' });
      return;
    }

    const result = await submitSignedXdr(network, signedXdr);
    if (result.status === 'SUCCESS') {
      void radar.scanNetwork(network);
    }
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to submit transaction' });
  }
});

app.post('/api/endowments/xdr', async (req, res) => {
  try {
    const network: NetworkId = req.body.network === 'mainnet' ? 'mainnet' : 'testnet';
    const action = req.body.action as 'create' | 'harvest' | 'withdraw' | 'claim_bounty';
    if (!['create', 'harvest', 'withdraw', 'claim_bounty'].includes(action)) {
      res.status(400).json({ error: 'Valid endowment action required' });
      return;
    }
    const sourceAccount = String(req.body.sourceAccount || '').trim();
    const targetContractId = String(req.body.targetContractId || '').trim();
    if (!/^G[A-Z2-7]{55}$/.test(sourceAccount) || !/^C[A-Z2-7]{55}$/.test(targetContractId)) {
      res.status(400).json({ error: 'Valid sourceAccount (G...) and targetContractId (C...) required' });
      return;
    }

    const built = await buildEndowmentContractXdr({
      network,
      action,
      sourceAccount,
      targetContractId,
      tokenAddress: req.body.tokenAddress ? String(req.body.tokenAddress).trim() : undefined,
      principalStroops: req.body.principalStroops ? String(req.body.principalStroops) : undefined,
      minTtlLedgers: req.body.minTtlLedgers ? Number(req.body.minTtlLedgers) : undefined,
      extendToLedgers: req.body.extendToLedgers ? Number(req.body.extendToLedgers) : undefined,
      bountyStroops: req.body.bountyStroops ? String(req.body.bountyStroops) : undefined,
      cooldownLedgers: req.body.cooldownLedgers ? Number(req.body.cooldownLedgers) : undefined,
      allowPrincipalFallback: Boolean(req.body.allowPrincipalFallback),
      amountStroops: req.body.amountStroops ? String(req.body.amountStroops) : undefined,
      isRestore: Boolean(req.body.isRestore),
      newLiveUntilLedger: req.body.newLiveUntilLedger ? Number(req.body.newLiveUntilLedger) : undefined,
    });

    res.json(built);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to build endowment XDR' });
  }
});

app.post('/api/endowments', (req, res) => {
  const network: NetworkId = req.body.network === 'testnet' ? 'testnet' : 'mainnet';
  const watchedId = String(req.body.watchedId || '').trim();
  const sponsor = String(req.body.sponsor || '').trim();
  const principalXlm = Number(req.body.principalXlm ?? 500);
  const apyPercent = Number(req.body.apyPercent ?? 4.5);
  const autoBumpThresholdDays = Number(req.body.autoBumpThresholdDays ?? 7);
  const bountyPerBumpXlm = Number(req.body.bountyPerBumpXlm ?? 0.25);

  const contract = state.contracts.find((c) => c.id === watchedId && c.network === network);
  if (!contract) {
    res.status(404).json({ error: 'Watched contract not found on selected network' });
    return;
  }
  if (!/^G[A-Z2-7]{55}$/.test(sponsor)) {
    res.status(400).json({ error: 'Valid Stellar sponsor address (G...) required' });
    return;
  }
  if (principalXlm <= 0 || apyPercent < 0) {
    res.status(400).json({ error: 'Positive principal and valid APY required' });
    return;
  }

  const snap = state.snapshots[watchedId];
  const estAnnualRentXlm = Number.parseFloat(snap?.estAnnualRentXlm || '0.5');
  const annualYieldXlm = Number(((principalXlm * apyPercent) / 100).toFixed(4));
  const selfSustaining = annualYieldXlm >= estAnnualRentXlm;
  const netBurn = Math.max(0.0001, estAnnualRentXlm - annualYieldXlm);
  const runwayLabel = selfSustaining ? 'INFINITE ∞' : `${(principalXlm / netBurn).toFixed(1)} yrs`;

  // Deactivate any previous endowment on the same contract
  for (const e of state.endowments) {
    if (e.watchedId === watchedId && e.active) {
      e.active = false;
    }
  }

  const txHash = req.body.txHash ? String(req.body.txHash).trim() : undefined;
  const endowmentContract = getEndowmentContractId(network) || undefined;

  const endowment: ForeverEndowment = {
    id: `end_${crypto.randomUUID().slice(0, 8)}`,
    network,
    watchedId,
    contractId: contract.contractId,
    contractLabel: contract.label,
    sponsor,
    principalXlm,
    apyPercent,
    accruedYieldXlm: Number((annualYieldXlm / 12).toFixed(4)), // Seed 1st month yield preview
    annualYieldXlm,
    estAnnualRentXlm,
    selfSustaining,
    runwayLabel,
    autoBumpThresholdDays,
    bountyPerBumpXlm,
    totalBumps: 0,
    active: true,
    createdAt: new Date().toISOString(),
    onChain: Boolean(txHash),
    txHash,
    contractAddress: txHash ? endowmentContract : undefined,
  };

  state.endowments.unshift(endowment);
  if (snap && snap.status === 'HEALTHY') {
    snap.status = 'IMMORTAL';
  }
  saveState(state);
  radar.broadcast('endowment_updated', endowment);

  res.status(201).json({ endowment });
});

app.post('/api/endowments/:id/harvest', (req, res) => {
  const end = state.endowments.find((e) => e.id === req.params.id);
  if (!end || !end.active) {
    res.status(404).json({ error: 'Active endowment not found' });
    return;
  }

  const harvested = Number((end.annualYieldXlm / 12).toFixed(4));
  end.accruedYieldXlm = Number((end.accruedYieldXlm + harvested).toFixed(4));

  const snap = state.snapshots[end.watchedId];
  if (end.accruedYieldXlm >= end.bountyPerBumpXlm) {
    end.accruedYieldXlm = Number((end.accruedYieldXlm - end.bountyPerBumpXlm).toFixed(4));
    end.totalBumps += 1;
    end.lastBumpAt = new Date().toISOString();
    if (snap) {
      snap.instanceLedgersRemaining = LEDGERS_PER_DAY * 32;
      snap.instanceDaysRemaining = 32;
      snap.status = 'IMMORTAL';
    }
  }

  saveState(state);
  radar.broadcast('endowment_updated', end);
  res.json({ endowment: end, snapshot: snap });
});

app.post('/api/endowments/:id/withdraw', (req, res) => {
  const end = state.endowments.find((e) => e.id === req.params.id);
  if (!end) {
    res.status(404).json({ error: 'Endowment not found' });
    return;
  }
  end.active = false;
  const snap = state.snapshots[end.watchedId];
  if (snap && snap.status === 'IMMORTAL') {
    snap.status = 'HEALTHY';
  }
  saveState(state);
  radar.broadcast('endowment_updated', end);
  res.json({ endowment: end });
});

app.post('/api/simulate-expiry', (req, res) => {
  const watchedId = String(req.body.watchedId || '').trim();
  const mode = req.body.mode === 'archived' ? 'archived' : 'critical';

  const contract = state.contracts.find((c) => c.id === watchedId);
  const snap = state.snapshots[watchedId];
  if (!contract || !snap) {
    res.status(404).json({ error: 'Contract snapshot not found yet' });
    return;
  }

  const activeEndowment = state.endowments.find((e) => e.watchedId === watchedId && e.active);
  const simulatedLedgers = mode === 'archived' ? 0 : Math.round(LEDGERS_PER_DAY * 1.5);
  const simulatedDays = mode === 'archived' ? 0 : 1.5;

  snap.instanceLedgersRemaining = simulatedLedgers;
  snap.instanceDaysRemaining = simulatedDays;
  snap.status = mode === 'archived' ? 'ARCHIVED' : 'CRITICAL';

  const alert: RadarAlert = {
    id: `rad_${crypto.randomUUID().slice(0, 8)}`,
    network: contract.network,
    watchedId: contract.id,
    contractId: contract.contractId,
    label: contract.label,
    severity: mode === 'archived' ? 'ARCHIVED' : 'CRITICAL',
    title:
      mode === 'archived'
        ? `${contract.label}: [DRILL] Contract State Archived Off-Ledger`
        : `${contract.label}: [DRILL] Critical TTL (< 1.5 Days Left)`,
    details:
      mode === 'archived'
        ? 'Simulated archival: transactions targeting this contract now fail until RestoreFootprintOp is submitted.'
        : 'Simulated TTL decay: contract instance expires in 1.5 days.',
    ledgersRemaining: simulatedLedgers,
    daysRemaining: simulatedDays,
    createdAt: new Date().toISOString(),
    simulated: true,
  };
  state.alerts.unshift(alert);

  let autoResurrected = false;
  if (activeEndowment) {
    const cost = mode === 'archived' ? activeEndowment.bountyPerBumpXlm * 2 : activeEndowment.bountyPerBumpXlm;
    if (activeEndowment.accruedYieldXlm >= cost || activeEndowment.principalXlm >= cost) {
      if (activeEndowment.accruedYieldXlm >= cost) {
        activeEndowment.accruedYieldXlm = Number((activeEndowment.accruedYieldXlm - cost).toFixed(4));
      } else {
        activeEndowment.principalXlm = Number((activeEndowment.principalXlm - cost).toFixed(4));
      }
      activeEndowment.totalBumps += 1;
      activeEndowment.lastBumpAt = new Date().toISOString();
      snap.instanceLedgersRemaining = LEDGERS_PER_DAY * 32;
      snap.instanceDaysRemaining = 32;
      snap.status = 'IMMORTAL';
      autoResurrected = true;

      state.alerts.unshift({
        id: `rad_${crypto.randomUUID().slice(0, 8)}`,
        network: contract.network,
        watchedId: contract.id,
        contractId: contract.contractId,
        label: contract.label,
        severity: 'RESURRECTED',
        title: `${contract.label}: Auto-Immortalized via Endowment`,
        details: `Forever Endowment paid ${cost} XLM bounty and extended TTL back to 32 days.`,
        ledgersRemaining: LEDGERS_PER_DAY * 32,
        daysRemaining: 32,
        createdAt: new Date().toISOString(),
        simulated: true,
      });
    }
  }

  state.alerts = state.alerts.slice(0, 100);
  saveState(state);

  radar.broadcast('alert', alert);
  radar.broadcast('tick', { network: contract.network });
  res.json({ alert, snapshot: snap, autoResurrected });
});

app.get('/api/webhooks', (_req, res) => {
  res.json({ webhooks: state.webhooks });
});

app.post('/api/webhooks', (req, res) => {
  const url = String(req.body.url || '').trim();
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    res.status(400).json({ error: 'Valid http(s) webhook URL required' });
    return;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    res.status(400).json({ error: 'Webhook URL must use http:// or https://' });
    return;
  }

  const allowed: WebhookConfig['events'] = ['WARN', 'CRITICAL', 'ARCHIVED', 'RESURRECTED'];
  const rawEvents = Array.isArray(req.body.events) ? req.body.events : ['CRITICAL', 'ARCHIVED'];
  const events = rawEvents.filter((e: unknown): e is WebhookConfig['events'][number] =>
    allowed.includes(e as WebhookConfig['events'][number])
  );

  const webhook: WebhookConfig = {
    id: `wh_${crypto.randomUUID().slice(0, 8)}`,
    url,
    events: events.length > 0 ? events : ['CRITICAL', 'ARCHIVED'],
    active: true,
    createdAt: new Date().toISOString(),
  };

  state.webhooks.unshift(webhook);
  saveState(state);
  res.status(201).json({ webhook });
});

app.delete('/api/webhooks/:id', (req, res) => {
  state.webhooks = state.webhooks.filter((w) => w.id !== req.params.id);
  saveState(state);
  res.json({ ok: true });
});

app.get('/api/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);
  radar.addClient(res);

  req.on('close', () => {
    radar.removeClient(res);
  });
});

app.listen(PORT, () => {
  console.log(`[Soroban Immortalizer Radar] Listening on http://localhost:${PORT}`);
  radar.start();
});
