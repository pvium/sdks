const assert = require('node:assert/strict');
const test = require('node:test');

const { AbiCoder, Interface, getAddress } = require('ethers');
const {
  buildP2idClaimTransaction,
  encodeVaultProof,
  P2ID_VAULT_CLAIM_ABI,
  P2ID_FACTORY_DEPLOY_ABI,
  ZERO_ADDRESS,
} = require('../dist/index.js');
const { p2idAddress, identityHash, resolveIdentityType } = require('@pvium/p2id-core');

const vaultIface = new Interface(P2ID_VAULT_CLAIM_ABI);
const factoryIface = new Interface(P2ID_FACTORY_DEPLOY_ABI);

const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const VERIFIER = '0x2BF1c5Addbf202dB65779829Bb9deC183409ec48';
const PROOF = '0x' + 'ab'.repeat(200); // already-encoded vault proof bytes

test('encodeVaultProof: abi.encode(bytes, bytes32[]) round-trips (hex + base64)', () => {
  const proofHex = '0x' + 'aa'.repeat(10);
  const inputsHex = '0x' + '11'.repeat(32) + '22'.repeat(32); // 2 words
  const encoded = encodeVaultProof({ proof: proofHex, publicInputs: inputsHex });
  const [zk, inputs] = AbiCoder.defaultAbiCoder().decode(['bytes', 'bytes32[]'], encoded);
  assert.equal(zk, proofHex);
  assert.deepEqual([...inputs], ['0x' + '11'.repeat(32), '0x' + '22'.repeat(32)]);

  // base64 inputs decode identically
  const b64 = (hex) => Buffer.from(hex.slice(2), 'hex').toString('base64');
  const encoded2 = encodeVaultProof({ proof: b64(proofHex), publicInputs: b64(inputsHex) });
  assert.equal(encoded2, encoded, 'base64 and hex attestations encode the same');

  assert.throws(
    () => encodeVaultProof({ proof: proofHex, publicInputs: '0x1234' }),
    /not a multiple of 32/,
  );
});

test('claim: with a proof → refreshProofAndSweep + deploy, vault derived off-chain', () => {
  const plan = buildP2idClaimTransaction({
    identityType: 'github',
    identityValue: 'octocat',
    verifier: VERIFIER,
    token: USDC,
    environment: 'sandbox',
    proof: PROOF,
  });

  const vault = p2idAddress({ identityType: 'github', identityValue: 'octocat', environment: 'sandbox' });
  assert.equal(getAddress(plan.vaultAddress), getAddress(vault));
  assert.equal(getAddress(plan.claim.to), getAddress(vault), 'claim targets the vault');
  assert.equal(plan.claim.functionName, 'refreshProofAndSweep');
  assert.equal(plan.claim.value, '0', 'claims never carry value');

  const d = vaultIface.decodeFunctionData('refreshProofAndSweep', plan.claim.data);
  assert.equal(getAddress(d[0]), getAddress(VERIFIER));
  assert.equal(d[1], PROOF);
  assert.equal(getAddress(d[2]), getAddress(USDC));
  assert.equal(d[3], 0n, 'depositCountLimit defaults to 0');

  // deploy present, targets factory, carries the identity hash
  assert.ok(plan.deploy, 'deploy tx present when identity is known');
  assert.equal(plan.deploy.functionName, 'deploy');
  const idHash = identityHash(resolveIdentityType('github'), 'octocat');
  const dd = factoryIface.decodeFunctionData('deploy', plan.deploy.data);
  assert.equal(dd[0].toLowerCase(), idHash.toLowerCase(), 'deploy carries the identity hash');
});

test('claim: no proof → proof-less sweep', () => {
  const plan = buildP2idClaimTransaction({
    identityType: 'github', identityValue: 'octocat', verifier: VERIFIER, token: USDC, environment: 'sandbox',
  });
  assert.equal(plan.claim.functionName, 'sweep');
  const d = vaultIface.decodeFunctionData('sweep', plan.claim.data);
  assert.equal(getAddress(d[0]), getAddress(VERIFIER));
  assert.equal(getAddress(d[1]), getAddress(USDC));
  assert.equal(d[2], 0n);
});

test('claim: untrackedOnly → sweepUntracked (native token default)', () => {
  const plan = buildP2idClaimTransaction({
    identityType: 'github', identityValue: 'octocat', environment: 'sandbox', untrackedOnly: true,
  });
  assert.equal(plan.claim.functionName, 'sweepUntracked');
  const d = vaultIface.decodeFunctionData('sweepUntracked', plan.claim.data);
  assert.equal(getAddress(d[0]), getAddress(ZERO_ADDRESS), 'defaults to the native token');
});

test('claim: alphaAttestation → executeWithAttestation wrapping refreshProofAndSweep', () => {
  const plan = buildP2idClaimTransaction({
    identityType: 'github', identityValue: 'octocat', verifier: VERIFIER, token: USDC, environment: 'sandbox',
    proof: PROOF,
    alphaAttestation: { nonce: 7, deadline: 1800000000, signature: '0x' + 'cd'.repeat(65) },
  });
  assert.equal(plan.claim.functionName, 'executeWithAttestation');
  const d = vaultIface.decodeFunctionData('executeWithAttestation', plan.claim.data);
  // d[0] is the inner action = refreshProofAndSweep calldata
  const inner = vaultIface.decodeFunctionData('refreshProofAndSweep', d[0]);
  assert.equal(getAddress(inner[0]), getAddress(VERIFIER));
  assert.equal(inner[1], PROOF);
  assert.equal(d[1].nonce, 7n);
  assert.equal(d[1].deadline, 1800000000n);
});

test('claim: vaultAddress-only (no identity) builds claim but omits deploy', () => {
  const vault = p2idAddress({ identityType: 'github', identityValue: 'octocat', environment: 'sandbox' });
  const plan = buildP2idClaimTransaction({ vaultAddress: vault, verifier: VERIFIER, token: USDC });
  assert.equal(getAddress(plan.vaultAddress), getAddress(vault));
  assert.equal(plan.deploy, undefined, 'no deploy without the identity hash');
  assert.equal(plan.claim.functionName, 'sweep');
});

test('claim: non-zero constraint is rejected', () => {
  assert.throws(
    () =>
      buildP2idClaimTransaction({
        identityType: 'github', identityValue: 'octocat', verifier: VERIFIER,
        environment: 'sandbox', constraint: '0x' + '11'.repeat(32),
      }),
    /Constrained P2ID claims are not yet supported/,
  );
});

// ---- claim bundle .send() ----

const CLAIM_PARAMS = {
  identityType: 'github', identityValue: 'octocat',
  verifier: VERIFIER, token: USDC, environment: 'sandbox', proof: PROOF,
};
const SIGNER_ADDR = '0x59fD8f94dDd1Fe6066d300F74afD5E3a01970e43';

test('claim .send: function sender sends deploy then claim (no provider → deploy sent)', async () => {
  const plan = buildP2idClaimTransaction(CLAIM_PARAMS);
  const sent = [];
  let n = 0;
  const res = await plan.send(async (tx) => { sent.push(tx); return '0xc' + n++; });
  assert.equal(sent.length, 2, 'deploy + claim');
  assert.equal(getAddress(sent[0].to), getAddress(plan.deploy.to), 'deploy targets the factory');
  assert.equal(getAddress(sent[1].to), getAddress(plan.vaultAddress), 'claim targets the vault');
  assert.deepEqual(res.hashes, ['0xc0', '0xc1']);
  assert.equal(plan.transactions.length, 2);
});

test('claim .send: ethers signer skips deploy when the vault already has code', async () => {
  const plan = buildP2idClaimTransaction(CLAIM_PARAMS);
  const calls = [];
  const signer = {
    getAddress: async () => SIGNER_ADDR,
    provider: { getCode: async () => '0xabcd' }, // deployed
    sendTransaction: async (tx) => { calls.push(tx); return { hash: '0xd' + calls.length, wait: async () => {} }; },
  };
  const res = await plan.send(signer);
  assert.equal(calls.length, 1, 'deploy skipped');
  assert.equal(getAddress(calls[0].to), getAddress(plan.vaultAddress), 'only the claim is sent');
  assert.deepEqual(res.hashes, ['0xd1']);
});

test('claim .send: ethers signer sends deploy when the vault has no code', async () => {
  const plan = buildP2idClaimTransaction(CLAIM_PARAMS);
  const calls = [];
  const signer = {
    getAddress: async () => SIGNER_ADDR,
    provider: { getCode: async () => '0x' }, // not deployed
    sendTransaction: async (tx) => { calls.push(tx); return { hash: '0xe' + calls.length, wait: async () => {} }; },
  };
  const res = await plan.send(signer);
  assert.equal(calls.length, 2, 'deploy then claim');
  assert.equal(getAddress(calls[0].to), getAddress(plan.deploy.to));
  assert.deepEqual(res.hashes, ['0xe1', '0xe2']);
});

test('claim .send: skipDeploy sends only the claim', async () => {
  const plan = buildP2idClaimTransaction(CLAIM_PARAMS);
  const sent = [];
  const res = await plan.send(async (tx) => { sent.push(tx); return '0xonly'; }, { skipDeploy: true });
  assert.equal(sent.length, 1);
  assert.deepEqual(res.hashes, ['0xonly']);
});
