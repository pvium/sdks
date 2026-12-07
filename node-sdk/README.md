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
- [Claiming a batch payout](#claiming-a-batch-payout)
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

Build a P2ID deposit and send it with a connected ethers wallet:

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
```

No API key or payout finalization is needed. Amounts are in base units:
`5_000_000n` is 5 USDC with 6 decimals. The recipient claims separately using
an identity proof.

`fundIdentity` returns a `TransactionBundle`. Use `send(wallet)` to broadcast,
or take its unsigned `transactions` for your own wallet integration. See
[transaction bundles](#transaction-bundles) for approval and signing behavior.

### Claim a P2ID identity

`p2id.claim` builds a bundle that sweeps a vault's funds for the selected token
to the proof-bound wallet. Another wallet can submit the claim and pay gas.

```ts
const bundle = await pvium.p2id.claim({
  identityType: 'github',
  identityValue: 'octocat',
  verifier: verifierAddress, // verifier used by the deposit
  token: usdcAddress, // omit for the native coin
  chain: 'base-testnet',
});

await bundle.send(wallet);
```

- **Proof:** if omitted, the SDK fetches an existing proof for the identity.
  Use `vkHash` to select the verifier circuit and `wallet` to select the
  proof-bound wallet. If no proof is available, the call throws. You can also
  supply `proof` as an attestation or encoded vault bytes.
- **Deployment:** the bundle includes a vault deployment step when the identity
  is supplied. With a connected ethers signer, `send` skips it if the vault
  already has code. Use `{ skipDeploy: true }` when you know it is deployed.
- **Alpha circuits:** pass `alpha: true` and `caller` (the submitting address)
  to request the backend authorization required by an alpha verifier.

#### Constrained deposits

A funder can gate a deposit behind a **constraint**: the deposit sits in its own
`(verifier, constraint, token)` bucket and is released only when a *registered constraint signer*
authorizes the commitment. Create the constraint through Pvium, fund with its commitment, and let
Pvium clear the payee's requirements; the claim then sweeps the bucket.

Constraint hashes use SHA-256 over UTF-8 canonical JSON:

```text
policyHash = sha256(canonical(policy))
commitment = sha256(canonical({ v: 1, policyHash, identityHash, salt }))
```

Here `policy` is the normalized policy returned by the API. Canonical JSON sorts object keys;
`policyHash`, `identityHash`, and `salt` are lowercase `0x`-prefixed 32-byte hex strings in the
commitment payload. Its keys are serialized in this order: `identityHash`, `policyHash`, `salt`,
`v`, with no extra whitespace. Use the commitment returned by `newConstraint`, or rebuild it
with `p2idConstraintCommitment({ policyHash, identityHash, salt })`.

```ts
// 1. Create the constraint: the policy the payee must satisfy. Pvium hashes it canonically
//    (sha256 over sorted-key JSON) and derives the 32-byte commitment. Omit `policy` to require
//    everything: KYC identity, AML / sanctions / PEP screening, and a tax form for the payee's
//    jurisdiction.
const { data: constraint } = await pvium.p2id.newConstraint({
  identityType: 'email', identityValue: email,
  policy: {
    identity: { firstName: 'Ada', lastName: 'Okafor', residenceCountry: 'NG' }, // KYC'd, with conditions
    backgroundCheck: true,          // AML + sanctions + PEP
    taxForms: ['w8ben'],            // or `true` to pick by jurisdiction
  },
});

// 2. Fund with the commitment and hand the payee `constraint.share` (the P2ID URI parameters).
await pvium.p2id.fundIdentity({ identityType: 'email', identityValue: email, token, amount, chain, constraint: constraint.commitment }).send(funder);

// 3. Follow the requirements. Pvium re-checks them as the payee completes KYC, screening and tax
//    forms; `status` moves active → satisfied → released, and `releases` then holds the signer's
//    release signature per chain.
const { data: current } = await pvium.p2id.getConstraint(constraint.commitment);
current.requirements; // { identity: { status: 'passed' }, backgroundCheck: { status: 'pending' }, ... }

// 4. Claim once released: the release signature authorizes the sweep of the bucket.
const release = current.releases?.find((r) => r.chainFamily === 'evm' && r.chain === chain);
const bundle = await pvium.p2id.claim({
  identityType: 'email', identityValue: email,
  verifier: verifierAddress, token, chain,
  constraint: { commitment: constraint.commitment, signature: release.signature },
  alpha: true, caller: submitter.address, // if the circuit is in alpha
});
await bundle.send(submitter);
```

- `pvium.p2id.listConstraints({ page, perPage })` pages through the constraints your app created.
- A commitment funds **one** deposit per funder: the vault rejects a second `fund` with the same
  constraint from the same address (`ConstraintUsed`). Create a constraint per deposit; the salt
  keeps each commitment unique and a payee already cleared passes the new one immediately.
- The policy, salt, `share` parameters, `releases` and the unsigned `signing` messages are returned
  to the creator only; anyone else reading a constraint sees the requirement kinds and statuses.
- Running your own registered constraint signer instead? `signP2idConstraint` signs
  `Constraint(bytes32 commitment)` in the verifier's EIP-712 domain with an ethers signer or a raw
  `(digest) => signature` function; pass the commitment from `newConstraint`. The signer must be
  registered on the verifier (`isConstraintSigner`), otherwise the claim reverts
  `InvalidConstraintSigner`. A constrained claim always needs a `proof`.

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
- **[Scheduled](#scheduled-payouts):** make payments available to recipients at specified times. They claim when payment is due.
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

// Fund using the returned URL or transaction bundle.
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
// Or: await finalized.fundingTransaction?.send(wallet);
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

`finalize` and `createFinalized` return a `PayoutFinalization` with:

- `fundingUrl`: a hosted page where the payer can fund with their wallet.
- `fundingTransaction`: a transaction bundle for funding with your own signer.
  Available on EVM chains when funding contracts can be resolved; otherwise
  `undefined`.

```ts
const finalized = await payoutIntent.finalize(
  process.env.PVIUM_SIGNER_PRIVATE_KEY!,
);

if (finalized.fundingTransaction) {
  await finalized.fundingTransaction.send(wallet);
} else {
  console.log(finalized.fundingUrl);
}
```

### Transaction bundles

Funding and claim methods return unsigned `transactions` and a
`send(sender, options?)` helper. `send` returns `{ hashes }` in submission order.
Use a wallet connected to the payment's chain.

With a connected ethers signer, `send` waits for each transaction to mine before
sending the next. Funding bundles check the token allowance and skip approval
when sufficient; `{ skipApprove: true }` skips it explicitly. Set
`{ confirmations: 2 }` to wait for two confirmations per transaction.

You can also pass a custom sender:

```ts
await bundle.send(async (tx) => {
  const response = await wallet.sendTransaction(tx);
  await response.wait();
  return response.hash;
});
```

If your sender returns only a hash, it must wait for mining before resolving
so dependent steps run in order. Automatic allowance and deployment checks
require a signer with a provider.

For manual signing or a multisig integration, use `bundle.transactions`.
Each descriptor includes `to`, `data`, and `value` (a decimal string); convert
`value` to `bigint` for ethers. Handle optional approval or deployment steps
before submitting the funding or claim call.

## Claiming a batch payout

Use `listClaims` with the payee's credentials, then pass a row to
`claimFromRow`. It selects Scheduled or Escrow claiming and converts the
payment amount to base units.

```ts
const { data: rows } = await pvium.payout.listClaims(
  { claimStatus: 'unclaimed' },
  { accessToken: payeeAccessToken },
);

if (rows.length) {
  const bundle = await pvium.payout.claimFromRow(rows[0]);
  await bundle.send(wallet);
}
```

When a row has multiple unclaimed payments, pass
`claimFromRow(row, { receiver: payeeAddress })` to select one. Anyone can submit
the transaction; funds go to the payment's `receiver`. The contract enforces
claim timing, including any grace period; the SDK does not check it.

### Build claim inputs directly

Use `payout.claim` when you already have the batch ID and payment proof:

```ts
const bundle = await pvium.payout.claim({
  type: 'Scheduled',
  chain: 'base-testnet',
  batchId: contractBatchId,
  receiver: payeeAddress,
  amount: 5_000_000n,
  claimDate, // Unix seconds
  memo: '',
  merkleProof,
});

await bundle.send(wallet);
```

`batchId` is the on-chain `contractBatchId`, not the API payout ID. The receiver,
base-unit amount, claim date, and memo must match the Merkle leaf exactly.
The SDK resolves the router and payout contract from chain settings unless
addresses are supplied explicitly.

For Pool/Escrow claims, use `type: 'Escrow'` and supply `scheduledBatchHash`,
`merkleRoot`, `rootSignature`, and any required `signerAuthorization`.
`claimFromRow` maps these from the row's `scheduledBatch` automatically.
For a pool-linked Scheduled batch you finalized yourself, `finalized.proofs`
and `finalized.escrowClaim` provide the proof and escrow fields without fetching
a claims row. `escrowClaim.escrowBatchId` is the claim's `batchId`.

The exported `payoutClaimParamsFromRow(row, receiver?)` maps a row to claim
parameters without building or sending a transaction.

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

### P2ID on Solana

The same `fundIdentity` call funds an identity's vault on Solana — pass
`chain: 'solana'` (mainnet) or `'solana-testnet'` (devnet, sandbox factory).
The vault is the identity's program-derived address; `token` is the SPL mint
(base58), omitted for native SOL; `funder` is required because Solana
transactions name every account they touch:

```ts
const plan = pvium.p2id.fundIdentity({
  identityType: 'email',
  identityValue: 'dev@example.com',
  chain: 'solana',
  token: usdcMint,       // SPL mint; omit to fund native SOL
  amount: 5_000_000n,    // base units (USDC has 6 decimals on Solana too)
  funder: funderPubkey,  // base58
});

plan.vaultAddress; // the identity's vault PDA — where the funds sit until claimed
```

The returned `P2idSolanaFundingBundle` holds one instruction instead of an EVM
transaction (SPL transfers need no `approve`). `send` takes any Solana client
behind a small adapter — with `@solana/web3.js` v1:

```ts
const result = await plan.send({
  async sendInstructions(ixs) {
    const tx = new Transaction();
    for (const ix of ixs) {
      tx.add(new TransactionInstruction({
        programId: new PublicKey(ix.programId),
        keys: ix.keys.map((k) => ({ ...k, pubkey: new PublicKey(k.pubkey) })),
        data: Buffer.from(ix.data),
      }));
    }
    return sendAndConfirmTransaction(connection, tx, [funderKeypair]);
  },
  async getAccountData(address) {
    const info = await connection.getAccountInfo(new PublicKey(address));
    return info ? new Uint8Array(info.data) : null;
  },
});
// result: { signature, depositId, depositAddress }
```

One detail has no EVM analogue: each deposit's record account is a PDA seeded
by the vault's `deposit_seq` counter, so the bundle needs that one on-chain
value. `send` reads it through the sender's `getAccountData` (or an `rpcUrl`
option, plain JSON-RPC) and retries automatically if two funders race on the
same vault; pass `depositId` explicitly to build fully offline. A first-ever
fund also needs the vault account created — `send` detects that and prepends
the permissionless `deploy_vault` instruction in the same atomic transaction
(the funder pays its rent).

Tokens on the Token-2022 program pass `tokenProgram: SOLANA_TOKEN_2022_PROGRAM_ID`.
Preview an identity's vault address without funding with
`p2idSolanaAddress({ identityType, identityValue, chain })`.

Claims on Solana are not in the SDK yet; `p2id.claim` with a solana chain
throws. Deeper derivation (deposit records, verifier configs, constraint
messages) lives in `@pvium/p2id-core/solana`.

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
