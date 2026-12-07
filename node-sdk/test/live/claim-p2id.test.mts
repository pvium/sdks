// Live, opt-in: fund an email P2ID identity, then CLAIM it on-chain. Spends funds.
//
//   yarn test:claim-p2id
//
// SKIPs unless these are set in node-sdk/.env (gitignored):
//   PVIUM_API_KEY, PVIUM_CLIENT_ID   (for /proofs/resolve)
//   PVIUM_FUNDER_PRIVATE_KEY         funded key (gas + token); also submits the claim
//   MOCK_USDC_TOKEN_ADDRESS          ERC-20 to fund with
// Optional: RPC_URL, PVIUM_CHAIN (default base-testnet), PVIUM_TEST_EMAIL (default test-9988@privy.io).
//
// The backend must already hold a zk proof for the email (that's what /proofs/resolve returns).
// Claiming is permissionless: the funder submits the sweep, funds go to the proof-bound wallet.
import assert from 'node:assert/strict';
import test from 'node:test';
import { Contract, JsonRpcProvider, Wallet, formatUnits } from 'ethers';
import { p2idAddress } from '@pvium/p2id-core';
import sdkPkg from '../../dist/index.js';

const { PviumSdk } = sdkPkg as typeof import('../../dist/index.js');

const apiKey = process.env.PVIUM_API_KEY;
const clientId = process.env.PVIUM_CLIENT_ID;
const funderKey = process.env.PVIUM_FUNDER_PRIVATE_KEY;
const token = process.env.P2ID_TOKEN || process.env.MOCK_USDC_TOKEN_ADDRESS;
const environment = (process.env.PVIUM_SDK_ENVIRONMENT || 'sandbox') as 'sandbox' | 'production';
const chain = process.env.PVIUM_CHAIN || 'base-testnet';
const RPC = process.env.RPC_URL || 'https://sepolia.base.org';
const email = process.env.PVIUM_TEST_EMAIL || 'test-9988@privy.io';
const p2idEnv = /testnet|sepolia|local/i.test(chain) ? 'sandbox' : 'production';

const skip =
  !apiKey || !clientId
    ? 'set PVIUM_API_KEY and PVIUM_CLIENT_ID in .env'
    : !funderKey
      ? 'set PVIUM_FUNDER_PRIVATE_KEY in .env'
      : !token
        ? 'set MOCK_USDC_TOKEN_ADDRESS (or P2ID_TOKEN) in .env'
        : false;

test('live: fund an email P2ID identity and claim the funds on-chain', { skip }, async () => {
  const sdk = PviumSdk.init({ environment, apiKey, clientId });
  const provider = new JsonRpcProvider(RPC);
  const funder = new Wallet(funderKey as string, provider);
  const erc20 = new Contract(
    token as string,
    ['function decimals() view returns (uint8)', 'function balanceOf(address) view returns (uint256)'],
    provider,
  );
  const decimals = Number(await erc20.decimals());
  const amount = 10n ** BigInt(decimals); // 1 token

  // 1. Fund the email identity's vault.
  const fund = sdk.p2id.fundIdentity({
    identityType: 'email',
    identityValue: email,
    token: token as string,
    amount,
    chain,
    refundWindowSeconds: 7 * 24 * 60 * 60,
  });
  await fund.send(funder, { confirmations: 1 });
  const vault = p2idAddress({ identityType: 'email', identityValue: email, environment: p2idEnv });
  console.log(`funded ${email} → vault ${vault}`);

  // 2. Resolve the deposit's verifier + its circuit vkHash on-chain (funded under the default verifier).
  const factory = fund.call.to;
  const verifierAddr: string = await new Contract(
    factory,
    ['function defaultVerifier() view returns (address)'],
    provider,
  ).defaultVerifier();
  const vkHash: string = await new Contract(
    verifierAddr,
    ['function vkHash() view returns (bytes32)'],
    provider,
  ).vkHash();
  // Alpha circuits require the claim to be wrapped in executeWithAttestation (backend-authorized).
  const isAlpha: boolean = await new Contract(
    factory,
    ['function isAlpha(bytes32 vkHash) view returns (bool)'],
    provider,
  ).isAlpha(vkHash);
  console.log(`verifier ${verifierAddr} | vkHash ${vkHash} | alpha ${isAlpha}`);

  // 3. Resolve the identity's proof from the backend (must already exist for this circuit).
  const { attestation } = await sdk.p2id.resolveProof({
    identityType: 'email',
    identityValue: email,
    vkHash,
  });
  assert.ok(
    attestation?.proof && attestation?.publicInputs,
    `backend has no proof for ${email} on circuit ${vkHash} yet`,
  );

  // 4. Build + broadcast the claim. The funder submits; funds sweep to the proof-bound wallet.
  const balBefore: bigint = await erc20.balanceOf(vault);
  const claim = await sdk.p2id.claim({
    identityType: 'email',
    identityValue: email,
    verifier: verifierAddr,
    token: token as string,
    chain,
    proof: attestation,
    ...(isAlpha ? { alpha: true, caller: funder.address } : {}),
  });
  const { hashes } = await claim.send(funder, { confirmations: 1 });
  const hash = hashes[hashes.length - 1];
  console.log('claim tx:', `https://sepolia.basescan.org/tx/${hash}`);

  const receipt = await provider.getTransactionReceipt(hash);
  assert.equal(receipt?.status, 1, 'claim must succeed on-chain');

  const balAfter: bigint = await erc20.balanceOf(vault);
  assert.ok(
    balAfter < balBefore,
    `vault balance should drop after the sweep (${formatUnits(balBefore, decimals)} → ${formatUnits(balAfter, decimals)})`,
  );
  console.log(`vault swept: ${formatUnits(balBefore, decimals)} → ${formatUnits(balAfter, decimals)}`);
});
