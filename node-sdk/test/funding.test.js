const assert = require('node:assert/strict');
const test = require('node:test');

const { Interface, getAddress } = require('ethers');
const {
  PviumSdk,
  buildP2idFundingTransaction,
  buildPayoutFundingTransaction,
  UNIVERSAL_DEX_ROUTER_FUNDING_ABI,
  P2ID_FACTORY_FUNDING_ABI,
  ZERO_ADDRESS,
  ZERO_BYTES32,
} = require('../dist/index.js');
const {
  identityHash,
  resolveIdentityType,
  p2idScheme,
  p2idAddress,
} = require('@pvium/p2id-core');

const routerIface = new Interface(UNIVERSAL_DEX_ROUTER_FUNDING_ABI);
const factoryIface = new Interface(P2ID_FACTORY_FUNDING_ABI);

const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const ROUTER = '0x9c496c741465D086A3b9fAF688942540343C3613';
const MERKLE = '0xd6fa32E528fC49c120e955B2a316d8eF3f78012a';
const ESCROW = '0xfC39d85435Cf6b91A49fFbaC210bfb0585c7df2A';
const SIGNER = '0x1111111111111111111111111111111111111111';
const SIG = '0x' + 'ab'.repeat(65);
const MERKLE_ROOT = '0x' + '11'.repeat(32);
const EXTERNAL_BATCH_ID = '0x' + 'cd'.repeat(32);

// ---- P2ID direct funding ----

test('buildP2idFundingTransaction: ERC-20 fund uses the derived factory + identity hash, approves the factory', () => {
  const plan = buildP2idFundingTransaction({
    identityType: 'github',
    identityValue: '@OctoCat',
    token: USDC,
    amount: 5_000_000n,
    environment: 'sandbox',
  });

  const factory = getAddress(p2idScheme().factories.sandbox);
  assert.equal(plan.call.to, factory, 'funds the sandbox factory');
  assert.equal(plan.call.functionName, 'fund');
  assert.equal(plan.call.value, '0', 'ERC-20 funding sends no native value');

  const decoded = factoryIface.decodeFunctionData('fund', plan.call.data);
  const expectedHash = identityHash(resolveIdentityType('github'), 'octocat');
  assert.equal(
    decoded[0].toLowerCase(),
    expectedHash.toLowerCase(),
    'identity hash is the @-stripped, normalized github hash',
  );
  assert.equal(getAddress(decoded[1]), getAddress(USDC), 'token');
  assert.equal(decoded[2], 5_000_000n, 'amount');
  assert.equal(decoded[3], ZERO_BYTES32, 'constraint defaults to zero');
  assert.equal(decoded[5], ZERO_BYTES32, 'ref defaults to zero');

  // the funded vault is the same address create would pay
  const vault = p2idAddress({
    identityType: 'github',
    identityValue: 'octocat',
    environment: 'sandbox',
  });
  assert.ok(/^0x[0-9a-fA-F]{40}$/.test(vault));

  assert.ok(plan.approve, 'ERC-20 funding needs an approve');
  assert.equal(getAddress(plan.approve.to), getAddress(USDC), 'approve the token');
  const approveArgs = new Interface([
    'function approve(address,uint256)',
  ]).decodeFunctionData('approve', plan.approve.data);
  assert.equal(getAddress(approveArgs[0]), factory, 'approve spender is the factory');
  assert.equal(approveArgs[1], 5_000_000n, 'approve exact amount');
});

test('buildP2idFundingTransaction: native funding sends value and omits approve', () => {
  const plan = buildP2idFundingTransaction({
    identityType: 'x',
    identityValue: 'jack',
    amount: 1_000_000_000_000_000_000n,
    environment: 'production',
  });
  assert.equal(plan.approve, undefined, 'native funding has no approve');
  assert.equal(plan.call.value, '1000000000000000000', 'value carries the amount');
  const decoded = factoryIface.decodeFunctionData('fund', plan.call.data);
  assert.equal(getAddress(decoded[1]), ZERO_ADDRESS, 'token is the native sentinel');
});

test('buildP2idFundingTransaction: a verifier switches to fundWith', () => {
  const verifier = '0x2222222222222222222222222222222222222222';
  const plan = buildP2idFundingTransaction({
    identityType: 'github',
    identityValue: 'octocat',
    token: USDC,
    amount: 1n,
    environment: 'sandbox',
    verifier,
  });
  assert.equal(plan.call.functionName, 'fundWith');
  const decoded = factoryIface.decodeFunctionData('fundWith', plan.call.data);
  assert.equal(getAddress(decoded[1]), getAddress(verifier), 'verifier is the 2nd arg');
});

// ---- batch payout funding ----

test('buildPayoutFundingTransaction: Scheduled encodes createMerkleBatch with a no-swap summary', () => {
  const plan = buildPayoutFundingTransaction({
    payoutType: 'Scheduled',
    chainId: 8453,
    routerAddress: ROUTER,
    payoutContractAddress: MERKLE,
    fundingToken: USDC,
    fundingAmount: 15_000_000n,
    externalBatchId: EXTERNAL_BATCH_ID,
    timestamp: 1777000000,
    signer: SIGNER,
    merkleRoot: MERKLE_ROOT,
    gracePeriod: 0,
    disapprovalDeadline: 0,
    signature: SIG,
  });

  assert.equal(getAddress(plan.call.to), getAddress(ROUTER));
  assert.equal(plan.call.functionName, 'createMerkleBatch');
  assert.equal(plan.call.value, '0');

  const d = routerIface.decodeFunctionData('createMerkleBatch', plan.call.data);
  assert.equal(getAddress(d[0]), getAddress(MERKLE), 'merkle payout contract');
  // payoutSummary tuple: amountIn, amountOut, path
  assert.equal(d[1][0], 15_000_000n, 'amountIn == fundingAmount');
  assert.equal(d[1][1], 15_000_000n, 'amountOut == fundingAmount');
  assert.deepEqual(
    d[1][2].map((a) => getAddress(a)),
    [getAddress(USDC), getAddress(USDC)],
    'no-swap path is [token, token]',
  );
  assert.equal(d[2].toLowerCase(), EXTERNAL_BATCH_ID, 'externalBatchId');
  assert.equal(d[3], 1777000000n, 'timestamp');
  assert.equal(getAddress(d[4]), getAddress(SIGNER), 'signer');
  assert.equal(d[5].toLowerCase(), MERKLE_ROOT, 'merkleRoot');
  assert.equal(getAddress(d[8]), getAddress(SIGNER), 'withdrawalWallet defaults to signer');
  assert.equal(d[10], 15_000_000n, 'fundingAmount');

  // approve spender is the router, exact amount
  const approveArgs = new Interface([
    'function approve(address,uint256)',
  ]).decodeFunctionData('approve', plan.approve.data);
  assert.equal(getAddress(approveArgs[0]), getAddress(ROUTER));
  assert.equal(approveArgs[1], 15_000_000n);
});

test('buildPayoutFundingTransaction: Pool/Escrow encodes createEscrow', () => {
  const plan = buildPayoutFundingTransaction({
    payoutType: 'Pool',
    chainId: 8453,
    routerAddress: ROUTER,
    payoutContractAddress: ESCROW,
    fundingToken: USDC,
    fundingAmount: 9_000_000n,
    externalBatchId: EXTERNAL_BATCH_ID,
    timestamp: 1777000000,
    signer: SIGNER,
    lockDuration: 2592000,
    signature: SIG,
  });
  assert.equal(plan.call.functionName, 'createEscrow');
  const d = routerIface.decodeFunctionData('createEscrow', plan.call.data);
  assert.equal(getAddress(d[0]), getAddress(ESCROW));
  assert.equal(d[2].toLowerCase(), EXTERNAL_BATCH_ID);
  assert.equal(getAddress(d[5]), getAddress(USDC), 'fundingToken');
  assert.equal(d[6], 9_000_000n, 'fundingAmount');
  assert.equal(d[7], 2592000n, 'lockDuration');
});

test('buildPayoutFundingTransaction: Instant encodes batchPay with per-token summary', () => {
  const RECEIVER = '0x3333333333333333333333333333333333333333';
  const batchHash = '0x' + '77'.repeat(32);
  const salt = '0x' + '00'.repeat(31) + '05';
  const plan = buildPayoutFundingTransaction({
    payoutType: 'Instant',
    chainId: 8453,
    routerAddress: ROUTER,
    fundingToken: USDC,
    fundingAmount: 0n,
    instant: {
      payouts: [{ receiver: RECEIVER, amount: 2_000_000n, token: USDC, memo: 'tip' }],
      salt,
      batchHash,
    },
  });
  assert.equal(plan.call.functionName, 'batchPay');
  const d = routerIface.decodeFunctionData('batchPay', plan.call.data);
  assert.equal(d[0][0][0] && getAddress(d[0][0][0]), getAddress(RECEIVER), 'payout receiver');
  assert.equal(d[0][0][1], 2_000_000n, 'payout amount');
  assert.equal(d[1][0][0], 2_000_000n, 'summary amountIn == total');
  assert.equal(d[1][0][1], 2_000_000n, 'summary amountOut == total');
  assert.equal(getAddress(d[2]), getAddress(USDC), 'tokenIn');
  assert.equal(d[4], 30n, 'feeBps defaults to 30 (a ceiling)');
  assert.equal(d[5].toLowerCase(), batchHash, 'batchHash');
});

test('buildPayoutFundingTransaction: missing required inputs throw', () => {
  assert.throws(
    () =>
      buildPayoutFundingTransaction({
        payoutType: 'Scheduled',
        routerAddress: ROUTER,
        payoutContractAddress: MERKLE,
        fundingToken: USDC,
        fundingAmount: 1n,
        // no externalBatchId / merkleRoot / signer / signature
      }),
    /externalBatchId is required/,
  );
});

// ---- sdk.p2id namespace ----

test('sdk.p2id.fundIdentity defaults the environment from the SDK config', () => {
  const sandboxSdk = PviumSdk.init({ environment: 'sandbox', clientId: 'c' });
  const plan = sandboxSdk.p2id.fundIdentity({
    identityType: 'github',
    identityValue: 'octocat',
    token: USDC,
    amount: 1n,
  });
  assert.equal(
    getAddress(plan.call.to),
    getAddress(p2idScheme().factories.sandbox),
    'uses the sandbox factory for a sandbox SDK',
  );

  const prodSdk = PviumSdk.init({ environment: 'production', clientId: 'c' });
  const prodPlan = prodSdk.p2id.fundIdentity({
    identityType: 'github',
    identityValue: 'octocat',
    token: USDC,
    amount: 1n,
  });
  assert.equal(
    getAddress(prodPlan.call.to),
    getAddress(p2idScheme().factories.production),
    'uses the production factory for a production SDK',
  );
});

// ---- finalize wiring: resolves /settings and attaches the funding tx ----

test('finalize attaches a Scheduled fundingTransaction resolved from /settings', async () => {
  const { Wallet } = require('ethers');
  const wallet = Wallet.createRandom();
  const ROUTER_TESTNET = '0x9c496c741465D086A3b9fAF688942540343C3613';
  const MERKLE_TESTNET = '0xd6fa32E528fC49c120e955B2a316d8eF3f78012a';
  const TOKEN = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
  const receiver = '0x3333333333333333333333333333333333333333';

  const sdk = PviumSdk.init({
    baseUrl: 'http://localhost:4005/v1',
    clientId: 'client_123',
    fetchFn: async (url, init) => {
      const u = String(url);
      const json = (body) => ({
        ok: true,
        status: 200,
        headers: new Map([['content-type', 'application/json']]),
        json: async () => body,
        text: async () => JSON.stringify(body),
      });
      if (u.includes('/settings')) {
        return json({
          meta: { statusCode: 200 },
          data: {
            contracts: {
              swapContractsV2: { 'base-testnet': [ROUTER_TESTNET] },
              merkleContracts: { [ROUTER_TESTNET]: { current: MERKLE_TESTNET } },
              escrowContracts: {},
            },
          },
        });
      }
      // PATCH finalize
      const body = init && init.body ? JSON.parse(init.body) : {};
      return json({
        meta: { statusCode: 200 },
        data: {
          id: 'id-1',
          paymentType: 'Scheduled',
          chain: 'base-testnet',
          merkleRoot: body.merkleRoot,
        },
      });
    },
  });

  const payout = {
    id: '11111111-2222-3333-4444-555555555555',
    paymentType: 'Scheduled',
    chain: 'base-testnet',
    complianceMode: 'Open',
    metadata: { scheduledDate: Math.floor(Date.now() / 1000) + 3600 },
    payments: [
      { receiver, amount: 5, decimals: 6, token: TOKEN },
    ],
  };

  const finalized = await sdk.payout.finalize(payout, wallet.privateKey, {
    fundingToken: TOKEN,
    chainId: 84532,
  });

  assert.ok(finalized.fundingTransaction, 'funding transaction is attached');
  const { call } = finalized.fundingTransaction;
  assert.equal(call.functionName, 'createMerkleBatch');
  assert.equal(getAddress(call.to), getAddress(ROUTER_TESTNET));
  const d = routerIface.decodeFunctionData('createMerkleBatch', call.data);
  assert.equal(getAddress(d[0]), getAddress(MERKLE_TESTNET), 'merkle contract from settings');
  assert.equal(d[10], 5_000_000n, 'fundingAmount == sum of payment base units');
  // the signer in the funding tx matches the wallet that finalized
  assert.equal(getAddress(d[4]), getAddress(wallet.address));

  // and the funding URL is still provided
  assert.ok(typeof finalized.fundingUrl === 'string');
});

// ---- fundIdentity().send(...) executor ----

test('fundIdentity().send: function sender broadcasts approve then call, returns both hashes', async () => {
  const sdk = PviumSdk.init({ environment: 'sandbox', clientId: 'c' });
  const plan = sdk.p2id.fundIdentity({
    identityType: 'github',
    identityValue: 'octocat',
    token: USDC,
    amount: 5_000_000n,
  });

  const sent = [];
  let n = 0;
  const sender = async (tx) => {
    sent.push(tx);
    return { hash: '0xhash' + n++, wait: async () => ({ status: 1 }) };
  };

  const res = await plan.send(sender);
  assert.equal(sent.length, 2, 'approve + call');
  assert.equal(getAddress(sent[0].to), getAddress(USDC), 'approve targets the token');
  assert.equal(getAddress(sent[1].to), getAddress(plan.call.to), 'call targets the factory');
  assert.equal(typeof sent[0].value, 'bigint', 'value is a bigint for the sender');
  assert.deepEqual(res.hashes, ['0xhash0', '0xhash1'], 'returns approve + call hashes in order');
  // the bundle also exposes the raw ordered transactions (for Safe/manual use)
  assert.equal(plan.transactions.length, 2);
});

test('fundIdentity().send: skipApprove sends only the call', async () => {
  const sdk = PviumSdk.init({ environment: 'sandbox', clientId: 'c' });
  const plan = sdk.p2id.fundIdentity({
    identityType: 'github',
    identityValue: 'octocat',
    token: USDC,
    amount: 1n,
  });
  const sent = [];
  const res = await plan.send(async (tx) => { sent.push(tx); return '0xonly'; }, { skipApprove: true });
  assert.equal(sent.length, 1, 'only the call');
  assert.deepEqual(res.hashes, ['0xonly']);
});

test('fundIdentity().send: native funding sends only the call (no approve)', async () => {
  const sdk = PviumSdk.init({ environment: 'production', clientId: 'c' });
  const plan = sdk.p2id.fundIdentity({
    identityType: 'x',
    identityValue: 'jack',
    amount: 1_000_000_000_000_000_000n, // native
  });
  assert.equal(plan.approve, undefined);
  const sent = [];
  const res = await plan.send(async (tx) => { sent.push(tx); return '0xnative'; });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].value, 1_000_000_000_000_000_000n, 'native value carried on the call');
  assert.deepEqual(res.hashes, ['0xnative']);
});

test('fundIdentity().send: ethers-style signer uses sendTransaction and waits', async () => {
  const sdk = PviumSdk.init({ environment: 'sandbox', clientId: 'c' });
  const plan = sdk.p2id.fundIdentity({
    identityType: 'github',
    identityValue: 'octocat',
    token: USDC,
    amount: 2n,
  });
  const calls = [];
  let waited = 0;
  // no provider/getAddress → allowance check is skipped, approve is sent
  const signer = {
    sendTransaction: async (tx) => {
      calls.push(tx);
      return { hash: '0xsig' + calls.length, wait: async () => { waited++; } };
    },
  };
  const res = await plan.send(signer, { confirmations: 2 });
  assert.equal(calls.length, 2);
  assert.ok(waited >= 1, 'waited for the approve to mine');
  assert.deepEqual(res.hashes, ['0xsig1', '0xsig2']);
});
