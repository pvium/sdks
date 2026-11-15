// Live, opt-in: create + finalize a Scheduled batch via the sandbox API, then BROADCAST the raw
// `fundingTransaction` on-chain (instead of opening `fundingUrl`). TypeScript, run via:
//
//   yarn test:fund-batch
//
// SKIPs unless these are set in node-sdk/.env (gitignored):
//   PVIUM_API_KEY, PVIUM_CLIENT_ID      sandbox API credentials (account needs credit)
//   PVIUM_SIGNER_PRIVATE_KEY            the batch signer
//   PVIUM_FUNDER_PRIVATE_KEY            funded key on the chain (gas + funding token)
// Optional: PVIUM_SDK_ENVIRONMENT (default sandbox), PVIUM_CHAIN (default base-testnet), RPC_URL.
//
// On base-testnet the SDK's "usdc" maps to the mock token the funder holds, so a payoutCurrency:'usdc'
// batch funds with it. Proves `payout.createFundingTransaction` calldata is accepted by the real
// UniversalDexRouter + MerkleBatchPayout contracts.
import assert from 'node:assert/strict';
import test from 'node:test';
import { JsonRpcProvider, Wallet, formatUnits } from 'ethers';
import sdkPkg from '../../dist/index.js';

const { PviumSdk } = sdkPkg as typeof import('../../dist/index.js');

const apiKey = process.env.PVIUM_API_KEY;
const clientId = process.env.PVIUM_CLIENT_ID;
const signerKey = process.env.PVIUM_SIGNER_PRIVATE_KEY;
const funderKey = process.env.PVIUM_FUNDER_PRIVATE_KEY;
const environment = (process.env.PVIUM_SDK_ENVIRONMENT || 'sandbox') as
  | 'sandbox'
  | 'production';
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

test(
  'live: broadcast a finalized Scheduled batch funding tx (not the funding URL)',
  { skip },
  async () => {
    const sdk = PviumSdk.init({ environment, apiKey, clientId });
    const provider = new JsonRpcProvider(RPC);
    const funder = new Wallet(funderKey as string, provider);

    const payout = await sdk.payout.create({
      type: 'Scheduled',
      chain: chain as never,
      name: `SDK raw-funding test ${Date.now()}`,
      complianceMode: 'Open',
      payoutCurrency: 'usdc',
      scheduleDate: Math.floor(Date.now() / 1000) + 3600,
      payments: [{ receiver: funder.address, amount: 1 }],
    });

    const finalized = await payout.finalize(signerKey as string);
    console.log('fundingUrl:', finalized.fundingUrl);

    const plan = finalized.fundingTransaction;
    assert.ok(
      plan,
      'finalize must return a fundingTransaction (contracts resolved from settings)',
    );
    assert.equal(plan.call.functionName, 'createMerkleBatch');
    console.log(
      `fundingTransaction: ${plan.call.functionName} -> ${plan.call.to}`,
    );

    const ethBal = await provider.getBalance(funder.address);
    assert.ok(ethBal > 0n, 'funder needs ETH for gas');

    // Broadcast the raw tx with the funder's wallet: approve (if needed) then the funding call.
    const { hashes } = await plan.send(funder, { confirmations: 1 });
    const hash = hashes[hashes.length - 1];
    hashes
      .slice(0, -1)
      .forEach((h) => console.log('approve tx:', `https://sepolia.basescan.org/tx/${h}`));
    console.log('fund tx:', `https://sepolia.basescan.org/tx/${hash}`);

    const receipt = await provider.getTransactionReceipt(hash);
    assert.equal(
      receipt?.status,
      1,
      'funding transaction must succeed on-chain',
    );
    assert.ok(
      (receipt?.logs.length ?? 0) > 0,
      'funding tx should emit events (MerkleBatchFunded/BatchCreated)',
    );
    console.log(
      `status: SUCCESS | gasUsed ${receipt?.gasUsed} | logs ${receipt?.logs.length}`,
    );
  },
);
