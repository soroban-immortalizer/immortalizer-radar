import crypto from 'node:crypto';
import { Address, xdr } from '@stellar/stellar-sdk';
import { ContractStatus, ContractTtlSnapshot, NetworkId, WatchedContract } from './types.js';

export const SOROBAN_RPC_URLS: Record<NetworkId, string> = {
  mainnet: 'https://mainnet.sorobanrpc.com',
  testnet: 'https://soroban-testnet.stellar.org',
};

// ~5.2s per Stellar ledger => ~16,615 ledgers/day
export const LEDGERS_PER_DAY = 16615;
const RPC_TIMEOUT_MS = 10000;

async function rpcCall<T>(network: NetworkId, method: string, params?: unknown): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RPC_TIMEOUT_MS);
  try {
    const res = await fetch(SOROBAN_RPC_URLS[network], {
      method: 'POST',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method,
        ...(params !== undefined ? { params } : {}),
      }),
    });
    if (!res.ok) {
      throw new Error(`Soroban RPC HTTP ${res.status}`);
    }
    const json = (await res.json()) as { result?: T; error?: { message: string } };
    if (json.error) {
      throw new Error(json.error.message);
    }
    return json.result as T;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchLatestLedgerInfo(
  network: NetworkId
): Promise<{ sequence: number; protocolVersion: number }> {
  const res = await rpcCall<{ sequence: number; protocolVersion: number }>(
    network,
    'getLatestLedger'
  );
  return {
    sequence: res.sequence ?? 0,
    protocolVersion: res.protocolVersion ?? 0,
  };
}

export function buildInstanceLedgerKey(contractId: string): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: Address.fromString(contractId).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent(),
    })
  );
}

export function buildContractCodeLedgerKey(wasmHashHex: string): xdr.LedgerKey {
  return xdr.LedgerKey.contractCode(
    new xdr.LedgerKeyContractCode({
      hash: Buffer.from(wasmHashHex, 'hex'),
    })
  );
}

interface GetLedgerEntriesResult {
  entries?: Array<{
    key: string;
    xdr: string;
    lastModifiedLedgerSeq: number;
    liveUntilLedgerSeq?: number;
  }>;
  latestLedger: number;
}

export function estimateAnnualRentXlm(totalBytes: number): { annual: string; monthly: string } {
  // Approximate Soroban persistent state rent heuristic (bytes * 0.00012 XLM/yr + base tx fee)
  const effectiveBytes = Math.max(totalBytes, 512);
  const annual = effectiveBytes * 0.00012 + 0.05;
  return {
    annual: annual.toFixed(3),
    monthly: (annual / 12).toFixed(4),
  };
}

export function deriveStatus(
  ledgersRemaining: number | null,
  hasActiveEndowment: boolean
): ContractStatus {
  if (ledgersRemaining === null || ledgersRemaining <= 0) {
    return 'ARCHIVED';
  }
  const days = ledgersRemaining / LEDGERS_PER_DAY;
  if (days < 3) return 'CRITICAL';
  if (days < 14) return 'EXPIRING_SOON';
  if (hasActiveEndowment) return 'IMMORTAL';
  return 'HEALTHY';
}

export async function scanContractTtl(
  contract: WatchedContract,
  hasActiveEndowment: boolean
): Promise<ContractTtlSnapshot> {
  const checkedAt = new Date().toISOString();

  try {
    const ledgerInfo = await fetchLatestLedgerInfo(contract.network);
    const currentLedger = ledgerInfo.sequence;

    const instanceKey = buildInstanceLedgerKey(contract.contractId);
    const entryRes = await rpcCall<GetLedgerEntriesResult>(contract.network, 'getLedgerEntries', {
      keys: [instanceKey.toXDR('base64')],
    });

    const instanceEntry = entryRes.entries?.[0];
    if (!instanceEntry) {
      const rent = estimateAnnualRentXlm(0);
      return {
        id: `ttl_${crypto.randomUUID().slice(0, 8)}`,
        watchedId: contract.id,
        network: contract.network,
        contractId: contract.contractId,
        checkedAt,
        currentLedger,
        protocolVersion: ledgerInfo.protocolVersion,
        executableType: 'UNKNOWN',
        wasmHash: null,
        instanceLiveUntilLedger: null,
        instanceLedgersRemaining: 0,
        instanceDaysRemaining: 0,
        instanceBytes: 0,
        wasmLiveUntilLedger: null,
        wasmLedgersRemaining: null,
        wasmDaysRemaining: null,
        wasmBytes: 0,
        estAnnualRentXlm: rent.annual,
        estMonthlyRentXlm: rent.monthly,
        status: 'ARCHIVED',
      };
    }

    const instanceBuf = Buffer.from(instanceEntry.xdr, 'base64');
    const instanceBytes = instanceBuf.length;
    const instanceLiveUntil = instanceEntry.liveUntilLedgerSeq ?? currentLedger;
    const instanceLedgersRemaining = Math.max(0, instanceLiveUntil - currentLedger);
    const instanceDaysRemaining = Number((instanceLedgersRemaining / LEDGERS_PER_DAY).toFixed(2));

    let executableType: ContractTtlSnapshot['executableType'] = 'SAC';
    let wasmHash: string | null = null;
    let wasmLiveUntilLedger: number | null = null;
    let wasmLedgersRemaining: number | null = null;
    let wasmDaysRemaining: number | null = null;
    let wasmBytes = 0;

    try {
      const ledgerData = xdr.LedgerEntryData.fromXDR(instanceBuf);
      const instanceVal = ledgerData.contractData().val().instance();
      const exec = instanceVal.executable();
      if (exec.switch().name === 'contractExecutableWasm') {
        executableType = 'WASM';
        wasmHash = Buffer.from(exec.wasmHash()).toString('hex');

        const codeKey = buildContractCodeLedgerKey(wasmHash);
        const codeRes = await rpcCall<GetLedgerEntriesResult>(
          contract.network,
          'getLedgerEntries',
          { keys: [codeKey.toXDR('base64')] }
        );
        const codeEntry = codeRes.entries?.[0];
        if (codeEntry) {
          wasmBytes = Buffer.from(codeEntry.xdr, 'base64').length;
          wasmLiveUntilLedger = codeEntry.liveUntilLedgerSeq ?? currentLedger;
          wasmLedgersRemaining = Math.max(0, wasmLiveUntilLedger - currentLedger);
          wasmDaysRemaining = Number((wasmLedgersRemaining / LEDGERS_PER_DAY).toFixed(2));
        } else {
          wasmLedgersRemaining = 0;
          wasmDaysRemaining = 0;
        }
      }
    } catch {
      // Fallback gracefully if XDR parsing varies
    }

    const minLedgers =
      wasmLedgersRemaining !== null
        ? Math.min(instanceLedgersRemaining, wasmLedgersRemaining)
        : instanceLedgersRemaining;

    const rent = estimateAnnualRentXlm(instanceBytes + wasmBytes);
    const status = deriveStatus(minLedgers, hasActiveEndowment);

    return {
      id: `ttl_${crypto.randomUUID().slice(0, 8)}`,
      watchedId: contract.id,
      network: contract.network,
      contractId: contract.contractId,
      checkedAt,
      currentLedger,
      protocolVersion: ledgerInfo.protocolVersion,
      executableType,
      wasmHash,
      instanceLiveUntilLedger: instanceLiveUntil,
      instanceLedgersRemaining,
      instanceDaysRemaining,
      instanceBytes,
      wasmLiveUntilLedger,
      wasmLedgersRemaining,
      wasmDaysRemaining,
      wasmBytes,
      estAnnualRentXlm: rent.annual,
      estMonthlyRentXlm: rent.monthly,
      status,
    };
  } catch (err) {
    const rent = estimateAnnualRentXlm(0);
    return {
      id: `ttl_${crypto.randomUUID().slice(0, 8)}`,
      watchedId: contract.id,
      network: contract.network,
      contractId: contract.contractId,
      checkedAt,
      currentLedger: 0,
      protocolVersion: 0,
      executableType: 'UNKNOWN',
      wasmHash: null,
      instanceLiveUntilLedger: null,
      instanceLedgersRemaining: null,
      instanceDaysRemaining: null,
      instanceBytes: 0,
      wasmLiveUntilLedger: null,
      wasmLedgersRemaining: null,
      wasmDaysRemaining: null,
      wasmBytes: 0,
      estAnnualRentXlm: rent.annual,
      estMonthlyRentXlm: rent.monthly,
      status: 'HEALTHY',
      fetchError: err instanceof Error ? err.message : 'Soroban RPC scan error',
    };
  }
}
