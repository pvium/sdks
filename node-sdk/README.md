# Pvium TypeScript SDK

Send stablecoin payments to identities or wallet addresses with the Pvium SDK.
Start with a direct P2ID payment, then create batch payouts, scheduled payments,
milestones, and reusable pools.

- [Developer documentation](https://docs.pvium.com)
- [Pvium](https://pvium.com)
- [Sandbox](https://sandbox.pvium.com)

## Contents

- [Setup](#setup)
- [Quickstart: pay one recipient](#quickstart-pay-one-recipient)
- [Payment workflows](#payment-workflows)
- [Payment workflow types](#payment-workflow-types)
- [Funding payouts](#funding-payouts)
- [Managing payout intents](#managing-payout-intents)
- [Recipients and compliance](#recipients-and-compliance)
- [P2ID funding options](#p2id-funding-options)
- [OAuth and user authorization](#oauth-and-user-authorization)
- [OAuth invite links](#oauth-invite-links)
- [Invoices](#invoices)
- [Webhooks](#webhooks)
- [Configuration reference](#configuration-reference)
- [Tests](#tests)

## Setup

Install the SDK and ethers for wallet signing:

```bash
npm install @pvium/sdk ethers
```

Set the funding wallet key and load it into your Node.js process:

```bash
FUNDER_PRIVATE_KEY=your_funding_wallet_private_key
```

Initialize the SDK and provide your chain's RPC URL and USDC contract address:

```ts
import { PviumSdk } from '@pvium/sdk';

const pvium = PviumSdk.init({ environment: 'sandbox' });
const RPC_URL = 'YOUR_RPC_URL';
const usdcAddress = 'YOUR_USDC_CONTRACT_ADDRESS';
```

Use an RPC endpoint and token contract that match the SDK's P2ID environment.
The quickstart assumes a USDC token with 6 decimals. The funding wallet needs
USDC and the chain's native token for gas. Keep private keys on your server.

The examples use TypeScript and top-level `await`; run them in an environment
that supports both, or wrap the calls in an async function.

## Quickstart: pay one recipient

**Send with your signer.** `send` accepts an ethers-style
signer (a connected `Wallet`/`Signer`) **or** a `(tx) => txHash` function. It sends `approve`
(if needed) and waits for it to mine, then sends `call`:

```ts
import { Wallet, JsonRpcProvider } from 'ethers';

const wallet = new Wallet(
  process.env.FUNDER_PRIVATE_KEY!,
  new JsonRpcProvider(RPC_URL),
);

const plan = pvium.p2id.fundIdentity({
  identityType: 'github',
  identityValue: 'octocat',
  token: usdcAddress,
  amount: 5_000_000n,
  refundWindowSeconds: 7 * 24 * 60 * 60, // reclaimable after 7 days if unclaimed
});

const { hashes } = await plan.send(wallet);
// `plan` is a TransactionBundle: plan.transactions is the ordered unsigned txs (feed them to a
// Safe), and plan.send(signer) broadcasts them, returning { hashes } in order.
// With an ethers signer, send() reads the current allowance and skips `approve` when it is
// already sufficient. Pass { skipApprove: true } to force-skip, or { confirmations } to wait longer.
// The factory emits `Funded`; the recipient claims later by proving the identity.
```

Or hand it a custom signing/broadcast function instead of a signer:

```ts
await plan.send(async (tx) => {
  // tx = { to, data, value: bigint, chainId? } — sign + broadcast however you like
  const hash = await myWallet.send(tx);
  return hash; // make this resolve only once mined, so `approve` lands before `call`
});
```

No API key or payout finalization is needed for this direct P2ID deposit.
The amount is in base units: `5_000_000n` is 5 USDC for a token with 6 decimals.

### Claim a P2ID identity

The flip side of funding: sweep a funded identity's vault to the wallet its proof is bound to.
`sdk.p2id.claim(...)` resolves the identity's zk proof from the backend and returns a
`TransactionBundle` (`deploy?`, `claim`) with the same `.send()` as funding. Claiming is
permissionless — anyone can submit the tx; the funds go to the proof-bound wallet regardless of who
sends it (so a relayer or the payer can pay gas on the recipient's behalf).

```ts
const bundle = await pvium.p2id.claim({
  identityType: 'email',
  identityValue: 'alice@example.com',
  verifier: verifierAddress, // the deposit's verifier (its on-chain defaultVerifier)
  token: usdcAddress,        // omit for the native coin
  chain: 'base-testnet',
  // vkHash,                 // match the verifier's circuit when resolving the proof
  // alpha: true, caller,    // if the circuit is still in alpha (see below)
});

const { hashes } = await bundle.send(claimerWallet);
// send() deploys the vault first only if it has no code yet (checked via the signer's provider),
// then sweeps. Funds move to the wallet the proof is bound to.
```

Details:
- **Proof.** If you don't pass `proof`, the SDK fetches it from the proofs API for the identity
  (`resolveProof`). Pass `vkHash` to match the deposit's verifier circuit and `wallet` to scope to a
  wallet the claimant holds. If no proof exists yet it throws — generate/await it, then retry. You can
  also pass a `proof` (an attestation, or the already-encoded vault `bytes`) yourself.
- **Deploy.** The vault must exist before its first claim. The bundle includes a `deploy` step;
  `send()` runs it only when `getCode(vault)` is empty. Doing it manually, send `bundle.deploy` first
  if the vault has no code, then `bundle.claim`.
- **Alpha circuits.** While a circuit is in alpha on the factory, a plain claim reverts with
  `AlphaAuthorizationRequired()`. Pass `alpha: true` and `caller` (the address that will submit the
  tx); the SDK fetches a backend alpha attestation and wraps the claim in `executeWithAttestation`.
- **Constrained deposits** (non-zero `constraint`) are not yet supported and are rejected.

## Payment workflows

Batch payouts use the Pvium API. Configure a sandbox API key with batch-payment
read and write permissions, plus your payout signing key:

```bash
PVIUM_API_KEY=your_sandbox_api_key
PVIUM_SIGNER_PRIVATE_KEY=your_payout_signing_private_key
```

```ts
const pvium = PviumSdk.init({
  environment: 'sandbox',
  apiKey: process.env.PVIUM_API_KEY!,
});
```

Choose from four payment workflows:

- **[Instant](#instant-payouts):** pay multiple recipients in one transaction.
- **[Scheduled](#scheduled-payouts):** make payments available to recipients at specified times. They claim when payment is due
- **[Milestone](#milestone-payouts):** commit funds to stages of a project and pay recipients as milestones are approved.
- **[Dynamic Pool](#dynamic-pool-payouts):** fund a reusable pool, then add recipients and payments over time.

Batch `amount` values are in token units: `5` means 5 USDC. You can mix wallet
addresses and P2ID identities; identity receivers require `complianceMode: 'Open'`.

## Payment workflow types

Choose the payout type that matches when and how recipients should be paid.
The following examples assume `pvium` is initialized as shown in Payment workflows; examples
using `chain: 'base'` require production credentials and mainnet funding.

### Instant Payouts

Instant payouts are created with payees, then finalized. Finalization signs the
batch data so the payout cannot be modified silently after approval.

```ts
const payoutIntent = await pvium.payout.create({
  type: 'Instant',
  chain: 'base',
  name: 'Creator payroll',
  complianceMode: 'Open',
  payments: [
    {
      receiver: '0x742d35Cc6634C0532925a3b844Bc454e4438f44e',
      amount: 100,
      token: 'usdc',
      memo: 'February work',
    },
    {
      receiver: { identityType: 'github', identityValue: 'octocat' },
      amount: 150,
      token: 'usdc',
      memo: 'February work',
    },
  ],
});

// finalize returns { fundingUrl, fundingTransaction, ... } — fund via either.
const { fundingUrl, fundingTransaction } = await payoutIntent.finalize(
  process.env.PVIUM_SIGNER_PRIVATE_KEY!,
);
```

### Scheduled Payouts

Scheduled payouts create Merkle proofs and a funding signature during
finalization. Fund the returned `fundingUrl` from the payer-facing payment
screen. Use `payoutCurrency` with `PayoutCurrency.USDC` / `PayoutCurrency.USDT`
or the matching lowercase symbol. When `payoutCurrency` is set, omit per-payment
`token`; the SDK uses `payoutCurrency` for every payment and derives `decimals`.

```ts
import { PayoutCurrency } from '@pvium/sdk';

const payoutIntent = await pvium.payout.create({
  type: 'Scheduled',
  chain: 'base',
  name: 'March creator payouts',
  complianceMode: 'Open',
  payoutCurrency: PayoutCurrency.USDC,
  scheduleDate: Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60, // One week from now, in seconds.
  payments: [
    {
      receiver: '0x742d35Cc6634C0532925a3b844Bc454e4438f44e',
      amount: 100,
      memo: 'March work',
    },
    {
      receiver: { identityType: 'github', identityValue: 'octocat' },
      amount: 150,
      memo: 'March work',
    },
  ],
});

const finalized = await payoutIntent.finalize(
  process.env.PVIUM_SIGNER_PRIVATE_KEY!,
);

console.log(finalized.fundingUrl); // hosted payer page
console.log(finalized.fundingTransaction); // a TransactionBundle — await finalized.fundingTransaction.send(wallet)
```

### Milestone Payouts

Milestone payouts reserve funds for a project with multiple stages, such as
design approval and production release. Each milestone has an amount and due
date. Recipients can be selected later and paid as milestones are approved.

Define the stages in `metadata.milestones`, then finalize and fund the commitment.
Use ISO date strings for milestone `dueDate` values and `scheduledDate` metadata.

```ts
import { PayoutCurrency } from '@pvium/sdk';

const commitment = await pvium.payout.create({
  type: 'Milestone',
  chain: 'base',
  name: 'Website build',
  payoutCurrency: PayoutCurrency.USDC,
  metadata: {
    gracePeriod: 7 * 24 * 60 * 60,
    disapprovalDeadline: 24 * 60 * 60,
    milestones: [
      {
        name: 'Design approval',
        amount: 500,
        dueDate: '2026-07-01T00:00:00.000Z',
        status: 'pending',
      },
      {
        name: 'Production release',
        amount: 1500,
        dueDate: '2026-08-01T00:00:00.000Z',
        status: 'pending',
      },
    ],
  },
});

const finalizedCommitment = await commitment.finalize(
  process.env.PVIUM_SIGNER_PRIVATE_KEY!,
);

console.log(finalizedCommitment.fundingUrl); // or finalizedCommitment.fundingTransaction?.send(wallet)
```

### Dynamic Pool Payouts

Dynamic Pool payouts let you fund a reusable payout pool first, then add payees
and payouts whenever you need to distribute from that pool. This works well
when the final recipients, amounts, or timing may change over time.

1. Create and finalize the Dynamic Pool. This produces the pool batch
   hash and funding signature.
2. Fund the pool on the payer-facing payment screen.
3. Add payees and payouts whenever needed after the pool status is `funded` using your payout signing key.

When you add payments to a funded Dynamic Pool payout object, `addPayments`
creates a linked Scheduled child payout and finalizes/signs it automatically
using the provided `signer`. This is the same signer flow used for scheduled
payouts. The child batch is hidden from the top-level batch list; payees appear
under the pool.

```ts
const dynamicPool = await pvium.payout.create({
  type: 'Pool',
  chain: 'base',
  name: 'Open creator pool',
  complianceMode: 'Open',
  lockDuration: 7 * 24 * 60 * 60,
  payoutCurrency: 'usdc',
});

const finalizedDynamicPool = await dynamicPool.finalize(
  process.env.PVIUM_SIGNER_PRIVATE_KEY!,
);

// Fund finalizedDynamicPool.fundingUrl in the Pvium payment UI, then refresh
// the pool from the API so status is "funded".
const fundedDynamicPool = await pvium.payout.get(dynamicPool.id);

const { resolved, errors } = await fundedDynamicPool.resolveRecipients(
  [{ identityType: 'github', identityValue: 'octocat' }],
  { unregisteredIdentity: 'p2id' },
);
if (errors.length || !resolved[0]?.receiver) {
  throw new Error('Could not resolve the GitHub recipient');
}

// Create and finalize a Scheduled payout for these payees,
// linked to the funded pool.
await fundedDynamicPool.addPayments({
  payments: [
    {
      receiver: '0x742d35Cc6634C0532925a3b844Bc454e4438f44e',
      amount: 100,
      memo: 'Approved payout',
    },
    {
      receiver: resolved[0].receiver, // Wallet or P2ID vault for octocat.
      amount: 150,
      memo: 'Approved payout',
    },
  ],
  signer: process.env.PVIUM_SIGNER_PRIVATE_KEY!,
  finalizeOptions: {
    claimDate: Math.floor(Date.now() / 1000),
  },
});
```

## Funding payouts

`finalize` (and `createFinalized`) resolve to a `PayoutFinalization` object that carries
two ways to fund the same batch:

- **`fundingUrl`** — a hosted payer-facing page. Open it; the payer funds with their
  own wallet. No chain plumbing on your side.
- **`fundingTransaction`** — the same funding, as a **`TransactionBundle`** you sign and broadcast
  yourself. The automatable path. Present on EVM chains when the funding contracts resolve for the
  chain; otherwise `undefined` (fall back to the URL).

A `TransactionBundle` has `transactions` (the ordered unsigned txs — feed them straight into a
Safe/multisig) and `send(signer, options?)` which broadcasts them and returns `{ hashes }`. Use an
ethers wallet connected to the payout's chain:

```ts
// After finalizing a payout, as shown in the Scheduled Payouts example above.
console.log(finalized.fundingUrl); // string (manual)

const bundle = finalized.fundingTransaction; // TransactionBundle | undefined (automatable)
if (bundle) {
  // (a) let the SDK broadcast it with your signer (approve first if needed, then the funding call):
  const { hashes } = await bundle.send(wallet, { confirmations: 1 });

  // (b) or send the raw transactions yourself / hand them to a Safe:
  // for (const tx of bundle.transactions) await wallet.sendTransaction({ to: tx.to, data: tx.data, value: BigInt(tx.value) });
}
```

## Claiming a batch payout

A payee claims their leaf from a funded batch — `claimMerkleBatchPayment` (Scheduled) or
`claimEscrowPayment` (Pool/Escrow), both through the UniversalDexRouter. `payout.claim(...)` returns
a `TransactionBundle` with `.send()`, like funding. Claiming is **permissionless** — anyone can
submit the tx; the funds go to the leaf `receiver` regardless of who sends it (so a relayer can pay
gas for the payee), and it carries no value.

### From a claims row (payee self-serve)

A signed-in payee doesn't assemble any of this by hand. `listClaims()` returns their claimable rows
with everything a claim needs (batch id, leaf, merkle proof, and for escrow the nested `scheduledBatch`
with the root signature + signer authorization); `claimFromRow(row)` maps a row straight to a bundle:

```ts
const { data: rows } = await pvium.payout.listClaims({ claimStatus: 'unclaimed' });

const bundle = await pvium.payout.claimFromRow(rows[0]);
// Many payments in one row? Pass the one to claim:
//   await pvium.payout.claimFromRow(row, { receiver: payeeAddress });

const { hashes } = await bundle.send(payeeWallet);
```

`claimFromRow` picks Scheduled vs Escrow from the row, converts the decimal leaf amount to base units
exactly as the backend hashed it, and resolves the router/contract from the chain. Use the pure
`payoutClaimParamsFromRow(row, receiver?)` if you want the `claim(...)` params without sending.

### Build the inputs yourself

The inputs are per-payee data from the backend claims row (`sdk.payout.listClaims()`), or — for a
Scheduled batch you just finalized — straight from the finalize result, which exposes
`finalized.proofs` (and, for an escrow-funded batch, `finalized.escrowClaim`, below):

```ts
const finalized = await payout.finalize(signerKey);
const { receiver, proof } = finalized.proofs!.find((p) => p.receiver === payeeAddress)!;

// on-chain batch id = keccak256(abi.encodePacked(signer, batchHash))
const batchId = keccak256(solidityPacked(['address', 'bytes32'], [signerAddress, finalized.batchHash!]));

const bundle = await pvium.payout.claim({
  type: 'Scheduled',
  chain: 'base-testnet',
  batchId,
  receiver,
  amount: parseUnits('1', decimals), // base units, must match the leaf
  claimDate,                          // the leaf's claim date (unix)
  memo: '',
  merkleProof: proof,
  // merkleBatchPayout resolves from settings when omitted
});

const { hashes } = await bundle.send(payeeWallet);
```

Details:
- **Timing.** The contract allows a claim only at/after `claimDate`, and before `claimDate + gracePeriod`
  when a grace period is set. The SDK does not enforce timing — check it yourself.
- **One token per claim.** `amount`, `claimDate`, and `memo` must exactly match what the backend hashed
  into the leaf (the contract recomputes the leaf and checks it against `merkleProof`).
- **Escrow/Pool.** Pass `type: 'Escrow'`, `escrowBatchPayout`, plus the escrow-only fields —
  `scheduledBatchHash`, `merkleRoot`, `rootSignature` (the funding root signature; a
  `timestamp:signer:signature` string is accepted and the signature part extracted), and
  `signerAuthorization` (the batch's payout signing-key authorization, `{signingKey, transactionMax,
  totalMax, expiration, timestamp, signature}`). These come from the claims row's `scheduledBatch`
  (`rootSignature` from its `fundingSignature`, `signerAuthorization` from its `payoutAuth`); omit
  `signerAuthorization` to pass the zero authorization.
- **Escrow claim-on-behalf from finalize.** When you finalize a Scheduled batch that is funded through
  a linked pool, the SDK already signs the escrow root signature, so `finalized.escrowClaim` carries
  `{ escrowBatchHash, escrowBatchId, scheduledBatchHash, merkleRoot, rootSignature }`. Spread it into
  `claim({ type: 'Escrow', ... })` with a receiver's `proofs` entry — no claims-row round-trip:

  ```ts
  const ec = finalized.escrowClaim!;
  const { proof } = finalized.proofs!.find((p) => p.receiver === payeeAddress)!;
  const bundle = await pvium.payout.claim({
    type: 'Escrow', chain: 'base-testnet',
    escrowBatchPayout,                 // the pool contract
    batchId: ec.escrowBatchId,
    scheduledBatchHash: ec.scheduledBatchHash,
    merkleRoot: ec.merkleRoot,
    rootSignature: ec.rootSignature,
    receiver: payeeAddress, amount, claimDate, memo: '', merkleProof: proof,
    // signerAuthorization only if the pool delegates to a hot payout key
  });
  ```

## Managing payout intents

Pending payout intents can be updated or deleted before finalization. Payment
rows can also be updated or removed while the backend batch is still pending.
After `addPayments`, the API returns the refreshed payout intent with its
`payments` array capped to the backend batch-detail limit. Use
`listPayments({ page, perPage })` for the dedicated paginated payment list, and
use each payment row's `id` for later edits or deletes. When the embedded
payment list is capped, `payoutIntent.paymentsTruncated` is `true`;
`payoutIntent.paymentsLimit` is the embedded row limit, and
`payoutIntent.paymentCount` is the full payment count.

```ts
const payoutIntent = await pvium.payout.create({
  type: 'Instant',
  chain: 'base',
  name: 'Draft payout',
  complianceMode: 'Open',
  payments: [
    {
      receiver: '0x742d35Cc6634C0532925a3b844Bc454e4438f44e',
      amount: 100,
      token: 'usdc',
      memo: 'Initial amount',
    },
    {
      receiver: { identityType: 'github', identityValue: 'octocat' },
      amount: 150,
      token: 'usdc',
      memo: 'Initial amount',
    },
  ],
});

await payoutIntent.editPayment(123, {
  amount: 125,
  memo: 'Adjusted amount',
});

await payoutIntent.deletePayment(123);

const payments = await payoutIntent.listPayments({ page: 1, perPage: 50 });
console.log(payments.meta.pagination?.totalCount, payments.data);

if (payoutIntent.paymentsTruncated) {
  const firstPage = await payoutIntent.listPayments({ page: 1, perPage: 250 });
  console.log(firstPage.meta.pagination?.totalCount, firstPage.data);
}

// Soft-deletes the payout intent. The API only allows this for pending/failed
// batches.
await payoutIntent.delete();
```

Batch invite roots and individual batch invites can be revoked by id:

```ts
await payoutIntent.revokeInviteRoot('invite_root_123');
await payoutIntent.revokeInvite('invite_123');
```

### Check a draft before signing

Capture `payoutIntent.snapshotHash()` after creation and compare it with
`(await pvium.payout.get(payoutIntent.id)).snapshotHash()` before signing.
A mismatch means the payment details have changed.

## Recipients and compliance

### Resolve identities to wallets

Passing an identity object as `receiver` pays its deterministic P2ID vault.
To find an existing Pvium user's wallet instead, call `resolveRecipients` on
the payout intent:

```ts
const { resolved, errors } = await payoutIntent.resolveRecipients(
  [
    { identityType: 'github', identityValue: 'octocat' },
    { identityType: 'email', identityValue: 'alice@example.com' },
  ],
  { unregisteredIdentity: 'p2id' },
);

for (const recipient of resolved) {
  console.log(recipient.identityValue, recipient.receiver, recipient.p2id);
}
console.log(errors);
```

This looks up registered users' wallets. With `unregisteredIdentity: 'p2id'`,
unregistered identities fall back to P2ID vaults; this requires Open compliance.
Other resolution failures remain in `errors`, so check them before adding
payments. Without that option, unresolved identities cause the intent method
to throw. Resolving recipients does not add payments.

Use each resolved `receiver` as a payment's address. The Dynamic Pool example
shows this alongside a wallet address because `addPayments` accepts address
strings rather than identity objects.

### Check recipient payability (read-only)

```ts
const result = await pvium.payout.isPayable(payoutId, [
  { type: 'email', value: 'alice@example.com' },
  { type: 'email', value: 'bob@example.com' },
]);
for (const recipient of result.data.recipients) {
  console.log(recipient.value, recipient.isPayable, recipient.blockers);
}
// Also available on a payout intent: await payoutIntent.isPayable(identities).
```

Uses `POST /v1/batch-payments/:batchId/is-payable` with a JSON body:

```json
{ "identities": [{ "type": "email", "value": "alice@example.com" }] }
```

POST and GET use the same read-only handler, validation, and response. The endpoint
requires `read:batch_payment`, allows 1–50 identities and at most 4096 bytes of
JSON-serialized identities, and returns `Cache-Control: no-store`. Split larger
lookups into smaller requests. GET remains available with an `identities`
URL-encoded JSON query parameter; the SDK uses POST so recipient identifiers
are carried in the body instead of the URL.

The response includes the effective `complianceMode` (including a parent pool),
`checksRequired`, `requiredScopes`, and ordered `recipients`. Each recipient has
`type`, normalized `value`, `isPayable`, `isRegistered`, `isInvited`,
`invitationStatus`, `authorizationStatus`, `missingScopes`, and `blockers`.
Unregistered and not-yet-invited identities return results rather than 404s.
Invitation status describes the latest applicable organization or batch invite;
an accepted invitation alone does not establish payability. An existing valid
authorization can make a recipient payable without a new invite.

Strict requires `read:user`, `read:legal_id`, `read:tax_forms` and the batch's
wallet scope (`read:ethereum_wallet` or `read:solana_wallet`). Legacy `read:kyc`
also satisfies `read:legal_id`. Checks include current authorization, payee
identity verification, a current qualifying tax form for the payer business,
and the authorized wallet. Pending payee screening blocks payment; the lookup
does not initiate screening.

For Open batches, `checksRequired` is false, all syntactically valid identities
have `isPayable: true`, and registration/invitation fields are null because no
user lookup is required. This means compliance eligibility, not successful
identity resolution, funding, or execution. The endpoint does not create invites
or payment rows. Strict recipient addition rechecks the same eligibility rules.

## P2ID funding options

The [quickstart](#quickstart-pay-one-recipient) shows how to send a P2ID payment
with your signer. Use these options to customize that payment.

### Refund window and verifier

- `refundWindowSeconds` sets how long the funder waits before reclaiming an
  unclaimed deposit. It defaults to seven days and is subject to the factory's
  minimum and maximum refund windows.
- `verifier` selects a custom funding verifier. Omit it to use the factory's
  default verifier.
- `environment` or `chain` overrides the P2ID environment, which otherwise
  defaults to the SDK's environment.

### Native tokens

Omit `token` to fund with the chain's native coin. Pass `amount` in base units.
The returned plan has no `approve` transaction; the deposit amount is in
`call.value`.

### Send transactions manually

The `plan` returned by `fundIdentity` in the quickstart exposes `approve` and
`call` descriptors alongside `send`. Each descriptor contains
`{ to, data, value, chainId?, functionName, abi, args }`; `value` is a decimal string.

For ERC-20 funding, `approve` authorizes the factory (`call.to`) to transfer the
tokens. If the wallet's allowance is insufficient, send the approval and wait
for it to be mined before sending the deposit:

```ts
if (plan.approve) {
  const approval = await wallet.sendTransaction({
    to: plan.approve.to,
    data: plan.approve.data,
  });
  await approval.wait();
}
const deposit = await wallet.sendTransaction({
  to: plan.call.to,
  data: plan.call.data,
  value: BigInt(plan.call.value),
});
await deposit.wait();
```

Use this as an alternative to the quickstart's `plan.send(wallet)` call.

### Multisig funding

Pass the same `{ to, value, data }` descriptors to your multisig wallet's
transaction flow. For example, a Safe can batch `approve` and `call` so owners
sign once.

## OAuth and user authorization

The `pvium.oauth` service exposes OAuth helper operations:

- `exchangeCodeForToken({ code, redirectUri })`
- `refreshAccessToken({ refreshToken })`
- `getAccessTokenFromRefreshToken({ refreshToken })`
- `getAuthorizationStatus(accessToken)`
- `getUserInfo({ accessToken })`

When creating invite bundles for an OAuth flow, pass `redirectUri` so generated
invite links include the registered callback URL. Configure both `clientId` and
`apiKey` for the following flow. Supported EVM signing chains are `base`, `bsc`,
and `ethereum`; examples below use `base`.

Set `PVIUM_CLIENT_ID` to your client app ID.

```ts
const pvium = PviumSdk.init({
  environment: 'sandbox',
  apiKey: process.env.PVIUM_API_KEY as string,
  clientId: process.env.PVIUM_CLIENT_ID as string,
});

const signed = await pvium.invites.createSignedBundle(
  {
    identities: [{ type: 'github', value: 'octocat' }],
    scopes: ['read:user', 'write:invoice'],
    redirectUri: 'https://example.com/api/pvium/oauth/callback',
    chain: 'base',
  },
  {
    chain: 'base',
    privateKey: process.env.PVIUM_INVITE_SIGNER_PRIVATE_KEY as string,
  },
);
```

Commit the bundle before sending an invite link to the recipient:

```ts
await pvium.invites.commitBundle(signed);
console.log(signed.inviteLinks);
```

After the recipient authorizes your app, exchange the OAuth code from your
callback on your server:

```ts
const tokens = await pvium.oauth.exchangeCodeForToken({
  code,
  redirectUri: 'https://example.com/api/pvium/oauth/callback',
});

const invoice = await pvium.endpoints.createInvoice(invoiceBody, {
  accessToken: tokens.data.accessToken,
});
```

Cancel an invoice by marking the underlying invoice contract inactive:

```ts
await pvium.endpoints.cancelInvoice(invoice.data.id, {
  accessToken: tokens.data.accessToken,
});
```

Refresh an expired access token on your server with the refresh token returned
by the code exchange. This calls `POST /v1/client-apps/oauth2/token` with
`grantType: "refresh_token"` and returns a new access token:

```ts
const refreshed = await pvium.oauth.getAccessTokenFromRefreshToken({
  refreshToken: tokens.data.refreshToken as string,
});

const status = await pvium.oauth.getAuthorizationStatus(
  refreshed.data.accessToken,
);

if (!status.data.authorization.isActive) {
  // Inspect status.data.authorization.status / inactiveReason before allowing
  // sensitive actions in your integration.
}

await pvium.endpoints.listInvoices({
  accessToken: refreshed.data.accessToken,
});
```

`refreshAccessToken({ refreshToken })` is also available and uses the same
backend flow.

## OAuth Invite Links

The SDK can generate signed OAuth invite bundles for app invites and batch payment invites. A bundle contains:

- `inviteLinks`: one OAuth link per invited identity.
- `groupInviteLink`: a shared OAuth link backed by the same invite root.
- `root`: the signed Merkle root payload to submit to the Pvium API.
- `invites`: invite commitments and proofs submitted with the root.

Generated links use `/oauth2/authorize` and include the standard OAuth values plus invite-specific query parameters:

- `client_id`
- `redirect_uri`, when provided.
- `response_type=code`
- `scope`
- `state`, when provided.
- `batchId`, for batch payment invite bundles.
- `invite_nonce`, `invite_secret`, `identity_type`, and `identity_hint` for identity-specific links.
- `batch_link_secret` for group invite links.

### OAuth Scopes

Use these scope values in the `scopes` array when creating OAuth invite bundles.

| Category       | Scope                    | Description                                                     |
| -------------- | ------------------------ | --------------------------------------------------------------- |
| Invoices       | `read:invoice`           | Read invoices created by this app.                              |
| Invoices       | `write:invoice`          | Create and update invoices for this app.                        |
| Invoices       | `read:accepted_invoice`  | Read invoices accepted by authorized users.                     |
| Invoices       | `write:accepted_invoice` | Create and update accepted invoice records.                     |
| User           | `read:user`              | Read the authorized user's basic profile (handle, email, name). |
| User           | `read:business_profile`  | Read business profiles linked to the authorized user.           |
| User           | `write:business_profile` | Create and update business profiles.                            |
| Identity       | `read:legal_id`          | Read verified legal name, address, and country.                 |
| Identity       | `read:tax_forms`         | Read tax forms shared by the authorized user.                   |
| Wallets        | `read:ethereum_wallet`   | Read authorized wallet details.                                 |
| Wallets        | `read:solana_wallet`     | Read authorized Solana wallet details.                          |
| Batch Payments | `read:batch_payment`     | Read batch payment records.                                     |
| Batch Payments | `write:batch_payment`    | Create and update batch payments.                               |

### App Invite Example

```ts
import { PviumSdk } from '@pvium/sdk';

const pvium = PviumSdk.init({
  environment: 'sandbox',
  apiKey: process.env.PVIUM_API_KEY as string,
  clientId: process.env.PVIUM_CLIENT_ID as string,
});

const bundle = pvium.invites.createBundle({
  identities: [
    { type: 'email', value: 'payee@example.com' },
    { type: 'handle', value: 'payee_handle' },
    { type: 'address', value: '0x742d35Cc6634C0532925a3b844Bc454e4438f44e' },
  ],
  scopes: ['read:user', 'read:ethereum_wallet'],
  chain: 'base',
  stateParams: {
    source: 'admin-invite',
  },
});

const signed = await pvium.invites.signBundle(bundle, {
  chain: 'base',
  privateKey: process.env.PVIUM_INVITE_SIGNER_PRIVATE_KEY as string,
});

console.log(signed.inviteLinks);
console.log(signed.groupInviteLink);

await pvium.invites.commitBundle(signed);
```

### Batch Invite Example

Use `batchInvite.batchId` for batch payment invite bundles. The SDK adds `batchId` as its own OAuth query parameter so `state` remains available for caller state.

```ts
const signed = await pvium.invites.createSignedBundle(
  {
    identities: [
      {
        type: 'email',
        value: 'payee@example.com',
        defaultPayoutAmount: 250,
      },
    ],
    scopes: ['read:user', 'read:ethereum_wallet'],
    chain: 'base',
    batchInvite: {
      batchId: 'batch_123',
      stateParams: {
        source: 'bulk-payments',
      },
    },
  },
  {
    chain: 'base',
    privateKey: process.env.PVIUM_INVITE_SIGNER_PRIVATE_KEY as string,
  },
);

await pvium.invites.commitBundle(signed);
```

For batch bundles, `commitBundle` posts to `/v1/batch-payments/:batchId/invites`. For non-batch bundles, it posts to `/v1/client-apps/:clientId/invites`.

### OAuth State

OAuth `state` is caller-owned state. Pass a plain state string when you already have one:

```ts
const bundle = pvium.invites.createBundle({
  identities: [{ type: 'email', value: 'payee@example.com' }],
  chain: 'base',
  state: 'return-to-admin',
});
```

Use `stateParams` when you want the SDK to encode multiple state values:

```ts
const bundle = pvium.invites.createBundle({
  identities: [{ type: 'email', value: 'payee@example.com' }],
  chain: 'base',
  state: 'return-to-admin',
  stateParams: {
    campaign: 'spring',
    redirectTab: 'payees',
  },
});
```

For compatibility, bundles without custom state still use `b_<batchId>` as legacy batch state. New integrations should read batch identity from the explicit `batchId` query parameter.

### Browser Wallet Signing

In browser apps, do not pass a private key. Pass signing callbacks instead. Provide `signMessage`; optionally override it for the master secret and invite root messages with `signMasterSecret` and `signInviteRoot`.

```ts
const signed = await pvium.invites.signBundle(bundle, {
  chain: 'base',
  signerAddress: walletAddress,
  signMessage: async (message) => wallet.signMessage(message),
});
```

For Solana, the SDK passes `Uint8Array` messages to the signing callbacks and stores Solana signatures as base64 strings.

### One-Step Commit

Use `createSignedAndCommit` when you do not need to inspect or display generated links before submitting the bundle.

```ts
await pvium.invites.createSignedAndCommit(
  {
    identities: [{ type: 'email', value: 'payee@example.com' }],
    chain: 'base',
  },
  {
    chain: 'base',
    privateKey: process.env.PVIUM_INVITE_SIGNER_PRIVATE_KEY as string,
  },
);
```

## Invoices

The `pvium.endpoints` service exposes Pvium API operations:

- `createInvoice(body)`
- `listInvoices()`
- `cancelInvoice(id)`
- `getInvoiceStatus(code)`
- `getInstallmentPayments(id)`

All API methods accept a typed request options object. Pass `accessToken` to
make a Bearer-token request on behalf of an authorized user. When `accessToken`
is present, the SDK suppresses the configured `apiKey`.

```ts
await pvium.endpoints.createInvoice(invoiceBody, { accessToken });
await pvium.endpoints.listInvoices({ accessToken });
```

```ts
const invoices = await pvium.endpoints.listInvoices();
console.log(invoices.meta.success, invoices.data);
```

## Webhooks

Pvium webhooks are delivered as a JSON `POST` to the `webhookUrl` configured on
your client app. The request body has the shape:

```json
{
  "event": "<event-name>",
  "token": "<signed-jwt>",
  "data": {
    "appId": "65f..."
  }
}
```

The `token` is an HS256-signed JWT whose payload is
`{ event, data, iat, exp }`. The signing secret is the `webhookSecret` shown
when configuring or regenerating the client app's webhook secret. Always verify
the token before trusting the body — `event`/`data` on the outer body are
convenience fields and are not authenticated on their own.

### `resolvePviumWebhookPayload` (recommended)

Verifies `body.token` (if present) and returns the unwrapped payload. When both
the token and outer body specify an event, their values must match.

```ts
import { resolvePviumWebhookPayload } from '@pvium/sdk';

const body = await request.json();
if (typeof body.token !== 'string' || !body.token) {
  throw new Error('Missing webhook token');
}

const webhook = resolvePviumWebhookPayload(
  body,
  process.env.PVIUM_WEBHOOK_SECRET as string,
);

if (
  webhook.event === 'oauth.invite.accepted' ||
  webhook.event === 'oauth.authorization.activated'
) {
  const data = webhook.data; // Use a generic type argument for your payload type.
}
```

Returns `{ event, data, tokenPayload? }`. If `body.token` is absent it falls
back to the unsigned `body.data` — only do this in dev. Throws on signature,
expiry, or event mismatch failures. Type arguments describe the expected payload;
they do not validate its shape at runtime.

### `verifyPviumWebhookToken` (low-level)

Use this when you already have the raw token (e.g. you store the entire JWT for
audit, or you receive the token from somewhere other than a webhook POST).

```ts
import { verifyPviumWebhookToken } from '@pvium/sdk';

const payload = verifyPviumWebhookToken<{ appId: string }>(
  token,
  process.env.PVIUM_WEBHOOK_SECRET as string,
  {
    expectedEvent: 'oauth.authorization.activated', // optional; throws on mismatch
    now: Date.now(), // optional; current time in milliseconds, or a Date
    allowHashedSecretFallback: true, // optional; default true
  },
);

console.log(payload.event, payload.data, payload.iat, payload.exp);
```

Signature:

```ts
function verifyPviumWebhookToken<TData = Record<string, unknown>>(
  token: string,
  secret: string,
  options?: {
    expectedEvent?: string;
    now?: Date | number;
    allowHashedSecretFallback?: boolean;
  },
): {
  event?: string;
  data?: TData;
  iat?: number;
  exp?: number;
  [k: string]: unknown;
};
```

Throws when the JWT shape is wrong, the algorithm isn't `HS256`, the signature
doesn't match either the raw `secret` or its SHA-256 (for legacy hashed
secrets — disable via `allowHashedSecretFallback: false`), the token has
expired, or both `expectedEvent` and the payload's `event` are present and differ.
Expiry is checked only when the payload contains a numeric `exp`.

### Events and payloads

The current event catalog and the shape of `data` for each. All payloads carry
`appId` (your client app's `_id`). Sample objects below are illustrative.

#### `contract.created`

Fired after a contract is created against your app. No payment data is included
in this example (`paymentData` is `null`).

```jsonc
{
  "appId": "65f...",
  "contract": {
    "id": "8a3...",
    "name": "Invoice #1042",
    "code": "INV-1042",
    "appId": "65f...",
    "user": "67d...",
    "contractType": "Invoice",
  },
  "paymentData": null,
}
```

#### `payment.attached`

Fired when a transfer is attached to a contract installment.

```jsonc
{
  "appId": "65f...",
  "contract": { "id": "8a3...", "name": "Invoice #1042" },
  "paymentData": {
    "id": "9b2...",
    "amount": 250,
    "paymentDate": "2026-05-12T18:31:04.000Z",
    "transactionHash": "0xabc...",
  },
}
```

#### `oauth.invite.accepted`

Fired when an invited identity completes the OAuth flow and its authorization is
active immediately. If the invite scopes require payee screening, the
authorization remains pending and this event is not the readiness signal; use
`oauth.authorization.activated` when it becomes active.

```jsonc
{
  "appId": "65f...",
  "clientId": "app_abcd1234",
  "pviumUserId": "67d...",
  "pviumHandle": "alice",
  "githubLogin": "alice-gh",
  "user": {
    "id": "67d...",
    "handle": "alice",
    "email": "alice@example.com",
    "githubLogin": "alice-gh",
  },
  "authorization": {
    "id": "aa1...",
    "scopes": ["read:user", "read:batch_payment"],
    "expiresAt": "2027-05-12T18:31:04.000Z",
    "expiresIn": 31536000,
    "tokenType": "Bearer",
  },
  "accessToken": "access_...",
  "refreshToken": "refresh_...",
  "expiresAt": "2027-05-12T18:31:04.000Z",
  "expiresIn": 31536000,
  "tokenType": "Bearer",
  "invite": {
    "identityType": "email",
    "identityValue": "alice@example.com",
    "batchId": "uuid-or-null",
    "acceptedAt": "2026-05-12T18:31:04.000Z",
  },
}
```

#### `oauth.authorization.activated`

Fired whenever an invite authorization becomes active: immediately on
acceptance when no checks are pending, or later once pending KYC or AML checks
complete. `previousStatus` is present only in the second case.
`authorization.wallets` lists the wallets the user authorized for the granted
wallet scopes. The event confirms an active authorization, not batch-specific
payability. For Strict payouts, call
`payout.isPayable(batchId, identities)` before adding recipients or finalizing.

```jsonc
{
  "appId": "65f...",
  "clientId": "app_abcd1234",
  "pviumUserId": "67d...",
  "user": { "id": "67d...", "handle": "alice", "email": "alice@example.com" },
  "authorization": {
    "id": "aa1...",
    "isActive": true,
    "status": "active",
    "scopes": [
      "read:user",
      "read:legal_id",
      "read:tax_forms",
      "read:ethereum_wallet",
    ],
    "activatedAt": "2026-05-12T18:31:04.000Z",
    "wallets": [
      {
        "address": "0x742d35Cc6634C0532925a3b844Bc454e4438f44e",
        "type": "ethereum",
      },
    ],
  },
  "previousStatus": "pending_aml",
  "invite": {
    "identityType": "email",
    "identityValue": "alice@example.com",
    "batchId": "uuid-or-null",
  },
}
```

#### `batch.payee.added`

Fired when a payee gets attached to a batch. Emitted in two flows: when an
invitee accepts OAuth and is auto-attached to the linked batch, and when a
batch admin directly adds a recipient. The exact field set therefore varies
slightly between flows — code against the union below.

```jsonc
{
  "appId": "65f...",
  "clientId": "app_abcd1234", // OAuth-flow only
  "batch": {
    "id": "uuid-batch",
    "chain": "base", // batchWebhook flow
    "status": "pending", // batchWebhook flow
  },
  "payee": {
    "identityType": "email",
    "identityValue": "alice@example.com",
    "receiver": "0xRecipient...",
    "amount": 100,
    "memo": "Bonus payment", // direct-add flow
    "attachedAt": "2026-05-12T...", // OAuth-flow only
  },
  "user": {
    "id": "67d...",
    "handle": "alice",
    "email": "alice@example.com",
  },
  "invite": {
    // shape varies by flow
    "id": "inv-id",
    "batchId": "uuid-batch",
    "identityType": "email",
    "identityValue": "alice@example.com",
    "acceptedAt": "2026-05-12T...",
  },
}
```

#### `batch.funded`

Fired when on-chain funding lands for a batch. Two emit paths:

- **Instant batches** — fires once when the single instant-pay transaction is
  observed.
- **Merkle batches** — fires on every funding transaction (each unique tx
  hash). Use `batch.fullyFunded` in the payload to detect when the batch is fully funded.

```jsonc
{
  "appId": "65f...",
  "batch": {
    "id": "uuid-batch",
    "chain": "base",
    "status": "funded", // or "partially_funded"
    "batchDataHash": "0x...", // instant flow
    "batchHash": "0x...", // merkle flow
    "batchTransactionHash": "0x...",
    "batchContract": "0x...", // instant flow
    "contractAddress": "0x...", // merkle flow
    "merkleBatchContract": "0x...", // merkle flow
    "totalFunded": 1500, // merkle flow
    "fullyFunded": true, // merkle flow
  },
  "funding": {
    "amount": 1500,
    "token": "0xTokenContract...", // or 0x0 for native
    "payer": "0xPayer...", // instant flow
    "fundedAt": 1747068664, // unix seconds
    "transactionHash": "0x...",
  },
}
```

#### `batch.payee.claimed`

Fired when a recipient claims their portion of a Merkle batch on-chain. The
backend debounces duplicate claim events — the webhook only fires the first
time a given payment row transitions from unclaimed to claimed.

```jsonc
{
  "appId": "65f...",
  "batch": {
    "id": "uuid-batch",
    "chain": "base",
    "status": "funded",
    "batchHash": "0x...",
    "merkleBatchContract": "0x...",
  },
  "payee": {
    "paymentId": "uuid-payment",
    "receiver": "0xRecipient...",
    "amount": 250,
    "token": "0xTokenContract...",
    "decimals": 6,
    "memo": "INV-1042:install-3",
    "orderIndex": 0,
    "claimDate": 1747068664,
  },
  "claim": {
    "claimedAt": "2026-05-12T18:31:04.000Z",
    "transactionHash": "0xclaim...",
    "onchainAmount": "250000000",
    "onchainToken": "0xTokenContract...",
  },
}
```

### P2ID subscriptions

Use an API key with `write:batch_payment` for creation/cancellation and
`read:batch_payment` for reads, or pass `{ accessToken }` as the last argument.
Subscriptions belong to the authenticated app and use its configured webhook URL;
you do not supply a callback URL per subscription.

```ts
const payment = await sdk.p2id.subscribePayment({
  chain: 'base',
  transactionHash: fundingTransactionHash,
  // depositId: '42', // optional: restrict a multi-deposit transaction to one deposit
  metadata: { orderId: 'order-123' },
});
console.log(payment.data.subscription, payment.data.payments);

const identity = await sdk.p2id.subscribeIdentity({
  identityType: 'email',
  identityValue: 'alice@example.com',
  metadata: { customerId: 'customer-123' },
});
console.log(identity.data.id);

const page = await sdk.p2id.getSubscriptions({
  kind: 'identity', status: 'active', page: 1, perPage: 20,
});
console.log(page.data, page.meta.pagination);
const detail = await sdk.p2id.getSubscription(identity.data.id);
console.log(detail.data.subscription); // .payments is present for payment subscriptions
await sdk.p2id.cancelSubscription(identity.data.id);
```

All methods return `{ meta, data }`. `subscribePayment` returns
`data: { subscription, payments }`; `subscribeIdentity` and `cancelSubscription`
return `data: subscription`; `getSubscription` returns
`data: { subscription, payments? }`; lists return `data: subscription[]` with
pagination in `meta.pagination`. Subscription records contain `id`, `app`, `user`,
`kind`, `status`, `metadata`, timestamps (`createdAt`, `updatedAt`, `deletedAt`),
payment selectors (`chain`, `transactionHash`, `depositId`, `matchedAt`, `expiresAt`),
and identity selectors (`identityType`, `identityValue`, `identityHash`,
`vaultAddresses`). Inapplicable selectors are null.

Payment subscriptions track a funding transaction on one chain; omitting `depositId`
tracks all matching deposits. They may be created before indexing: status stays
`pending` until matched, and expires if never matched (24 hours by default).
They become `completed` when their matched payments are all claimed or refunded.
Identity subscriptions remain `active` until canceled and monitor indexed vault
activity from all funders. They currently have no funder filter or identity-owner
consent requirement. Both creation endpoints may return an existing subscription;
this is not a historical-event replay mechanism. Status values are `pending`,
`active`, `completed`, `expired`, and `canceled`.

Creation consumes one monitoring unit per successful request, including requests
returning an existing subscription. Successful P2ID webhook delivery costs $0.005
per distinct event per app by default, in addition to creation; account-specific
pricing can override this. Failed delivery attempts and duplicate delivery of the
same event add no charge.

### P2ID events and payloads

These are the decoded JWT `data` objects, not the outer HTTP body. The transport
remains `{ event, token }`; verify the token using the helpers above. The exported
`P2idWebhookEventMap` maps each event name to its typed payload.

| Event | Subscribers | Decoded `data` fields beyond the common fields |
| --- | --- | --- |
| `p2id.payment.funded` | Payment and identity | `payment` |
| `p2id.payment.refunded` | Payment and identity | `payment` (`status: 'canceled'`) |
| `p2id.payment.claimed` | Payment only | `payment`, `claim` |
| `p2id.identity.swept` | Identity only | Sweep summary described below |

Every P2ID event includes:

```ts
{
  appId: string;
  eventId: string;
  subscriptions: Array<{
    id: string;
    kind: 'payment' | 'identity';
    metadata: Record<string, unknown> | null;
  }>;
}
```

Matching subscriptions are grouped into one delivery per app for each event.
Deduplicate using `(appId, eventId)`. Payment event IDs are
`<event-name>:<paymentId>`; sweep event IDs are
`p2id.identity.swept:<claimId>`. Automatic retries and manual replays can repeat an
event. Identity subscribers receive one sweep summary rather than one
`p2id.payment.claimed` event for each deposit.

#### Shared `payment` object

`P2idPayment` is the backend's public projection; webhook payments and
`getClaimPayments()` results share this shape:

| Field | Type / meaning |
| --- | --- |
| `paymentId` | number; database payment ID |
| `chain`, `transactionHash`, `logIndex` | string, string, number; funding transaction location |
| `vaultAddress` | string; recipient vault |
| `identity` | `{ type: string \| null, value: string \| null, hash: string \| null }` |
| `token` | string or null; native funding may use the zero address or null depending on ingestion |
| `amount` | string; integer base units, use bigint rather than floating-point parsing |
| `usdValue` | string or null |
| `funder` | address string or null |
| `fundingType` | `'deposit'` (tracked `fund()`) or `'transfer'` (plain transfer) |
| `depositId` | string or null; vault deposit ID |
| `ref`, `constraint` | bytes32 hex strings or null; zero bytes32 is retained when emitted; null for plain transfers |
| `verifier` | address string or null |
| `status` | `'funded'`, `'claimed'`, or `'canceled'` |
| `fundedAt`, `claimedAt`, `canceledAt` | ISO date strings or null |
| `claimTransactionHash`, `cancelTransactionHash` | string or null |
| `claimId` | string or null; `chain:claimTransactionHash:claimLogIndex` |

`ref` is persisted and exposed for newly indexed tracked deposits; older records
may return null. It is an application reference, distinct from the vault's claim
bucket `constraint`. Neither `refundWindow` nor raw `fundingEvent` is included in
this public payment object.

For example, process a funded or refunded payment:

```ts
import { resolvePviumWebhookPayload, type P2idPaymentWebhookData } from '@pvium/sdk';

const webhook = resolvePviumWebhookPayload<P2idPaymentWebhookData>(
  body, process.env.PVIUM_WEBHOOK_SECRET as string,
);
if (webhook.event === 'p2id.payment.funded' || webhook.event === 'p2id.payment.refunded') {
  const { appId, eventId, payment, subscriptions } = webhook.data;
  // Persist (appId, eventId) to deduplicate before applying side effects.
  console.log(payment.paymentId, payment.status, payment.ref, subscriptions);
}
```

#### `p2id.payment.claimed`

Alongside the shared fields and `payment`, `claim` is:

```ts
{
  claimId: string;         // chain:transactionHash:logIndex
  chain: string;
  transactionHash: string; // claim transaction, not the funding transaction
  logIndex: number;        // sweep log index
  claimedAt: string | null;
  to: string | null;       // sweep recipient
}
```

#### `p2id.identity.swept`

The claim fields above are at the top level of `data` (there is no nested
`claim` or singular `payment`). Additional fields are:

```ts
{
  vaultAddress: string;
  identity: { type: string | null; value: string | null; hash: string | null };
  bucket: {
    kind: 'default' | 'constrained' | null;
    verifier: string | null;
    constraint: string | null;
  };
  token: string | null;
  amount: string | null;          // base units from the sweep event
  fee: string | null;             // base units
  depositsConsumed: number | null;
  paymentCount: number;           // number of indexed payment records in this sweep
  payments: P2idPayment[];        // first 50, ordered by paymentId
  paymentsTruncated: boolean;
  paymentsUrl: string;            // /v1/p2id/claims/<claimId>/payments
}
```

`paymentCount` and `depositsConsumed` describe different things: indexed payment
records versus the on-chain deposit count. When `paymentsTruncated` is true, page
through the full indexed list using the authenticated app:

```ts
const result = await sdk.p2id.getClaimPayments(sweep.claimId, {
  page: 1, perPage: 50,
});
console.log(result.data, result.meta.pagination);
```

The backend requires the app to be subscribed to the identity or one of the
payments in the sweep. Nullable summary fields represent unavailable event data.

### Idempotency and retries

Pvium retries failed deliveries with exponential backoff. Treat your handler
as idempotent — use `transactionHash` (for `batch.funded` / `batch.payee.claimed`),
`paymentData.id` (for `payment.attached`), or `invite.id` / `authorization.id`
(for OAuth) as the dedup key.

## Configuration reference

### Base URLs

- Sandbox API: `https://api-sandbox.pvium.com/v1`
- Production API: `https://api.pvium.com/v1`
- Sandbox app: `https://sandbox.pvium.com`
- Production app: `https://pvium.com`

### SDK options

`PviumSdk.init(config)` supports:

- `clientId` for OAuth invite links, code exchange, and token refresh.
- `apiKey` for authenticated API requests, OAuth code exchange, and token refresh.
- `environment`: `sandbox`, `production` (the default), or `test` for local development.
- `baseUrl` to override the API base URL.
- `consentHost` to override the OAuth consent host.
- `timeoutMs`: request timeout in milliseconds (default: `30000`).
- `fetchFn`: a custom Fetch implementation.
- `defaultHeaders`: headers to include in API requests.
- `logging`: optional request logging and a custom logger.

## Tests

From the repository root:

```bash
cd node-sdk
npm run build
npm test
```

## Notes

- Responses are parsed JSON payloads from the API.
- Path handling prevents duplicate `/v1` when your base URL already ends with `/v1`.
- Keep invite signing private keys on trusted servers only. Browser apps should use wallet signing callbacks.
