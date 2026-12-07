const assert = require('node:assert/strict');
const test = require('node:test');

const { PviumSdk, computePayoutSnapshotHash } = require('../dist/index.js');
const { p2idAddress } = require('@pvium/p2id-core');

function mockSdk(responseBody) {
  const requests = [];
  const sdk = PviumSdk.init({
    baseUrl: 'http://localhost:4005/v1',
    clientId: 'client_123',
    fetchFn: async (url, init) => {
      requests.push({
        url: String(url),
        body: init && init.body ? JSON.parse(init.body) : undefined,
      });
      return new Response(JSON.stringify(responseBody), {
        status: responseBody.meta?.statusCode || 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  return { sdk, requests };
}

const created = (payments) => ({
  meta: { statusCode: 201, success: true },
  data: {
    id: 'batch_1',
    chain: 'base-testnet',
    paymentType: 'Scheduled',
    complianceMode: 'Open',
    ...(payments ? { payments } : {}),
  },
});

// ---------------- Change 1: identity receivers in create ----------------

test('create derives the P2ID vault for identity receivers and sends identity fields', async () => {
  const { sdk, requests } = mockSdk(created());
  await sdk.payout.create({
    type: 'Scheduled',
    chain: 'base-testnet',
    complianceMode: 'Open',
    payoutCurrency: 'usdc',
    payments: [
      { receiver: { identityType: 'github', identityValue: 'octocat' }, amount: 5 },
      { receiver: '0x0000000000000000000000000000000000000001', amount: 7 },
    ],
  });

  const sent = requests[0].body.payments;
  const expected = p2idAddress({
    identityType: 'github',
    identityValue: 'octocat',
    environment: 'sandbox',
  });

  const gh = sent.find((p) => p.identityValue === 'octocat');
  assert.equal(gh.receiver.toLowerCase(), expected.toLowerCase());
  assert.equal(gh.identityType, 'github');

  const addr = sent.find(
    (p) => String(p.receiver).toLowerCase() === '0x0000000000000000000000000000000000000001',
  );
  assert.ok(addr, 'address receiver passes through');
  assert.equal(addr.identityType, undefined, 'address receiver gets no identity fields');
});

test('create strips a leading @ before deriving the vault', async () => {
  const { sdk, requests } = mockSdk(created());
  await sdk.payout.create({
    type: 'Scheduled',
    chain: 'base-testnet',
    complianceMode: 'Open',
    payoutCurrency: 'usdc',
    payments: [{ receiver: { identityType: 'github', identityValue: '@octocat' }, amount: 1 }],
  });
  const sent = requests[0].body.payments[0];
  const expected = p2idAddress({
    identityType: 'github',
    identityValue: 'octocat',
    environment: 'sandbox',
  });
  assert.equal(sent.receiver.toLowerCase(), expected.toLowerCase());
  assert.equal(sent.identityValue, 'octocat');
});

test('create rejects an unsupported identity type before any network call', async () => {
  const { sdk, requests } = mockSdk(created());
  await assert.rejects(
    () =>
      sdk.payout.create({
        type: 'Scheduled',
        chain: 'base-testnet',
        complianceMode: 'Open',
        payoutCurrency: 'usdc',
        payments: [{ receiver: { identityType: 'google', identityValue: 'x@y.com' }, amount: 1 }],
      }),
    /not supported for P2ID/,
  );
  assert.equal(requests.length, 0, 'no request should be sent for an unsupported identity type');
});

// ---------------- Change 2: snapshotHash ----------------

test('snapshotHash is order- and amount-format-independent, and pure===static', async () => {
  const sdk = PviumSdk.init({ baseUrl: 'http://x/v1', apiKey: 'k' });
  const base = [
    { receiver: '0x00000000000000000000000000000000000000AA', amount: 5, claimDate: 100, memo: 'a' },
    { receiver: '0x00000000000000000000000000000000000000bb', amount: '7.0', claimDate: 0, memo: '' },
  ];
  const h = sdk.payout.snapshotHash(base);

  // reordered + different numeric spellings + receiver casing → same hash
  const variant = [
    { receiver: '0x00000000000000000000000000000000000000BB', amount: 7, claimDate: 0, memo: '' },
    { receiver: '0x00000000000000000000000000000000000000aa', amount: '5.00', claimDate: 100, memo: 'a' },
  ];
  assert.equal(sdk.payout.snapshotHash(variant), h);
  assert.equal(computePayoutSnapshotHash(base), h);
});

test('snapshotHash changes when any committed field changes', async () => {
  const sdk = PviumSdk.init({ baseUrl: 'http://x/v1', apiKey: 'k' });
  const base = [{ receiver: '0x00000000000000000000000000000000000000aa', amount: 5, claimDate: 10, memo: 'x' }];
  const h = sdk.payout.snapshotHash(base);
  assert.notEqual(sdk.payout.snapshotHash([{ ...base[0], amount: 6 }]), h);
  assert.notEqual(sdk.payout.snapshotHash([{ ...base[0], receiver: '0x00000000000000000000000000000000000000cc' }]), h);
  assert.notEqual(sdk.payout.snapshotHash([{ ...base[0], claimDate: 11 }]), h);
  assert.notEqual(sdk.payout.snapshotHash([{ ...base[0], memo: 'y' }]), h);
});

test('instance snapshotHash matches the pure function over the batch payments', async () => {
  const payments = [
    { receiver: '0x00000000000000000000000000000000000000aa', amount: 5, claimDate: 0, memo: '' },
  ];
  const { sdk } = mockSdk(created(payments));
  const payout = await sdk.payout.get('batch_1');
  assert.equal(payout.snapshotHash(), computePayoutSnapshotHash(payments));
});
