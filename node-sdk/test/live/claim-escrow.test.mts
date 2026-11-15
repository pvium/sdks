// Live, opt-in: CLAIM an pool/Pool batch payout on-chain. Run:  yarn test:claim-pool
//
// Two ways to run — the test prefers the first when creds are present:
//
//  A) Self-serve (no pasting): set PVIUM_API_KEY, PVIUM_CLIENT_ID (keyed to the payee's identity) and
//     PVIUM_FUNDER_PRIVATE_KEY. The test calls `sdk.payout.listClaims()`, finds an unclaimed pool
//     row addressed to the funder wallet, and `sdk.payout.claimFromRow(row)` — no field pasting. The
//     claims endpoint serves the pool root signature + payout signer-authorization per payee.
//
//  B) Env paste: when there is no claimable pool row (or no API creds), paste the fields from a real
//     claimable pool payment. Required: PVIUM_FUNDER_PRIVATE_KEY and
//       CLAIM_pool_CONTRACT, CLAIM_pool_BATCH_ID, CLAIM_SCHEDULED_BATCH_HASH, CLAIM_MERKLE_ROOT,
//       CLAIM_RECEIVER, CLAIM_AMOUNT (base units), CLAIM_DATE (unix), CLAIM_ROOT_SIGNATURE,
//       CLAIM_MERKLE_PROOF (comma-separated bytes32)
//     Optional: CLAIM_MEMO, CLAIM_SIGNER_AUTH (JSON), PVIUM_CHAIN, RPC_URL, CLAIM_ROUTER.
import assert from 'node:assert/strict';
import test from 'node:test';
import { JsonRpcProvider, Wallet } from 'ethers';
import sdkPkg from '../../dist/index.js';

const { PviumSdk } = sdkPkg as typeof import('../../dist/index.js');

const funderKey = process.env.PVIUM_FUNDER_PRIVATE_KEY;
const apiKey = process.env.PVIUM_API_KEY;
const clientId = process.env.PVIUM_CLIENT_ID;
const chain = process.env.PVIUM_CHAIN || 'base-testnet';
const RPC = process.env.RPC_URL || 'https://sepolia.base.org';
const environment = (process.env.PVIUM_SDK_ENVIRONMENT || 'sandbox') as
  | 'sandbox'
  | 'production';

const envPaste = {
  poolBatchPayout: process.env.CLAIM_ESCROW_CONTRACT,
  batchId: process.env.CLAIM_ESCROW_BATCH_ID,
  scheduledBatchHash: process.env.CLAIM_SCHEDULED_BATCH_HASH,
  merkleRoot: process.env.CLAIM_MERKLE_ROOT,
  receiver: process.env.CLAIM_RECEIVER,
  amount: process.env.CLAIM_AMOUNT,
  claimDate: process.env.CLAIM_DATE,
  rootSignature: process.env.CLAIM_ROOT_SIGNATURE,
  merkleProof: process.env.CLAIM_MERKLE_PROOF,
};
const haveEnvPaste = Object.values(envPaste).every(Boolean);
const haveApi = Boolean(apiKey && clientId);

const skip = !funderKey
  ? 'set PVIUM_FUNDER_PRIVATE_KEY in .env'
  : !haveApi && !haveEnvPaste
    ? 'set PVIUM_API_KEY + PVIUM_CLIENT_ID (self-serve via listClaims) or the CLAIM_* pool fields'
    : false;

test('live: claim an pool/Pool batch payout on-chain', { skip }, async () => {
  const sdk = PviumSdk.init({ environment, apiKey, clientId });
  const provider = new JsonRpcProvider(RPC);
  const funder = new Wallet(funderKey as string, provider);

  // Prefer the self-serve path: list the payee's claims and map an pool row straight to a bundle.
  let claim;
  if (haveApi) {
    const claims = await sdk.payout.listClaims({ claimStatus: 'unclaimed' });
    const rows = Array.isArray(claims.data) ? claims.data : [];
    const want = funder.address.toLowerCase();
    const poolRow = rows.find(
      (r: any) =>
        (r?.paymentType === 'Pool' || r?.scheduledBatch) &&
        (r?.payments || []).some(
          (p: any) => String(p?.receiver || '').toLowerCase() === want,
        ),
    );
    if (poolRow) {
      console.log('claiming via listClaims → claimFromRow (no pasted fields)');
      claim = await sdk.payout.claimFromRow(poolRow as any, {
        receiver: funder.address,
      });
    }
  }

  if (!claim) {
    if (!haveEnvPaste) {
      // No claimable pool row for this wallet, and no pasted fields — nothing to broadcast.
      console.log(
        'no claimable pool row for the funder wallet, and no CLAIM_* fields — skipping',
      );
      return;
    }
    console.log('claiming via pasted CLAIM_* pool fields');
    const signerAuth = process.env.CLAIM_SIGNER_AUTH
      ? JSON.parse(process.env.CLAIM_SIGNER_AUTH)
      : undefined;
    claim = await sdk.payout.claim({
      type: 'pool',
      chain,
      routerAddress: process.env.CLAIM_ROUTER,
      poolBatchPayout: envPaste.poolBatchPayout as string,
      batchId: envPaste.batchId as `0x${string}`,
      scheduledBatchHash: envPaste.scheduledBatchHash as `0x${string}`,
      merkleRoot: envPaste.merkleRoot as `0x${string}`,
      receiver: envPaste.receiver as string,
      amount: envPaste.amount as string,
      claimDate: Number(envPaste.claimDate),
      memo: process.env.CLAIM_MEMO || '',
      rootSignature: envPaste.rootSignature as string,
      merkleProof: (envPaste.merkleProof as string)
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean),
      signerAuthorization: signerAuth,
    });
  }

  assert.equal(claim.claim.functionName, 'claimpoolPayment');

  const { hashes } = await claim.send(funder, { confirmations: 1 });
  const hash = hashes[hashes.length - 1];
  console.log('claim tx:', `https://sepolia.basescan.org/tx/${hash}`);
  const receipt = await provider.getTransactionReceipt(hash);
  assert.equal(receipt?.status, 1, 'pool claim must succeed on-chain');
  console.log('pool claim succeeded');
});
