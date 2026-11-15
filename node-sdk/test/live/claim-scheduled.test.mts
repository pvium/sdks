// Live, opt-in: create → finalize → fund → CLAIM a Scheduled batch payout on-chain, end to end.
// Spends funds + API credit. Run:  yarn test:claim-scheduled
//
// SKIPs unless set in node-sdk/.env: PVIUM_API_KEY, PVIUM_CLIENT_ID, PVIUM_SIGNER_PRIVATE_KEY,
// PVIUM_FUNDER_PRIVATE_KEY. Optional: PVIUM_SDK_ENVIRONMENT, PVIUM_CHAIN, RPC_URL.
//
// Pays the funder wallet itself, with a claim date a few seconds out, so the same run can fund the
// batch and then claim it. Uses `finalized.proofs` for the receiver's merkle proof; the claim is
// permissionless so the funder submits it and receives its own leaf.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  Contract, JsonRpcProvider, Wallet, formatUnits, getAddress, keccak256, parseUnits, solidityPacked,
} from 'ethers';
import sdkPkg from '../../dist/index.js';

const { PviumSdk } = sdkPkg as typeof import('../../dist/index.js');

const apiKey = process.env.PVIUM_API_KEY;
const clientId = process.env.PVIUM_CLIENT_ID;
const signerKey = process.env.PVIUM_SIGNER_PRIVATE_KEY;
const funderKey = process.env.PVIUM_FUNDER_PRIVATE_KEY;
const environment = (process.env.PVIUM_SDK_ENVIRONMENT || 'sandbox') as 'sandbox' | 'production';
const chain = process.env.PVIUM_CHAIN || 'base-testnet';
const RPC = process.env.RPC_URL || 'https://sepolia.base.org';

const skip =
  !apiKey || !clientId
    ? 'set PVIUM_API_KEY and PVIUM_CLIENT_ID in .env'
    : !signerKey
      ? 'set PVIUM_SIGNER_PRIVATE_KEY in .env'
      : !funderKey
        ? 'set PVIUM_FUNDER_PRIVATE_KEY in .env'
        : false;

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('live: fund and claim a Scheduled batch payout on-chain', { skip }, async () => {
  const sdk = PviumSdk.init({ environment, apiKey, clientId });
  const provider = new JsonRpcProvider(RPC);
  const funder = new Wallet(funderKey as string, provider);
  const signerAddress = new Wallet(signerKey as string).address;

  const claimDate = Math.floor(Date.now() / 1000) + 8; // a few seconds out, past by claim time

  const payout = await sdk.payout.create({
    type: 'Scheduled',
    chain,
    name: `SDK claim test ${Date.now()}`,
    complianceMode: 'Open',
    payoutCurrency: 'usdc',
    scheduleDate: claimDate,
    payments: [{ receiver: funder.address, amount: 1 }],
  });

  const finalized = await payout.finalize(signerKey as string);
  assert.ok(finalized.fundingTransaction, 'need a funding transaction');
  assert.ok(finalized.proofs && finalized.proofs.length > 0, 'finalize must return merkle proofs');
  assert.ok(finalized.batchHash, 'need batchHash for the on-chain batch id');

  // Fund the merkle batch on-chain.
  await finalized.fundingTransaction.send(funder, { confirmations: 1 });

  // Assemble the claim from the finalize output.
  const entry = finalized.proofs.find(
    (p) => p.receiver.toLowerCase() === funder.address.toLowerCase(),
  );
  assert.ok(entry, 'a proof for the funder/receiver');
  const contractBatchId = keccak256(
    solidityPacked(['address', 'bytes32'], [signerAddress, finalized.batchHash as string]),
  );

  const meta = (finalized.payout as { metadata?: { fundingToken?: string; payoutToken?: string } }).metadata;
  const token = (process.env.MOCK_USDC_TOKEN_ADDRESS ||
    meta?.fundingToken ||
    meta?.payoutToken) as string;
  assert.ok(token, 'need the funding token address (set MOCK_USDC_TOKEN_ADDRESS)');
  const erc20 = new Contract(
    token,
    ['function decimals() view returns (uint8)', 'function balanceOf(address) view returns (uint256)'],
    provider,
  );
  const decimals = Number(await erc20.decimals());
  const amount = parseUnits('1', decimals);

  // Wait until the claim date has passed (contract requires block.timestamp >= claimDate).
  const now = Math.floor(Date.now() / 1000);
  if (now < claimDate + 1) await wait((claimDate + 2 - now) * 1000);

  const claim = await sdk.payout.claim({
    type: 'Scheduled',
    chain,
    batchId: contractBatchId as `0x${string}`,
    receiver: funder.address,
    amount,
    claimDate,
    memo: '',
    merkleProof: entry.proof,
  });
  assert.equal(claim.claim.functionName, 'claimMerkleBatchPayment');

  const balBefore: bigint = await erc20.balanceOf(funder.address);
  const { hashes } = await claim.send(funder, { confirmations: 1 });
  const hash = hashes[hashes.length - 1];
  console.log('claim tx:', `https://sepolia.basescan.org/tx/${hash}`);
  const receipt = await provider.getTransactionReceipt(hash);
  assert.equal(receipt?.status, 1, 'claim must succeed on-chain');

  const balAfter: bigint = await erc20.balanceOf(funder.address);
  assert.ok(
    balAfter > balBefore,
    `receiver should be paid by the claim (${formatUnits(balBefore, decimals)} → ${formatUnits(balAfter, decimals)})`,
  );
  console.log(`receiver balance: ${formatUnits(balBefore, decimals)} → ${formatUnits(balAfter, decimals)}`);
});
