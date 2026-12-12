export type NetworkId = 'mainnet' | 'testnet';

export type ContractStatus =
  | 'IMMORTAL'
  | 'HEALTHY'
  | 'EXPIRING_SOON'
  | 'CRITICAL'
  | 'ARCHIVED';

export interface WatchedContract {
  id: string; // `${network}:${contractId}`
  network: NetworkId;
  contractId: string;
  label: string;
  category: 'SAC' | 'DeFi' | 'Token' | 'Custom';
  addedAt: string;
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

export interface StoreState {
  contracts: WatchedContract[];
  snapshots: Record<string, ContractTtlSnapshot>;
  endowments: ForeverEndowment[];
  alerts: RadarAlert[];
  latestLedgers: Record<NetworkId, number>;
  protocolVersions: Record<NetworkId, number>;
  lastScanAt: Record<NetworkId, string | null>;
}
