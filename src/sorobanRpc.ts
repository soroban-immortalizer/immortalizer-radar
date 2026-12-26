import crypto from 'node:crypto';
import { Address, Keypair, scValToNative, xdr } from '@stellar/stellar-sdk';
import {
  ContractStatus,
  ContractTtlSnapshot,
  ForeverEndowment,
  NetworkId,
  PersistentEntrySnapshot,
  WatchedContract,
} from './types.js';

export const SOROBAN_RPC_URLS: Record<NetworkId, string> = {
  mainnet: 'https://mainnet.sorobanrpc.com',
  testnet: 'https://soroban-testnet.stellar.org',
};

// ~5.2s per Stellar ledger => ~16,615 ledgers/day
export const LEDGERS_PER_DAY = 16615;
const LEDGERS_PER_YEAR = LEDGERS_PER_DAY * 365;
const RPC_TIMEOUT_MS = 10000;
const BATCH_CHUNK_SIZE = 100;
const RENT_CACHE_TTL_MS = 5 * 60 * 1000;

export interface NetworkRentConfig {
  feeWrite1KbStroops: number;
  persistentRentRateDenominator: number;
  source: 'network_config' | 'heuristic';
  fetchedAtMs: number;
}

const rentConfigCache: Partial<Record<NetworkId, NetworkRentConfig>> = {};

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

export async function fetchAccountXlmBalance(
  network: NetworkId,
  publicKey: string
): Promise<number | null> {
  try {
    const key = xdr.LedgerKey.account(
      new xdr.LedgerKeyAccount({
        accountId: Keypair.fromPublicKey(publicKey).xdrPublicKey(),
      })
    );
    const res = await rpcCall<GetLedgerEntriesResult>(network, 'getLedgerEntries', {
      keys: [key.toXDR('base64')],
    });
    const entry = res.entries?.[0];
    if (!entry) return null;
    const data = xdr.LedgerEntryData.fromXDR(entry.xdr, 'base64');
    const stroops = Number(data.account().balance().toString());
    return Number((stroops / 10_000_000).toFixed(4));
  } catch {
    return null;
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

interface GetLedgerEntriesEntry {
  key: string;
  xdr: string;
  lastModifiedLedgerSeq: number;
  liveUntilLedgerSeq?: number;
}

interface GetLedgerEntriesResult {
  entries?: GetLedgerEntriesEntry[];
  latestLedger: number;
}

async function getLedgerEntriesBatched(
  network: NetworkId,
  keysBase64: string[]
): Promise<Map<string, GetLedgerEntriesEntry>> {
  const result = new Map<string, GetLedgerEntriesEntry>();
  if (keysBase64.length === 0) return result;

  for (let i = 0; i < keysBase64.length; i += BATCH_CHUNK_SIZE) {
    const chunk = keysBase64.slice(i, i + BATCH_CHUNK_SIZE);
    const res = await rpcCall<GetLedgerEntriesResult>(network, 'getLedgerEntries', {
      keys: chunk,
    });
    for (const entry of res.entries ?? []) {
      result.set(entry.key, entry);
    }
  }
  return result;
}

export async function fetchNetworkRentConfig(network: NetworkId): Promise<NetworkRentConfig> {
  const cached = rentConfigCache[network];
  if (cached && Date.now() - cached.fetchedAtMs < RENT_CACHE_TTL_MS) {
    return cached;
  }

  try {
    const ledgerCostKey = xdr.LedgerKey.configSetting(
      new xdr.LedgerKeyConfigSetting({
        configSettingId: xdr.ConfigSettingId.configSettingContractLedgerCostV0(),
      })
    ).toXDR('base64');

    const archivalKey = xdr.LedgerKey.configSetting(
      new xdr.LedgerKeyConfigSetting({
        configSettingId: xdr.ConfigSettingId.configSettingStateArchival(),
      })
    ).toXDR('base64');

    const entries = await getLedgerEntriesBatched(network, [ledgerCostKey, archivalKey]);

    let feeWrite1KbStroops = 10_000;
    let persistentRentRateDenominator = 2103;

    const costEntry = entries.get(ledgerCostKey);
    if (costEntry) {
      const data = xdr.LedgerEntryData.fromXDR(Buffer.from(costEntry.xdr, 'base64'));
      const ledgerCost = data.configSetting().contractLedgerCost();
      feeWrite1KbStroops = Number(ledgerCost.writeFee1KbBucketListLow().toString());
    }

    const archivalEntry = entries.get(archivalKey);
    if (archivalEntry) {
      const data = xdr.LedgerEntryData.fromXDR(Buffer.from(archivalEntry.xdr, 'base64'));
      const archival = data.configSetting().stateArchivalSettings();
      persistentRentRateDenominator = Number(archival.persistentRentRateDenominator().toString());
    }

    const cfg: NetworkRentConfig = {
      feeWrite1KbStroops: Math.max(1, feeWrite1KbStroops),
      persistentRentRateDenominator: Math.max(1, persistentRentRateDenominator),
      source: 'network_config',
      fetchedAtMs: Date.now(),
    };
    rentConfigCache[network] = cfg;
    return cfg;
  } catch {
    return {
      feeWrite1KbStroops: 10_000,
      persistentRentRateDenominator: 2103,
      source: 'heuristic',
      fetchedAtMs: Date.now(),
    };
  }
}

export function estimateAnnualRentXlm(
  totalBytes: number,
  rentConfig?: NetworkRentConfig
): { annual: string; monthly: string; source: 'network_config' | 'heuristic' } {
  const effectiveBytes = Math.max(totalBytes, 512);
  if (rentConfig && rentConfig.source === 'network_config') {
    // Soroban persistent rent formula: (bytes * feeWrite1Kb / 1024) * ledgers / persistentRentRateDenominator
    const stroopsPerLedger =
      (effectiveBytes * rentConfig.feeWrite1KbStroops) /
      (1024 * rentConfig.persistentRentRateDenominator);
    const annualStroops = stroopsPerLedger * LEDGERS_PER_YEAR + 50_000; // + base tx fee buffer
    const annual = annualStroops / 10_000_000;
    return {
      annual: annual.toFixed(3),
      monthly: (annual / 12).toFixed(4),
      source: 'network_config',
    };
  }

  const annual = effectiveBytes * 0.00012 + 0.05;
  return {
    annual: annual.toFixed(3),
    monthly: (annual / 12).toFixed(4),
    source: 'heuristic',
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

export async function scanContractsBatch(
  network: NetworkId,
  contracts: WatchedContract[],
  endowedIds: Set<string>,
  prevSnapshots: Record<string, ContractTtlSnapshot> = {}
): Promise<{
  latestLedger: number;
  protocolVersion: number;
  snapshots: Record<string, ContractTtlSnapshot>;
}> {
  const checkedAt = new Date().toISOString();
  const snapshots: Record<string, ContractTtlSnapshot> = {};
  if (contracts.length === 0) {
    return { latestLedger: 0, protocolVersion: 0, snapshots };
  }

  let ledgerInfo: { sequence: number; protocolVersion: number };
  let rentConfig: NetworkRentConfig;
  const instanceKeyByContract = new Map<string, string>();
  const allKeysSet = new Set<string>();

  for (const c of contracts) {
    try {
      const ik = buildInstanceLedgerKey(c.contractId).toXDR('base64');
      instanceKeyByContract.set(c.id, ik);
      allKeysSet.add(ik);
      for (const sk of c.storageKeys ?? []) {
        allKeysSet.add(sk.keyXdr);
      }
    } catch {
      // Invalid contract ID handled per-contract below
    }
  }

  try {
    [ledgerInfo, rentConfig] = await Promise.all([
      fetchLatestLedgerInfo(network),
      fetchNetworkRentConfig(network),
    ]);
    const currentLedger = ledgerInfo.sequence;
    const entryMap = await getLedgerEntriesBatched(network, Array.from(allKeysSet));

    // Extract wasm hashes and batch fetch code entries
    const wasmHashByContract = new Map<string, string>();
    const codeKeysSet = new Set<string>();
    const codeKeyByWasmHash = new Map<string, string>();

    for (const c of contracts) {
      const ik = instanceKeyByContract.get(c.id);
      const instanceEntry = ik ? entryMap.get(ik) : undefined;
      if (instanceEntry) {
        try {
          const ledgerData = xdr.LedgerEntryData.fromXDR(Buffer.from(instanceEntry.xdr, 'base64'));
          const exec = ledgerData.contractData().val().instance().executable();
          if (exec.switch().name === 'contractExecutableWasm') {
            const hashHex = Buffer.from(exec.wasmHash()).toString('hex');
            wasmHashByContract.set(c.id, hashHex);
            c.lastKnownWasmHash = hashHex;
            const ck = buildContractCodeLedgerKey(hashHex).toXDR('base64');
            codeKeyByWasmHash.set(hashHex, ck);
            codeKeysSet.add(ck);
          }
        } catch {
          // Ignore malformed instance XDR
        }
      } else if (c.lastKnownWasmHash) {
        // Still check WASM code TTL even if instance was archived
        const ck = buildContractCodeLedgerKey(c.lastKnownWasmHash).toXDR('base64');
        codeKeyByWasmHash.set(c.lastKnownWasmHash, ck);
        codeKeysSet.add(ck);
      }
    }

    const codeEntryMap = await getLedgerEntriesBatched(network, Array.from(codeKeysSet));

    for (const c of contracts) {
      const hasEndowment = endowedIds.has(c.id);
      const ik = instanceKeyByContract.get(c.id);
      const instanceEntry = ik ? entryMap.get(ik) : undefined;
      const prev = prevSnapshots[c.id];

      // Evaluate registered persistent storage keys
      const persistentEntries: PersistentEntrySnapshot[] = [];
      let persistentBytes = 0;
      let minPersistentLedgers: number | null = null;

      for (const sk of c.storageKeys ?? []) {
        const pEntry = entryMap.get(sk.keyXdr);
        if (!pEntry) {
          persistentEntries.push({
            keyXdr: sk.keyXdr,
            label: sk.label,
            liveUntilLedger: null,
            ledgersRemaining: 0,
            daysRemaining: 0,
            bytes: 0,
            status: 'ARCHIVED',
          });
          minPersistentLedgers = 0;
        } else {
          const bytes = Buffer.from(pEntry.xdr, 'base64').length;
          persistentBytes += bytes;
          const liveUntil = pEntry.liveUntilLedgerSeq ?? currentLedger;
          const rem = Math.max(0, liveUntil - currentLedger);
          minPersistentLedgers =
            minPersistentLedgers === null ? rem : Math.min(minPersistentLedgers, rem);
          persistentEntries.push({
            keyXdr: sk.keyXdr,
            label: sk.label,
            liveUntilLedger: liveUntil,
            ledgersRemaining: rem,
            daysRemaining: Number((rem / LEDGERS_PER_DAY).toFixed(2)),
            bytes,
            status: deriveStatus(rem, hasEndowment),
          });
        }
      }

      if (!instanceEntry) {
        const wasPreviouslyAlive =
          Boolean(prev && prev.instanceLiveUntilLedger !== null) || Boolean(c.lastKnownWasmHash);
        const rent = estimateAnnualRentXlm(persistentBytes, rentConfig);
        snapshots[c.id] = {
          id: `ttl_${crypto.randomUUID().slice(0, 8)}`,
          watchedId: c.id,
          network,
          contractId: c.contractId,
          checkedAt,
          currentLedger,
          protocolVersion: ledgerInfo.protocolVersion,
          executableType: c.lastKnownWasmHash ? 'WASM' : 'UNKNOWN',
          wasmHash: c.lastKnownWasmHash ?? null,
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
          rentSource: rent.source,
          persistentEntries,
          status: wasPreviouslyAlive ? 'ARCHIVED' : 'NOT_FOUND',
        };
        continue;
      }

      const instanceBytes = Buffer.from(instanceEntry.xdr, 'base64').length;
      const instanceLiveUntil = instanceEntry.liveUntilLedgerSeq ?? currentLedger;
      const instanceLedgersRemaining = Math.max(0, instanceLiveUntil - currentLedger);
      const instanceDaysRemaining = Number((instanceLedgersRemaining / LEDGERS_PER_DAY).toFixed(2));

      const wasmHash = wasmHashByContract.get(c.id) ?? null;
      let executableType: ContractTtlSnapshot['executableType'] = wasmHash ? 'WASM' : 'SAC';
      let wasmLiveUntilLedger: number | null = null;
      let wasmLedgersRemaining: number | null = null;
      let wasmDaysRemaining: number | null = null;
      let wasmBytes = 0;

      if (wasmHash) {
        const ck = codeKeyByWasmHash.get(wasmHash);
        const codeEntry = ck ? codeEntryMap.get(ck) : undefined;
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

      let minLedgers = instanceLedgersRemaining;
      if (wasmLedgersRemaining !== null) {
        minLedgers = Math.min(minLedgers, wasmLedgersRemaining);
      }
      if (minPersistentLedgers !== null) {
        minLedgers = Math.min(minLedgers, minPersistentLedgers);
      }

      const rent = estimateAnnualRentXlm(instanceBytes + wasmBytes + persistentBytes, rentConfig);
      const status = deriveStatus(minLedgers, hasEndowment);

      snapshots[c.id] = {
        id: `ttl_${crypto.randomUUID().slice(0, 8)}`,
        watchedId: c.id,
        network,
        contractId: c.contractId,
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
        rentSource: rent.source,
        persistentEntries,
        status,
      };
    }

    return {
      latestLedger: ledgerInfo.sequence,
      protocolVersion: ledgerInfo.protocolVersion,
      snapshots,
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : 'Soroban RPC scan error';
    const rent = estimateAnnualRentXlm(0);
    for (const c of contracts) {
      snapshots[c.id] = {
        id: `ttl_${crypto.randomUUID().slice(0, 8)}`,
        watchedId: c.id,
        network,
        contractId: c.contractId,
        checkedAt,
        currentLedger: 0,
        protocolVersion: 0,
        executableType: 'UNKNOWN',
        wasmHash: c.lastKnownWasmHash ?? null,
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
        rentSource: 'heuristic',
        status: 'ERROR',
        fetchError: errMsg,
      };
    }
    return { latestLedger: 0, protocolVersion: 0, snapshots };
  }
}

export async function scanContractTtl(
  contract: WatchedContract,
  hasActiveEndowment: boolean,
  prevSnapshot?: ContractTtlSnapshot
): Promise<ContractTtlSnapshot> {
  const endowedIds = new Set<string>(hasActiveEndowment ? [contract.id] : []);
  const prevMap = prevSnapshot ? { [contract.id]: prevSnapshot } : {};
  const { snapshots } = await scanContractsBatch(contract.network, [contract], endowedIds, prevMap);
  return snapshots[contract.id];
}

export async function fetchOnChainEndowment(
  network: NetworkId,
  endowmentContractId: string,
  targetContract: WatchedContract
): Promise<ForeverEndowment | null> {
  try {
    const keyVal = xdr.ScVal.scvVec([
      xdr.ScVal.scvSymbol('Endowment'),
      Address.fromString(targetContract.contractId).toScVal(),
    ]);
    const ledgerKey = xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: Address.fromString(endowmentContractId).toScAddress(),
        key: keyVal,
        durability: xdr.ContractDataDurability.persistent(),
      })
    ).toXDR('base64');

    const map = await getLedgerEntriesBatched(network, [ledgerKey]);
    const entry = map.get(ledgerKey);
    if (!entry) return null;

    const ledgerData = xdr.LedgerEntryData.fromXDR(Buffer.from(entry.xdr, 'base64'));
    const native = scValToNative(ledgerData.contractData().val()) as Record<string, unknown>;

    const principalXlm = Number(BigInt(String(native.principal ?? 0))) / 10_000_000;
    const accruedYieldXlm = Number(BigInt(String(native.accrued_yield ?? 0))) / 10_000_000;
    const bountyPerBumpXlm = Number(BigInt(String(native.bounty_per_bump ?? 0))) / 10_000_000;
    const minTtlLedgers = Number(native.min_ttl_ledgers ?? 116305);
    const autoBumpThresholdDays = Math.max(1, Math.round(minTtlLedgers / LEDGERS_PER_DAY));
    const active = Boolean(native.active);
    const totalBumps = Number(native.total_bumps ?? 0);
    const sponsor = String(native.sponsor ?? '');

    return {
      id: `chain_${network}_${targetContract.contractId.slice(0, 10)}`,
      network,
      watchedId: targetContract.id,
      contractId: targetContract.contractId,
      contractLabel: targetContract.label,
      sponsor,
      principalXlm,
      apyPercent: 0,
      accruedYieldXlm,
      annualYieldXlm: 0,
      estAnnualRentXlm: 0.5,
      selfSustaining: accruedYieldXlm >= bountyPerBumpXlm,
      runwayLabel: active ? 'ON-CHAIN' : 'INACTIVE',
      autoBumpThresholdDays,
      bountyPerBumpXlm,
      totalBumps,
      active,
      createdAt: new Date().toISOString(),
      onChain: true,
      contractAddress: endowmentContractId,
    };
  } catch {
    return null;
  }
}
