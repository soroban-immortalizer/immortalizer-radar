import crypto from 'node:crypto';
import { xdr } from '@stellar/stellar-sdk';
import cors from 'cors';
import express from 'express';
import { getKeeperStatus } from './keeper.js';
import { RadarEngine, SCAN_INTERVAL_MS } from './radar.js';
import { LEDGERS_PER_DAY, scanContractTtl } from './sorobanRpc.js';
import { saveState } from './store.js';
import {
  ForeverEndowment,
  NetworkId,
  RadarAlert,
  StoreState,
  WatchedContract,
  WebhookConfig,
} from './types.js';
import { deliverWebhook, validateWebhookUrl } from './webhooks.js';
import {
  buildEndowmentContractXdr,
  buildTtlMaintenanceXdr,
  getEndowmentContractId,
  submitSignedXdr,
} from './xdrBuilder.js';

function sanitizeWebhook(w: WebhookConfig): Omit<WebhookConfig, 'secret'> {
  const { secret, ...rest } = w;
  return {
    ...rest,
    hasSecret: Boolean(secret),
  };
}

export function createApp(state: StoreState, radar: RadarEngine): express.Express {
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

  app.get('/metrics', (_req, res) => {
    const networks: NetworkId[] = ['mainnet', 'testnet'];
    const lines: string[] = [
      '# HELP immortalizer_watched_contracts Number of watched Soroban contracts',
      '# TYPE immortalizer_watched_contracts gauge',
      '# HELP immortalizer_at_risk_contracts Number of contracts in EXPIRING_SOON, CRITICAL, or ARCHIVED state',
      '# TYPE immortalizer_at_risk_contracts gauge',
      '# HELP immortalizer_active_endowments Number of active Forever Endowments',
      '# TYPE immortalizer_active_endowments gauge',
      '# HELP immortalizer_endowment_tvl_xlm Total XLM principal in active endowments',
      '# TYPE immortalizer_endowment_tvl_xlm gauge',
      '# HELP immortalizer_latest_ledger Latest observed Soroban ledger sequence',
      '# TYPE immortalizer_latest_ledger gauge',
      '# HELP immortalizer_keeper_submitted_total Total maintenance transactions submitted by keeper',
      '# TYPE immortalizer_keeper_submitted_total counter',
    ];

    for (const net of networks) {
      const contracts = state.contracts.filter((c) => c.network === net);
      const atRisk = contracts.filter((c) => {
        const s = state.snapshots[c.id]?.status;
        return s === 'EXPIRING_SOON' || s === 'CRITICAL' || s === 'ARCHIVED';
      }).length;
      const activeEnds = state.endowments.filter((e) => e.network === net && e.active);
      const tvl = activeEnds.reduce((sum, e) => sum + e.principalXlm, 0);
      const keeper = getKeeperStatus(net);

      lines.push(`immortalizer_watched_contracts{network="${net}"} ${contracts.length}`);
      lines.push(`immortalizer_at_risk_contracts{network="${net}"} ${atRisk}`);
      lines.push(`immortalizer_active_endowments{network="${net}"} ${activeEnds.length}`);
      lines.push(`immortalizer_endowment_tvl_xlm{network="${net}"} ${tvl.toFixed(4)}`);
      lines.push(`immortalizer_latest_ledger{network="${net}"} ${state.latestLedgers[net] ?? 0}`);
      lines.push(`immortalizer_keeper_submitted_total{network="${net}"} ${keeper.totalSubmitted}`);
      if (keeper.balanceXlm !== null) {
        lines.push(`immortalizer_keeper_balance_xlm{network="${net}"} ${keeper.balanceXlm}`);
      }
    }

    res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
    res.send(`${lines.join('\n')}\n`);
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
    const bountyActivities = (state.bountyActivities || []).filter((b) => b.network === network);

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
      bountyActivities,
    });
  });

  app.get('/api/bounties', (req, res) => {
    const network = (req.query.network === 'testnet' ? 'testnet' : 'mainnet') as NetworkId;
    const activities = (state.bountyActivities || []).filter((b) => b.network === network);
    const totalBountiesXlm = Number(
      activities.reduce((sum, b) => sum + b.bountyXlm, 0).toFixed(4)
    );
    const uniqueKeepers = new Set(activities.map((b) => b.keeper)).size;
    res.json({
      network,
      activities,
      stats: {
        totalBumps: activities.length,
        totalBountiesXlm,
        uniqueKeepers,
      },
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
      const action = req.body.action as
        | 'create'
        | 'top_up'
        | 'harvest'
        | 'harvest_from_vault'
        | 'withdraw'
        | 'claim_bounty'
        | 'execute_bump'
        | 'update_config';
      if (
        ![
          'create',
          'top_up',
          'harvest',
          'harvest_from_vault',
          'withdraw',
          'claim_bounty',
          'execute_bump',
          'update_config',
        ].includes(action)
      ) {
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

  app.post('/api/endowments/:id/top-up', (req, res) => {
    const end = state.endowments.find((e) => e.id === req.params.id);
    if (!end || !end.active) {
      res.status(404).json({ error: 'Active endowment not found' });
      return;
    }
    const amountXlm = Number(req.body.amountXlm);
    if (!Number.isFinite(amountXlm) || amountXlm <= 0) {
      res.status(400).json({ error: 'Positive amountXlm required' });
      return;
    }

    end.principalXlm = Number((end.principalXlm + amountXlm).toFixed(4));
    end.annualYieldXlm = Number(((end.principalXlm * end.apyPercent) / 100).toFixed(4));
    end.selfSustaining = end.annualYieldXlm >= end.estAnnualRentXlm;
    const netBurn = Math.max(0.0001, end.estAnnualRentXlm - end.annualYieldXlm);
    end.runwayLabel = end.selfSustaining
      ? 'INFINITE ∞'
      : `${(end.principalXlm / netBurn).toFixed(1)} yrs`;

    saveState(state);
    radar.broadcast('endowment_updated', end);
    res.json({ endowment: end });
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
      const cost =
        mode === 'archived'
          ? activeEndowment.bountyPerBumpXlm * 2
          : activeEndowment.bountyPerBumpXlm;
      if (activeEndowment.accruedYieldXlm >= cost || activeEndowment.principalXlm >= cost) {
        if (activeEndowment.accruedYieldXlm >= cost) {
          activeEndowment.accruedYieldXlm = Number(
            (activeEndowment.accruedYieldXlm - cost).toFixed(4)
          );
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
    res.json({ webhooks: state.webhooks.map(sanitizeWebhook) });
  });

  app.post('/api/webhooks', (req, res) => {
    const validation = validateWebhookUrl(String(req.body.url || ''));
    if (!validation.ok) {
      res.status(400).json({ error: validation.error });
      return;
    }

    const allowed: WebhookConfig['events'] = ['WARN', 'CRITICAL', 'ARCHIVED', 'RESURRECTED'];
    const rawEvents = Array.isArray(req.body.events) ? req.body.events : ['CRITICAL', 'ARCHIVED'];
    const events = rawEvents.filter((e: unknown): e is WebhookConfig['events'][number] =>
      allowed.includes(e as WebhookConfig['events'][number])
    );
    const secret = req.body.secret ? String(req.body.secret).trim() : undefined;

    const webhook: WebhookConfig = {
      id: `wh_${crypto.randomUUID().slice(0, 8)}`,
      url: validation.url,
      events: events.length > 0 ? events : ['CRITICAL', 'ARCHIVED'],
      active: true,
      createdAt: new Date().toISOString(),
      ...(secret ? { secret } : {}),
    };

    state.webhooks.unshift(webhook);
    saveState(state);
    res.status(201).json({ webhook: sanitizeWebhook(webhook) });
  });

  app.post('/api/webhooks/:id/test', async (req, res) => {
    const wh = state.webhooks.find((w) => w.id === req.params.id);
    if (!wh) {
      res.status(404).json({ error: 'Webhook not found' });
      return;
    }

    const result = await deliverWebhook(
      { url: wh.url, secret: wh.secret },
      {
        event: 'radar_alert_test',
        alert: {
          id: `test_${crypto.randomUUID().slice(0, 8)}`,
          network: 'testnet',
          watchedId: 'testnet:TEST',
          contractId: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
          label: 'Immortalizer Test Alert',
          severity: 'CRITICAL',
          title: 'Test Webhook Delivery',
          details: 'Synthetic test alert from Soroban Immortalizer Radar.',
          ledgersRemaining: 1000,
          daysRemaining: 0.06,
          createdAt: new Date().toISOString(),
          simulated: true,
        },
      },
      { maxRetries: 0 }
    );

    wh.lastDeliveryAt = new Date().toISOString();
    wh.lastStatus = result.status;
    wh.failureCount = result.ok ? 0 : (wh.failureCount ?? 0) + 1;
    saveState(state);

    res.json({
      ok: result.ok,
      status: result.status,
      error: result.error,
      webhook: sanitizeWebhook(wh),
    });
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

  return app;
}
