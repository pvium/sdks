const assert = require('node:assert/strict');
const test = require('node:test');

const { Interface, getAddress, parseUnits } = require('ethers');
const {
  buildPayoutClaimTransaction,
  payoutClaimParamsFromRow,
  UNIVERSAL_DEX_ROUTER_CLAIM_ABI,
} = require('../dist/index.js');

const iface = new Interface(UNIVERSAL_DEX_ROUTER_CLAIM_ABI);

const ROUTER = '0x9c496c741465D086A3b9fAF688942540343C3613';
const MERKLE = '0xd6fa32E528fC49c120e955B2a316d8eF3f78012a';
const ESCROW = '0xfC39d85435Cf6b91A49fFbaC210bfb0585c7df2A';
const RECEIVER = '0x742d35Cc6634C0532925a3b844Bc454e4438f44e';
const BATCH_ID = '0x' + 'cd'.repeat(32);
const ROOT = '0x' + '11'.repeat(32);
const SCHED_HASH = '0x' + '22'.repeat(32);
const PROOF = ['0x' + 'a1'.repeat(32), '0x' + 'b2'.repeat(32)];

test('scheduled claim → claimMerkleBatchPayment (to = router, no value)', () => {
  const plan = buildPayoutClaimTransaction({
    type: 'Scheduled',
    chainId: 8453,
    routerAddress: ROUTER,
    merkleBatchPayout: MERKLE,
    batchId: BATCH_ID,
    receiver: RECEIVER,
    amount: 5_000_000n,
    claimDate: 1777000000,
    memo: 'March',
    merkleProof: PROOF,
  });
  assert.equal(getAddress(plan.claim.to), getAddress(ROUTER));
  assert.equal(plan.claim.functionName, 'claimMerkleBatchPayment');
  assert.equal(plan.claim.value, '0');
  assert.equal(plan.transactions.length, 1);

  const d = iface.decodeFunctionData('claimMerkleBatchPayment', plan.claim.data);
  assert.equal(getAddress(d[0]), getAddress(MERKLE));
  assert.equal(d[1].toLowerCase(), BATCH_ID);
  assert.equal(getAddress(d[2]), getAddress(RECEIVER));
  assert.equal(d[3], 5_000_000n);
  assert.equal(d[4], 1777000000n);
  assert.equal(d[5], 'March');
  assert.deepEqual([...d[6]].map((x) => x.toLowerCase()), PROOF);
});

test('escrow claim → claimEscrowPayment with signer authorization', () => {
  const plan = buildPayoutClaimTransaction({
    type: 'Escrow',
    routerAddress: ROUTER,
    escrowBatchPayout: ESCROW,
    batchId: BATCH_ID,
    scheduledBatchHash: SCHED_HASH,
    merkleRoot: ROOT,
    receiver: RECEIVER,
    amount: 9_000_000n,
    claimDate: 1777000000,
    memo: '',
    merkleProof: PROOF,
    rootSignature: '0x' + 'ab'.repeat(65),
    signerAuthorization: {
      signingKey: '0x1111111111111111111111111111111111111111',
      transactionMax: 1000,
      totalMax: 5000,
      expiration: 1888000000,
      timestamp: 1777000000,
      signature: '0x' + 'cd'.repeat(65),
    },
  });
  assert.equal(plan.claim.functionName, 'claimEscrowPayment');
  assert.equal(plan.claim.value, '0');
  const d = iface.decodeFunctionData('claimEscrowPayment', plan.claim.data);
  assert.equal(getAddress(d[0]), getAddress(ESCROW));
  assert.equal(d[1].toLowerCase(), BATCH_ID);
  assert.equal(d[2].toLowerCase(), SCHED_HASH);
  assert.equal(d[3].toLowerCase(), ROOT);
  assert.equal(getAddress(d[4]), getAddress(RECEIVER));
  assert.equal(d[5], 9_000_000n);
  assert.equal(d[8], '0x' + 'ab'.repeat(65), 'rootSignature');
  // signerAuthorization tuple
  assert.equal(getAddress(d[10][0]), getAddress('0x1111111111111111111111111111111111111111'));
  assert.equal(d[10][1], 1000n);
  assert.equal(d[10][2], 5000n);
  assert.equal(d[10][5], '0x' + 'cd'.repeat(65));
});

test('escrow claim: fundingSignature string → extracts the signature part for rootSignature', () => {
  const sig = '0x' + 'ef'.repeat(65);
  const plan = buildPayoutClaimTransaction({
    type: 'Escrow',
    routerAddress: ROUTER,
    escrowBatchPayout: ESCROW,
    batchId: BATCH_ID,
    scheduledBatchHash: SCHED_HASH,
    merkleRoot: ROOT,
    receiver: RECEIVER,
    amount: 1n,
    claimDate: 0,
    merkleProof: [],
    rootSignature: `1777000000:0x1111111111111111111111111111111111111111:${sig}`,
  });
  const d = iface.decodeFunctionData('claimEscrowPayment', plan.claim.data);
  assert.equal(d[8], sig, 'took the signature from timestamp:signer:signature');
  // no signerAuthorization → zero tuple
  assert.equal(d[10][0], '0x0000000000000000000000000000000000000000');
  assert.equal(d[10][5], '0x');
});

test('claim bundle .send broadcasts the single claim tx', async () => {
  const plan = buildPayoutClaimTransaction({
    type: 'Scheduled', routerAddress: ROUTER, merkleBatchPayout: MERKLE,
    batchId: BATCH_ID, receiver: RECEIVER, amount: 1n, claimDate: 0, merkleProof: [],
  });
  const sent = [];
  const res = await plan.send(async (tx) => { sent.push(tx); return '0xclaim'; });
  assert.equal(sent.length, 1);
  assert.equal(getAddress(sent[0].to), getAddress(ROUTER));
  assert.equal(sent[0].value, 0n);
  assert.deepEqual(res.hashes, ['0xclaim']);
});

test('claim: missing required inputs throw', () => {
  assert.throws(
    () => buildPayoutClaimTransaction({ type: 'Scheduled', routerAddress: ROUTER, batchId: BATCH_ID, receiver: RECEIVER, amount: 1n, claimDate: 0, merkleProof: [] }),
    /merkleBatchPayout is required/,
  );
  assert.throws(
    () => buildPayoutClaimTransaction({ type: 'Escrow', routerAddress: ROUTER, escrowBatchPayout: ESCROW, batchId: BATCH_ID, receiver: RECEIVER, amount: 1n, claimDate: 0, merkleProof: [], merkleRoot: ROOT }),
    /scheduledBatchHash is required/,
  );
});

// ---- payoutClaimParamsFromRow: listClaims row → claim params ----

const scheduledRow = () => ({
  source: 'batch',
  paymentType: 'Scheduled',
  chain: 'base-testnet',
  contractBatchId: BATCH_ID,
  merkleRoot: ROOT,
  merkleBatchContract: MERKLE,
  payments: [
    {
      receiver: RECEIVER,
      amount: '5',
      decimals: 6,
      claimDate: 1777000000,
      memo: 'March',
      merkleProof: PROOF,
      claimedAt: null,
    },
  ],
});

const escrowRow = () => ({
  paymentType: 'Escrow',
  chain: 'base-testnet',
  contractBatchId: BATCH_ID, // escrow (pool) batch id
  merkleBatchContract: ESCROW,
  payments: [
    { receiver: RECEIVER, amount: '2.5', decimals: 6, claimDate: 1777000000, memo: '', merkleProof: PROOF },
  ],
  scheduledBatch: {
    batchHash: SCHED_HASH,
    merkleRoot: ROOT,
    fundingSignature: '0x' + 'ab'.repeat(65),
    contractBatchId: '0x' + '99'.repeat(32),
    payoutAuth: {
      signingKey: '0x1111111111111111111111111111111111111111',
      transactionMax: '1000',
      totalMax: '5000',
      expiration: '1888000000',
      timestamp: 1777000000,
      signature: '0x' + 'cd'.repeat(65),
    },
  },
});

test('mapper: scheduled row → scheduled claim params (amount to base units via decimals)', () => {
  const p = payoutClaimParamsFromRow(scheduledRow());
  assert.equal(p.type, 'Scheduled');
  assert.equal(p.chain, 'base-testnet');
  assert.equal(p.merkleBatchPayout, MERKLE);
  assert.equal(p.batchId, BATCH_ID);
  assert.equal(getAddress(p.receiver), getAddress(RECEIVER));
  assert.equal(p.amount, parseUnits('5', 6).toString()); // "5000000", not 5
  assert.equal(p.claimDate, 1777000000);
  assert.equal(p.memo, 'March');
  assert.deepEqual(p.merkleProof, PROOF);
  assert.equal(p.routerAddress, undefined); // left for the service to resolve
});

test('mapper: escrow row → escrow claim params with scheduledBatch + payoutAuth', () => {
  const p = payoutClaimParamsFromRow(escrowRow());
  assert.equal(p.type, 'Escrow');
  assert.equal(p.escrowBatchPayout, ESCROW);
  assert.equal(p.batchId, BATCH_ID);
  assert.equal(p.scheduledBatchHash, SCHED_HASH);
  assert.equal(p.merkleRoot, ROOT);
  assert.equal(p.rootSignature, '0x' + 'ab'.repeat(65));
  assert.equal(p.amount, parseUnits('2.5', 6).toString());
  assert.equal(p.signerAuthorization.signingKey, '0x1111111111111111111111111111111111111111');
  assert.equal(p.signerAuthorization.transactionMax, '1000');
  assert.equal(p.signerAuthorization.signature, '0x' + 'cd'.repeat(65));
});

test('mapper → builder: escrow params decode to a valid claimEscrowPayment', () => {
  const p = payoutClaimParamsFromRow(escrowRow());
  const plan = buildPayoutClaimTransaction({ ...p, routerAddress: ROUTER });
  const d = iface.decodeFunctionData('claimEscrowPayment', plan.claim.data);
  assert.equal(getAddress(d[0]), getAddress(ESCROW));
  assert.equal(d[1].toLowerCase(), BATCH_ID);
  assert.equal(d[2].toLowerCase(), SCHED_HASH);
  assert.equal(d[5], parseUnits('2.5', 6)); // 2500000n
  assert.equal(d[8], '0x' + 'ab'.repeat(65));
  assert.equal(getAddress(d[10][0]), getAddress('0x1111111111111111111111111111111111111111'));
});

test('mapper: escrow row without payoutAuth → undefined signerAuthorization (zero tuple on build)', () => {
  const row = escrowRow();
  delete row.scheduledBatch.payoutAuth;
  const p = payoutClaimParamsFromRow(row);
  assert.equal(p.signerAuthorization, undefined);
  const d = iface.decodeFunctionData(
    'claimEscrowPayment',
    buildPayoutClaimTransaction({ ...p, routerAddress: ROUTER }).claim.data,
  );
  assert.equal(d[10][0], '0x0000000000000000000000000000000000000000');
});

test('mapper: multiple payments require a receiver, and pick the right leaf', () => {
  const row = scheduledRow();
  const other = '0x000000000000000000000000000000000000dEaD';
  row.payments.push({ receiver: other, amount: '7', decimals: 6, claimDate: 1777000000, memo: '', merkleProof: [] });
  assert.throws(() => payoutClaimParamsFromRow(row), /pass a `receiver`/);
  const p = payoutClaimParamsFromRow(row, other);
  assert.equal(getAddress(p.receiver), getAddress(other));
  assert.equal(p.amount, parseUnits('7', 6).toString());
});

test('mapper: a receiver not in the row throws', () => {
  assert.throws(
    () => payoutClaimParamsFromRow(scheduledRow(), '0x000000000000000000000000000000000000bEEF'),
    /no payment for receiver/,
  );
});

test('mapper: unfunded row (no contractBatchId) throws', () => {
  const row = scheduledRow();
  row.contractBatchId = null;
  assert.throws(() => payoutClaimParamsFromRow(row), /missing contractBatchId/);
});
