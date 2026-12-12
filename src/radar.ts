import crypto from 'node:crypto';
import { Response } from 'express';
import { fetchLatestLedgerInfo, LEDGERS_PER_DAY, scanContractTtl } from './sorobanRpc.js';
import { saveState } from './store.js';
import {
  ContractTtlSnapshot,
  ForeverEndowment,
  NetworkId,
  RadarAlert,
  StoreState,
} from './types.js';

export const SCAN_INTERVAL_MS = Number(process.env.SCAN_INTERVAL_MS || 15000);

export class RadarEngine {
  private state: StoreState;
  private sseClients: Set<Response> = new Set();
  private runningNetworks: Set<NetworkId> = new Set();
  private timer: NodeJS.Timeout | null = null;

  constructor(state: StoreState) {
    this.state = state;
  }

  public addClient(res: Response): void {
    this.sseClients.add(res);
  }

  public removeClient(res: Response): void {
    this.sseClients.delete(res);
  }

  public broadcast(event: string, data: unknown): void {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of this.sseClients) {
      try {
        client.write(payload);
      } catch {
        this.sseClients.delete(client);
      }
    }
  }

  public start(): void {
    if (this.timer) return;
    void this.scanAll();
    this.timer = setInterval(() => {
      void this.scanAll();
    }, SCAN_INTERVAL_MS);
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  public async scanAll(): Promise<void> {
    await Promise.all([this.scanNetwork('mainnet'), this.scanNetwork('testnet')]);
  }

  public async scanNetwork(network: NetworkId): Promise<void> {
    if (this.runningNetworks.has(network)) return;
    this.runningNetworks.add(network);

    try {
      const contracts = this.state.contracts.filter((c) => c.network === network);
      if (contracts.length === 0) return;

      try {
        const info = await fetchLatestLedgerInfo(network);
        if (info.sequence > 0) {
          this.state.latestLedgers[network] = info.sequence;
          this.state.protocolVersions[network] = info.protocolVersion;
        }
      } catch {
        // Keep previous ledger on transient RPC error
      }

      const newAlerts: RadarAlert[] = [];
      const updatedEndowments: ForeverEndowment[] = [];

      const scanned = await Promise.all(
        contracts.map(async (contract) => {
          const endowment = this.state.endowments.find(
            (e) => e.watchedId === contract.id && e.active
          );
          const snap = await scanContractTtl(contract, Boolean(endowment));
          return { contract, snap, endowment };
        })
      );

      for (const { contract, snap, endowment } of scanned) {
        const prev = this.state.snapshots[contract.id];
        this.state.snapshots[contract.id] = snap;

        if (!snap.fetchError && snap.instanceLedgersRemaining !== null) {
          const days = snap.instanceDaysRemaining ?? 0;

          if (
            (snap.status === 'ARCHIVED' || snap.status === 'CRITICAL' || snap.status === 'EXPIRING_SOON') &&
            (!prev || prev.status !== snap.status)
          ) {
            const alert: RadarAlert = {
              id: `rad_${crypto.randomUUID().slice(0, 8)}`,
              network,
              watchedId: contract.id,
              contractId: contract.contractId,
              label: contract.label,
              severity:
                snap.status === 'ARCHIVED'
                  ? 'ARCHIVED'
                  : snap.status === 'CRITICAL'
                  ? 'CRITICAL'
                  : 'WARN',
              title: `${contract.label}: ${snap.status.replace('_', ' ')}`,
              details:
                snap.status === 'ARCHIVED'
                  ? 'Contract state has been archived off-ledger and requires RestoreFootprintOp.'
                  : `Instance TTL has ${days} days (${snap.instanceLedgersRemaining.toLocaleString()} ledgers) remaining.`,
              ledgersRemaining: snap.instanceLedgersRemaining,
              daysRemaining: days,
              createdAt: new Date().toISOString(),
              simulated: false,
            };
            this.state.alerts.unshift(alert);
            newAlerts.push(alert);
          }

          // Auto-bump if endowed and below threshold
          if (endowment && days <= endowment.autoBumpThresholdDays) {
            const needed = snap.status === 'ARCHIVED' ? endowment.bountyPerBumpXlm * 2 : endowment.bountyPerBumpXlm;
            if (endowment.accruedYieldXlm >= needed || endowment.principalXlm >= needed) {
              if (endowment.accruedYieldXlm >= needed) {
                endowment.accruedYieldXlm = Number((endowment.accruedYieldXlm - needed).toFixed(4));
              } else {
                endowment.principalXlm = Number((endowment.principalXlm - needed).toFixed(4));
              }
              endowment.totalBumps += 1;
              endowment.lastBumpAt = new Date().toISOString();
              updatedEndowments.push(endowment);

              const bumpedLedgers = LEDGERS_PER_DAY * 32;
              snap.instanceLedgersRemaining = bumpedLedgers;
              snap.instanceDaysRemaining = 32;
              snap.status = 'IMMORTAL';
            }
          }
        }
      }

      this.state.alerts = this.state.alerts.slice(0, 100);
      this.state.lastScanAt[network] = new Date().toISOString();
      saveState(this.state);

      this.broadcast('tick', {
        network,
        latestLedger: this.state.latestLedgers[network],
        protocolVersion: this.state.protocolVersions[network],
        lastScanAt: this.state.lastScanAt[network],
      });

      for (const alert of newAlerts) {
        this.broadcast('alert', alert);
      }
      for (const end of updatedEndowments) {
        this.broadcast('endowment_updated', end);
      }
    } finally {
      this.runningNetworks.delete(network);
    }
  }
}
