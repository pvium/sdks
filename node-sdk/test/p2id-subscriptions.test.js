const assert = require('node:assert/strict');
const test = require('node:test');
const {
  PviumSdk,
  PviumApiError,
  resolvePviumWebhookPayload,
} = require('../dist');
const { createHmac } = require('node:crypto');

function setup(data, status = 200) {
  const requests = [];
  const body = {
    meta: {
      statusCode: status,
      success: status < 400,
      pagination: { totalCount: 1, current: 1, perPage: 20 },
    },
    data,
  };
  const sdk = PviumSdk.init({
    baseUrl: 'https://api.example.test/v1',
    apiKey: 'app-key',
    fetchFn: async (url, init) => {
      requests.push({ url: new URL(url), ...init });
      return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  return { sdk, requests, body };
}

test('subscribePayment preserves selectors, metadata, and the backend envelope', async () => {
  const data = { subscription: { id: 'sub', kind: 'payment' }, payments: [] };
  const { sdk, requests, body } = setup(data, 201);
  const input = {
    chain: 'base',
    transactionHash: `0x${'a'.repeat(64)}`,
    depositId: '42',
    metadata: { orderId: '123' },
  };
  assert.deepEqual(await sdk.p2id.subscribePayment(input), body);
  assert.equal(requests[0].method, 'POST');
  assert.equal(requests[0].url.pathname, '/v1/p2id/subscriptions/payments');
  assert.deepEqual(JSON.parse(requests[0].body), input);
  assert.equal(requests[0].headers['x-api-key'], 'app-key');
});

test('subscribeIdentity returns the direct subscription and supports access tokens', async () => {
  const { sdk, requests, body } = setup(
    { id: 'identity-sub', kind: 'identity' },
    201,
  );
  const input = {
    identityType: 'email',
    identityValue: 'alice@example.com',
    metadata: { customerId: '123' },
  };
  assert.deepEqual(
    await sdk.p2id.subscribeIdentity(input, { accessToken: 'token' }),
    body,
  );
  assert.equal(requests[0].url.pathname, '/v1/p2id/subscriptions/identities');
  assert.deepEqual(JSON.parse(requests[0].body), input);
  assert.equal(requests[0].headers.Authorization, 'Bearer token');
  assert.equal(requests[0].headers['x-api-key'], undefined);
});

test('getSubscriptions passes filters and pagination and retains pagination metadata', async () => {
  const { sdk, requests, body } = setup([{ id: 'sub' }]);
  assert.deepEqual(
    await sdk.p2id.getSubscriptions({
      kind: 'identity',
      status: 'active',
      page: 2,
      perPage: 20,
    }),
    body,
  );
  assert.equal(requests[0].method, 'GET');
  assert.equal(requests[0].url.pathname, '/v1/p2id/subscriptions');
  assert.deepEqual(Object.fromEntries(requests[0].url.searchParams), {
    kind: 'identity',
    status: 'active',
    page: '2',
    perPage: '20',
  });
  await sdk.p2id.getSubscriptions();
  assert.equal(requests[1].url.search, '');
});

for (const [method, verb] of [
  ['getSubscription', 'GET'],
  ['cancelSubscription', 'DELETE'],
]) {
  test(`${method} encodes the subscription ID and forwards request options`, async () => {
    const { sdk, requests, body } = setup({ subscription: { id: 'sub' } });
    assert.deepEqual(
      await sdk.p2id[method]('sub/with?characters', {
        headers: { 'x-test': 'yes' },
      }),
      body,
    );
    assert.equal(requests[0].method, verb);
    assert.equal(
      requests[0].url.pathname,
      '/v1/p2id/subscriptions/sub%2Fwith%3Fcharacters',
    );
    assert.equal(requests[0].headers['x-test'], 'yes');
  });
}

test('getClaimPayments encodes claimId and supports paging', async () => {
  const { sdk, requests, body } = setup([
    {
      paymentId: 42,
      ref: `0x${'b'.repeat(64)}`,
      constraint: `0x${'0'.repeat(64)}`,
    },
  ]);
  const claimId = `base:0x${'a'.repeat(64)}:7`;
  assert.deepEqual(
    await sdk.p2id.getClaimPayments(claimId, { page: 2, perPage: 50 }),
    body,
  );
  assert.equal(
    requests[0].url.pathname,
    `/v1/p2id/claims/${encodeURIComponent(claimId)}/payments`,
  );
  assert.equal(requests[0].url.searchParams.get('page'), '2');
});

test('subscription failures retain structured API errors', async () => {
  const { sdk } = setup({ message: 'Insufficient credit' }, 402);
  await assert.rejects(
    () =>
      sdk.p2id.subscribeIdentity({
        identityType: 'email',
        identityValue: 'alice@example.com',
      }),
    (error) => error instanceof PviumApiError && error.status === 402,
  );
});

test('generic webhook verification preserves P2ID event payloads', () => {
  for (const event of [
    'p2id.payment.funded',
    'p2id.payment.refunded',
    'p2id.payment.claimed',
    'p2id.identity.swept',
  ]) {
    const data = {
      appId: 'app',
      eventId: `${event}:42`,
      subscriptions: [{ id: 'sub', kind: 'identity', metadata: null }],
      payment: {
        paymentId: 42,
        ref: `0x${'b'.repeat(64)}`,
        constraint: `0x${'0'.repeat(64)}`,
      },
    };
    const header = Buffer.from(
      JSON.stringify({ alg: 'HS256', typ: 'JWT' }),
    ).toString('base64url');
    const payload = Buffer.from(JSON.stringify({ event, data })).toString(
      'base64url',
    );
    const signature = createHmac('sha256', 'secret')
      .update(`${header}.${payload}`)
      .digest('base64url');
    const result = resolvePviumWebhookPayload(
      { event, token: `${header}.${payload}.${signature}` },
      'secret',
    );
    assert.equal(result.event, event);
    assert.deepEqual(result.data, data);
  }
});
