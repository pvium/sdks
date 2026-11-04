// Live, opt-in integration tests against a real Pvium sandbox. Run with:
//   npm run test:live        (loads keys from .env via --env-file-if-exists)
// These hit the network and create real sandbox payouts. They are kept out of the default
// `npm test` glob (test/*.test.js) and SKIP when the required keys are absent, so they never
// break CI. Set PVIUM_API_KEY and PVIUM_CLIENT_ID in .env (see .env.example).

const assert = require('node:assert/strict');
const test = require('node:test');

const { PviumSdk } = require('../../dist/index.js');
const { p2idAddress } = require('@pvium/p2id-core');

const apiKey = process.env.PVIUM_API_KEY;
const clientId = process.env.PVIUM_CLIENT_ID;
const signerKey = process.env.PVIUM_SIGNER_PRIVATE_KEY;
const environment = process.env.PVIUM_SDK_ENVIRONMENT || 'sandbox';
const chain = process.env.PVIUM_CHAIN || 'base-testnet';

const handles = (
  process.env.PVIUM_TEST_GITHUB_HANDLES ||
  process.env.PVIUM_TEST_GITHUB_HANDLE ||
  'octocat,defunkt,pjhyett'
)
  .split(',')
  .map((h) => h.trim().replace(/^@/, ''))
  .filter(Boolean);

const skip = !apiKey || !clientId
  ? 'set PVIUM_API_KEY and PVIUM_CLIENT_ID in .env to run live tests'
  : false;

// testnet/local chains derive against the sandbox factory, mirroring the SDK's internal mapping.
const p2idEnv = /testnet|sepolia|local/i.test(chain) ? 'sandbox' : 'production';

const identityPayments = () =>
  handles.map((identityValue) => ({
    receiver: { identityType: 'github', identityValue },
    amount: 1,
  }));

const vaultFor = (identityValue) =>
  p2idAddress({ identityType: 'github', identityValue, environment: p2idEnv });

test('live: create an Open payout with several P2ID identity receivers; backend verifies + stores each vault', { skip }, async () => {
  const sdk = PviumSdk.init({ environment, apiKey, clientId });

  const payout = await sdk.payout.create({
    type: 'Scheduled',
    chain,
    name: `SDK live p2id multi ${Date.now()}`,
    complianceMode: 'Open',
    payoutCurrency: 'usdc',
    scheduleDate: Math.floor(Date.now() / 1000) + 3600,
    payments: identityPayments(),
  });

  const stored = new Set((payout.payments || []).map((r) => String(r.receiver).toLowerCase()));
  for (const h of handles) {
    assert.ok(
      stored.has(vaultFor(h).toLowerCase()),
      `created payout should store the derived P2ID vault for ${h} (${vaultFor(h)})`,
    );
  }
});

test('live: finalize a P2ID payout and get a funding URL', {
  skip: skip || (!signerKey ? 'set PVIUM_SIGNER_PRIVATE_KEY in .env to run the finalize test' : false),
}, async () => {
  const sdk = PviumSdk.init({ environment, apiKey, clientId });

  const payout = await sdk.payout.create({
    type: 'Scheduled',
    chain,
    name: `SDK live p2id finalize ${Date.now()}`,
    complianceMode: 'Open',
    payoutCurrency: 'usdc',
    scheduleDate: Math.floor(Date.now() / 1000) + 3600,
    payments: identityPayments(),
  });

  const finalized = await payout.finalize(signerKey);
  assert.ok(
    typeof finalized.fundingUrl === 'string' && /^https?:\/\//.test(finalized.fundingUrl),
    `finalize should return a funding URL; got ${finalized.fundingUrl}`,
  );

  // The automatable alternative: an unsigned on-chain funding transaction resolved from settings.
  const tx = finalized.fundingTransaction;
  assert.ok(tx && tx.call, 'finalize should also return a signable funding transaction');
  assert.equal(tx.call.functionName, 'createMerkleBatch');
  assert.ok(/^0x[0-9a-fA-F]{40}$/.test(tx.call.to), 'funding tx targets the router');
  assert.ok(/^0x[0-9a-fA-F]+$/.test(tx.call.data), 'funding tx has calldata');
  assert.ok(tx.approve, 'ERC-20 funding needs an approve');
});

test('live: snapshotHash is stable across a re-fetch of the created payout', { skip }, async () => {
  const sdk = PviumSdk.init({ environment, apiKey, clientId });

  const payout = await sdk.payout.create({
    type: 'Scheduled',
    chain,
    name: `SDK live snapshot ${Date.now()}`,
    complianceMode: 'Open',
    payoutCurrency: 'usdc',
    scheduleDate: Math.floor(Date.now() / 1000) + 3600,
    payments: identityPayments(),
  });

  const atCreate = payout.snapshotHash();
  const fresh = await sdk.payout.get(payout.id);
  assert.equal(fresh.snapshotHash(), atCreate, 'snapshot must match after re-fetching the draft');
});
