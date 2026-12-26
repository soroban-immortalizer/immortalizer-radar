import { Keypair, Networks, TransactionBuilder } from '@stellar/stellar-sdk';
import { fetchAccountXlmBalance } from './sorobanRpc.js';
import { ContractTtlSnapshot, ForeverEndowment, NetworkId, WatchedContract } from './types.js';
import {
  buildEndowmentContractXdr,
  buildTtlMaintenanceXdr,
  getEndowmentContractId,
  submitSignedXdr,
} from './xdrBuilder.js';

export const KEEPER_LOW_BALANCE_XLM = Number(process.env.KEEPER_LOW_BALANCE_XLM || 5);
const BALANCE_CACHE_MS = 60_000;

export interface KeeperStatus {
  enabled: boolean;
  publicKey: string | null;
  endowmentContractId: string | null;
  balanceXlm: number | null;
  lowBalance: boolean;
  lowBalanceThresholdXlm: number;
  lastBalanceCheckAt: string | null;
  totalSubmitted: number;
  lastTxHash: string | null;
  lastError: string | null;
}

const statsByNetwork: Record<
  NetworkId,
  {
    balanceXlm: number | null;
    lastBalanceCheckAt: string | null;
    lastBalanceCheckMs: number;
    totalSubmitted: number;
    lastTxHash: string | null;
    lastError: string | null;
  }
> = {
  mainnet: {
    balanceXlm: null,
    lastBalanceCheckAt: null,
    lastBalanceCheckMs: 0,
    totalSubmitted: 0,
    lastTxHash: null,
    lastError: null,
  },
  testnet: {
    balanceXlm: null,
    lastBalanceCheckAt: null,
    lastBalanceCheckMs: 0,
    totalSubmitted: 0,
    lastTxHash: null,
    lastError: null,
  },
};

const lastAttemptMsByContract = new Map<string, number>();
const KEEPER_COOLDOWN_MS = 5 * 60 * 1000;

function getKeeperKeypair(network: NetworkId): Keypair | null {
  const secret =
    network === 'mainnet'
      ? process.env.KEEPER_SECRET_KEY_MAINNET
      : process.env.KEEPER_SECRET_KEY_TESTNET;
  if (!secret || !secret.trim()) return null;
  try {
    return Keypair.fromSecret(secret.trim());
  } catch {
    return null;
  }
}

export async function refreshKeeperHealth(network: NetworkId): Promise<KeeperStatus> {
  const kp = getKeeperKeypair(network);
  const st = statsByNetwork[network];
  if (!kp) {
    return getKeeperStatus(network);
  }
  const now = Date.now();
  if (now - st.lastBalanceCheckMs >= BALANCE_CACHE_MS) {
    const bal = await fetchAccountXlmBalance(network, kp.publicKey());
    if (bal !== null) {
      st.balanceXlm = bal;
    }
    st.lastBalanceCheckMs = now;
    st.lastBalanceCheckAt = new Date(now).toISOString();
  }
  return getKeeperStatus(network);
}

export function getKeeperStatus(network: NetworkId): KeeperStatus {
  const kp = getKeeperKeypair(network);
  const st = statsByNetwork[network];
  const lowBalance =
    Boolean(kp) && st.balanceXlm !== null && st.balanceXlm < KEEPER_LOW_BALANCE_XLM;
  return {
    enabled: Boolean(kp),
    publicKey: kp ? kp.publicKey() : null,
    endowmentContractId: getEndowmentContractId(network),
    balanceXlm: st.balanceXlm,
    lowBalance,
    lowBalanceThresholdXlm: KEEPER_LOW_BALANCE_XLM,
    lastBalanceCheckAt: st.lastBalanceCheckAt,
    totalSubmitted: st.totalSubmitted,
    lastTxHash: st.lastTxHash,
    lastError: st.lastError,
  };
}

export interface KeeperExecutionResult {
  executed: boolean;
  reason?: string;
  txHash?: string;
  bountyTxHash?: string;
  keeperPublicKey?: string;
  mode?: 'execute_bump' | 'extend_and_claim' | 'restore_and_claim';
}

export async function executeKeeperMaintenance(params: {
  network: NetworkId;
  contract: WatchedContract;
  snapshot: ContractTtlSnapshot;
  endowment: ForeverEndowment;
}): Promise<KeeperExecutionResult> {
  const { network, contract, snapshot, endowment } = params;
  const kp = getKeeperKeypair(network);
  if (!kp) {
    return { executed: false, reason: 'no_keeper_key' };
  }

  const now = Date.now();
  const lastAttempt = lastAttemptMsByContract.get(contract.id) ?? 0;
  if (now - lastAttempt < KEEPER_COOLDOWN_MS) {
    return { executed: false, reason: 'cooldown' };
  }
  lastAttemptMsByContract.set(contract.id, now);

  const action = snapshot.status === 'ARCHIVED' ? 'restore' : 'extend';
  const networkPassphrase = network === 'mainnet' ? Networks.PUBLIC : Networks.TESTNET;
  const extendToLedgers = 535680; // ~32 days
  const endowmentContractId = getEndowmentContractId(network);

  try {
    // Prefer single-transaction atomic execute_bump when extending live instance+code without extra storage keys
    if (
      action === 'extend' &&
      endowmentContractId &&
      endowment.onChain &&
      !(contract.storageKeys && contract.storageKeys.length > 0)
    ) {
      const atomicBuilt = await buildEndowmentContractXdr({
        network,
        action: 'execute_bump',
        sourceAccount: kp.publicKey(),
        targetContractId: contract.contractId,
      });
      if (atomicBuilt.simulated) {
        const atomicTx = TransactionBuilder.fromXDR(atomicBuilt.xdrBase64, networkPassphrase);
        atomicTx.sign(kp);
        const atomicSubmitted = await submitSignedXdr(network, atomicTx.toXDR());
        if (atomicSubmitted.status === 'SUCCESS') {
          statsByNetwork[network].totalSubmitted += 1;
          statsByNetwork[network].lastTxHash = atomicSubmitted.hash;
          statsByNetwork[network].lastError = null;
          return {
            executed: true,
            txHash: atomicSubmitted.hash,
            bountyTxHash: atomicSubmitted.hash,
            keeperPublicKey: kp.publicKey(),
            mode: 'execute_bump',
          };
        }
      }
    }

    const built = await buildTtlMaintenanceXdr({
      network,
      action,
      contractId: contract.contractId,
      wasmHash: snapshot.wasmHash ?? contract.lastKnownWasmHash,
      extraStorageKeys: contract.storageKeys?.map((k) => k.keyXdr),
      sourceAccount: kp.publicKey(),
      extendToLedgers,
    });

    if (!built.simulated) {
      statsByNetwork[network].lastError = built.simulationError || 'Simulation failed';
      return { executed: false, reason: statsByNetwork[network].lastError };
    }

    const tx = TransactionBuilder.fromXDR(built.xdrBase64, networkPassphrase);
    tx.sign(kp);

    const submitted = await submitSignedXdr(network, tx.toXDR());
    if (submitted.status !== 'SUCCESS') {
      statsByNetwork[network].lastError = submitted.message || submitted.status;
      return { executed: false, reason: statsByNetwork[network].lastError };
    }

    statsByNetwork[network].totalSubmitted += 1;
    statsByNetwork[network].lastTxHash = submitted.hash;
    statsByNetwork[network].lastError = null;

    let bountyTxHash: string | undefined;
    if (endowmentContractId && endowment.onChain) {
      try {
        const newLiveUntilLedger = (snapshot.currentLedger || 0) + extendToLedgers;
        const bountyBuilt = await buildEndowmentContractXdr({
          network,
          action: 'claim_bounty',
          sourceAccount: kp.publicKey(),
          targetContractId: contract.contractId,
          isRestore: action === 'restore',
          newLiveUntilLedger,
        });
        if (bountyBuilt.simulated) {
          const bountyTx = TransactionBuilder.fromXDR(bountyBuilt.xdrBase64, networkPassphrase);
          bountyTx.sign(kp);
          const bountyRes = await submitSignedXdr(network, bountyTx.toXDR());
          if (bountyRes.status === 'SUCCESS') {
            bountyTxHash = bountyRes.hash;
          }
        }
      } catch {
        // Non-fatal if bounty claim fails (e.g. cooldown or not authorized yet)
      }
    }

    return {
      executed: true,
      txHash: submitted.hash,
      bountyTxHash,
      keeperPublicKey: kp.publicKey(),
      mode: action === 'restore' ? 'restore_and_claim' : 'extend_and_claim',
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Keeper execution error';
    statsByNetwork[network].lastError = msg;
    return { executed: false, reason: msg };
  }
}
