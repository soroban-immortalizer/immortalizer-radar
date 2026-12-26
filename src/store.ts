import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StoreState, WatchedContract } from './types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '../data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');

export const SEED_CONTRACTS: WatchedContract[] = [
  {
    id: 'mainnet:CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA',
    network: 'mainnet',
    contractId: 'CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA',
    label: 'Native XLM SAC',
    category: 'SAC',
    addedAt: new Date().toISOString(),
  },
  {
    id: 'mainnet:CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75',
    network: 'mainnet',
    contractId: 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75',
    label: 'Circle USDC SAC',
    category: 'SAC',
    addedAt: new Date().toISOString(),
  },
  {
    id: 'testnet:CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
    network: 'testnet',
    contractId: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
    label: 'Testnet Native XLM SAC',
    category: 'SAC',
    addedAt: new Date().toISOString(),
  },
  {
    id: 'testnet:CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA',
    network: 'testnet',
    contractId: 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA',
    label: 'Testnet USDC SAC',
    category: 'SAC',
    addedAt: new Date().toISOString(),
  },
];

function createDefaultState(): StoreState {
  return {
    contracts: [...SEED_CONTRACTS],
    snapshots: {},
    endowments: [],
    alerts: [],
    bountyActivities: [],
    latestLedgers: { mainnet: 0, testnet: 0 },
    protocolVersions: { mainnet: 0, testnet: 0 },
    lastScanAt: { mainnet: null, testnet: null },
    webhooks: [],
  };
}

export function loadState(): StoreState {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    if (!fs.existsSync(STATE_FILE)) {
      const initial = createDefaultState();
      saveState(initial);
      return initial;
    }
    const raw = fs.readFileSync(STATE_FILE, 'utf-8');
    const parsed = JSON.parse(raw) as StoreState;
    if (!parsed.contracts || parsed.contracts.length === 0) {
      parsed.contracts = [...SEED_CONTRACTS];
    }
    parsed.snapshots ||= {};
    parsed.endowments ||= [];
    parsed.alerts ||= [];
    parsed.bountyActivities ||= [];
    parsed.latestLedgers ||= { mainnet: 0, testnet: 0 };
    parsed.protocolVersions ||= { mainnet: 0, testnet: 0 };
    parsed.lastScanAt ||= { mainnet: null, testnet: null };
    parsed.webhooks ||= [];
    return parsed;
  } catch {
    return createDefaultState();
  }
}

export function saveState(state: StoreState): void {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  const tmpFile = `${STATE_FILE}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(state, null, 2), 'utf-8');
  fs.renameSync(tmpFile, STATE_FILE);
}
