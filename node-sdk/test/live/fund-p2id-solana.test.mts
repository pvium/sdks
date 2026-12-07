// Live, opt-in: fund a P2ID identity's vault on Solana DEVNET with native SOL. Spends funds.
//
//   yarn test:fund-p2id-solana
//
// Uses the same `sdk.p2id.fundIdentity` call as EVM funding, routed by `chain: 'solana-testnet'`
// to the sandbox factory on devnet. The sender adapter shows the @solana/web3.js v1 shape; the
// bundle reads the vault's `deposit_seq` through it (and prepends `deploy_vault` on a first fund).
//
// SKIPs unless set in node-sdk/.env (gitignored):
//   SOLANA_FUNDER_KEYPAIR   the funder's secret key: a solana-keygen JSON byte array, or base58
// Optional: SOLANA_RPC_URL (default https://api.devnet.solana.com),
//           PVIUM_TEST_EMAIL (default test-9988@privy.io), SOLANA_FUND_LAMPORTS (default 1000000).
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
} from '@solana/web3.js';
import bs58 from 'bs58';
import sdkPkg from '../../dist/index.js';

const { PviumSdk, p2idSolanaAddress } = sdkPkg as typeof import('../../dist/index.js');
type SolanaInstruction = import('../../dist/index.js').SolanaInstruction;

const keypairEnv = process.env.SOLANA_FUNDER_KEYPAIR;
const RPC = process.env.SOLANA_RPC_URL || 'https://api.devnet.solana.com';
const email = process.env.PVIUM_TEST_EMAIL || 'test-9988@privy.io';
const lamports = BigInt(process.env.SOLANA_FUND_LAMPORTS || 1_000_000);

const skip = !keypairEnv ? 'set SOLANA_FUNDER_KEYPAIR in .env' : false;

function loadKeypair(value: string): Keypair {
  const trimmed = value.trim();
  const bytes = trimmed.startsWith('[')
    ? Uint8Array.from(JSON.parse(trimmed) as number[])
    : bs58.decode(trimmed);
  return Keypair.fromSecretKey(bytes);
}

test('live: fund a P2ID identity vault on Solana devnet', { skip }, async () => {
  const sdk = PviumSdk.init({ environment: 'sandbox', apiKey: 'offline', clientId: 'offline' });
  const connection = new Connection(RPC, 'confirmed');
  const funder = loadKeypair(keypairEnv as string);
  console.log(`funder ${funder.publicKey.toBase58()} on ${RPC}`);

  const bundle = sdk.p2id.fundIdentity({
    identityType: 'email',
    identityValue: email,
    amount: lamports, // native SOL: no `token` (mint)
    chain: 'solana-testnet',
    funder: funder.publicKey.toBase58(),
    refundWindowSeconds: 7 * 24 * 60 * 60,
  });
  assert.equal(bundle.kind, 'solana-funding');
  assert.equal(bundle.instructionName, 'fund_sol');
  assert.equal(
    bundle.vaultAddress,
    p2idSolanaAddress({ identityType: 'email', identityValue: email, chain: 'solana-testnet' }),
  );
  console.log(`vault ${bundle.vaultAddress} for ${email} (sandbox factory, devnet)`);

  const vaultKey = new PublicKey(bundle.vaultAddress);
  const balanceBefore = await connection.getBalance(vaultKey);

  const sender = {
    async sendInstructions(instructions: SolanaInstruction[]): Promise<string> {
      const tx = new Transaction();
      for (const ix of instructions) {
        tx.add(
          new TransactionInstruction({
            programId: new PublicKey(ix.programId),
            keys: ix.keys.map((k) => ({
              pubkey: new PublicKey(k.pubkey),
              isSigner: k.isSigner,
              isWritable: k.isWritable,
            })),
            data: Buffer.from(ix.data),
          }),
        );
      }
      return sendAndConfirmTransaction(connection, tx, [funder], { commitment: 'confirmed' });
    },
    async getAccountData(address: string): Promise<Uint8Array | null> {
      const info = await connection.getAccountInfo(new PublicKey(address), 'confirmed');
      return info ? new Uint8Array(info.data) : null;
    },
  };

  const result = await bundle.send(sender);
  console.log(
    `funded deposit #${result.depositId} (${result.depositAddress}): ` +
      `https://explorer.solana.com/tx/${result.signature}?cluster=devnet`,
  );

  const deposit = await connection.getAccountInfo(new PublicKey(result.depositAddress));
  assert.ok(deposit, 'the deposit record account must exist after funding');

  const balanceAfter = await connection.getBalance(vaultKey);
  assert.ok(
    BigInt(balanceAfter) >= BigInt(balanceBefore) + lamports,
    `vault balance should grow by the funded amount (${balanceBefore} → ${balanceAfter})`,
  );
  console.log(`vault lamports: ${balanceBefore} → ${balanceAfter}`);
});
