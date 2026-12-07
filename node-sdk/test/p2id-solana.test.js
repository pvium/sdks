const assert = require('node:assert/strict');
const test = require('node:test');
const { createHash } = require('node:crypto');

const {
  PviumSdk,
  buildP2idFundingTransaction,
  buildP2idSolanaFundingTransaction,
  decodeVaultDepositSeq,
  isSolanaChain,
  p2idSolanaAddress,
  SOLANA_TOKEN_PROGRAM_ID,
  SOLANA_TOKEN_2022_PROGRAM_ID,
} = require('../dist/index.js');
const solanaCore = require('@pvium/p2id-core/solana');

const sdk = PviumSdk.init({ environment: 'sandbox', apiKey: 'k', clientId: 'c' });

const EMAIL = 'test-9988@privy.io';
// Any valid base58 32-byte keys work for offline building.
const FUNDER = solanaCore.SYSTEM_PROGRAM_ID.replace(/1$/, '2'); // not on purpose a real wallet
const MINT = solanaCore.TOKEN_PROGRAM_ID; // just a well-formed base58 key
const IDENTITY = { identityType: 'email', identityValue: EMAIL };

/** deposit_seq sits at byte 193 of the router Vault account. */
function vaultAccountData(seq) {
  const data = Buffer.alloc(260);
  data.writeBigUInt64LE(BigInt(seq), 193);
  return new Uint8Array(data);
}

function anchorDiscriminator(name) {
  return createHash('sha256').update(`global:${name}`).digest().subarray(0, 8);
}

test('isSolanaChain matches the payout chain names only', () => {
  assert.equal(isSolanaChain('solana'), true);
  assert.equal(isSolanaChain('solana-testnet'), true);
  assert.equal(isSolanaChain('base-testnet'), false);
  assert.equal(isSolanaChain(undefined), false);
});

test('pinned discriminators equal sha256("global:<name>")[0..8]', () => {
  const bundle = buildP2idSolanaFundingTransaction({
    ...IDENTITY,
    amount: 1n,
    chain: 'solana-testnet',
    funder: FUNDER,
  });
  const solIx = bundle.instruction(0);
  assert.deepEqual(solIx.data.subarray(0, 8), new Uint8Array(anchorDiscriminator('fund_sol')));

  const tokenBundle = buildP2idSolanaFundingTransaction({
    ...IDENTITY,
    amount: 1n,
    chain: 'solana-testnet',
    funder: FUNDER,
    token: MINT,
  });
  const tokenIx = tokenBundle.instruction(0);
  assert.deepEqual(
    tokenIx.data.subarray(0, 8),
    new Uint8Array(anchorDiscriminator('fund_token')),
  );
});

test('fundIdentity routes solana chains to a solana bundle and derives the core vault PDA', () => {
  const bundle = sdk.p2id.fundIdentity({
    ...IDENTITY,
    amount: 10n ** 9n,
    chain: 'solana-testnet',
    funder: FUNDER,
  });
  assert.equal(bundle.kind, 'solana-funding');
  assert.equal(bundle.environment, 'sandbox');
  assert.equal(bundle.instructionName, 'fund_sol');
  assert.equal(
    bundle.vaultAddress,
    solanaCore.p2idAddress({ ...IDENTITY, environment: 'sandbox' }),
  );
  assert.equal(
    bundle.vaultAddress,
    p2idSolanaAddress({ ...IDENTITY, chain: 'solana-testnet' }),
  );
  assert.equal(
    bundle.program,
    solanaCore.solanaPrograms({ environment: 'sandbox' }).implementation,
  );
  // Mainnet chain → production derivation.
  const prod = sdk.p2id.fundIdentity({
    ...IDENTITY,
    amount: 1n,
    chain: 'solana',
    funder: FUNDER,
  });
  assert.equal(prod.environment, 'production');
  assert.equal(
    prod.vaultAddress,
    solanaCore.p2idAddress({ ...IDENTITY, environment: 'production' }),
  );
});

test('fundIdentity still builds EVM bundles for EVM chains', () => {
  const bundle = sdk.p2id.fundIdentity({
    ...IDENTITY,
    amount: 1_000_000n,
    chain: 'base-testnet',
    token: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  });
  assert.equal(bundle.call.functionName, 'fund');
  assert.ok(bundle.call.to.startsWith('0x'));
});

test('fund_token instruction: account order, flags and data layout match the program', () => {
  const constraint = `0x${'ab'.repeat(32)}`;
  const ref = `0x${'cd'.repeat(32)}`;
  const bundle = buildP2idSolanaFundingTransaction({
    ...IDENTITY,
    amount: 123456789n,
    chain: 'solana-testnet',
    funder: FUNDER,
    token: MINT,
    constraint,
    ref,
    refundWindowSeconds: 3600,
  });
  const ix = bundle.instruction(5);

  const { program, accounts } = solanaCore.fundAccounts({
    identityHash: solanaCore.identityHash('email', EMAIL),
    depositId: 5,
    funder: FUNDER,
    mint: MINT,
    environment: 'sandbox',
  });
  assert.equal(ix.programId, program);
  const expectedOrder = [
    'factory',
    'verifierConfig',
    'vault',
    'deposit',
    'vaultMint',
    'policy',
    'policyProgram',
    'funder',
    'implAuthority',
    'mint',
    'funderTokenAccount',
    'vaultTokenAccount',
    'routerProgram',
    'tokenProgram',
    'associatedTokenProgram',
    'systemProgram',
  ];
  assert.equal(ix.keys.length, expectedOrder.length);
  expectedOrder.forEach((name, i) => {
    assert.equal(ix.keys[i].pubkey, accounts[name], `account #${i} (${name})`);
  });
  const flags = ix.keys.map((k) => `${k.isWritable ? 'W' : '-'}${k.isSigner ? 'S' : '-'}`);
  assert.deepEqual(flags, [
    '--', '--', 'W-', 'W-', 'W-', '--', '--', 'WS', '--', '--', 'W-', 'W-', '--', '--', '--', '--',
  ]);

  // data = disc ‖ amount u64le ‖ constraint ‖ refund_window i64le ‖ Option<refunder> ‖ ref
  const data = Buffer.from(ix.data);
  assert.equal(data.length, 8 + 8 + 32 + 8 + 1 + 32);
  assert.equal(data.readBigUInt64LE(8), 123456789n);
  assert.equal(data.subarray(16, 48).toString('hex'), 'ab'.repeat(32));
  assert.equal(data.readBigInt64LE(48), 3600n);
  assert.equal(data[56], 0, 'refunder defaults to None');
  assert.equal(data.subarray(57, 89).toString('hex'), 'cd'.repeat(32));
});

test('fund_sol instruction omits the token accounts; refunder encodes as Some(pubkey)', () => {
  const bundle = buildP2idSolanaFundingTransaction({
    ...IDENTITY,
    amount: 42n,
    chain: 'solana-testnet',
    funder: FUNDER,
    refunder: FUNDER,
  });
  const ix = bundle.instruction(0);
  assert.equal(ix.keys.length, 10);
  const data = Buffer.from(ix.data);
  assert.equal(data.length, 8 + 8 + 32 + 8 + 1 + 32 + 32);
  assert.equal(data[56], 1, 'refunder tag is Some');
  assert.equal(
    Buffer.from(solanaCore.fromBase58(FUNDER)).toString('hex'),
    data.subarray(57, 89).toString('hex'),
  );
  // Zero constraint / ref by default.
  assert.equal(data.subarray(16, 48).toString('hex'), '00'.repeat(32));
});

test('decodeVaultDepositSeq: missing account is 0, otherwise the u64 at offset 193', () => {
  assert.equal(decodeVaultDepositSeq(null), 0n);
  assert.equal(decodeVaultDepositSeq(vaultAccountData(7)), 7n);
  assert.throws(() => decodeVaultDepositSeq(new Uint8Array(100)), /too short/);
});

test('send: explicit depositId needs no reader and reports the deposit PDA', async () => {
  const bundle = buildP2idSolanaFundingTransaction({
    ...IDENTITY,
    amount: 1n,
    chain: 'solana-testnet',
    funder: FUNDER,
  });
  const sent = [];
  const result = await bundle.send(
    async (ixs) => {
      sent.push(...ixs);
      return 'sig-1';
    },
    { depositId: 3 },
  );
  assert.equal(result.signature, 'sig-1');
  assert.equal(result.depositId, 3n);
  assert.equal(result.depositAddress, bundle.depositAddress(3));
  assert.equal(sent.length, 1);
});

test('send: reads deposit_seq through the sender and retries a sequence collision', async () => {
  const bundle = buildP2idSolanaFundingTransaction({
    ...IDENTITY,
    amount: 1n,
    chain: 'solana-testnet',
    funder: FUNDER,
  });
  let seq = 4n;
  let attempts = 0;
  const sender = {
    async sendInstructions(ixs) {
      attempts++;
      // First attempt collides: someone else landed deposit #4 and bumped the counter.
      if (attempts === 1) {
        seq = 5n;
        throw new Error('custom program error: account already in use');
      }
      assert.equal(ixs.length, 1);
      return 'sig-2';
    },
    async getAccountData() {
      return vaultAccountData(seq);
    },
  };
  const result = await bundle.send(sender);
  assert.equal(attempts, 2);
  assert.equal(result.depositId, 5n);
  assert.equal(result.signature, 'sig-2');
});

test('deploy_vault instruction: router program, 4 accounts, identity hash payload', () => {
  const bundle = buildP2idSolanaFundingTransaction({
    ...IDENTITY,
    amount: 1n,
    chain: 'solana-testnet',
    funder: FUNDER,
  });
  const ix = bundle.deployVaultInstruction();
  assert.equal(ix.programId, solanaCore.solanaPrograms({ environment: 'sandbox' }).router);
  assert.equal(ix.keys.length, 4);
  assert.equal(ix.keys[0].pubkey, solanaCore.solanaFactory({ environment: 'sandbox' }).address);
  assert.deepEqual(
    ix.keys.map((k) => `${k.isWritable ? 'W' : '-'}${k.isSigner ? 'S' : '-'}`),
    ['--', 'W-', 'WS', '--'],
  );
  assert.equal(ix.keys[1].pubkey, bundle.vaultAddress);
  assert.equal(ix.keys[2].pubkey, FUNDER);
  const data = Buffer.from(ix.data);
  assert.equal(data.length, 8 + 32);
  assert.deepEqual([...data.subarray(0, 8)], [41, 91, 234, 223, 0, 198, 251, 170]);
  assert.equal(
    data.subarray(8).toString('hex'),
    solanaCore.identityHash('email', EMAIL).slice(2),
  );
});

test('send: a missing vault prepends deploy_vault and funds deposit 0 in one transaction', async () => {
  const bundle = buildP2idSolanaFundingTransaction({
    ...IDENTITY,
    amount: 1n,
    chain: 'solana-testnet',
    funder: FUNDER,
  });
  let batches = [];
  const sender = {
    async sendInstructions(ixs) {
      batches.push(ixs);
      return 'sig-3';
    },
    async getAccountData() {
      return null; // vault does not exist yet
    },
  };
  const result = await bundle.send(sender);
  assert.equal(result.depositId, 0n);
  assert.equal(batches.length, 1);
  assert.equal(batches[0].length, 2, 'deploy_vault + fund in one transaction');
  assert.equal(
    batches[0][0].programId,
    solanaCore.solanaPrograms({ environment: 'sandbox' }).router,
  );
  assert.equal(batches[0][1].programId, bundle.program);
});

test('send: retry drops deploy_vault when another funder created the vault first', async () => {
  const bundle = buildP2idSolanaFundingTransaction({
    ...IDENTITY,
    amount: 1n,
    chain: 'solana-testnet',
    funder: FUNDER,
  });
  let vault = null; // missing at first read
  let attempts = 0;
  const batches = [];
  const sender = {
    async sendInstructions(ixs) {
      attempts++;
      batches.push(ixs);
      if (attempts === 1) {
        vault = vaultAccountData(0); // the rival's deploy_vault landed; seq still 0
        throw new Error('account already in use');
      }
      return 'sig-4';
    },
    async getAccountData() {
      return vault;
    },
  };
  const result = await bundle.send(sender);
  assert.equal(attempts, 2);
  assert.equal(batches[0].length, 2, 'first attempt included deploy_vault');
  assert.equal(batches[1].length, 1, 'retry funds the existing vault without deploying');
  assert.equal(result.depositId, 0n);
});

test('send: a non-collision failure (sequence unchanged) is surfaced, not retried', async () => {
  const bundle = buildP2idSolanaFundingTransaction({
    ...IDENTITY,
    amount: 1n,
    chain: 'solana-testnet',
    funder: FUNDER,
  });
  let attempts = 0;
  const sender = {
    async sendInstructions() {
      attempts++;
      throw new Error('insufficient funds');
    },
    async getAccountData() {
      return vaultAccountData(9);
    },
  };
  await assert.rejects(() => bundle.send(sender, { depositId: 9 }), /insufficient funds/);
  assert.equal(attempts, 1);
});

test('send: throws a pointed error without depositId, rpcUrl, or a reading sender', async () => {
  const bundle = buildP2idSolanaFundingTransaction({
    ...IDENTITY,
    amount: 1n,
    chain: 'solana-testnet',
    funder: FUNDER,
  });
  await assert.rejects(
    () => bundle.send(async () => 'sig'),
    /pass `depositId`, an `rpcUrl`, or a sender/,
  );
});

test('EVM-only builders and claims reject solana chains with pointed errors', async () => {
  assert.throws(
    () =>
      buildP2idFundingTransaction({
        ...IDENTITY,
        amount: 1n,
        chain: 'solana',
        funder: FUNDER,
      }),
    /buildP2idSolanaFundingTransaction/,
  );
  await assert.rejects(
    () => sdk.p2id.claim({ ...IDENTITY, chain: 'solana', token: MINT }),
    /not supported.*Solana|Solana.*not supported/i,
  );
});

test('solana funding requires the funder account', () => {
  assert.throws(
    () =>
      buildP2idSolanaFundingTransaction({
        ...IDENTITY,
        amount: 1n,
        chain: 'solana-testnet',
      }),
    /funder/,
  );
});

test('token-2022 mints route the token program through the ATA derivation', () => {
  const bundle = buildP2idSolanaFundingTransaction({
    ...IDENTITY,
    amount: 1n,
    chain: 'solana-testnet',
    funder: FUNDER,
    token: MINT,
    tokenProgram: SOLANA_TOKEN_2022_PROGRAM_ID,
  });
  const ix = bundle.instruction(0);
  const tokenProgramKey = ix.keys[13].pubkey;
  assert.equal(tokenProgramKey, SOLANA_TOKEN_2022_PROGRAM_ID);
  assert.equal(
    ix.keys[10].pubkey,
    solanaCore.associatedTokenAddress(FUNDER, MINT, SOLANA_TOKEN_2022_PROGRAM_ID),
    'funder ATA must be derived with the Token-2022 program',
  );
  assert.equal(SOLANA_TOKEN_PROGRAM_ID, solanaCore.TOKEN_PROGRAM_ID);
});
