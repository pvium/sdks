// Live, opt-in: fund a CONSTRAINED P2ID deposit, then CLAIM it with a signed constraint. Spends funds.
//
//   yarn test:claim-p2id-constraint
//
// A constrained deposit is gated behind a screening commitment that a REGISTERED constraint signer
// must authorize. On the sandbox the verifier's registered signer is the owner wallet, which is the
// same key as PVIUM_FUNDER_PRIVATE_KEY, so this test is self-contained. It funds the identity's vault
// with
//   constraint = keccak256(abi.encode(policyHash, identityHash, salt))
// then claims via `sweepBucket`, signing the verifier's EIP-712 Constraint(commitment) with the
// registered signer. (If your funder is NOT a registered constraint signer, the claim reverts
// InvalidConstraintSigner — register it, or sign with the registered key.)
//
// SKIPs unless set in node-sdk/.env (gitignored):
//   PVIUM_API_KEY, PVIUM_CLIENT_ID   (for /proofs/resolve)
//   PVIUM_FUNDER_PRIVATE_KEY         funded key (gas + token); the approver and the claim submitter
//   MOCK_USDC_TOKEN_ADDRESS          ERC-20 to fund with
// Optional: RPC_URL, PVIUM_CHAIN (default base-testnet), PVIUM_TEST_EMAIL (default test-9988@privy.io).
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { Contract, JsonRpcProvider, Wallet, formatUnits, hexlify, keccak256, toUtf8Bytes } from 'ethers';
import { p2idAddress } from '@pvium/p2id-core';
import sdkPkg from '../../dist/index.js';

const { PviumSdk, signP2idConstraint, p2idConstraintCommitment } =
  sdkPkg as typeof import('../../dist/index.js');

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

test('live: fund a constrained P2ID deposit and claim it with a signed constraint', { skip }, async () => {
  const sdk = PviumSdk.init({ environment, apiKey, clientId });
  const provider = new JsonRpcProvider(RPC);
  const funder = new Wallet(funderKey as string, provider);
  const chainId = Number((await provider.getNetwork()).chainId);
  const erc20 = new Contract(
    token as string,
    ['function decimals() view returns (uint8)', 'function balanceOf(address) view returns (uint256)'],
    provider,
  );
  const decimals = Number(await erc20.decimals());
  const amount = 10n ** BigInt(decimals); // 1 token

  // A fresh policy/salt — each run funds its own constraint bucket. The registered signer is `funder`.
  const policyHash = keccak256(toUtf8Bytes('kyc:aml:tax')) as `0x${string}`;
  const salt = hexlify(randomBytes(32)) as `0x${string}`;
  const commitment = p2idConstraintCommitment({
    policyHash,
    salt,
    identityType: 'email',
    identityValue: email,
  });
  console.log(`constraint commitment ${commitment} (registered signer ${funder.address})`);

  // 1. Fund the identity's vault WITH the constraint (goes to the (verifier, commitment, token) bucket).
  const fund = sdk.p2id.fundIdentity({
    identityType: 'email',
    identityValue: email,
    token: token as string,
    amount,
    chain,
    constraint: commitment,
    refundWindowSeconds: 7 * 24 * 60 * 60,
  });
  await fund.send(funder, { confirmations: 1 });
  const vault = p2idAddress({ identityType: 'email', identityValue: email, environment: p2idEnv });
  console.log(`funded constrained deposit for ${email} → vault ${vault}`);

  // 2. Resolve the deposit's verifier + circuit vkHash (funded under the factory's default verifier).
  const factory = fund.call.to;
  const verifierAddr: string = await new Contract(
    factory, ['function defaultVerifier() view returns (address)'], provider,
  ).defaultVerifier();
  const vkHash: string = await new Contract(
    verifierAddr, ['function vkHash() view returns (bytes32)'], provider,
  ).vkHash();
  const isAlpha: boolean = await new Contract(
    factory, ['function isAlpha(bytes32 vkHash) view returns (bool)'], provider,
  ).isAlpha(vkHash);
  console.log(`verifier ${verifierAddr} | vkHash ${vkHash} | alpha ${isAlpha}`);

  // 3. Resolve the identity's proof from the backend (must already exist for this circuit).
  const { attestation } = await sdk.p2id.resolveProof({ identityType: 'email', identityValue: email, vkHash });
  assert.ok(
    attestation?.proof && attestation?.publicInputs,
    `backend has no proof for ${email} on circuit ${vkHash} yet`,
  );

  // 4. Sign the constraint for this verifier/chain (recomputes + matches the funded commitment).
  const constraint = await signP2idConstraint({
    verifier: verifierAddr,
    chainId,
    signer: funder, // the approver named in the commitment
    policyHash,
    salt,
    identityType: 'email',
    identityValue: email,
  });
  assert.equal(constraint.commitment, commitment, 'signed commitment must match the funded one');

  // 5. Build + broadcast the constrained claim (sweepBucket, wrapped for alpha). Funder submits.
  const balBefore: bigint = await erc20.balanceOf(vault);
  const claim = await sdk.p2id.claim({
    identityType: 'email',
    identityValue: email,
    verifier: verifierAddr,
    token: token as string,
    chain,
    proof: attestation,
    constraint,
    ...(isAlpha ? { alpha: true, caller: funder.address } : {}),
  });
  assert.ok(
    claim.claim.functionName === 'sweepBucket' || claim.claim.functionName === 'executeWithAttestation',
    `expected a sweepBucket claim, got ${claim.claim.functionName}`,
  );
  const { hashes } = await claim.send(funder, { confirmations: 1 });
  const hash = hashes[hashes.length - 1];
  console.log('claim tx:', `https://sepolia.basescan.org/tx/${hash}`);

  const receipt = await provider.getTransactionReceipt(hash);
  assert.equal(receipt?.status, 1, 'constrained claim must succeed on-chain');

  const balAfter: bigint = await erc20.balanceOf(vault);
  assert.ok(
    balAfter < balBefore,
    `vault balance should drop after the constrained sweep (${formatUnits(balBefore, decimals)} → ${formatUnits(balAfter, decimals)})`,
  );
  console.log(`constrained vault swept: ${formatUnits(balBefore, decimals)} → ${formatUnits(balAfter, decimals)}`);
});
