import {
  Account,
  BASE_FEE,
  Horizon,
  Networks,
  Operation,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';
import { buildContractCodeLedgerKey, buildInstanceLedgerKey } from './sorobanRpc.js';
import { NetworkId } from './types.js';

const HORIZON_URLS: Record<NetworkId, string> = {
  mainnet: 'https://horizon.stellar.org',
  testnet: 'https://horizon-testnet.stellar.org',
};

const FALLBACK_SOURCE = 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7';

export async function buildTtlMaintenanceXdr(params: {
  network: NetworkId;
  action: 'extend' | 'restore';
  contractId: string;
  wasmHash?: string | null;
  sourceAccount?: string;
  extendToLedgers?: number;
}): Promise<{ xdrBase64: string; operation: string; footprintKeysCount: number }> {
  const {
    network,
    action,
    contractId,
    wasmHash,
    sourceAccount = FALLBACK_SOURCE,
    extendToLedgers = 535680, // ~32 days
  } = params;

  const networkPassphrase = network === 'mainnet' ? Networks.PUBLIC : Networks.TESTNET;
  const server = new Horizon.Server(HORIZON_URLS[network]);

  let account: Account;
  try {
    const loaded = await server.loadAccount(sourceAccount);
    account = new Account(loaded.accountId(), loaded.sequenceNumber());
  } catch {
    account = new Account(sourceAccount, '0');
  }

  const keys: xdr.LedgerKey[] = [buildInstanceLedgerKey(contractId)];
  if (wasmHash) {
    keys.push(buildContractCodeLedgerKey(wasmHash));
  }

  const footprint = new xdr.LedgerFootprint({
    readOnly: action === 'extend' ? keys : [],
    readWrite: action === 'restore' ? keys : [],
  });

  const sorobanData = new xdr.SorobanTransactionData({
    ext: xdr.ExtensionPoint.fromXDR(Buffer.alloc(4)),
    resources: new xdr.SorobanResources({
      footprint,
      instructions: 0,
      readBytes: 4096,
      writeBytes: action === 'restore' ? 4096 : 0,
    }),
    resourceFee: xdr.Int64.fromString('150000'),
  });

  const op =
    action === 'restore'
      ? Operation.restoreFootprint({})
      : Operation.extendFootprintTtl({ extendTo: extendToLedgers });

  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase,
  })
    .addOperation(op)
    .setSorobanData(sorobanData)
    .setTimeout(0)
    .build();

  return {
    xdrBase64: tx.toXDR(),
    operation: action === 'restore' ? 'RestoreFootprintOp' : 'ExtendFootprintTtlOp',
    footprintKeysCount: keys.length,
  };
}
