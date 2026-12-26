export type NetworkId = 'mainnet' | 'testnet';

export type ContractStatus =
  | 'IMMORTAL'
  | 'HEALTHY'
  | 'EXPIRING_SOON'
  | 'CRITICAL'
  | 'ARCHIVED'
  | 'ERROR'
  | 'NOT_FOUND';

export interface StorageKeyRef {
  keyXdr: string;
  label?: string;
}

export interface WatchedContract {
  id: string; // `${network}:${contractId}`
  network: NetworkId;
  contractId: string;
  label: string;
  category: 'SAC' | 'DeFi' | 'Token' | 'Custom';
  addedAt: string;
  storageKeys?: StorageKeyRef[];
  lastKnownWasmHash?: string | null;
}

export interface PersistentEntrySnapshot {
  keyXdr: string;
  label?: string;
  liveUntilLedger: number | null;
  ledgersRemaining: number | null;
  daysRemaining: number | null;
  bytes: number;
  status: ContractStatus;
}

export interface ContractTtlSnapshot {
  id: string;
  watchedId: string;
  network: NetworkId;
  contractId: string;
  checkedAt: string;
  currentLedger: number;
  protocolVersion: number;
  executableType: 'SAC' | 'WASM' | 'UNKNOWN';
  wasmHash: string | null;
  instanceLiveUntilLedger: number | null;
  instanceLedgersRemaining: number | null;
  instanceDaysRemaining: number | null;
  instanceBytes: number;
  wasmLiveUntilLedger: number | null;
  wasmLedgersRemaining: number | null;
  wasmDaysRemaining: number | null;
  wasmBytes: number;
  estAnnualRentXlm: string;
  estMonthlyRentXlm: string;
  status: ContractStatus;
  fetchError?: string;
  persistentEntries?: PersistentEntrySnapshot[];
  rentSource?: 'network_config' | 'heuristic';
}

export interface ForeverEndowment {
  id: string;
  network: NetworkId;
  watchedId: string;
  contractId: string;
  contractLabel: string;
  sponsor: string;
  principalXlm: number;
  apyPercent: number;
  accruedYieldXlm: number;
  annualYieldXlm: number;
  estAnnualRentXlm: number;
  selfSustaining: boolean;
  runwayLabel: string; // 'INFINITE ∞' or 'X.X yrs'
  autoBumpThresholdDays: number;
  bountyPerBumpXlm: number;
  totalBumps: number;
  lastBumpAt?: string;
  active: boolean;
  createdAt: string;
  onChain?: boolean;
  txHash?: string;
  contractAddress?: string;
}

export interface WebhookConfig {
  id: string;
  url: string;
  events: Array<'WARN' | 'CRITICAL' | 'ARCHIVED' | 'RESURRECTED'>;
  active: boolean;
  createdAt: string;
  secret?: string;
  hasSecret?: boolean;
  lastDeliveryAt?: string;
  lastStatus?: number | null;
  failureCount?: number;
}

export interface RadarAlert {
  id: string;
  network: NetworkId;
  watchedId: string;
  contractId: string;
  label: string;
  severity: 'WARN' | 'CRITICAL' | 'ARCHIVED' | 'RESURRECTED';
  title: string;
  details: string;
  ledgersRemaining: number;
  daysRemaining: number;
  createdAt: string;
  simulated: boolean;
}

export interface BountyActivity {
  id: string;
  network: NetworkId;
  contractId: string;
  contractLabel: string;
  keeper: string;
  mode: 'execute_bump' | 'extend_and_claim' | 'restore_and_claim';
  bountyXlm: number;
  txHash: string;
  bountyTxHash?: string;
  createdAt: string;
}

export interface StoreState {
  contracts: WatchedContract[];
  snapshots: Record<string, ContractTtlSnapshot>;
  endowments: ForeverEndowment[];
  alerts: RadarAlert[];
  bountyActivities?: BountyActivity[];
  latestLedgers: Record<NetworkId, number>;
  protocolVersions: Record<NetworkId, number>;
  lastScanAt: Record<NetworkId, string | null>;
  webhooks: WebhookConfig[];
}
