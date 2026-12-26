import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { createApp } from './app.js';
import { RadarEngine } from './radar.js';
import { SEED_CONTRACTS } from './store.js';
import { StoreState } from './types.js';

function makeTestState(): StoreState {
  return {
    contracts: [...SEED_CONTRACTS],
    snapshots: {},
    endowments: [],
    alerts: [],
    latestLedgers: { mainnet: 1000, testnet: 2000 },
    protocolVersions: { mainnet: 22, testnet: 22 },
    lastScanAt: { mainnet: null, testnet: null },
    webhooks: [],
  };
}

async function startTestServer(state: StoreState) {
  const radar = new RadarEngine(state);
  const app = createApp(state, radar);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind ephemeral port');
  }
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        radar.closeAllClients();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

test('GET /api/health and /metrics return expected payloads', async () => {
  const srv = await startTestServer(makeTestState());
  try {
    const healthRes = await fetch(`${srv.baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as { ok: boolean; service: string };
    assert.equal(health.ok, true);
    assert.equal(health.service, 'immortalizer-radar');

    const metricsRes = await fetch(`${srv.baseUrl}/metrics`);
    assert.equal(metricsRes.status, 200);
    const metricsText = await metricsRes.text();
    assert.match(metricsText, /immortalizer_watched_contracts\{network="testnet"\}/);
    assert.match(metricsText, /immortalizer_latest_ledger\{network="testnet"\} 2000/);

    const bountiesRes = await fetch(`${srv.baseUrl}/api/bounties?network=testnet`);
    assert.equal(bountiesRes.status, 200);
    const bounties = (await bountiesRes.json()) as {
      activities: unknown[];
      stats: { totalBumps: number; totalBountiesXlm: number; uniqueKeepers: number };
    };
    assert.equal(Array.isArray(bounties.activities), true);
    assert.equal(bounties.stats.totalBumps, 0);
  } finally {
    await srv.close();
  }
});

test('RADAR_API_KEY protects mutating endpoints while allowing GET', async () => {
  const prevKey = process.env.RADAR_API_KEY;
  process.env.RADAR_API_KEY = 'super-secret-radar-key';
  const srv = await startTestServer(makeTestState());

  try {
    const getRes = await fetch(`${srv.baseUrl}/api/health`);
    assert.equal(getRes.status, 200);

    const unauthRes = await fetch(`${srv.baseUrl}/api/webhooks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/hook', events: ['CRITICAL'] }),
    });
    assert.equal(unauthRes.status, 401);

    const authRes = await fetch(`${srv.baseUrl}/api/webhooks`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': 'super-secret-radar-key',
      },
      body: JSON.stringify({ url: 'https://example.com/hook', events: ['CRITICAL'] }),
    });
    assert.equal(authRes.status, 201);
  } finally {
    if (prevKey === undefined) delete process.env.RADAR_API_KEY;
    else process.env.RADAR_API_KEY = prevKey;
    await srv.close();
  }
});

test('POST /api/webhooks blocks SSRF URLs and masks signing secrets', async () => {
  const srv = await startTestServer(makeTestState());
  try {
    const ssrfRes = await fetch(`${srv.baseUrl}/api/webhooks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'http://127.0.0.1:4002/internal', events: ['CRITICAL'] }),
    });
    assert.equal(ssrfRes.status, 400);

    const okRes = await fetch(`${srv.baseUrl}/api/webhooks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: 'https://example.com/hook',
        events: ['CRITICAL'],
        secret: 'webhook-hmac-secret',
      }),
    });
    assert.equal(okRes.status, 201);
    const created = (await okRes.json()) as {
      webhook: { id: string; secret?: string; hasSecret?: boolean };
    };
    assert.equal(created.webhook.secret, undefined);
    assert.equal(created.webhook.hasSecret, true);

    const listRes = await fetch(`${srv.baseUrl}/api/webhooks`);
    const list = (await listRes.json()) as {
      webhooks: Array<{ secret?: string; hasSecret?: boolean }>;
    };
    assert.equal(list.webhooks[0].secret, undefined);
    assert.equal(list.webhooks[0].hasSecret, true);
  } finally {
    await srv.close();
  }
});

test('POST /api/endowments and /top-up update principal and runway', async () => {
  const state = makeTestState();
  const testnetContract = state.contracts.find((c) => c.network === 'testnet')!;
  const srv = await startTestServer(state);

  try {
    const createRes = await fetch(`${srv.baseUrl}/api/endowments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        network: 'testnet',
        watchedId: testnetContract.id,
        sponsor: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
        principalXlm: 5,
        apyPercent: 5,
        autoBumpThresholdDays: 7,
        bountyPerBumpXlm: 0.25,
      }),
    });
    assert.equal(createRes.status, 201);
    const { endowment } = (await createRes.json()) as {
      endowment: { id: string; principalXlm: number; selfSustaining: boolean };
    };
    assert.equal(endowment.principalXlm, 5);
    assert.equal(endowment.selfSustaining, false);

    const topUpRes = await fetch(`${srv.baseUrl}/api/endowments/${endowment.id}/top-up`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ amountXlm: 95 }),
    });
    assert.equal(topUpRes.status, 200);
    const updated = (await topUpRes.json()) as {
      endowment: { principalXlm: number; annualYieldXlm: number; selfSustaining: boolean; runwayLabel: string };
    };
    assert.equal(updated.endowment.principalXlm, 100);
    assert.equal(updated.endowment.annualYieldXlm, 5);
    assert.equal(updated.endowment.selfSustaining, true);
    assert.equal(updated.endowment.runwayLabel, 'INFINITE ∞');
  } finally {
    await srv.close();
  }
});
