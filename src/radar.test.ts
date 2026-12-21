import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { xdr } from '@stellar/stellar-sdk';
import {
  LEDGERS_PER_DAY,
  buildContractCodeLedgerKey,
  buildInstanceLedgerKey,
  deriveStatus,
  estimateAnnualRentXlm,
} from './sorobanRpc.js';
import { loadState, saveState } from './store.js';
import {
  deliverWebhook,
  dispatchWebhooks,
  signWebhookPayload,
  validateWebhookUrl,
} from './webhooks.js';

test('deriveStatus classifies TTL thresholds accurately', () => {
  assert.equal(deriveStatus(null, false), 'ARCHIVED');
  assert.equal(deriveStatus(0, true), 'ARCHIVED');
  assert.equal(deriveStatus(LEDGERS_PER_DAY * 2, false), 'CRITICAL');
  assert.equal(deriveStatus(LEDGERS_PER_DAY * 5, false), 'EXPIRING_SOON');
  assert.equal(deriveStatus(LEDGERS_PER_DAY * 20, false), 'HEALTHY');
  assert.equal(deriveStatus(LEDGERS_PER_DAY * 20, true), 'IMMORTAL');
});

test('estimateAnnualRentXlm uses heuristic and network_config accurately', () => {
  const heuristic = estimateAnnualRentXlm(2048);
  assert.equal(heuristic.source, 'heuristic');
  assert.ok(Number.parseFloat(heuristic.annual) > 0);

  const live = estimateAnnualRentXlm(4096, {
    feeWrite1KbStroops: 10_000,
    persistentRentRateDenominator: 2103,
    source: 'network_config',
    fetchedAtMs: Date.now(),
  });
  assert.equal(live.source, 'network_config');
  assert.ok(Number.parseFloat(live.annual) > 0);
  assert.ok(Number.parseFloat(live.monthly) > 0);
});

test('buildInstanceLedgerKey and buildContractCodeLedgerKey produce valid XDRs', () => {
  const instanceKey = buildInstanceLedgerKey(
    'CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA'
  );
  const decodedInstance = xdr.LedgerKey.fromXDR(instanceKey.toXDR('base64'), 'base64');
  assert.equal(decodedInstance.switch().name, 'contractData');

  const codeKey = buildContractCodeLedgerKey('ab'.repeat(32));
  const decodedCode = xdr.LedgerKey.fromXDR(codeKey.toXDR('base64'), 'base64');
  assert.equal(decodedCode.switch().name, 'contractCode');
});

test('dispatchWebhooks delivers only to matching active webhooks', async () => {
  const originalFetch = global.fetch;
  const calledUrls: string[] = [];

  global.fetch = (async (input: string | URL | Request) => {
    calledUrls.push(String(input));
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;

  try {
    const delivered = await dispatchWebhooks(
      [
        {
          id: 'wh_1',
          url: 'https://example.com/hook-critical',
          events: ['CRITICAL', 'ARCHIVED'],
          active: true,
          createdAt: new Date().toISOString(),
        },
        {
          id: 'wh_2',
          url: 'https://example.com/hook-inactive',
          events: ['CRITICAL'],
          active: false,
          createdAt: new Date().toISOString(),
        },
        {
          id: 'wh_3',
          url: 'https://example.com/hook-warn-only',
          events: ['WARN'],
          active: true,
          createdAt: new Date().toISOString(),
        },
      ],
      {
        id: 'rad_1',
        network: 'testnet',
        watchedId: 'testnet:C...',
        contractId: 'C...',
        label: 'Test',
        severity: 'CRITICAL',
        title: 'Critical TTL',
        details: 'Low TTL',
        ledgersRemaining: 1000,
        daysRemaining: 0.06,
        createdAt: new Date().toISOString(),
        simulated: false,
      }
    );

    assert.equal(delivered, 1);
    assert.deepEqual(calledUrls, ['https://example.com/hook-critical']);
  } finally {
    global.fetch = originalFetch;
  }
});

test('saveState and loadState round-trip state cleanly', () => {
  const state = loadState();
  assert.ok(Array.isArray(state.contracts));
  assert.ok(Array.isArray(state.webhooks));
  saveState(state);
  const reloaded = loadState();
  assert.equal(reloaded.contracts.length, state.contracts.length);
});

test('validateWebhookUrl blocks SSRF private/loopback targets and allows public HTTPS', () => {
  const ok = validateWebhookUrl('https://hooks.slack.com/services/T000/B000/XXXX');
  assert.equal(ok.ok, true);

  const blockedUrls = [
    'http://127.0.0.1:4002/hook',
    'http://localhost:8080/hook',
    'http://169.254.169.254/latest/meta-data/',
    'http://10.0.0.1/hook',
    'http://192.168.1.5/hook',
    'http://[::1]/hook',
    'ftp://example.com/hook',
  ];
  for (const url of blockedUrls) {
    const res = validateWebhookUrl(url);
    assert.equal(res.ok, false, `Expected ${url} to be blocked`);
  }
});

test('signWebhookPayload produces standard HMAC-SHA256 hex digest', () => {
  const payload = JSON.stringify({ hello: 'world' });
  const secret = 'test-secret-key';
  const ts = 1700000000;
  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${ts}.${payload}`)
    .digest('hex');
  assert.equal(signWebhookPayload(payload, secret, ts), expected);
});

test('deliverWebhook attaches HMAC signature and retries transient 500 errors', async () => {
  const originalFetch = global.fetch;
  let attempts = 0;
  let capturedHeaders: Record<string, string> = {};

  global.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    attempts += 1;
    capturedHeaders = (init?.headers as Record<string, string>) || {};
    if (attempts === 1) {
      return new Response('temporary error', { status: 500 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;

  try {
    const res = await deliverWebhook(
      { url: 'https://example.com/webhook', secret: 'my-secret' },
      { event: 'radar_alert' },
      { maxRetries: 2, baseDelayMs: 1 }
    );
    assert.equal(res.ok, true);
    assert.equal(res.status, 200);
    assert.equal(attempts, 2);
    assert.ok(capturedHeaders['X-Immortalizer-Timestamp']);
    assert.match(capturedHeaders['X-Immortalizer-Signature'] || '', /^sha256=[0-9a-f]{64}$/);
  } finally {
    global.fetch = originalFetch;
  }
});
