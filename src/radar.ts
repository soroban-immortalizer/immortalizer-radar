import crypto from 'node:crypto';
import { Response } from 'express';
import { executeKeeperMaintenance, refreshKeeperHealth } from './keeper.js';
import { LEDGERS_PER_DAY, fetchOnChainEndowment, scanContractsBatch } from './sorobanRpc.js';
import { saveState } from './store.js';
import { BountyActivity, ForeverEndowment, NetworkId, RadarAlert, StoreState } from './types.js';
import { dispatchWebhooks } from './webhooks.js';
import { getEndowmentContractId } from './xdrBuilder.js';

export const SCAN_INTERVAL_MS = Number(process.env.SCAN_INTERVAL_MS || 15000);

export class RadarEngine {
  private state: StoreState;
  private sseClients: Set<Response> = new Set();
  private runningNetworks: Set<NetworkId> = new Set();
  private lowBalanceAlerted: Record<NetworkId, boolean> = { mainnet: false, testnet: false };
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

  public closeAllClients(): void {
    for (const client of this.sseClients) {
      try {
        client.end();
      } catch {
        // ignore closed streams
      }
    }
    this.sseClients.clear();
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

      // Sync on-chain endowments if contract ID is configured
      const endowmentContractId = getEndowmentContractId(network);
      if (endowmentContractId) {
        await Promise.all(
          contracts.map(async (contract) => {
            const onChain = await fetchOnChainEndowment(network, endowmentContractId, contract);
            if (onChain) {
              const idx = this.state.endowments.findIndex(
                (e) => e.watchedId === contract.id && e.onChain
              );
              if (idx >= 0) {
                this.state.endowments[idx] = {
                  ...onChain,
                  createdAt: this.state.endowments[idx].createdAt,
                };
              } else {
                this.state.endowments.unshift(onChain);
              }
            }
          })
        );
      }

      const endowedIds = new Set(
        this.state.endowments.filter((e) => e.network === network && e.active).map((e) => e.watchedId)
      );

      const batch = await scanContractsBatch(network, contracts, endowedIds, this.state.snapshots);
      if (batch.latestLedger > 0) {
        this.state.latestLedgers[network] = batch.latestLedger;
        this.state.protocolVersions[network] = batch.protocolVersion;
      }

      const newAlerts: RadarAlert[] = [];
      const updatedEndowments: ForeverEndowment[] = [];
      const newBounties: BountyActivity[] = [];

      const keeperHealth = await refreshKeeperHealth(network);
      if (keeperHealth.enabled && keeperHealth.lowBalance && !this.lowBalanceAlerted[network]) {
        this.lowBalanceAlerted[network] = true;
        const lowAlert: RadarAlert = {
          id: `rad_${crypto.randomUUID().slice(0, 8)}`,
          network,
          watchedId: `${network}:keeper`,
          contractId: keeperHealth.publicKey || 'KEEPER',
          label: `Keeper (${network})`,
          severity: 'WARN',
          title: `Keeper XLM Balance Low on ${network}`,
          details: `Keeper ${keeperHealth.publicKey} has ${keeperHealth.balanceXlm} XLM (below ${keeperHealth.lowBalanceThresholdXlm} XLM threshold). Top up to avoid missed TTL bumps.`,
          ledgersRemaining: 0,
          daysRemaining: 0,
          createdAt: new Date().toISOString(),
          simulated: false,
        };
        this.state.alerts.unshift(lowAlert);
        newAlerts.push(lowAlert);
      } else if (keeperHealth.enabled && !keeperHealth.lowBalance) {
        this.lowBalanceAlerted[network] = false;
      }

      for (const contract of contracts) {
        const snap = batch.snapshots[contract.id];
        if (!snap) continue;

        const prev = this.state.snapshots[contract.id];
        this.state.snapshots[contract.id] = snap;

        const endowment = this.state.endowments.find(
          (e) => e.watchedId === contract.id && e.active
        );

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

          // Execute real on-chain keeper maintenance if endowed and below threshold
          if (endowment && days <= endowment.autoBumpThresholdDays) {
            const keeperResult = await executeKeeperMaintenance({
              network,
              contract,
              snapshot: snap,
              endowment,
            });
            if (keeperResult.executed) {
              endowment.totalBumps += 1;
              endowment.lastBumpAt = new Date().toISOString();
              updatedEndowments.push(endowment);

              const bumpedLedgers = LEDGERS_PER_DAY * 32;
              snap.instanceLedgersRemaining = bumpedLedgers;
              snap.instanceDaysRemaining = 32;
              snap.status = 'IMMORTAL';

              const resAlert: RadarAlert = {
                id: `rad_${crypto.randomUUID().slice(0, 8)}`,
                network,
                watchedId: contract.id,
                contractId: contract.contractId,
                label: contract.label,
                severity: 'RESURRECTED',
                title: `${contract.label}: Keeper Extended TTL On-Chain`,
                details: `Submitted tx ${keeperResult.txHash}${
                  keeperResult.bountyTxHash ? ` & claimed bounty (${keeperResult.bountyTxHash})` : ''
                }.`,
                ledgersRemaining: bumpedLedgers,
                daysRemaining: 32,
                createdAt: new Date().toISOString(),
                simulated: false,
              };
              this.state.alerts.unshift(resAlert);
              newAlerts.push(resAlert);

              if (keeperResult.txHash && keeperResult.keeperPublicKey) {
                const activity: BountyActivity = {
                  id: `bnt_${crypto.randomUUID().slice(0, 8)}`,
                  network,
                  contractId: contract.contractId,
                  contractLabel: contract.label,
                  keeper: keeperResult.keeperPublicKey,
                  mode: keeperResult.mode || 'extend_and_claim',
                  bountyXlm:
                    keeperResult.mode === 'restore_and_claim'
                      ? endowment.bountyPerBumpXlm * 2
                      : endowment.bountyPerBumpXlm,
                  txHash: keeperResult.txHash,
                  bountyTxHash: keeperResult.bountyTxHash,
                  createdAt: new Date().toISOString(),
                };
                this.state.bountyActivities ||= [];
                this.state.bountyActivities.unshift(activity);
                newBounties.push(activity);
              }
            }
          }
        }
      }

      this.state.alerts = this.state.alerts.slice(0, 100);
      this.state.bountyActivities = (this.state.bountyActivities || []).slice(0, 100);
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
        void dispatchWebhooks(this.state.webhooks, alert);
      }
      for (const end of updatedEndowments) {
        this.broadcast('endowment_updated', end);
      }
      for (const bounty of newBounties) {
        this.broadcast('bounty_activity', bounty);
      }
    } finally {
      this.runningNetworks.delete(network);
    }
  }
}
