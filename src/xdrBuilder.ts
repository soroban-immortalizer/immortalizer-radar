import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  Networks,
  Operation,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  xdr,
} from '@stellar/stellar-sdk';
import {
  SOROBAN_RPC_URLS,
  buildContractCodeLedgerKey,
  buildInstanceLedgerKey,
} from './sorobanRpc.js';
import { NetworkId } from './types.js';

const FALLBACK_SOURCE = 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7';

export interface XdrBuildResult {
  xdrBase64: string;
  operation: string;
  footprintKeysCount: number;
  simulated: boolean;
  resourceFeeStroops?: string;
  totalFeeStroops?: string;
  simulationError?: string;
}

export interface TxSubmitResult {
  status: 'SUCCESS' | 'FAILED' | 'TIMEOUT' | 'ERROR';
  hash: string;
  ledger?: number;
  errorResultXdr?: string;
  message?: string;
}

export function getEndowmentContractId(network: NetworkId): string | null {
  const specific =
    network === 'mainnet'
      ? process.env.ENDOWMENT_CONTRACT_ID_MAINNET
      : process.env.ENDOWMENT_CONTRACT_ID_TESTNET;
  const val = (specific || process.env.ENDOWMENT_CONTRACT_ID || '').trim();
  return /^C[A-Z2-7]{55}$/.test(val) ? val : null;
}

function getNetworkPassphrase(network: NetworkId): string {
  return network === 'mainnet' ? Networks.PUBLIC : Networks.TESTNET;
}

async function loadAccountOrFallback(server: rpc.Server, sourceAccount: string): Promise<Account> {
  try {
    return await server.getAccount(sourceAccount);
  } catch {
    return new Account(sourceAccount, '0');
  }
}

export async function buildTtlMaintenanceXdr(params: {
  network: NetworkId;
  action: 'extend' | 'restore';
  contractId: string;
  wasmHash?: string | null;
  extraStorageKeys?: string[];
  sourceAccount?: string;
  extendToLedgers?: number;
}): Promise<XdrBuildResult> {
  const {
    network,
    action,
    contractId,
    wasmHash,
    extraStorageKeys = [],
    sourceAccount = FALLBACK_SOURCE,
    extendToLedgers = 535680, // ~32 days
  } = params;

  const networkPassphrase = getNetworkPassphrase(network);
  const server = new rpc.Server(SOROBAN_RPC_URLS[network]);
  const account = await loadAccountOrFallback(server, sourceAccount);

  const keys: xdr.LedgerKey[] = [buildInstanceLedgerKey(contractId)];
  if (wasmHash) {
    keys.push(buildContractCodeLedgerKey(wasmHash));
  }
  for (const keyXdr of extraStorageKeys) {
    try {
      keys.push(xdr.LedgerKey.fromXDR(keyXdr, 'base64'));
    } catch {
      // Skip malformed key
    }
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

  const rawTx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase,
  })
    .addOperation(op)
    .setSorobanData(sorobanData)
    .setTimeout(300)
    .build();

  const operationName = action === 'restore' ? 'RestoreFootprintOp' : 'ExtendFootprintTtlOp';

  try {
    const sim = await server.simulateTransaction(rawTx);
    if (rpc.Api.isSimulationSuccess(sim)) {
      const assembled = rpc.assembleTransaction(rawTx, sim).build();
      return {
        xdrBase64: assembled.toXDR(),
        operation: operationName,
        footprintKeysCount: keys.length,
        simulated: true,
        resourceFeeStroops: sim.minResourceFee,
        totalFeeStroops: assembled.fee,
      };
    }

    return {
      xdrBase64: rawTx.toXDR(),
      operation: operationName,
      footprintKeysCount: keys.length,
      simulated: false,
      simulationError: sim.error || 'Soroban simulation failed',
    };
  } catch (err) {
    return {
      xdrBase64: rawTx.toXDR(),
      operation: operationName,
      footprintKeysCount: keys.length,
      simulated: false,
      simulationError: err instanceof Error ? err.message : 'Simulation request failed',
    };
  }
}

export interface BuildEndowmentXdrParams {
  network: NetworkId;
  action:
    | 'create'
    | 'top_up'
    | 'harvest'
    | 'harvest_from_vault'
    | 'withdraw'
    | 'claim_bounty'
    | 'execute_bump'
    | 'update_config';
  sourceAccount: string;
  targetContractId: string;
  tokenAddress?: string;
  principalStroops?: string;
  minTtlLedgers?: number;
  extendToLedgers?: number;
  bountyStroops?: string;
  cooldownLedgers?: number;
  allowPrincipalFallback?: boolean;
  amountStroops?: string;
  isRestore?: boolean;
  newLiveUntilLedger?: number;
}

export async function buildEndowmentContractXdr(
  params: BuildEndowmentXdrParams
): Promise<XdrBuildResult> {
  const contractId = getEndowmentContractId(params.network);
  if (!contractId) {
    throw new Error(
      `No ENDOWMENT_CONTRACT_ID configured for ${params.network}. Deploy immortalizer-contracts first.`
    );
  }

  const networkPassphrase = getNetworkPassphrase(params.network);
  const server = new rpc.Server(SOROBAN_RPC_URLS[params.network]);
  const account = await loadAccountOrFallback(server, params.sourceAccount);
  const contract = new Contract(contractId);

  let op: xdr.Operation;
  let methodLabel: string;

  switch (params.action) {
    case 'create': {
      if (!params.tokenAddress) {
        throw new Error('tokenAddress is required for create_endowment');
      }
      methodLabel = 'create_endowment';
      op = contract.call(
        'create_endowment',
        new Address(params.sourceAccount).toScVal(),
        new Address(params.targetContractId).toScVal(),
        new Address(params.tokenAddress).toScVal(),
        nativeToScVal(BigInt(params.principalStroops || '1000000000'), { type: 'i128' }),
        nativeToScVal(params.minTtlLedgers ?? 116305, { type: 'u32' }),
        nativeToScVal(params.extendToLedgers ?? 535680, { type: 'u32' }),
        nativeToScVal(BigInt(params.bountyStroops || '2500000'), { type: 'i128' }),
        nativeToScVal(params.cooldownLedgers ?? 16615, { type: 'u32' }),
        nativeToScVal(Boolean(params.allowPrincipalFallback), { type: 'bool' })
      );
      break;
    }
    case 'top_up': {
      methodLabel = 'top_up';
      op = contract.call(
        'top_up',
        new Address(params.sourceAccount).toScVal(),
        new Address(params.targetContractId).toScVal(),
        nativeToScVal(BigInt(params.amountStroops || '0'), { type: 'i128' })
      );
      break;
    }
    case 'harvest': {
      methodLabel = 'harvest_yield';
      op = contract.call(
        'harvest_yield',
        new Address(params.sourceAccount).toScVal(),
        new Address(params.targetContractId).toScVal(),
        nativeToScVal(BigInt(params.amountStroops || '10000000'), { type: 'i128' })
      );
      break;
    }
    case 'harvest_from_vault': {
      methodLabel = 'harvest_from_vault';
      op = contract.call('harvest_from_vault', new Address(params.targetContractId).toScVal());
      break;
    }
    case 'withdraw': {
      methodLabel = 'withdraw_principal';
      op = contract.call(
        'withdraw_principal',
        new Address(params.sourceAccount).toScVal(),
        new Address(params.targetContractId).toScVal(),
        nativeToScVal(BigInt(params.amountStroops || '0'), { type: 'i128' })
      );
      break;
    }
    case 'claim_bounty': {
      methodLabel = 'claim_bump_bounty';
      op = contract.call(
        'claim_bump_bounty',
        new Address(params.targetContractId).toScVal(),
        new Address(params.sourceAccount).toScVal(),
        nativeToScVal(Boolean(params.isRestore), { type: 'bool' }),
        nativeToScVal(params.newLiveUntilLedger ?? 0, { type: 'u32' })
      );
      break;
    }
    case 'execute_bump': {
      methodLabel = 'execute_bump';
      op = contract.call(
        'execute_bump',
        new Address(params.targetContractId).toScVal(),
        new Address(params.sourceAccount).toScVal()
      );
      break;
    }
    case 'update_config': {
      methodLabel = 'update_config';
      op = contract.call(
        'update_config',
        new Address(params.sourceAccount).toScVal(),
        new Address(params.targetContractId).toScVal(),
        nativeToScVal(params.minTtlLedgers ?? 116305, { type: 'u32' }),
        nativeToScVal(params.extendToLedgers ?? 535680, { type: 'u32' }),
        nativeToScVal(BigInt(params.bountyStroops || '2500000'), { type: 'i128' }),
        nativeToScVal(params.cooldownLedgers ?? 16615, { type: 'u32' }),
        nativeToScVal(Boolean(params.allowPrincipalFallback), { type: 'bool' })
      );
      break;
    }
  }

  const rawTx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase,
  })
    .addOperation(op)
    .setTimeout(300)
    .build();

  const sim = await server.simulateTransaction(rawTx);
  if (!rpc.Api.isSimulationSuccess(sim)) {
    return {
      xdrBase64: rawTx.toXDR(),
      operation: methodLabel,
      footprintKeysCount: 0,
      simulated: false,
      simulationError: sim.error || 'Contract simulation failed',
    };
  }

  const assembled = rpc.assembleTransaction(rawTx, sim).build();
  const footprintCount =
    sim.transactionData.build().resources().footprint().readOnly().length +
    sim.transactionData.build().resources().footprint().readWrite().length;

  return {
    xdrBase64: assembled.toXDR(),
    operation: methodLabel,
    footprintKeysCount: footprintCount,
    simulated: true,
    resourceFeeStroops: sim.minResourceFee,
    totalFeeStroops: assembled.fee,
  };
}

export async function submitSignedXdr(
  network: NetworkId,
  signedXdr: string
): Promise<TxSubmitResult> {
  const networkPassphrase = getNetworkPassphrase(network);
  const server = new rpc.Server(SOROBAN_RPC_URLS[network]);
  const tx = TransactionBuilder.fromXDR(signedXdr, networkPassphrase);

  const sendRes = await server.sendTransaction(tx);
  if (sendRes.status === 'ERROR') {
    return {
      status: 'ERROR',
      hash: sendRes.hash,
      errorResultXdr: sendRes.errorResult?.toXDR('base64'),
      message: 'Transaction rejected by Soroban RPC',
    };
  }

  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const txRes = await server.getTransaction(sendRes.hash);
    if (txRes.status === 'SUCCESS') {
      return {
        status: 'SUCCESS',
        hash: sendRes.hash,
        ledger: txRes.ledger,
      };
    }
    if (txRes.status === 'FAILED') {
      return {
        status: 'FAILED',
        hash: sendRes.hash,
        ledger: txRes.ledger,
        errorResultXdr: txRes.resultXdr?.toXDR('base64'),
        message: 'Transaction failed on-chain',
      };
    }
    await new Promise((r) => setTimeout(r, 1000));
  }

  return {
    status: 'TIMEOUT',
    hash: sendRes.hash,
    message: 'Timed out waiting for transaction confirmation',
  };
}
