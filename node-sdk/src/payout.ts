import {
  AbiCoder,
  Interface,
  Wallet,
  getAddress,
  getBytes,
  hexlify,
  keccak256,
  parseUnits,
  solidityPacked,
  toUtf8Bytes,
} from 'ethers';
import { MerkleTree } from 'merkletreejs';
import { p2idAddress } from '@pvium/p2id-core';
import {
  PviumHttpClient,
  PviumSdkConfig,
  resolvePviumConsentHost,
} from './client';
import { ApiMeta, RequestOptions } from './types';
import {
  BuildPayoutFundingTransactionParams,
  FundingTransactionBundle,
  InstantFundingPayout,
  PayoutFundingType,
  TransactionBundle,
  TransactionCall,
  ZERO_ADDRESS,
  buildPayoutFundingTransaction,
  makeBundle,
  p2idEnvironmentForChain,
  serializeArgs,
  toBigInt as toFundingBigInt,
} from './funding';

export enum PayoutType {
  Instant = 'Instant',
  Scheduled = 'Scheduled',
  // Milestone = 'Milestone',
  Escrow = 'Escrow',
  Pool = 'Pool',
}

export type PayoutTypeValue = PayoutType | `${PayoutType}`;
export type PayoutTypeInput = PayoutTypeValue | 'Milestone';

export const IsPoolPayoutType = (
  type: PayoutTypeValue | string | undefined,
): boolean => {
  return type === PayoutType.Pool || type === PayoutType.Escrow;
};

export type PayoutComplianceMode = 'Open' | 'Strict';
export type HexString = `0x${string}`;
export type PayoutChain =
  | 'base'
  | 'bsc'
  | 'solana'
  | 'base-testnet'
  | 'solana-testnet'
  | 'localhost';

export enum PayoutCurrency {
  USDC = 'USDC',
  USDT = 'USDT',
}

export type PayoutCurrencyInput =
  | PayoutCurrency
  | 'usdc'
  | 'usdt'
  | 'USDC'
  | 'USDT';

type SupportedPayoutCurrency = {
  contractAddress: string;
  decimals: number;
};

export interface PayoutPayment {
  receiver: string;
  amount: number | string;
  token?: string;
  tokenSymbol?: PayoutCurrencyInput;
  decimals?: number;
  memo?: string;
  publicId?: string;
  claimDate?: number;
  claimEnd?: number;
  /** Present when `receiver` was derived from an identity (P2ID vault). Sent for backend verification. */
  identityType?: string;
  identityValue?: string;
}

export type PayoutPaymentWithoutToken = Omit<
  PayoutPayment,
  'token' | 'tokenSymbol'
> & {
  token?: never;
  tokenSymbol?: never;
};

/**
 * An identity receiver. Passing this as a payment's `receiver` to `create`/`createFinalized`
 * tells the SDK to derive the identity's P2ID vault address (pay-to-identity); the backend
 * re-derives and verifies it. Deterministic "pay this identity's vault" — distinct from
 * `resolveRecipients`, which looks up a registered user's real wallet.
 */
export interface PayoutIdentityReceiver {
  identityType: string;
  identityValue: string;
}

export type CreatePayoutPaymentInput = Omit<PayoutPayment, 'receiver'> & {
  receiver: string | PayoutIdentityReceiver;
};

export type CreatePayoutPaymentWithoutTokenInput = Omit<
  PayoutPaymentWithoutToken,
  'receiver'
> & {
  receiver: string | PayoutIdentityReceiver;
};

interface CreatePayoutBaseInput {
  id?: string;
  chain: PayoutChain;
  nonce?: string;
  escrowBatch?: string | PayoutRecord;
  lockDuration?: number;
  label?: string;
  name?: string;
  description?: string;
  complianceMode?: PayoutComplianceMode;
  scheduleDate?: number;
  metadata?: Record<string, unknown>;
}

export type CreatePayoutInput =
  | (CreatePayoutBaseInput & {
      type: PayoutTypeInput;
      payoutCurrency: PayoutCurrencyInput;
      payments?: CreatePayoutPaymentWithoutTokenInput[];
    })
  | (CreatePayoutBaseInput & {
      type?: PayoutTypeInput;
      payoutCurrency?: undefined;
      payments?: CreatePayoutPaymentInput[];
    })
  | (CreatePayoutBaseInput & {
      type?: PayoutType.Instant | 'Instant';
      payoutCurrency?: PayoutCurrencyInput;
      payments?: CreatePayoutPaymentInput[];
    });

export interface AddPayoutPaymentsInput {
  payments: PayoutPayment[];
  /**
   * Required when adding payments to a pool payout. The SDK uses this to
   * create and finalize the linked scheduled child payout in one call.
   */
  signer?: PayoutSignerInput;
  finalizeOptions?: PayoutFinalizeOptions & {
    id?: string;
    name?: string;
    description?: string;
    metadata?: Record<string, unknown>;
  };
  requestOptions?: RequestOptions;
}

export interface PayoutRecipient {
  identityType: string;
  identityValue: string;
  defaultPayoutAmount?: number;
  memo?: string;
}

export interface PayoutPayabilityIdentity {
  type: string;
  value: string;
}

export type PayoutPayabilityBlocker =
  | 'USER_NOT_REGISTERED'
  | 'INVITATION_REQUIRED'
  | 'AUTHORIZATION_REQUIRED'
  | 'AUTHORIZATION_REVOKED'
  | 'AUTHORIZATION_INACTIVE'
  | 'KYC_REQUIRED'
  | 'AML_PENDING'
  | 'MISSING_SCOPES'
  | 'TAX_FORM_REQUIRED'
  | 'WALLET_REQUIRED';

export interface PayoutPayabilityRecipient extends PayoutPayabilityIdentity {
  isPayable: boolean;
  isRegistered: boolean | null;
  isInvited: boolean | null;
  invitationStatus: string | null;
  authorizationStatus: string | null;
  missingScopes: string[];
  blockers: PayoutPayabilityBlocker[];
}

export interface PayoutPayabilityResult {
  batchId: string;
  chain: string;
  complianceMode: PayoutComplianceMode;
  checksRequired: boolean;
  requiredScopes: string[];
  recipients: PayoutPayabilityRecipient[];
}

export interface ResolvePayoutRecipient {
  identityType: string;
  identityValue: string;
}

export interface AddPayoutRecipientsInput {
  recipients: PayoutRecipient[];
}

export interface ResolvePayoutRecipientsInput {
  recipients: ResolvePayoutRecipient[];
}

export interface RemovePayoutPaymentsInput {
  paymentIds: Array<number | string>;
}

export interface UpdatePayoutPaymentInput {
  amount?: number;
  memo?: string;
  claimDate?: number;
}

export interface PayoutPaymentsListQuery {
  page?: number;
  perPage?: number;
  limit?: number;
}

/**
 * The provider-agnostic P2ID identity types — canonical `@pvium/p2id-core` names. The SDK speaks
 * these everywhere: developers pass them to `resolveRecipients`, and the API returns them (it maps
 * its internal Privy account types to these on the way out). So an attestation's `identityType`
 * flows straight into `verifyIdentity` from `@pvium/p2id-verifier` with no mapping.
 */
export const P2ID_IDENTITY_TYPES = [
  'email', 'phone', 'google', 'x', 'discord', 'github',
  'linkedin', 'apple', 'telegram', 'tiktok', 'instagram', 'farcaster', 'wallet',
] as const;
export type P2idIdentityType = (typeof P2ID_IDENTITY_TYPES)[number];

/**
 * ZK attestation summary: the resolved identity (email / social handle) and `receiver` belong to
 * the same Privy user. Pass it to `payouts.getAttestation()` for the proof bytes, then to
 * `verifyIdentity` from `@pvium/zk-verifier`. `null` for wallet identities or when no attestation
 * exists yet (one is requested in the background; re-resolve later).
 */
export interface PayoutRecipientAttestation {
  publicId: string;
  url: string;
  /** Canonical p2id identity type the proof is for (e.g. 'github', 'x'). */
  identityType: P2idIdentityType;
  /** When Privy issued the token the proof was made from (unix seconds). Freshness is your policy. */
  issuedAt: number;
  circuitVersion: number;
  vkHash: string;
}

/**
 * A full attestation: exactly the `attestation` argument `@pvium/zk-verifier`'s `verifyIdentity`
 * takes, plus the identity type it was made for.
 */
export interface PayoutAttestation {
  proof: string;
  publicInputs: string;
  wallet: string;
  identityType: P2idIdentityType;
  issuedAt: number;
  circuitVersion: number;
  vkHash: string;
}

export interface PayoutRecipientResult {
  identity?: string;
  identityType?: string;
  identityValue?: string;
  userId?: string;
  email?: string;
  handle?: string;
  ethereumWallet?: string;
  solanaWallet?: string;
  receiver?: string;
  attestation?: PayoutRecipientAttestation | null;
  /** True when this recipient was injected by the SDK as a P2ID (unregisteredIdentity: 'p2id'). */
  p2id?: boolean;
  [key: string]: unknown;
}

export interface PayoutRecipientError {
  identity?: string;
  identityType?: string;
  identityValue?: string;
  reason?: string;
  [key: string]: unknown;
}

export interface AddPayoutRecipientsResult {
  added: PayoutRecipientResult[];
  errors: PayoutRecipientError[];
}

export interface ResolvePayoutRecipientsResult {
  resolved: PayoutRecipientResult[];
  errors: PayoutRecipientError[];
}

/**
 * What to do with payee identities the backend could not resolve to a wallet.
 * - `reject` (default): throw, committing nothing.
 * - `p2id`: derive a P2ID address for each unresolved identity and inject it as `receiver`.
 *   Only valid for Open compliance batches.
 */
export type UnregisteredIdentityPolicy = 'p2id' | 'reject';

/**
 * A verifier the caller injects to check a resolved identity→wallet mapping before paying.
 * Kept out of the SDK by default because the proving/verifying key material is large — pass
 * `verifyIdentity` from `@pvium/p2id-verifier`. Return `false` (or throw) to fail the mapping.
 */
export type PayoutMappingVerifier = (input: {
  attestation: PayoutAttestation;
  identityType: P2idIdentityType;
  identityValue: string;
}) => boolean | Promise<boolean>;

export interface ResolveRecipientsOptions extends RequestOptions {
  /** How to handle identities the backend could not resolve. Default `reject`. */
  unregisteredIdentity?: UnregisteredIdentityPolicy;
  /** P2ID environment; defaults from the batch chain (testnet/localhost → `sandbox`). */
  p2idEnvironment?: 'production' | 'sandbox';
  /** P2ID address scheme override; defaults to `@pvium/p2id-core`'s current scheme. */
  p2idScheme?: string;
  /**
   * When provided, every resolved recipient carrying an attestation is verified with this
   * function; a failure throws. Fetches the full proof via `getAttestation` first.
   */
  verify?: PayoutMappingVerifier;
}

export interface PayoutListQuery {
  page?: number;
  limit?: number;
  paymentType?: PayoutTypeValue;
  isCommitment?: boolean;
  status?: string;
}

export interface PayoutFinalizeOptions {
  clientId?: string;
  chain?: string;
  chainId?: number;
  escrowBatch?: string | PayoutRecord;
  fundingToken?: string;
  payments?: PayoutPayment[];
  complianceMode?: PayoutComplianceMode;
  gracePeriod?: number;
  disapprovalDeadline?: number;
  claimDate?: number;
  lockDuration?: number;
  timestamp?: number;
  signerAddress?: string;
  /**
   * Where to send the funder once this batch is funded. Must match a redirect
   * URI registered on the app (a registered pattern may end in `/*` to allow a
   * path prefix). Supplied at finalization rather than creation because that is
   * where the funding link is minted — and because a pool is finalized per
   * funding round, so each round can return the funder somewhere different.
   */
  redirectUri?: string;
}

export interface PayoutMessageSignature {
  signature: string | Uint8Array;
  signatureType?: 'evm-personal-sign' | 'solana-message' | string;
  signerAddress?: string;
}

export interface PayoutProviderSigner {
  chain?: 'ethereum' | 'solana' | string;
  address?: string;
  getAddress?: () => Promise<string> | string;
  signMessage?: (
    message: string | Uint8Array,
  ) =>
    | Promise<string | Uint8Array | PayoutMessageSignature>
    | string
    | Uint8Array
    | PayoutMessageSignature;
  signFinalize?: (
    message: string | Uint8Array,
  ) =>
    | Promise<string | Uint8Array | PayoutMessageSignature>
    | string
    | Uint8Array
    | PayoutMessageSignature;
  signFunding?: (
    digest: HexString,
  ) =>
    | Promise<string | PayoutMessageSignature>
    | string
    | PayoutMessageSignature;
  signDigest?: (
    digest: HexString,
  ) =>
    | Promise<string | PayoutMessageSignature>
    | string
    | PayoutMessageSignature;
  request?: (args: { method: string; params?: unknown[] }) => Promise<unknown>;
  signerAddress?: string;
}

export type PayoutSignatureResult = {
  signature: string;
  signerAddress?: string;
};
export type PayoutSigningKeyNetworkType = 'ethereum' | 'solana';
export type PayoutMessageSigner = (
  message: string,
) => Promise<string | PayoutMessageSignature> | string | PayoutMessageSignature;
export type PayoutSignerInput =
  | string
  | {
      chain: 'ethereum';
      privateKey: string;
    }
  | PayoutProviderSigner
  | PayoutMessageSigner;

export interface PayoutSigningKeyAuthorizationData {
  transactionMax: number | string | bigint;
  totalMax: number | string | bigint;
  expiration: number | string | bigint;
  timestamp?: number | string | bigint;
}

export interface PayoutSigningKeyAuthorization {
  batchHash: HexString;
  signingKey: string;
  networkType: PayoutSigningKeyNetworkType;
  transactionMax: string | bigint;
  totalMax: string | bigint;
  expiration: string | bigint;
  timestamp: string | bigint;
  authMessageHash: HexString;
  signature: string;
}

export type PayoutSigningKeySignatureResult =
  | string
  | Uint8Array
  | { signature: string | Uint8Array };

export type PayoutSigningKeySignerInput =
  | string
  | {
      privateKey: string;
    }
  | {
      signAuthorization?: (
        digest: HexString,
      ) =>
        | Promise<PayoutSigningKeySignatureResult>
        | PayoutSigningKeySignatureResult;
      signDigest?: (
        digest: HexString,
      ) =>
        | Promise<PayoutSigningKeySignatureResult>
        | PayoutSigningKeySignatureResult;
      request?: (args: {
        method: string;
        params?: unknown[];
      }) => Promise<unknown>;
    }
  | ((
      digest: HexString,
    ) =>
      | Promise<PayoutSigningKeySignatureResult>
      | PayoutSigningKeySignatureResult);

export interface PayoutApiResponse<T> {
  meta: ApiMeta;
  data: T;
}

export type PayoutReference = string | PayoutRecord | PayoutIntent;

export interface PayoutRecord {
  id: string;
  chain: string;
  paymentType: PayoutTypeValue;
  escrowBatch?: string;
  complianceMode?: PayoutComplianceMode;
  isCommitment?: boolean;
  status?: string;
  nonce?: string;
  batchDataHash?: string;
  batchHash?: string;
  merkleRoot?: string;
  batchSignature?: string;
  fundingSignature?: string;
  lockDuration?: number;
  metadata?: Record<string, any>;
  payments?: PayoutPayment[];
  app?: {
    _id?: string;
    clientId?: string;
    name?: string;
    [key: string]: unknown;
  } | null;
  [key: string]: unknown;
}

export interface PayoutFundingCall {
  chainId?: number;
  to?: string;
  data?: HexString;
  value?: string;
  functionName?: string;
  abi?: unknown[];
  args?: unknown[];
}

/** The on-chain funding contracts for a chain, as resolved from platform settings. */
export interface PayoutFundingContracts {
  /** UniversalDexRouter — the funding entry point every batch funding type routes through. */
  router: string;
  /** MerkleBatchPayout for Scheduled payouts, if configured. */
  merkleBatchPayout?: string;
  /** EscrowBatchPayout for Pool/Escrow payouts, if configured. */
  escrowBatchPayout?: string;
}

/** The slice of `/settings` the SDK reads for funding-transaction construction. */
interface PviumSettings {
  contracts?: {
    swapContractsV2?: Record<string, string[]>;
    merkleContracts?: Record<string, { current?: string; history?: string[] }>;
    escrowContracts?: Record<string, { current?: string; history?: string[] }>;
  };
  [key: string]: unknown;
}

/** Normalize a payout chain to the key platform settings uses for its contract maps. */
function resolveSettingsChainKey(chain: string): string {
  return CHAIN_ALIASES[chain.toLowerCase().replace(/\s+/g, '')] ?? chain;
}

// ---------------------------------------------------------------------------
// Claiming a funded batch payout — a payee sweeps their merkle leaf from the
// MerkleBatchPayout (Scheduled) or EscrowBatchPayout (Pool/Escrow) via the
// UniversalDexRouter. All inputs come from the backend claims row; the claim is
// permissionless (anyone may submit; funds go to the leaf `receiver`).
// ---------------------------------------------------------------------------

/** The router's claim entrypoints (both nonpayable — a claim never carries value). */
export const UNIVERSAL_DEX_ROUTER_CLAIM_ABI = [
  'function claimMerkleBatchPayment(address merkleBatchPayoutContract,bytes32 batchId,address receiverAddress,uint256 amount,uint256 claimDate,string memo,bytes32[] merkleProof)',
  'function claimEscrowPayment(address escrowBatchPayoutContract,bytes32 escrowBatchId,bytes32 scheduledBatchHash,bytes32 merkleRoot,address receiverAddress,uint256 amount,uint256 claimDate,string memo,bytes rootSignature,bytes32[] merkleProof,(address signingKey,uint256 transactionMax,uint256 totalMax,uint256 expiration,uint256 timestamp,bytes signature) signerAuthorization)',
] as const;

const claimRouterInterface = new Interface(UNIVERSAL_DEX_ROUTER_CLAIM_ABI);

/** The batch's payout-signing-key authorization, as served in the claims row (`scheduledBatch.payoutAuth`). */
export interface PayoutClaimSignerAuthorization {
  signingKey: string;
  transactionMax: number | string | bigint;
  totalMax: number | string | bigint;
  expiration: number | string | bigint;
  timestamp: number | string | bigint;
  signature: string;
}

export interface BuildPayoutClaimTransactionParams {
  /** `Scheduled` (merkle) or `Escrow`/`Pool`. Inferred as escrow when `escrowBatchPayout` is set. */
  type?: PayoutFundingType | string;
  chainId?: number;
  /** UniversalDexRouter address (the claim `to`). */
  routerAddress: string;
  /** Scheduled: the MerkleBatchPayout contract (from the claims row's `merkleBatchContract`). */
  merkleBatchPayout?: string;
  /** Escrow/Pool: the EscrowBatchPayout contract. */
  escrowBatchPayout?: string;
  /** On-chain batch id: `contractBatchId` for Scheduled, `escrowBatchId` for Escrow. */
  batchId: HexString;
  /** The merkle leaf receiver (the payee wallet); funds go here regardless of who submits. */
  receiver: string;
  /** Leaf amount in base units. */
  amount: bigint | string;
  /** Leaf claim date (unix seconds). */
  claimDate: number | bigint;
  /** Leaf memo (must match what the backend hashed into the leaf). */
  memo?: string;
  /** The receiver's merkle proof (`bytes32[]`), from the claims row. */
  merkleProof: string[];
  /** Escrow only: the scheduled child batch's `batchHash`. */
  scheduledBatchHash?: HexString;
  /** Escrow only: the scheduled child's `merkleRoot`. */
  merkleRoot?: HexString;
  /** Escrow only: the funding root signature (raw sig hex, or a `timestamp:signer:signature` string). */
  rootSignature?: string;
  /** Escrow only: the batch's payout-signing-key authorization (omit for the zero authorization). */
  signerAuthorization?: PayoutClaimSignerAuthorization;
}

/** The unsigned claim transaction, as a `TransactionBundle` with a bound `send`. */
export interface PayoutClaimBundle extends TransactionBundle {
  /** The claim call (to the router); never carries value. */
  claim: TransactionCall;
}

/** Take the signature bytes from a raw hex sig or a `timestamp:signer:signature` string. */
function resolveRootSignature(value: string): string {
  const v = String(value ?? '').trim();
  if (v.includes(':')) return v.split(':').pop() as string;
  return v;
}

/**
 * Build the unsigned transaction to claim (sweep) a payee's leaf from a funded batch payout, through
 * the UniversalDexRouter — `claimMerkleBatchPayment` for Scheduled, `claimEscrowPayment` for
 * Escrow/Pool. Every input comes from the backend claims row (batch id, leaf, merkle proof, and for
 * escrow the root signature + signer authorization); the SDK does not recompute them. The claim is
 * permissionless and carries no value — funds go to `receiver`. Claimable only at/after `claimDate`
 * (and before `claimDate + gracePeriod` when a grace period is set); the SDK does not enforce timing.
 */
export function buildPayoutClaimTransaction(
  params: BuildPayoutClaimTransactionParams,
): PayoutClaimBundle {
  const router = getAddress(params.routerAddress);
  const receiver = getAddress(params.receiver);
  const amount = toFundingBigInt(params.amount, 'amount');
  const claimDate = toFundingBigInt(params.claimDate, 'claimDate');
  const memo = params.memo ?? '';
  const merkleProof = params.merkleProof ?? [];
  const chainId = params.chainId;
  const isEscrow =
    params.type === 'Escrow' ||
    params.type === 'Pool' ||
    Boolean(params.escrowBatchPayout);

  let functionName: string;
  let args: unknown[];
  if (isEscrow) {
    if (!params.escrowBatchPayout) {
      throw new Error('escrowBatchPayout is required for an escrow/pool claim');
    }
    if (!params.scheduledBatchHash) throw new Error('scheduledBatchHash is required for an escrow/pool claim');
    if (!params.merkleRoot) throw new Error('merkleRoot is required for an escrow/pool claim');
    const auth = params.signerAuthorization;
    const authTuple = auth
      ? [
          getAddress(auth.signingKey),
          toFundingBigInt(auth.transactionMax, 'transactionMax'),
          toFundingBigInt(auth.totalMax, 'totalMax'),
          toFundingBigInt(auth.expiration, 'expiration'),
          toFundingBigInt(auth.timestamp, 'timestamp'),
          auth.signature,
        ]
      : [ZERO_ADDRESS, 0n, 0n, 0n, 0n, '0x'];
    functionName = 'claimEscrowPayment';
    args = [
      getAddress(params.escrowBatchPayout),
      params.batchId,
      params.scheduledBatchHash,
      params.merkleRoot,
      receiver,
      amount,
      claimDate,
      memo,
      resolveRootSignature(params.rootSignature ?? '0x'),
      merkleProof,
      authTuple,
    ];
  } else {
    if (!params.merkleBatchPayout) {
      throw new Error('merkleBatchPayout is required for a scheduled claim');
    }
    functionName = 'claimMerkleBatchPayment';
    args = [
      getAddress(params.merkleBatchPayout),
      params.batchId,
      receiver,
      amount,
      claimDate,
      memo,
      merkleProof,
    ];
  }

  const claim: TransactionCall = {
    chainId,
    to: router,
    data: claimRouterInterface.encodeFunctionData(functionName, args) as HexString,
    value: '0',
    functionName,
    abi: [
      UNIVERSAL_DEX_ROUTER_CLAIM_ABI.find((f) =>
        f.includes(`function ${functionName}(`),
      )!,
    ],
    args: serializeArgs(args),
  };

  return makeBundle([claim], { claim });
}

/** Assemble the escrow-claim payload surfaced at finalize (derives the pool's on-chain batch id). */
function buildEscrowClaimData(input: {
  escrowBatchHash: HexString;
  scheduledBatchHash: HexString;
  merkleRoot: HexString;
  signerAddress: string;
  rootSignature: string;
}): PayoutEscrowClaimData {
  const escrowBatchId = keccak256(
    solidityPacked(
      ['address', 'bytes32'],
      [getAddress(input.signerAddress), input.escrowBatchHash],
    ),
  ) as HexString;
  return {
    escrowBatchHash: input.escrowBatchHash,
    escrowBatchId,
    scheduledBatchHash: input.scheduledBatchHash,
    merkleRoot: input.merkleRoot,
    rootSignature: input.rootSignature,
  };
}

/** One payment within a `listClaims` row — the payee's leaf in a batch. */
export interface PayoutClaimRowPayment {
  receiver: string;
  /** Decimal amount (e.g. `"5"`), converted to base units with `decimals` to rebuild the leaf. */
  amount: number | string;
  decimals?: number | null;
  claimDate?: number | string | null;
  memo?: string | null;
  merkleProof?: string[] | null;
  claimedAt?: string | null;
}

/**
 * A row from `GET /v1/batch-payments/claims` (`sdk.payout.listClaims`). Loosely typed on purpose —
 * the backend carries extra display fields; the mapper reads only what a claim needs. For an escrow
 * row the top level is the pool batch (its `contractBatchId`, `merkleBatchContract`) and the funded
 * child sits under `scheduledBatch`.
 */
export interface PayoutClaimRow {
  source?: string;
  paymentType?: string;
  chain?: string;
  contractBatchId?: string | null;
  merkleRoot?: string | null;
  merkleBatchContract?: string | null;
  batchContract?: string | null;
  fundingSignature?: string | null;
  payments?: PayoutClaimRowPayment[];
  scheduledBatch?: {
    batchHash?: string | null;
    merkleRoot?: string | null;
    fundingSignature?: string | null;
    contractBatchId?: string | null;
    payoutAuth?: (PayoutClaimSignerAuthorization & { active?: boolean }) | null;
  } | null;
}

/** Claim params with the router left for the service to resolve from `chain`. */
export type PayoutClaimParamsFromRow = Omit<
  BuildPayoutClaimTransactionParams,
  'routerAddress'
> & { chain?: string };

/**
 * Turn one `listClaims` row into `payout.claim(...)` params for a receiver (defaults to the row's
 * single unclaimed payment; pass `receiver` when a row has several). Converts the decimal leaf amount
 * to base units exactly as the backend hashed it (`parseUnits(amount, decimals)`), picks the merkle
 * vs escrow shape from the row, and wires the escrow root signature + signer authorization. The
 * router and payout contract are resolved by `payout.claim` from the chain's settings.
 */
export function payoutClaimParamsFromRow(
  row: PayoutClaimRow,
  receiver?: string,
): PayoutClaimParamsFromRow {
  if (!row || typeof row !== 'object') {
    throw new Error('payoutClaimParamsFromRow: a claims row is required');
  }
  const payments = Array.isArray(row.payments) ? row.payments : [];
  if (payments.length === 0) {
    throw new Error('payoutClaimParamsFromRow: the row has no payments to claim');
  }

  let payment: PayoutClaimRowPayment | undefined;
  if (receiver) {
    const want = receiver.toLowerCase();
    payment = payments.find(
      (p) => String(p.receiver || '').toLowerCase() === want,
    );
    if (!payment) {
      throw new Error(
        `payoutClaimParamsFromRow: no payment for receiver ${receiver} in this row`,
      );
    }
  } else {
    const unclaimed = payments.filter((p) => !p.claimedAt);
    const pool = unclaimed.length ? unclaimed : payments;
    if (pool.length !== 1) {
      throw new Error(
        'payoutClaimParamsFromRow: the row has multiple payments — pass a `receiver` to pick one',
      );
    }
    payment = pool[0];
  }

  if (!row.contractBatchId) {
    throw new Error(
      'payoutClaimParamsFromRow: the row is missing contractBatchId (batch not funded yet?)',
    );
  }

  const amount = parseUnits(
    String(payment.amount ?? '0'),
    Number(payment.decimals ?? 18),
  ).toString();
  const claimDate = Number(payment.claimDate ?? 0);
  const memo = payment.memo ?? '';
  const merkleProof = Array.isArray(payment.merkleProof)
    ? payment.merkleProof
    : [];
  const payoutContract =
    row.merkleBatchContract || row.batchContract || undefined;

  const isEscrow =
    row.paymentType === 'Escrow' ||
    row.paymentType === 'Pool' ||
    Boolean(row.scheduledBatch);

  if (isEscrow) {
    const sb = row.scheduledBatch || {};
    if (!sb.batchHash || !sb.merkleRoot) {
      throw new Error(
        'payoutClaimParamsFromRow: escrow row is missing scheduledBatch.batchHash/merkleRoot',
      );
    }
    const auth = sb.payoutAuth;
    const signerAuthorization =
      auth && auth.signingKey && auth.signature
        ? {
            signingKey: auth.signingKey,
            transactionMax: auth.transactionMax,
            totalMax: auth.totalMax,
            expiration: auth.expiration,
            timestamp: auth.timestamp,
            signature: auth.signature,
          }
        : undefined;
    return {
      type: 'Escrow',
      chain: row.chain,
      escrowBatchPayout: payoutContract,
      batchId: row.contractBatchId as HexString,
      receiver: payment.receiver,
      amount,
      claimDate,
      memo,
      merkleProof,
      scheduledBatchHash: sb.batchHash as HexString,
      merkleRoot: sb.merkleRoot as HexString,
      rootSignature: sb.fundingSignature ?? undefined,
      signerAuthorization,
    };
  }

  return {
    type: 'Scheduled',
    chain: row.chain,
    merkleBatchPayout: payoutContract,
    batchId: row.contractBatchId as HexString,
    receiver: payment.receiver,
    amount,
    claimDate,
    memo,
    merkleProof,
  };
}

export interface FinalizePayoutData {
  payout: PayoutRecord;
  fundingUrl?: string;
  fundingCall?: PayoutFundingCall;
  /**
   * The unsigned on-chain funding transaction(s) to sign and broadcast — the automatable
   * alternative to opening `fundingUrl`. Built by `createFundingTransaction` from the finalized
   * batch; present only when the funding contract addresses resolve for the chain.
   */
  fundingTransaction?: FundingTransactionBundle;
  batchDataHash: HexString;
  batchHash?: HexString;
  merkleRoot?: HexString;
  /**
   * Per-receiver merkle proofs for a Scheduled payout (the data a payee needs to claim their leaf).
   * Present for Scheduled finalizations; pass a receiver's `proof` to `payout.claim(...)`.
   */
  proofs?: Array<{ receiver: string; proof: string[] }>;
  /**
   * Escrow claim inputs — present only when this Scheduled batch is funded through a linked payout
   * pool. Spread it into `payout.claim({ type: 'Escrow', ... })` (with a receiver's `proofs` entry,
   * and the batch's signer authorization if one was set) to claim-on-behalf exactly like Scheduled.
   */
  escrowClaim?: PayoutEscrowClaimData;
}

/**
 * Escrow/Pool claim inputs produced at finalize when a Scheduled batch is funded through a linked
 * payout pool — everything `payout.claim({ type: 'Escrow', ... })` needs except the per-receiver
 * `proofs` entry and (if the pool delegates to a hot key) the signer authorization.
 */
export interface PayoutEscrowClaimData {
  /** The parent pool's `batchHash`. */
  escrowBatchHash: HexString;
  /** The pool's on-chain batch id: `keccak256(abi.encodePacked(signer, escrowBatchHash))`. */
  escrowBatchId: HexString;
  /** This scheduled child batch's `batchHash` (the escrow claim's `scheduledBatchHash`). */
  scheduledBatchHash: HexString;
  /** This batch's `merkleRoot`. */
  merkleRoot: HexString;
  /** Signature over `keccak256(escrowBatchHash, merkleRoot)` — the escrow claim's `rootSignature`. */
  rootSignature: string;
}

/** The resolve `error.reason` marking an identity as unregistered (not on Pvium) — P2ID-eligible. */
const UNREGISTERED_REASON = 'Recipient is not a Pvium user';

/**
 * Identity types supported as P2ID payout receivers (`twitter` is an alias of `x`). The backend
 * enforces the same set; this guard just fails fast before a network round-trip.
 */
const P2ID_SUPPORTED_RECEIVER_TYPES = new Set([
  'email',
  'x',
  'twitter',
  'github',
  'discord',
  'telegram',
]);

/**
 * Resolve any identity receivers in a create payload to their P2ID vault addresses, deriving
 * client-side via `@pvium/p2id-core`. Identity payments keep `identityType`/`identityValue` so the
 * backend can re-derive and verify the vault before creating. Address receivers pass through.
 */
function resolveCreatePaymentReceivers(
  payments:
    | ReadonlyArray<CreatePayoutPaymentInput | CreatePayoutPaymentWithoutTokenInput>
    | undefined,
  chain: string,
): PayoutPayment[] | undefined {
  if (!payments) return undefined;
  const environment = p2idEnvironmentForChain(chain);
  return payments.map((payment) => {
    const { receiver, ...rest } = payment;
    if (typeof receiver === 'string') {
      return { ...rest, receiver } as PayoutPayment;
    }
    const identityType = receiver.identityType;
    if (!P2ID_SUPPORTED_RECEIVER_TYPES.has(String(identityType).toLowerCase())) {
      throw new Error(
        `Identity type "${identityType}" is not supported for P2ID payouts. Supported: email, x, github, discord, telegram`,
      );
    }
    const identityValue = String(receiver.identityValue ?? '').replace(/^@/, '');
    const vault = p2idAddress({
      identityType: identityType as never,
      identityValue,
      environment,
    });
    return { ...rest, receiver: vault, identityType, identityValue } as PayoutPayment;
  });
}

export class PayoutIntent implements PayoutRecord {
  [key: string]: unknown;

  readonly meta!: ApiMeta;
  readonly data!: PayoutRecord;
  private readonly service!: PviumPayoutService;

  id!: string;
  chain!: string;
  paymentType!: PayoutTypeValue;
  escrowBatch?: string;
  complianceMode?: PayoutComplianceMode;
  isCommitment?: boolean;
  status?: string;
  nonce?: string;
  batchDataHash?: string;
  batchHash?: string;
  merkleRoot?: string;
  batchSignature?: string;
  fundingSignature?: string;
  lockDuration?: number;
  metadata?: Record<string, any>;
  payments?: PayoutPayment[];
  app?: {
    _id?: string;
    clientId?: string;
    name?: string;
    [key: string]: unknown;
  } | null;

  constructor(service: PviumPayoutService, meta: ApiMeta, data: PayoutRecord) {
    Object.assign(this, data);
    Object.defineProperty(this, 'service', {
      value: service,
      enumerable: false,
    });
    Object.defineProperty(this, 'meta', {
      value: meta,
      enumerable: true,
    });
    Object.defineProperty(this, 'data', {
      value: data,
      enumerable: true,
    });
  }

  async finalize(
    signer: PayoutSignerInput,
    options: PayoutFinalizeOptions = {},
    requestOptions?: RequestOptions,
  ): Promise<PayoutFinalization> {
    return this.service.finalize(this.data, signer, options, requestOptions);
  }

  async addPayments(
    input: AddPayoutPaymentsInput | PayoutPayment[],
    options?: RequestOptions,
  ): Promise<PayoutIntent | PayoutFinalization> {
    return this.service.addPayments(this.data, input, options);
  }

  async addRecipients(
    input: AddPayoutRecipientsInput | PayoutRecipient[],
    options?: RequestOptions,
  ): Promise<PayoutApiResponse<AddPayoutRecipientsResult>> {
    return this.service.addRecipients(this.id, input, options);
  }

  /**
   * Integrity snapshot of this batch's current payments — see `computePayoutSnapshotHash`.
   * Capture it right after `create`, and compare it against a fresh `get(...).snapshotHash()`
   * before signing at `finalize` to be sure the draft was not tampered with in between.
   */
  snapshotHash(): HexString {
    return computePayoutSnapshotHash(this.payments);
  }

  async isPayable(
    identities: PayoutPayabilityIdentity[],
    options?: RequestOptions,
  ): Promise<PayoutApiResponse<PayoutPayabilityResult>> {
    return this.service.isPayable(this.id, identities, options);
  }

  async resolveRecipients(
    input: ResolvePayoutRecipientsInput | ResolvePayoutRecipient[],
    options: ResolveRecipientsOptions = {},
  ): Promise<ResolvePayoutRecipientsResult> {
    const response = await this.service.resolveRecipients(this.id, input, options);
    const resolved = response.data.resolved ?? [];
    const errors = response.data.errors ?? [];

    // Optionally verify each resolved identity→wallet mapping with a caller-injected verifier.
    if (options.verify) {
      for (const recipient of resolved) {
        if (!recipient.attestation) continue;
        const attestation = await this.service.getAttestation(
          recipient.attestation,
          options,
        );
        const ok = await options.verify({
          attestation,
          identityType: attestation.identityType,
          identityValue: String(recipient.identityValue ?? ''),
        });
        if (!ok) {
          throw new Error(
            `identity mapping verification failed for ${recipient.identityValue ?? recipient.identity ?? 'recipient'}`,
          );
        }
      }
    }

    const policy = options.unregisteredIdentity ?? 'reject';

    if (policy === 'reject') {
      if (errors.length > 0) {
        const names = errors
          .map((e) => e.identityValue ?? e.identity)
          .filter(Boolean);
        throw new Error(
          `resolveRecipients: ${errors.length} identity(ies) could not be resolved` +
            `${names.length ? `: ${names.join(', ')}` : ''}. Set unregisteredIdentity: 'p2id' ` +
            `to pay unregistered payees via a P2ID address, or invite/resolve them first.`,
        );
      }
      return { resolved, errors };
    }

    // policy === 'p2id': inject a P2ID address only for unregistered identities
    // ("Recipient is not a Pvium user"). Anything else (no wallet on chain, bad input) stays an error.
    if (this.complianceMode !== 'Open') {
      throw new Error(
        "unregisteredIdentity: 'p2id' is only supported for Open compliance batches",
      );
    }
    const environment =
      options.p2idEnvironment ?? p2idEnvironmentForChain(this.chain);
    const injected: PayoutRecipientResult[] = [];
    const remainingErrors: PayoutRecipientError[] = [];
    for (const error of errors) {
      const eligible =
        error.reason === UNREGISTERED_REASON &&
        !!error.identityType &&
        !!error.identityValue;
      if (!eligible) {
        remainingErrors.push(error);
        continue;
      }
      let receiver: string;
      try {
        receiver = p2idAddress({
          identityType: error.identityType as never,
          identityValue: error.identityValue as string,
          environment,
          scheme: options.p2idScheme,
        });
      } catch (cause) {
        throw new Error(
          `could not derive a P2ID address for ${error.identityType}:${error.identityValue}: ` +
            `${cause instanceof Error ? cause.message : String(cause)}`,
        );
      }
      injected.push({
        identity: error.identity,
        identityType: error.identityType,
        identityValue: error.identityValue,
        receiver,
        p2id: true,
      });
    }

    return { resolved: [...resolved, ...injected], errors: remainingErrors };
  }

  async removePayments(
    input: RemovePayoutPaymentsInput | Array<number | string>,
    options?: RequestOptions,
  ): Promise<PayoutApiResponse<undefined>> {
    return this.service.removePayments(this.id, input, options);
  }

  async deletePayment(
    paymentId: number | string,
    options?: RequestOptions,
  ): Promise<PayoutApiResponse<undefined>> {
    return this.service.deletePayment(this.id, paymentId, options);
  }

  async updatePayment(
    paymentId: number | string,
    input: UpdatePayoutPaymentInput,
    options?: RequestOptions,
  ): Promise<PayoutApiResponse<unknown>> {
    return this.service.updatePayment(this.id, paymentId, input, options);
  }

  async editPayment(
    paymentId: number | string,
    input: UpdatePayoutPaymentInput,
    options?: RequestOptions,
  ): Promise<PayoutApiResponse<unknown>> {
    return this.service.editPayment(this.id, paymentId, input, options);
  }

  async revokeInvite(
    inviteId: string,
    options?: RequestOptions,
  ): Promise<PayoutApiResponse<undefined>> {
    return this.service.revokeInvite(this.id, inviteId, options);
  }

  async revokeInviteRoot(
    inviteRootId: string,
    options?: RequestOptions,
  ): Promise<PayoutApiResponse<undefined>> {
    return this.service.revokeInviteRoot(this.id, inviteRootId, options);
  }

  async delete(
    options?: RequestOptions,
  ): Promise<PayoutApiResponse<undefined>> {
    return this.service.delete(this.id, options);
  }

  async listInvites(
    options?: RequestOptions,
  ): Promise<PayoutApiResponse<unknown[]>> {
    return this.service.listInvites(this.id, options);
  }

  async listPayments(
    query?: PayoutPaymentsListQuery,
    options?: RequestOptions,
  ): Promise<PayoutApiResponse<unknown[]>> {
    return this.service.listPayments(this.id, query, options);
  }
}

export class PayoutFinalization implements PayoutApiResponse<FinalizePayoutData> {
  readonly meta: ApiMeta;
  readonly data: FinalizePayoutData;
  readonly payout: PayoutIntent;
  readonly fundingUrl?: string;
  readonly fundingCall?: PayoutFundingCall;
  readonly fundingTransaction?: FundingTransactionBundle;
  readonly batchDataHash: HexString;
  readonly batchHash?: HexString;
  readonly merkleRoot?: HexString;
  readonly proofs?: Array<{ receiver: string; proof: string[] }>;
  readonly escrowClaim?: PayoutEscrowClaimData;

  constructor(
    service: PviumPayoutService,
    meta: ApiMeta,
    data: FinalizePayoutData,
  ) {
    this.meta = meta;
    this.data = data;
    this.payout = new PayoutIntent(service, meta, data.payout);
    this.fundingUrl = data.fundingUrl;
    this.fundingCall = data.fundingCall;
    this.fundingTransaction = data.fundingTransaction;
    this.batchDataHash = data.batchDataHash;
    this.batchHash = data.batchHash;
    this.merkleRoot = data.merkleRoot;
    this.proofs = data.proofs;
    this.escrowClaim = data.escrowClaim;
  }
}

interface MerkleProofData {
  receiver: string;
  proof: string[];
  leaf: string;
}

interface PaymentEntry {
  receiverAddress: string;
  amount: string;
  claimableDate: number;
  memo: string;
}

const ZERO_HEX = /^0x[0-9a-fA-F]*$/;

export function createPayoutNonce(): HexString {
  const cryptoImpl = globalThis.crypto;
  if (!cryptoImpl?.getRandomValues) {
    throw new Error('Secure random number generation is unavailable');
  }

  const bytes = new Uint8Array(16);
  cryptoImpl.getRandomValues(bytes);
  return `0x${Array.from(bytes, (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('')}`;
}

function createPayoutId(): string {
  const cryptoImpl = globalThis.crypto;
  if (cryptoImpl?.randomUUID) {
    return cryptoImpl.randomUUID();
  }
  if (!cryptoImpl?.getRandomValues) {
    throw new Error('Secure random UUID generation is unavailable');
  }

  const bytes = new Uint8Array(16);
  cryptoImpl.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');

  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
}

function mapPayoutType(type: PayoutTypeInput | undefined): {
  paymentType: PayoutType;
  isCommitment: boolean;
} {
  if (type === 'Milestone') {
    return { paymentType: PayoutType.Scheduled, isCommitment: true };
  }

  if (IsPoolPayoutType(type)) {
    return { paymentType: PayoutType.Pool, isCommitment: false };
  }

  return { paymentType: type as PayoutType, isCommitment: false };
}

function normalizeHexAddress(value: string): `0x${string}` {
  return (
    value.toLowerCase().startsWith('0x') ? value : `0x${value}`
  ) as `0x${string}`;
}

function normalizeInstantNonce(nonce: string): `0x${string}` {
  const trimmed = nonce.trim();

  if (!trimmed) {
    throw new Error('Payout nonce is required');
  }

  const hexBody = trimmed.startsWith('0x') ? trimmed.slice(2) : trimmed;
  if (!ZERO_HEX.test(`0x${hexBody}`)) {
    throw new Error(`Payout nonce must be hex-compatible: ${nonce}`);
  }

  return `0x${hexBody.length % 2 === 0 ? hexBody : `0${hexBody}`}`;
}

export function generateInstantPayoutHash(
  payments: PayoutPayment[],
  nonce: string,
): HexString {
  const payouts = payments.map((payment) => {
    if (payment.decimals === undefined) {
      throw new Error('Payment decimals are required to hash instant payouts');
    }
    if (!payment.token) {
      throw new Error('Payment token is required to hash instant payouts');
    }

    return {
      receiver: normalizeHexAddress(payment.receiver),
      amount: parseUnits(payment.amount.toString(), payment.decimals),
      token: normalizeHexAddress(payment.token),
      memo: payment.memo || '',
    };
  });

  const encoded = AbiCoder.defaultAbiCoder().encode(
    [
      'bytes',
      'tuple(address receiver, uint256 amount, address token, string memo)[]',
    ],
    [normalizeInstantNonce(nonce), payouts],
  );

  return keccak256(encoded) as HexString;
}

function getPayoutIdBytes32(payoutId: string): HexString {
  const payoutIdHex = payoutId.replace(/-/g, '');
  return `0x${payoutIdHex.padEnd(64, '0')}` as HexString;
}

function normalizeBytes32Id(value: string, context: string): HexString {
  const trimmed = value.trim();
  const hexBody = trimmed.startsWith('0x')
    ? trimmed.slice(2)
    : trimmed.replace(/-/g, '');

  if (!hexBody || hexBody.length > 64 || !/^[0-9a-fA-F]+$/.test(hexBody)) {
    throw new Error(
      `${context} must be a bytes32 hex value or hex-compatible id`,
    );
  }

  return `0x${hexBody.padEnd(64, '0').toLowerCase()}` as HexString;
}

function normalizeAuthorizationUint(
  value: number | string | bigint,
  context: string,
): bigint {
  const normalized =
    typeof value === 'bigint'
      ? value
      : typeof value === 'number'
        ? BigInt(value)
        : BigInt(value);

  if (normalized < 0n) {
    throw new Error(`${context} must be greater than or equal to zero`);
  }

  return normalized;
}

export interface SigningKeyAuthorizationHash {
  normalizedInput: {
    batchHash: HexString;
    signingKey: string;
    transactionMax: bigint;
    totalMax: bigint;
    expiration: bigint;
    timestamp: bigint;
  };
  authMessageHash: HexString;
}

export function computeSigningKeyAuthorizationHash(params: {
  batchHash: string;
  signingKey: string;
  transactionMax: number | string | bigint;
  totalMax: number | string | bigint;
  expiration: number | string | bigint;
  timestamp: number | string | bigint;
}): SigningKeyAuthorizationHash {
  const batchHash = normalizeBytes32Id(params.batchHash, 'batchHash');
  const signingKey = getAddress(params.signingKey);
  const transactionMax = normalizeAuthorizationUint(
    params.transactionMax,
    'transactionMax',
  );
  const totalMax = normalizeAuthorizationUint(params.totalMax, 'totalMax');
  const expiration = normalizeAuthorizationUint(
    params.expiration,
    'expiration',
  );
  const timestamp = normalizeAuthorizationUint(params.timestamp, 'timestamp');
  const authMessageHash = keccak256(
    solidityPacked(
      ['bytes32', 'address', 'uint256', 'uint256', 'uint256', 'uint256'],
      [batchHash, signingKey, transactionMax, totalMax, expiration, timestamp],
    ),
  ) as HexString;

  return {
    normalizedInput: {
      batchHash,
      signingKey,
      transactionMax,
      totalMax,
      expiration,
      timestamp,
    },
    authMessageHash,
  };
}

export function computeScheduledPayoutHash(params: {
  payoutId: string;
  fundingToken: string;
  gracePeriod: number;
  disapprovalDeadline: number;
  timestamp: number;
  chainId: number;
}): HexString {
  const payoutIdBytes32 = getPayoutIdBytes32(params.payoutId);

  return keccak256(
    AbiCoder.defaultAbiCoder().encode(
      ['bytes32', 'address', 'uint256', 'uint256', 'uint256', 'uint256'],
      [
        payoutIdBytes32,
        params.fundingToken,
        params.gracePeriod,
        params.disapprovalDeadline,
        params.timestamp,
        params.chainId,
      ],
    ),
  ) as HexString;
}

export function computeEscrowPayoutHash(params: {
  payoutId: string;
  fundingToken: string;
  lockDuration: number | bigint;
  timestamp: number;
  chainId: number;
}): HexString {
  const externalBatchId = getPayoutIdBytes32(params.payoutId);
  return keccak256(
    AbiCoder.defaultAbiCoder().encode(
      ['bytes32', 'address', 'uint256', 'uint256', 'uint256'],
      [
        externalBatchId,
        getAddress(params.fundingToken),
        BigInt(params.lockDuration),
        params.timestamp,
        params.chainId,
      ],
    ),
  ) as HexString;
}

export function computeEscrowFundingDigest(params: {
  escrowBatchHash: HexString;
  withdrawalWallet: string;
}): HexString {
  return keccak256(
    solidityPacked(
      ['bytes32', 'address'],
      [params.escrowBatchHash, getAddress(params.withdrawalWallet)],
    ),
  ) as HexString;
}

export function computeEscrowScheduledFundingDigest(params: {
  escrowBatchHash: HexString;
  merkleRoot: HexString;
}): HexString {
  return keccak256(
    solidityPacked(
      ['bytes32', 'bytes32'],
      [params.escrowBatchHash, params.merkleRoot],
    ),
  ) as HexString;
}

function generateLeafHash(batchHash: string, entry: PaymentEntry): Buffer {
  const encoded = solidityPacked(
    ['bytes32', 'address', 'uint256', 'uint256', 'string'],
    [
      batchHash,
      entry.receiverAddress,
      entry.amount,
      entry.claimableDate,
      entry.memo,
    ],
  );

  return Buffer.from(getBytes(keccak256(encoded)));
}

function hashMerkleNode(value: Buffer): Buffer {
  return Buffer.from(getBytes(keccak256(value)));
}

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }

  let binary = '';
  bytes.forEach((byte) => {
    binary += String.fromCharCode(byte);
  });
  return btoa(binary);
}

function normalizePayoutSignature(
  result: string | Uint8Array | PayoutMessageSignature,
): string {
  if (typeof result === 'string') return result;
  if (result instanceof Uint8Array) return bytesToBase64(result);
  return result.signature instanceof Uint8Array
    ? bytesToBase64(result.signature)
    : result.signature;
}

function normalizePayoutSignatureResult(
  result: string | Uint8Array | PayoutMessageSignature,
): PayoutSignatureResult {
  if (typeof result === 'string') {
    return { signature: result };
  }
  if (result instanceof Uint8Array) {
    return { signature: bytesToBase64(result) };
  }
  return {
    signature:
      result.signature instanceof Uint8Array
        ? bytesToBase64(result.signature)
        : result.signature,
    signerAddress: result.signerAddress?.toLowerCase(),
  };
}

function generateMerkleTreeForPayout(
  batchHash: string,
  payments: PayoutPayment[],
  defaultClaimDate?: number,
): { merkleRoot: HexString; proofs: MerkleProofData[] } {
  if (payments.length === 0) {
    throw new Error('Cannot finalize scheduled payouts without payments');
  }

  const entries: PaymentEntry[] = payments.map((payment) => {
    if (payment.decimals === undefined) {
      throw new Error(
        'Payment decimals are required to hash scheduled payouts',
      );
    }

    return {
      receiverAddress: payment.receiver.toLowerCase(),
      amount: parseUnits(
        payment.amount.toString(),
        payment.decimals,
      ).toString(),
      claimableDate: payment.claimDate || defaultClaimDate || 0,
      memo: payment.memo || '',
    };
  });

  const leaves = entries.map((entry) => generateLeafHash(batchHash, entry));
  const tree = new MerkleTree(leaves, hashMerkleNode, { sortPairs: true });
  const merkleRoot = `0x${tree.getRoot().toString('hex')}` as HexString;

  const proofs = entries.map((entry) => {
    const leaf = generateLeafHash(batchHash, entry);
    return {
      receiver: entry.receiverAddress,
      proof: tree.getHexProof(leaf),
      leaf: `0x${leaf.toString('hex')}`,
    };
  });

  return { merkleRoot, proofs };
}

/** Canonical decimal string for an amount so 5, "5", "5.0", "5.00" all hash identically. */
function canonicalizeSnapshotAmount(amount: number | string): string {
  let s = (typeof amount === 'number' ? amount.toString() : String(amount)).trim();
  if (s.includes('.')) {
    s = s.replace(/0+$/, '').replace(/\.$/, '');
  }
  return s === '' || s === '-' ? '0' : s;
}

/**
 * Deterministic, batchHash-free digest over a payout's payment set — a draft "snapshot".
 * Save it right after `create` and compare it (via `payout.snapshotHash()` on a fresh `get`)
 * before signing at `finalize`, to detect any tampering with the draft in between. Unlike the
 * merkle root — whose leaves fold in the finalize-time `batchHash` — this is stable across the
 * draft lifecycle because it hashes only the committed-claim fields: receiver, amount, claimDate,
 * memo, canonically ordered. Receivers must be resolved addresses (snapshot the payout returned
 * by `create()`/`get()`, where identity receivers are already derived to vault addresses).
 */
export function computePayoutSnapshotHash(
  payments: readonly PayoutPayment[] | undefined,
): HexString {
  const entries = (payments ?? []).map((p) => ({
    receiver: String(p.receiver ?? '').toLowerCase(),
    amount: canonicalizeSnapshotAmount(p.amount),
    claimDate: Number(p.claimDate ?? 0),
    memo: p.memo ?? '',
  }));
  entries.sort((a, b) => {
    const ka = `${a.receiver}|${a.amount}|${a.claimDate}|${a.memo}`;
    const kb = `${b.receiver}|${b.amount}|${b.claimDate}|${b.memo}`;
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  return keccak256(toUtf8Bytes(JSON.stringify(entries))) as HexString;
}

async function resolveSignerAddress(
  signer: PayoutSignerInput,
  fallback?: string,
): Promise<string | undefined> {
  if (typeof signer === 'string' || 'privateKey' in signer) {
    const privateKey = typeof signer === 'string' ? signer : signer.privateKey;
    return new Wallet(privateKey).address.toLowerCase();
  }

  if (typeof signer === 'function') {
    return fallback?.toLowerCase();
  }

  const address =
    fallback ||
    signer.signerAddress ||
    signer.address ||
    (await signer.getAddress?.());
  return address?.toLowerCase();
}

async function signPayoutFinalizeMessage(
  signer: PayoutSignerInput,
  message: string,
  chain?: string,
): Promise<PayoutSignatureResult> {
  if (typeof signer === 'string' || 'privateKey' in signer) {
    const privateKey = typeof signer === 'string' ? signer : signer.privateKey;
    const wallet = new Wallet(privateKey);
    return {
      signature: await wallet.signMessage(message),
      signerAddress: wallet.address.toLowerCase(),
    };
  }

  if (typeof signer === 'function') {
    return normalizePayoutSignatureResult(await signer(message));
  }

  const sign = signer.signFinalize ?? signer.signMessage;
  if (!sign) {
    throw new Error(
      'Signer must provide signMessage(message) or signFinalize(message)',
    );
  }

  const isSolana = (chain || signer.chain || '')
    .toLowerCase()
    .includes('solana');
  const payload = isSolana ? new TextEncoder().encode(message) : message;
  return normalizePayoutSignatureResult(await sign(payload));
}

function requireSignerAddress(
  signerAddress: string | undefined,
  context: string,
): string {
  if (!signerAddress) {
    throw new Error(
      `${context} requires signerAddress, or signMessage/signFinalize must return { signature, signerAddress }`,
    );
  }

  return signerAddress.toLowerCase();
}

async function signFundingDigest(
  signer: PayoutSignerInput,
  digest: HexString,
): Promise<string> {
  if (typeof signer === 'string' || 'privateKey' in signer) {
    const privateKey = typeof signer === 'string' ? signer : signer.privateKey;
    return new Wallet(privateKey).signingKey.sign(digest).serialized;
  }

  if (typeof signer === 'function') {
    throw new Error(
      "EVM payout finalization requires signFunding(digest), signDigest(digest), provider.request({ method: 'secp256k1_sign' }), or a private key for the funding signature",
    );
  }

  const sign = signer.signFunding ?? signer.signDigest;
  if (sign) {
    return normalizePayoutSignature(await sign(digest));
  }

  if (signer.request) {
    const result = await signer.request({
      method: 'secp256k1_sign',
      params: [digest],
    });
    return String(result);
  }

  throw new Error(
    "EVM payout finalization requires signFunding(digest), signDigest(digest), provider.request({ method: 'secp256k1_sign' }), or a private key for the funding signature",
  );
}

function normalizeSigningKeySignature(
  result: PayoutSigningKeySignatureResult,
): string {
  if (typeof result === 'string') return result;
  if (result instanceof Uint8Array) return hexlify(result);
  return result.signature instanceof Uint8Array
    ? hexlify(result.signature)
    : result.signature;
}

async function signSigningKeyAuthorizationDigest(
  signer: PayoutSigningKeySignerInput,
  digest: HexString,
): Promise<string> {
  if (
    typeof signer === 'string' ||
    (typeof signer === 'object' && 'privateKey' in signer)
  ) {
    const privateKey = typeof signer === 'string' ? signer : signer.privateKey;
    return new Wallet(privateKey).signingKey.sign(digest).serialized;
  }

  if (typeof signer === 'function') {
    return normalizeSigningKeySignature(await signer(digest));
  }

  const sign = signer.signAuthorization ?? signer.signDigest;
  if (sign) {
    return normalizeSigningKeySignature(await sign(digest));
  }

  if (signer.request) {
    const result = await signer.request({
      method: 'secp256k1_sign',
      params: [digest],
    });
    return String(result);
  }

  throw new Error(
    "Signing key authorization requires signAuthorization(digest), signDigest(digest), provider.request({ method: 'secp256k1_sign' }), or a private key",
  );
}

function getPayoutPayments(payout: PayoutRecord): PayoutPayment[] {
  if (!Array.isArray(payout.payments)) {
    throw new Error('Payout response does not include payments');
  }

  return payout.payments;
}

function resolveClientId(payout: PayoutRecord, fallback?: string): string {
  const clientId = fallback || payout.app?.clientId;
  if (!clientId) {
    throw new Error('clientId is required to finalize this payout');
  }

  return clientId;
}

function normalizeTokenAddress(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value.startsWith('0x') ? getAddress(value) : undefined;
  }

  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return (
      normalizeTokenAddress(record.contractAddress) ||
      normalizeTokenAddress(record.address) ||
      normalizeTokenAddress(record.token) ||
      normalizeTokenAddress(record.payoutToken) ||
      normalizeTokenAddress(record.fundingToken) ||
      normalizeTokenAddress(record.current)
    );
  }

  return undefined;
}

const STABLECOIN_TOKEN_ADDRESSES: Record<
  string,
  Partial<Record<PayoutCurrency, SupportedPayoutCurrency>>
> = {
  base: {
    [PayoutCurrency.USDC]: {
      contractAddress: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      decimals: 6,
    },
    [PayoutCurrency.USDT]: {
      contractAddress: '0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2',
      decimals: 6,
    },
  },
  bsc: {
    [PayoutCurrency.USDT]: {
      contractAddress: '0x55d398326f99059fF775485246999027B3197955',
      decimals: 18,
    },
    [PayoutCurrency.USDC]: {
      contractAddress: '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d',
      decimals: 18,
    },
  },
  solana: {
    [PayoutCurrency.USDC]: {
      contractAddress: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
      decimals: 6,
    },
    [PayoutCurrency.USDT]: {
      contractAddress: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
      decimals: 6,
    },
  },
  'base-testnet': {
    [PayoutCurrency.USDC]: {
      contractAddress: '0x7dCEd3bFcC97948a665BB665a5D7eEfdfce39C3A',
      decimals: 18,
    },
    [PayoutCurrency.USDT]: {
      contractAddress: '0x9d0C28036AC12d2150a23DE40Bc4A92f7Aa1A79E',
      decimals: 18,
    },
  },
  'solana-testnet': {
    [PayoutCurrency.USDC]: {
      contractAddress: 'CmBGSxKZtv22ZiVpKGMP1oMPZfc5rsgr3pEGBDRcjiAy',
      decimals: 6,
    },
    [PayoutCurrency.USDT]: {
      contractAddress: 'SPFPKg9zeE7ReqW3j9QU6p7XhPP8JDU5Dx4fgrTwVyF',
      decimals: 6,
    },
  },
  localhost: {
    [PayoutCurrency.USDT]: {
      contractAddress: '0x5FbDB2315678afecb367f032d93F642f64180aa3',
      decimals: 18,
    },
  },
};

const CHAIN_ALIASES: Record<string, keyof typeof STABLECOIN_TOKEN_ADDRESSES> = {
  '8453': 'base',
  base: 'base',
  basemainnet: 'base',
  'base-mainnet': 'base',
  '56': 'bsc',
  bsc: 'bsc',
  binance: 'bsc',
  binancesmartchain: 'bsc',
  'binance-smart-chain': 'bsc',
  '101': 'solana',
  solana: 'solana',
  '84532': 'base-testnet',
  basetestnet: 'base-testnet',
  'base-testnet': 'base-testnet',
  basesepolia: 'base-testnet',
  'base-sepolia': 'base-testnet',
  '1012': 'solana-testnet',
  solanatestnet: 'solana-testnet',
  'solana-testnet': 'solana-testnet',
  '31337': 'localhost',
  localhost: 'localhost',
};

const PAYOUT_CHAIN_IDS: Record<
  keyof typeof STABLECOIN_TOKEN_ADDRESSES,
  number
> = {
  base: 8453,
  bsc: 56,
  solana: 101,
  'base-testnet': 84532,
  'solana-testnet': 1012,
  localhost: 31337,
};

function normalizePayoutCurrency(value?: string): PayoutCurrency | undefined {
  if (!value) return undefined;
  const normalized = value.toLowerCase();
  if (normalized === 'usdc') return PayoutCurrency.USDC;
  if (normalized === 'usdt') return PayoutCurrency.USDT;
  return undefined;
}

function resolvePayoutCurrencyAddress(
  chain: string,
  currency?: PayoutCurrencyInput,
): string | undefined {
  const config = resolvePayoutCurrencyConfig(chain, currency);
  if (!config) return undefined;

  return config.contractAddress.startsWith('0x')
    ? getAddress(config.contractAddress)
    : config.contractAddress;
}

function resolvePayoutCurrencyConfig(
  chain: string,
  currency?: PayoutCurrencyInput,
): SupportedPayoutCurrency | undefined {
  const normalizedCurrency = normalizePayoutCurrency(currency);
  if (!normalizedCurrency) return undefined;

  const chainKey =
    CHAIN_ALIASES[chain.toLowerCase().replace(/\s+/g, '')] ||
    CHAIN_ALIASES[chain.toLowerCase()];
  const config = chainKey
    ? STABLECOIN_TOKEN_ADDRESSES[chainKey]?.[normalizedCurrency]
    : undefined;

  if (!config) {
    throw new Error(
      `payoutCurrency ${normalizedCurrency} is not supported on chain ${chain}`,
    );
  }

  return config;
}

function resolvePayoutCurrencyByToken(
  chain: string,
  token?: string,
): SupportedPayoutCurrency | undefined {
  if (!token) return undefined;
  const chainKey =
    CHAIN_ALIASES[chain.toLowerCase().replace(/\s+/g, '')] ||
    CHAIN_ALIASES[chain.toLowerCase()];
  if (!chainKey) return undefined;

  const normalizedToken = normalizeTokenAddress(token) || token;
  return Object.values(STABLECOIN_TOKEN_ADDRESSES[chainKey] || {}).find(
    (currency) => {
      if (!currency) return false;
      const normalizedAddress =
        normalizeTokenAddress(currency.contractAddress) ||
        currency.contractAddress;
      return normalizedAddress === normalizedToken;
    },
  );
}

function formatConfiguredToken(currency: SupportedPayoutCurrency): string {
  return currency.contractAddress.startsWith('0x')
    ? getAddress(currency.contractAddress)
    : currency.contractAddress;
}

function normalizeTokenValue(token?: string): string | undefined {
  return (
    normalizeTokenAddress(token) ||
    (typeof token === 'string' && token.length > 10 ? token : undefined)
  );
}

function resolvePaymentToken(
  chain: string,
  payment: Pick<PayoutPayment, 'token' | 'tokenSymbol'>,
  tokenFallback?: string,
): {
  token?: string;
  currency?: SupportedPayoutCurrency;
} {
  const symbol = payment.tokenSymbol || normalizePayoutCurrency(payment.token);
  if (symbol) {
    const currency = resolvePayoutCurrencyConfig(chain, symbol);
    if (!currency) return {};
    return {
      token: formatConfiguredToken(currency),
      currency,
    };
  }

  if (payment.token) {
    const token = normalizeTokenValue(payment.token);
    const currency = resolvePayoutCurrencyByToken(chain, token);
    if (!token || !currency) {
      const fallbackToken = normalizeTokenValue(tokenFallback);
      if (token && fallbackToken === token) {
        return { token };
      }

      throw new Error(
        `Payment token ${payment.token} is not supported on chain ${chain}`,
      );
    }

    return {
      token: formatConfiguredToken(currency),
      currency,
    };
  }

  const token = normalizeTokenValue(tokenFallback);
  const currency = resolvePayoutCurrencyByToken(chain, token);
  return {
    token: currency ? formatConfiguredToken(currency) : token,
    currency,
  };
}

function buildPayoutMetadata(
  input: CreatePayoutInput,
): Record<string, unknown> {
  const metadata = { ...(input.metadata || {}) };
  const payoutCurrencyConfig = resolvePayoutCurrencyConfig(
    input.chain,
    input.payoutCurrency,
  );

  if (payoutCurrencyConfig) {
    metadata.payoutCurrency = payoutCurrencyConfig.contractAddress.startsWith(
      '0x',
    )
      ? getAddress(payoutCurrencyConfig.contractAddress)
      : payoutCurrencyConfig.contractAddress;
    metadata.payoutCurrencyDecimals = payoutCurrencyConfig.decimals;
  }
  if (input.scheduleDate != null) {
    metadata.scheduledDate = input.scheduleDate;
  }
  if (input.lockDuration && metadata.lockDuration == null) {
    metadata.lockDuration = input.lockDuration;
  }
  if (input.type === 'Milestone') {
    metadata.commitmentType = 'milestone';
  }

  return metadata;
}

function resolvePayoutFundingTokenCandidate(
  payout?: PayoutRecord,
): string | undefined {
  if (!payout) return undefined;

  return (
    normalizeTokenAddress(payout.payoutToken) ||
    normalizeTokenAddress(payout.token) ||
    normalizeTokenAddress(payout.fundingToken) ||
    normalizeTokenAddress(payout.metadata?.payoutToken) ||
    normalizeTokenAddress(payout.metadata?.payoutCurrency) ||
    normalizeTokenAddress(payout.metadata?.fundingToken) ||
    normalizeTokenAddress(payout.payments?.[0]?.token)
  );
}

function resolveFundingToken(
  payout: PayoutRecord,
  options: PayoutFinalizeOptions,
): string {
  const linkedEscrow =
    typeof options.escrowBatch === 'object' ? options.escrowBatch : undefined;
  const token =
    normalizeTokenAddress(options.fundingToken) ||
    resolvePayoutFundingTokenCandidate(payout) ||
    resolvePayoutFundingTokenCandidate(linkedEscrow);

  if (!token) {
    throw new Error(
      'fundingToken must be provided as an address to finalize scheduled payouts',
    );
  }

  return token;
}

function normalizePaymentsForCreate(
  chain: string,
  payments?: PayoutPayment[],
  tokenFallback?: string,
  decimalsFallback?: number,
  expectedToken?: string,
): PayoutPayment[] | undefined {
  if (!payments) return undefined;
  const normalizedExpectedToken = normalizeTokenValue(expectedToken);

  return payments.map((payment) => {
    const { tokenSymbol: _tokenSymbol, ...rest } = payment;
    const resolved = resolvePaymentToken(chain, payment, tokenFallback);
    const normalizedPaymentToken = normalizeTokenValue(resolved.token);
    if (
      normalizedExpectedToken &&
      normalizedPaymentToken &&
      normalizedPaymentToken !== normalizedExpectedToken
    ) {
      throw new Error(
        'Payment token must match payoutCurrency when payoutCurrency is provided',
      );
    }

    return {
      ...rest,
      token: resolved.token,
      decimals:
        payment.decimals ?? resolved.currency?.decimals ?? decimalsFallback,
      amount:
        typeof payment.amount === 'string'
          ? Number(payment.amount)
          : payment.amount,
    };
  });
}

function resolvePayoutId(
  reference?: string | PayoutRecord,
): string | undefined {
  if (!reference) return undefined;
  return typeof reference === 'string' ? reference : reference.id;
}

function assertPayoutChain(chain: string): PayoutChain {
  const chainKey = CHAIN_ALIASES[chain.toLowerCase().replace(/\s+/g, '')] as
    | PayoutChain
    | undefined;
  if (!chainKey) {
    throw new Error(`Unsupported payout chain ${chain}`);
  }

  return chainKey;
}

function resolvePayoutChainId(
  chain: string,
  chainId?: number,
  context = 'payout finalization',
): number {
  if (chainId) return chainId;

  const chainKey = CHAIN_ALIASES[chain.toLowerCase().replace(/\s+/g, '')];
  const resolvedChainId = chainKey ? PAYOUT_CHAIN_IDS[chainKey] : undefined;
  if (!resolvedChainId) {
    throw new Error(`chainId is required for ${context}`);
  }

  return resolvedChainId;
}

/** Sum payment amounts in base units — the total to fund (= the on-chain claim total). */
function sumPaymentBaseUnits(payments: PayoutPayment[]): bigint {
  return payments.reduce((sum, payment) => {
    if (payment.decimals === undefined) {
      throw new Error('Payment decimals are required to total the funding amount');
    }
    return sum + parseUnits(payment.amount.toString(), payment.decimals);
  }, 0n);
}

/** Normalize payments into the `batchPay` payout tuples (base-unit amounts), matching the instant batch hash. */
function buildInstantFundingPayouts(
  payments: PayoutPayment[],
): InstantFundingPayout[] {
  return payments.map((payment) => {
    if (payment.decimals === undefined) {
      throw new Error('Payment decimals are required to build instant funding payouts');
    }
    if (!payment.token) {
      throw new Error('Payment token is required to build instant funding payouts');
    }
    return {
      receiver: normalizeHexAddress(payment.receiver),
      amount: parseUnits(payment.amount.toString(), payment.decimals),
      token: normalizeHexAddress(payment.token),
      memo: payment.memo || '',
    };
  });
}

function normalizePaymentsForSigning(
  payments: PayoutPayment[],
  chain: string,
  tokenFallback?: string,
): PayoutPayment[] {
  const tokenDecimals = resolvePayoutCurrencyByToken(
    chain,
    tokenFallback,
  )?.decimals;
  return payments.map((payment) => {
    const { tokenSymbol: _tokenSymbol, ...rest } = payment;
    const resolved = resolvePaymentToken(chain, payment, tokenFallback);
    const decimals =
      payment.decimals ?? resolved.currency?.decimals ?? tokenDecimals;

    return {
      ...rest,
      token: resolved.token,
      decimals,
    };
  });
}

export class PviumPayoutService {
  private readonly consentHost: string;
  private readonly clientId?: string;
  private settingsPromise?: Promise<PviumSettings | undefined>;

  constructor(
    private readonly http: PviumHttpClient,
    config: PviumSdkConfig,
  ) {
    this.consentHost = resolvePviumConsentHost(config);
    this.clientId = config.clientId;
  }

  /**
   * Fetch (and cache) the public platform settings — contract addresses, networks — from
   * `/settings`. Best-effort: returns `undefined` if the request fails so funding-transaction
   * building can degrade to URL-only without throwing.
   */
  private async getSettings(
    requestOptions?: RequestOptions,
  ): Promise<PviumSettings | undefined> {
    if (!this.settingsPromise) {
      this.settingsPromise = (async () => {
        try {
          const response = await this.http.request({
            method: 'GET',
            path: '/settings',
            options: requestOptions,
          });
          const body = await this.http.parseResponseBody<{
            data?: PviumSettings;
          }>(response);
          return body?.data;
        } catch {
          return undefined;
        }
      })();
    }
    return this.settingsPromise;
  }

  /**
   * Resolve the on-chain funding contract addresses for a chain from platform settings: the
   * UniversalDexRouter (funding entry point) and the Merkle / Escrow payout contracts it forwards
   * into. Returns `undefined` when settings are unavailable or the chain is not configured.
   */
  async resolveFundingContracts(
    chain: string,
    requestOptions?: RequestOptions,
  ): Promise<PayoutFundingContracts | undefined> {
    const settings = await this.getSettings(requestOptions);
    const contracts = settings?.contracts;
    if (!contracts) return undefined;

    const chainKey = resolveSettingsChainKey(chain);
    const routers = contracts.swapContractsV2?.[chainKey];
    const router = Array.isArray(routers) ? routers[0] : undefined;
    if (!router) return undefined;

    return {
      router,
      merkleBatchPayout: contracts.merkleContracts?.[router]?.current,
      escrowBatchPayout: contracts.escrowContracts?.[router]?.current,
    };
  }

  /**
   * Build the unsigned on-chain funding transaction for a finalized payout — the automatable
   * alternative to the funding URL. The funder signs and broadcasts it with their own wallet
   * (the SDK has no provider). This is the single construction `finalize` reuses, and is intended
   * to become the source of truth the web app funding flow calls too.
   *
   * Contract addresses (`routerAddress`, `payoutContractAddress`) are derived from platform
   * settings when a `chain` is given and they are not passed explicitly.
   */
  async createFundingTransaction(
    params: BuildPayoutFundingTransactionParams & {
      chain?: string;
      requestOptions?: RequestOptions;
    },
  ): Promise<FundingTransactionBundle> {
    const { chain, requestOptions, ...rest } = params;
    let routerAddress = rest.routerAddress;
    let payoutContractAddress = rest.payoutContractAddress;

    if ((!routerAddress || !payoutContractAddress) && chain) {
      const contracts = await this.resolveFundingContracts(
        chain,
        requestOptions,
      );
      if (contracts) {
        routerAddress = routerAddress || contracts.router;
        if (!payoutContractAddress) {
          payoutContractAddress =
            rest.payoutType === 'Scheduled'
              ? contracts.merkleBatchPayout
              : contracts.escrowBatchPayout;
        }
      }
    }

    if (!routerAddress) {
      throw new Error(
        'routerAddress is required and could not be resolved from settings for this chain',
      );
    }

    return buildPayoutFundingTransaction({
      ...rest,
      routerAddress,
      payoutContractAddress,
    });
  }

  /**
   * List the authenticated payee's claimable batch payouts (`GET /v1/batch-payments/claims`). Each
   * row carries everything a claim needs: `contractBatchId`/`escrowBatchId`, `merkleBatchContract`,
   * and per-payment `receiver`/`amount`/`decimals`/`claimDate`/`memo`/`merkleProof` (plus, for
   * escrow, the nested `scheduledBatch` with `merkleRoot`/`fundingSignature`/`payoutAuth`). Feed a
   * row into `claim(...)`. (Served to the payee's identity; see the API auth requirements.)
   */
  async listClaims(
    query: { page?: number; perPage?: number; claimStatus?: string } = {},
    options?: RequestOptions,
  ): Promise<PayoutApiResponse<PayoutClaimRow[]>> {
    const response = await this.http.request({
      method: 'GET',
      path: '/v1/batch-payments/claims',
      query: { ...query },
      options,
    });
    return this.parse<PayoutApiResponse<PayoutClaimRow[]>>(response);
  }

  /**
   * Build a claim bundle straight from a `listClaims` row — no hand-mapping. Picks the receiver's
   * payment (defaults to the row's single unclaimed one; pass `receiver` when a row has several),
   * maps it with `payoutClaimParamsFromRow`, and resolves the router/contract from the chain. Returns
   * the `TransactionBundle` whose `.send(signer)` broadcasts the claim.
   */
  async claimFromRow(
    row: PayoutClaimRow,
    options: { receiver?: string; requestOptions?: RequestOptions } = {},
  ): Promise<PayoutClaimBundle> {
    return this.claim({
      ...payoutClaimParamsFromRow(row, options.receiver),
      requestOptions: options.requestOptions,
    });
  }

  /**
   * Build the unsigned transaction to claim a funded batch-payout leaf — see
   * `buildPayoutClaimTransaction`. Resolves the router (and the Merkle/Escrow payout contract) from
   * platform settings when a `chain` is given and they aren't passed explicitly. Returns a
   * `TransactionBundle` whose `.send(signer)` broadcasts the claim; funds go to `receiver`.
   */
  async claim(
    params: Omit<BuildPayoutClaimTransactionParams, 'routerAddress'> & {
      /** UniversalDexRouter address; resolved from `chain` settings when omitted. */
      routerAddress?: string;
      chain?: string;
      requestOptions?: RequestOptions;
    },
  ): Promise<PayoutClaimBundle> {
    const { chain, requestOptions, ...rest } = params;
    let routerAddress = rest.routerAddress;
    let merkleBatchPayout = rest.merkleBatchPayout;
    let escrowBatchPayout = rest.escrowBatchPayout;
    const isEscrow =
      rest.type === 'Escrow' ||
      rest.type === 'Pool' ||
      Boolean(escrowBatchPayout);

    if ((!routerAddress || (isEscrow ? !escrowBatchPayout : !merkleBatchPayout)) && chain) {
      const contracts = await this.resolveFundingContracts(chain, requestOptions);
      if (contracts) {
        routerAddress = routerAddress || contracts.router;
        if (isEscrow) {
          escrowBatchPayout = escrowBatchPayout || contracts.escrowBatchPayout;
        } else {
          merkleBatchPayout = merkleBatchPayout || contracts.merkleBatchPayout;
        }
      }
    }

    if (!routerAddress) {
      throw new Error(
        'routerAddress is required and could not be resolved from settings for this chain',
      );
    }

    return buildPayoutClaimTransaction({
      ...rest,
      routerAddress,
      merkleBatchPayout,
      escrowBatchPayout,
    });
  }

  /**
   * Integrity snapshot over a payment array — see `computePayoutSnapshotHash`. The single
   * implementation; `PayoutIntent.snapshotHash()` delegates here for its own payments.
   */
  snapshotHash(payments: readonly PayoutPayment[] | undefined): HexString {
    return computePayoutSnapshotHash(payments);
  }

  async authorizeSigningKey(
    batchHash: HexString,
    signingKey: string,
    networkType: PayoutSigningKeyNetworkType,
    authorizationData: PayoutSigningKeyAuthorizationData,
    signer: PayoutSigningKeySignerInput,
  ): Promise<PayoutSigningKeyAuthorization> {
    if (networkType !== 'ethereum' && networkType !== 'solana') {
      throw new Error('networkType must be ethereum or solana');
    }

    const { normalizedInput, authMessageHash } =
      computeSigningKeyAuthorizationHash({
        batchHash,
        signingKey: signingKey,
        transactionMax: authorizationData.transactionMax,
        totalMax: authorizationData.totalMax,
        expiration: authorizationData.expiration,
        timestamp: authorizationData.timestamp ?? Math.floor(Date.now() / 1000),
      });
    const signature = await signSigningKeyAuthorizationDigest(
      signer,
      authMessageHash,
    );

    return {
      batchHash,
      signingKey: normalizedInput.signingKey,
      networkType,
      transactionMax: normalizedInput.transactionMax,
      totalMax: normalizedInput.totalMax,
      expiration: normalizedInput.expiration,
      timestamp: normalizedInput.timestamp,
      authMessageHash,
      signature,
    };
  }

  async create(
    input: CreatePayoutInput,
    options?: RequestOptions,
  ): Promise<PayoutIntent> {
    const mapped = mapPayoutType(input.type);
    const escrowBatchId = resolvePayoutId(input.escrowBatch);
    const metadata = buildPayoutMetadata(input);
    const payments = resolveCreatePaymentReceivers(input.payments, input.chain);
    const tokenFallback = String(
      normalizeTokenAddress(metadata.payoutToken) ||
        normalizeTokenAddress(metadata.payoutCurrency) ||
        normalizeTokenAddress(metadata.fundingToken) ||
        metadata.payoutCurrency ||
        metadata.fundingToken ||
        '',
    );
    const decimalsFallback =
      typeof metadata.payoutCurrencyDecimals === 'number'
        ? metadata.payoutCurrencyDecimals
        : resolvePayoutCurrencyByToken(input.chain, tokenFallback)?.decimals;

    const response = await this.http.request({
      method: 'POST',
      path: '/v1/batch-payments',
      body: {
        id: input.id,
        chain: input.chain,
        nonce: input.nonce || createPayoutNonce(),
        paymentType: mapped.paymentType,
        isCommitment: mapped.isCommitment,
        escrowBatch: escrowBatchId,
        payments: normalizePaymentsForCreate(
          input.chain,
          payments,
          tokenFallback,
          decimalsFallback,
          input.payoutCurrency ? tokenFallback : undefined,
        ),
        lockDuration: input.lockDuration,
        label: input.label || input.name,
        name: input.name,
        description: input.description,
        complianceMode: input.complianceMode || 'Open',
        metadata,
      },
      options,
    });

    return this.wrapPayoutResponse(
      await this.parse<PayoutApiResponse<PayoutRecord>>(response),
    );
  }

  async createFinalized(
    input: CreatePayoutInput,
    signer: PayoutSignerInput,
    options: PayoutFinalizeOptions = {},
    requestOptions?: RequestOptions,
  ): Promise<PayoutFinalization> {
    if (!input.id) {
      throw new Error('id is required to create finalized payouts');
    }

    const mapped = mapPayoutType(input.type);
    if (mapped.paymentType !== 'Scheduled' && !mapped.isCommitment) {
      throw new Error('createFinalized currently supports scheduled payouts');
    }

    const escrowBatchId = resolvePayoutId(input.escrowBatch);
    const metadata = buildPayoutMetadata(input);
    const tokenFallback =
      normalizeTokenAddress(metadata.payoutToken) ||
      normalizeTokenAddress(metadata.payoutCurrency) ||
      normalizeTokenAddress(metadata.fundingToken) ||
      (typeof metadata.payoutCurrency === 'string'
        ? metadata.payoutCurrency
        : undefined) ||
      (typeof metadata.fundingToken === 'string'
        ? metadata.fundingToken
        : undefined);
    const decimalsFallback =
      typeof metadata.payoutCurrencyDecimals === 'number'
        ? metadata.payoutCurrencyDecimals
        : resolvePayoutCurrencyByToken(input.chain, tokenFallback)?.decimals;
    const resolvedInputPayments = resolveCreatePaymentReceivers(
      input.payments,
      input.chain,
    );
    const payments = normalizePaymentsForCreate(
      input.chain,
      resolvedInputPayments,
      tokenFallback,
      decimalsFallback,
      input.payoutCurrency ? tokenFallback : undefined,
    );
    const payout: PayoutRecord = {
      id: input.id,
      chain: input.chain,
      nonce: input.nonce || createPayoutNonce(),
      paymentType: mapped.paymentType,
      isCommitment: mapped.isCommitment,
      complianceMode: input.complianceMode || 'Open',
      escrowBatch: escrowBatchId,
      metadata,
      payments,
    };

    const finalized = await this.buildScheduledFinalizePayload(
      payout,
      signer,
      options,
      requestOptions,
    );

    const response = await this.http.request({
      method: 'POST',
      path: '/v1/batch-payments',
      body: {
        id: input.id,
        chain: input.chain,
        nonce: payout.nonce,
        paymentType: mapped.paymentType,
        isCommitment: mapped.isCommitment,
        escrowBatch: escrowBatchId,
        payments: normalizePaymentsForCreate(
          input.chain,
          payments,
          finalized.fundingToken,
          resolvePayoutCurrencyByToken(input.chain, finalized.fundingToken)
            ?.decimals,
          input.payoutCurrency ? finalized.fundingToken : undefined,
        ),
        label: input.label || input.name,
        name: input.name,
        description: input.description,
        complianceMode: input.complianceMode || 'Open',
        metadata,
        ...finalized.updatePayload,
      },
      options: requestOptions,
    });

    const created = await this.parse<PayoutApiResponse<PayoutRecord>>(response);
    const identifier = created.data.merkleRoot || finalized.merkleRoot;

    let fundingTransaction: FundingTransactionBundle | undefined;
    if (finalized.fundingTxParams) {
      try {
        fundingTransaction = await this.createFundingTransaction({
          ...finalized.fundingTxParams,
          requestOptions,
        });
      } catch {
        fundingTransaction = undefined;
      }
    }

    return this.wrapFinalizationResponse({
      meta: created.meta,
      data: {
        payout: created.data,
        fundingUrl: identifier
          ? `${this.consentHost}/batch/${identifier}`
          : undefined,
        fundingTransaction,
        batchDataHash: finalized.batchDataHash,
        batchHash: finalized.batchHash,
        merkleRoot: finalized.merkleRoot,
        proofs: finalized.proofs,
        escrowClaim: finalized.escrowClaim,
      },
    });
  }

  async list(
    query?: PayoutListQuery,
    options?: RequestOptions,
  ): Promise<PayoutApiResponse<PayoutRecord[]>> {
    const response = await this.http.request({
      method: 'GET',
      path: '/v1/batch-payments',
      query: query ? { ...query } : undefined,
      options,
    });

    return this.parse<PayoutApiResponse<PayoutRecord[]>>(response);
  }

  async get(payoutId: string, options?: RequestOptions): Promise<PayoutIntent> {
    const response = await this.http.request({
      method: 'GET',
      path: `/v1/batch-payments/${encodeURIComponent(payoutId)}`,
      options,
    });

    return this.wrapPayoutResponse(
      await this.parse<PayoutApiResponse<PayoutRecord>>(response),
    );
  }

  async addPayments(
    payout: string | PayoutRecord,
    input: AddPayoutPaymentsInput | PayoutPayment[],
    options?: RequestOptions,
  ): Promise<PayoutIntent | PayoutFinalization> {
    const payments = Array.isArray(input) ? input : input.payments;
    const requestOptions =
      !Array.isArray(input) && input.requestOptions
        ? input.requestOptions
        : options;

    if (typeof payout !== 'string' && IsPoolPayoutType(payout.paymentType)) {
      const signer = Array.isArray(input) ? undefined : input.signer;
      if (!signer) {
        throw new Error(
          'A signer or private key is required to add payments to pool payouts',
        );
      }

      return this.addEscrowPayees(
        payout,
        payments,
        signer,
        Array.isArray(input) ? {} : input.finalizeOptions || {},
        requestOptions,
      );
    }

    const payoutId = typeof payout === 'string' ? payout : payout.id;
    const response = await this.http.request({
      method: 'POST',
      path: `/v1/batch-payments/${encodeURIComponent(payoutId)}/payments`,
      body: {
        payments: normalizePaymentsForCreate(
          typeof payout === 'string' ? '' : payout.chain,
          payments,
        ),
      },
      options: requestOptions,
    });

    return this.wrapPayoutResponse(
      await this.parse<PayoutApiResponse<PayoutRecord>>(response),
    );
  }

  private async addEscrowPayees(
    escrowBatch: string | PayoutRecord,
    payments: PayoutPayment[],
    signer: PayoutSignerInput,
    options: PayoutFinalizeOptions & {
      id?: string;
      name?: string;
      description?: string;
      metadata?: Record<string, unknown>;
    } = {},
    requestOptions?: RequestOptions,
  ): Promise<PayoutFinalization> {
    const escrowPayout =
      typeof escrowBatch === 'string'
        ? (await this.get(escrowBatch, requestOptions)).data
        : escrowBatch;

    if (!IsPoolPayoutType(escrowPayout.paymentType)) {
      throw new Error('addEscrowPayees requires a pool payout');
    }
    if (!escrowPayout.batchHash) {
      throw new Error('Payout pool must be finalized before adding payees');
    }
    if (escrowPayout.status && escrowPayout.status !== 'funded') {
      throw new Error('Payout pool must be funded before adding payees');
    }
    if (!payments.length) {
      throw new Error('At least one payee is required');
    }

    const claimDate = options.claimDate || Math.floor(Date.now() / 1000);
    const fundingToken =
      normalizeTokenAddress(options.fundingToken) ||
      resolvePayoutFundingTokenCandidate(escrowPayout);
    const scheduledPayments = payments.map((payment) => ({
      ...payment,
      token: normalizeTokenAddress(payment.token) || fundingToken,
      claimDate: payment.claimDate || claimDate,
    }));

    return this.createFinalized(
      {
        id: options.id || createPayoutId(),
        type: PayoutType.Scheduled,
        chain: assertPayoutChain(options.chain || escrowPayout.chain),
        name:
          options.name ||
          `${String(escrowPayout.name || 'Payout Pool')} Payees`,
        description: options.description,
        complianceMode:
          options.complianceMode || escrowPayout.complianceMode || 'Open',
        escrowBatch: escrowPayout,
        payments: scheduledPayments,
        metadata: {
          ...(options.metadata || {}),
          payoutCurrency:
            (options.metadata || {}).payoutCurrency ?? fundingToken,
          escrowBatch: escrowPayout.id,
          escrowBatchHash: escrowPayout.batchHash,
          scheduledDate: claimDate,
        },
      },
      signer,
      {
        ...options,
        clientId: options.clientId || escrowPayout.app?.clientId,
        chain: options.chain || escrowPayout.chain,
        escrowBatch: escrowPayout,
        fundingToken,
        payments: scheduledPayments,
        claimDate,
      },
      requestOptions,
    );
  }

  async addRecipients(
    payoutId: string,
    input: AddPayoutRecipientsInput | PayoutRecipient[],
    options?: RequestOptions,
  ): Promise<PayoutApiResponse<AddPayoutRecipientsResult>> {
    const recipients = Array.isArray(input) ? input : input.recipients;
    const response = await this.http.request({
      method: 'POST',
      path: `/v1/batch-payments/${encodeURIComponent(payoutId)}/open-payees`,
      body: { recipients },
      options,
    });

    return this.parse<PayoutApiResponse<AddPayoutRecipientsResult>>(response);
  }

  /** Read-only batch-scoped compliance snapshot. Does not add recipients. */
  async isPayable(
    payoutId: string,
    identities: PayoutPayabilityIdentity[],
    options?: RequestOptions,
  ): Promise<PayoutApiResponse<PayoutPayabilityResult>> {
    const response = await this.http.request({
      method: 'POST',
      path: `/v1/batch-payments/${encodeURIComponent(payoutId)}/is-payable`,
      body: { identities },
      options,
    });
    return this.parse<PayoutApiResponse<PayoutPayabilityResult>>(response);
  }

  /**
   * Fetch the full attestation behind a summary from `resolveRecipients` (or by its publicId).
   * Follows the summary's `url` (the proof endpoint). The result is exactly what `verifyIdentity`
   * from `@pvium/p2id-verifier` takes as `attestation`; `identityType` is canonical (e.g. 'github'):
   *
   *   const attestation = await payout.getAttestation(recipient.attestation);
   *   const result = await verifyIdentity({ attestation, signer: AttestationSigner.Production,
   *     identityType: attestation.identityType, identityValue: recipient.identityValue });
   */
  async getAttestation(
    summaryOrId: PayoutRecipientAttestation | string,
    options?: RequestOptions,
  ): Promise<PayoutAttestation> {
    let path: string;
    let publicId: string;
    if (typeof summaryOrId === 'string') {
      publicId = summaryOrId;
      path = `/proofs/${encodeURIComponent(publicId)}`;
    } else {
      publicId = summaryOrId.publicId;
      // The attestation summary carries the full proof URL; use its path so we hit the same route.
      try {
        path = new URL(summaryOrId.url).pathname;
      } catch {
        path = `/proofs/${encodeURIComponent(publicId)}`;
      }
    }
    const response = await this.http.request({ method: 'GET', path, options });
    const parsed = await this.parse<PayoutApiResponse<{ attestation?: PayoutAttestation; status?: string }>>(response);
    const attestation = parsed?.data?.attestation;
    if (!attestation) {
      throw new Error(`attestation ${publicId} is not available (status: ${parsed?.data?.status ?? 'unknown'})`);
    }
    return attestation;
  }

  async resolveRecipients(
    payoutId: string,
    input: ResolvePayoutRecipientsInput | ResolvePayoutRecipient[],
    options?: RequestOptions,
  ): Promise<PayoutApiResponse<ResolvePayoutRecipientsResult>> {
    const recipients = Array.isArray(input) ? input : input.recipients;
    const response = await this.http.request({
      method: 'POST',
      path: `/v1/batch-payments/${encodeURIComponent(payoutId)}/resolve-recipients`,
      body: { recipients },
      options,
    });

    return this.parse<PayoutApiResponse<ResolvePayoutRecipientsResult>>(
      response,
    );
  }

  async removePayments(
    payoutId: string,
    input: RemovePayoutPaymentsInput | Array<number | string>,
    options?: RequestOptions,
  ): Promise<PayoutApiResponse<undefined>> {
    const paymentIds = Array.isArray(input) ? input : input.paymentIds;
    const response = await this.http.request({
      method: 'DELETE',
      path: `/v1/batch-payments/${encodeURIComponent(payoutId)}/payments`,
      body: { paymentIds: paymentIds.map((id) => Number(id)) },
      options,
    });

    return this.parse<PayoutApiResponse<undefined>>(response);
  }

  async deletePayment(
    payoutId: string,
    paymentId: number | string,
    options?: RequestOptions,
  ): Promise<PayoutApiResponse<undefined>> {
    return this.removePayments(payoutId, [paymentId], options);
  }

  async updatePayment(
    payoutId: string,
    paymentId: number | string,
    input: UpdatePayoutPaymentInput,
    options?: RequestOptions,
  ): Promise<PayoutApiResponse<unknown>> {
    const response = await this.http.request({
      method: 'PATCH',
      path: `/v1/batch-payments/${encodeURIComponent(payoutId)}/payments/${encodeURIComponent(String(paymentId))}`,
      body: input,
      options,
    });

    return this.parse<PayoutApiResponse<unknown>>(response);
  }

  async editPayment(
    payoutId: string,
    paymentId: number | string,
    input: UpdatePayoutPaymentInput,
    options?: RequestOptions,
  ): Promise<PayoutApiResponse<unknown>> {
    return this.updatePayment(payoutId, paymentId, input, options);
  }

  async revokeInvite(
    payoutId: string,
    inviteId: string,
    options?: RequestOptions,
  ): Promise<PayoutApiResponse<undefined>> {
    const response = await this.http.request({
      method: 'DELETE',
      path: `/v1/batch-payments/${encodeURIComponent(payoutId)}/invites/${encodeURIComponent(inviteId)}`,
      options,
    });

    return this.parse<PayoutApiResponse<undefined>>(response);
  }

  async revokeInviteRoot(
    payoutId: string,
    inviteRootId: string,
    options?: RequestOptions,
  ): Promise<PayoutApiResponse<undefined>> {
    const response = await this.http.request({
      method: 'DELETE',
      path: `/v1/batch-payments/${encodeURIComponent(payoutId)}/invite-roots/${encodeURIComponent(inviteRootId)}`,
      options,
    });

    return this.parse<PayoutApiResponse<undefined>>(response);
  }

  async delete(
    payoutId: string,
    options?: RequestOptions,
  ): Promise<PayoutApiResponse<undefined>> {
    const response = await this.http.request({
      method: 'DELETE',
      path: `/v1/batch-payments/${encodeURIComponent(payoutId)}`,
      options,
    });

    return this.parse<PayoutApiResponse<undefined>>(response);
  }

  async listInvites(
    payoutId: string,
    options?: RequestOptions,
  ): Promise<PayoutApiResponse<unknown[]>> {
    const response = await this.http.request({
      method: 'GET',
      path: `/v1/batch-payments/${encodeURIComponent(payoutId)}/invites`,
      options,
    });

    return this.parse<PayoutApiResponse<unknown[]>>(response);
  }

  async listPayments(
    payoutId: string,
    query?: PayoutPaymentsListQuery,
    options?: RequestOptions,
  ): Promise<PayoutApiResponse<unknown[]>> {
    const response = await this.http.request({
      method: 'GET',
      path: `/v1/batch-payments/${encodeURIComponent(payoutId)}/payments`,
      query: query ? { ...query } : undefined,
      options,
    });

    return this.parse<PayoutApiResponse<unknown[]>>(response);
  }

  private async buildScheduledFinalizePayload(
    payout: PayoutRecord,
    signer: PayoutSignerInput,
    options: PayoutFinalizeOptions,
    requestOptions?: RequestOptions,
  ): Promise<{
    updatePayload: Record<string, unknown>;
    batchDataHash: HexString;
    batchHash: HexString;
    merkleRoot: HexString;
    fundingToken: string;
    proofs: Array<{ receiver: string; proof: string[] }>;
    escrowClaim?: PayoutEscrowClaimData;
    fundingTxParams?: BuildPayoutFundingTransactionParams & { chain?: string };
  }> {
    const payoutId = payout.id;
    const timestamp = options.timestamp || Math.floor(Date.now() / 1000);
    let signerAddress = await resolveSignerAddress(
      signer,
      options.signerAddress,
    );
    const complianceMode =
      options.complianceMode || payout.complianceMode || 'Open';
    const clientId = resolveClientId(payout, options.clientId || this.clientId);
    const chain = options.chain || payout.chain || '';
    const chainId = resolvePayoutChainId(
      chain,
      options.chainId,
      'scheduled payout finalization',
    );
    const gracePeriod =
      options.gracePeriod ?? Number(payout.metadata?.gracePeriod || 0);
    const disapprovalDeadline =
      options.disapprovalDeadline ??
      Number(payout.metadata?.disapprovalDeadline || 0);
    const fundingToken = resolveFundingToken(payout, options);
    const payments = normalizePaymentsForSigning(
      options.payments || getPayoutPayments(payout),
      chain,
      fundingToken,
    );
    const batchHash = computeScheduledPayoutHash({
      payoutId,
      fundingToken,
      gracePeriod,
      disapprovalDeadline,
      timestamp,
      chainId,
    });

    const backendMessage = `PVIUM_SIGNED_SCHEDULE:${clientId}:${batchHash}:${complianceMode}:${timestamp}`;
    const backendSignature = await signPayoutFinalizeMessage(
      signer,
      backendMessage,
      chain,
    );
    signerAddress = requireSignerAddress(
      signerAddress || backendSignature.signerAddress,
      'Scheduled payout finalization',
    );

    const merkle = generateMerkleTreeForPayout(
      batchHash,
      payments,
      options.claimDate ||
        Number(
          payout.metadata?.scheduledDate || payout.metadata?.claimableDate || 0,
        ),
    );
    const merkleRoot = merkle.merkleRoot;
    const batchDataHash = keccak256(
      solidityPacked(
        ['bytes32', 'bytes32', 'address'],
        [batchHash, merkleRoot, signerAddress],
      ),
    ) as HexString;

    const proofs = merkle.proofs.map((proof) => ({
      receiver: proof.receiver,
      proof: proof.proof,
    }));
    const updatePayload: Record<string, unknown> = {
      signer: signerAddress,
      batchSignature: `${timestamp}:${signerAddress}:${backendSignature.signature}`,
      batchHash,
      merkleRoot,
      batchDataHash,
      proofs,
      gracePeriod,
      disapprovalDeadline,
    };

    let fundingTxParams:
      | (BuildPayoutFundingTransactionParams & { chain?: string })
      | undefined;
    let escrowClaim: PayoutEscrowClaimData | undefined;

    if (!chain.toLowerCase().includes('solana')) {
      let fundingDigest = batchDataHash;
      let escrowBatchHash: HexString | undefined;
      const linkedEscrow =
        options.escrowBatch ||
        payout.escrowBatch ||
        (typeof payout.metadata?.escrowBatch === 'string'
          ? payout.metadata.escrowBatch
          : undefined);

      if (linkedEscrow) {
        const escrowPayout =
          typeof linkedEscrow === 'string'
            ? (await this.get(linkedEscrow, requestOptions)).data
            : linkedEscrow;

        if (!escrowPayout.batchHash) {
          throw new Error(
            'Linked payout pool must be finalized before finalizing scheduled payouts',
          );
        }

        escrowBatchHash = escrowPayout.batchHash as HexString;
        fundingDigest = computeEscrowScheduledFundingDigest({
          escrowBatchHash,
          merkleRoot,
        });
      }

      const fundingSignature = await signFundingDigest(signer, fundingDigest);
      updatePayload.fundingSignature = fundingSignature;

      if (escrowBatchHash) {
        escrowClaim = buildEscrowClaimData({
          escrowBatchHash,
          scheduledBatchHash: batchHash,
          merkleRoot,
          signerAddress,
          rootSignature: fundingSignature,
        });
      }

      if (!linkedEscrow) {
        try {
          fundingTxParams = {
            payoutType: 'Scheduled',
            chain,
            chainId,
            routerAddress: '',
            fundingToken,
            fundingAmount: sumPaymentBaseUnits(payments),
            externalBatchId: getPayoutIdBytes32(payoutId),
            timestamp,
            signer: signerAddress,
            withdrawalWallet: signerAddress,
            merkleRoot,
            gracePeriod,
            disapprovalDeadline,
            signature: fundingSignature,
          };
        } catch {
          fundingTxParams = undefined;
        }
      }
    }

    return {
      updatePayload,
      batchDataHash,
      batchHash,
      merkleRoot,
      fundingToken,
      proofs,
      escrowClaim,
      fundingTxParams,
    };
  }

  async finalize(
    payoutInput: PayoutReference,
    signer: PayoutSignerInput,
    options: PayoutFinalizeOptions = {},
    requestOptions?: RequestOptions,
  ): Promise<PayoutFinalization> {
    const payout =
      typeof payoutInput === 'string'
        ? (await this.get(payoutInput, requestOptions)).data
        : payoutInput;
    const payoutId = payout.id;
    const timestamp = options.timestamp || Math.floor(Date.now() / 1000);
    let signerAddress = await resolveSignerAddress(
      signer,
      options.signerAddress,
    );
    const complianceMode =
      options.complianceMode || payout.complianceMode || 'Open';
    const clientId = resolveClientId(payout, options.clientId || this.clientId);
    const chain = options.chain || payout.chain || '';

    const updatePayload: Record<string, unknown> = {};

    let batchDataHash: HexString;
    let batchHash: HexString | undefined;
    let merkleRoot: HexString | undefined;
    let proofs: Array<{ receiver: string; proof: string[] }> | undefined;
    let escrowClaim: PayoutEscrowClaimData | undefined;
    // Collected per payout type, then used after the PATCH to build the signable funding tx.
    let fundingTxParams:
      | (BuildPayoutFundingTransactionParams & { chain?: string })
      | undefined;

    if (payout.paymentType === 'Scheduled' || payout.isCommitment) {
      const chainId = resolvePayoutChainId(
        chain,
        options.chainId,
        'scheduled payout finalization',
      );

      const gracePeriod =
        options.gracePeriod ?? Number(payout.metadata?.gracePeriod || 0);
      const disapprovalDeadline =
        options.disapprovalDeadline ??
        Number(payout.metadata?.disapprovalDeadline || 0);
      const fundingToken = resolveFundingToken(payout, options);
      const payments = normalizePaymentsForSigning(
        options.payments || getPayoutPayments(payout),
        chain,
        fundingToken,
      );
      batchHash = computeScheduledPayoutHash({
        payoutId,
        fundingToken,
        gracePeriod,
        disapprovalDeadline,
        timestamp,
        chainId,
      });

      const backendMessage = `PVIUM_SIGNED_SCHEDULE:${clientId}:${batchHash}:${complianceMode}:${timestamp}`;
      const backendSignature = await signPayoutFinalizeMessage(
        signer,
        backendMessage,
        chain,
      );
      signerAddress = requireSignerAddress(
        signerAddress || backendSignature.signerAddress,
        'Scheduled payout finalization',
      );

      const merkle = generateMerkleTreeForPayout(
        batchHash,
        payments,
        options.claimDate ||
          Number(
            payout.metadata?.scheduledDate ||
              payout.metadata?.claimableDate ||
              0,
          ),
      );
      merkleRoot = merkle.merkleRoot;
      batchDataHash = keccak256(
        solidityPacked(
          ['bytes32', 'bytes32', 'address'],
          [batchHash, merkleRoot, signerAddress],
        ),
      ) as HexString;

      updatePayload.signer = signerAddress;
      updatePayload.batchSignature = `${timestamp}:${signerAddress}:${backendSignature.signature}`;
      updatePayload.batchHash = batchHash;
      updatePayload.merkleRoot = merkleRoot;
      updatePayload.batchDataHash = batchDataHash;
      proofs = merkle.proofs.map((proof) => ({
        receiver: proof.receiver,
        proof: proof.proof,
      }));
      updatePayload.proofs = proofs;
      updatePayload.gracePeriod = gracePeriod;
      updatePayload.disapprovalDeadline = disapprovalDeadline;

      if (!chain.toLowerCase().includes('solana')) {
        let fundingDigest = batchDataHash;
        let escrowBatchHash: HexString | undefined;

        const linkedEscrow =
          options.escrowBatch ||
          payout.escrowBatch ||
          (typeof payout.metadata?.escrowBatch === 'string'
            ? payout.metadata.escrowBatch
            : undefined);

        if (linkedEscrow) {
          const escrowPayout =
            typeof linkedEscrow === 'string'
              ? (await this.get(linkedEscrow, requestOptions)).data
              : linkedEscrow;

          if (!escrowPayout.batchHash) {
            throw new Error(
              'Linked payout pool must be finalized before finalizing scheduled payouts',
            );
          }

          escrowBatchHash = escrowPayout.batchHash as HexString;
          fundingDigest = computeEscrowScheduledFundingDigest({
            escrowBatchHash,
            merkleRoot,
          });
        }

        const fundingSignature = await signFundingDigest(signer, fundingDigest);
        updatePayload.fundingSignature = fundingSignature;

        // When the batch is funded through a linked pool, finalize already produced the escrow
        // claim's root signature — surface the full claim payload so a funder can claim-on-behalf.
        if (escrowBatchHash) {
          escrowClaim = buildEscrowClaimData({
            escrowBatchHash,
            scheduledBatchHash: batchHash as HexString,
            merkleRoot,
            signerAddress,
            rootSignature: fundingSignature,
          });
        }

        // Direct ERC-20 funding of a merkle batch. A linked escrow pool funds the batch through a
        // different path, so leave the funding tx unbuilt (URL-only) in that case.
        if (!linkedEscrow) {
          try {
            fundingTxParams = {
              payoutType: 'Scheduled',
              chain,
              chainId,
              routerAddress: '',
              fundingToken,
              fundingAmount: sumPaymentBaseUnits(payments),
              externalBatchId: getPayoutIdBytes32(payoutId),
              timestamp,
              signer: signerAddress,
              withdrawalWallet: signerAddress,
              merkleRoot,
              gracePeriod,
              disapprovalDeadline,
              signature: fundingSignature,
            };
          } catch {
            fundingTxParams = undefined;
          }
        }
      }
    } else if (IsPoolPayoutType(payout.paymentType)) {
      const chainId = resolvePayoutChainId(
        chain,
        options.chainId,
        'pool payout finalization',
      );

      const nonce = payout.nonce || options.timestamp?.toString();
      if (!nonce) {
        throw new Error('Payout nonce is required to finalize pool payouts');
      }

      const fundingToken = resolveFundingToken(payout, options);
      const payments = normalizePaymentsForSigning(
        options.payments || getPayoutPayments(payout),
        chain,
        fundingToken,
      );
      const lockDuration = Number(
        options.lockDuration ??
          payout.metadata?.lockDuration ??
          payout.lockDuration ??
          0,
      );
      if (!Number.isFinite(lockDuration) || lockDuration <= 0) {
        throw new Error('lockDuration is required to finalize pool payouts');
      }

      batchDataHash = generateInstantPayoutHash(payments, nonce);
      const message = `PVIUM_SIGNED_BATCH:${clientId}:${batchDataHash}:${complianceMode}:${timestamp}`;
      const signature = await signPayoutFinalizeMessage(signer, message, chain);
      signerAddress = requireSignerAddress(
        signerAddress || signature.signerAddress,
        'Payout pool finalization',
      );

      const escrowBatchHash = computeEscrowPayoutHash({
        payoutId,
        fundingToken,
        lockDuration,
        timestamp,
        chainId,
      });
      const escrowFundingDigest = computeEscrowFundingDigest({
        escrowBatchHash,
        withdrawalWallet: signerAddress,
      });

      const escrowFundingSignature = await signFundingDigest(
        signer,
        escrowFundingDigest,
      );

      updatePayload.signer = signerAddress;
      updatePayload.batchSignature = `${timestamp}:${signerAddress}:${signature.signature}`;
      updatePayload.fundingSignature = `${timestamp}:${signerAddress}:${escrowFundingSignature}`;
      updatePayload.batchHash = escrowBatchHash;
      updatePayload.batchDataHash = batchDataHash;
      updatePayload.metadata = {
        ...(payout.metadata || {}),
        lockDuration,
      };

      if (!chain.toLowerCase().includes('solana')) {
        try {
          fundingTxParams = {
            payoutType: payout.paymentType as PayoutFundingType,
            chain,
            chainId,
            routerAddress: '',
            fundingToken,
            fundingAmount: sumPaymentBaseUnits(payments),
            externalBatchId: getPayoutIdBytes32(payoutId),
            timestamp,
            signer: signerAddress,
            withdrawalWallet: signerAddress,
            lockDuration,
            signature: escrowFundingSignature,
          };
        } catch {
          fundingTxParams = undefined;
        }
      }
    } else {
      const nonce = payout.nonce || options.timestamp?.toString();
      if (!nonce) {
        throw new Error('Payout nonce is required to finalize instant payouts');
      }

      const payments = options.payments || getPayoutPayments(payout);
      batchDataHash = generateInstantPayoutHash(payments, nonce);
      const message = `PVIUM_SIGNED_BATCH:${clientId}:${batchDataHash}:${complianceMode}:${timestamp}`;
      const signature = await signPayoutFinalizeMessage(signer, message, chain);
      signerAddress = requireSignerAddress(
        signerAddress || signature.signerAddress,
        'Instant payout finalization',
      );

      updatePayload.signer = signerAddress;
      updatePayload.batchSignature = `${timestamp}:${signerAddress}:${signature.signature}`;
      updatePayload.batchDataHash = batchDataHash;

      if (!chain.toLowerCase().includes('solana')) {
        try {
          let instantChainId: number | undefined;
          try {
            instantChainId = resolvePayoutChainId(chain, options.chainId);
          } catch {
            instantChainId = options.chainId;
          }
          fundingTxParams = {
            payoutType: 'Instant',
            chain,
            chainId: instantChainId,
            routerAddress: '',
            // Instant funding (batchPay) distributes directly; no separate payout contract or
            // funding token is needed — the token is taken from the payouts themselves.
            fundingToken: normalizeHexAddress(
              buildInstantFundingPayouts(payments)[0].token as string,
            ),
            fundingAmount: 0n,
            instant: {
              payouts: buildInstantFundingPayouts(payments),
              salt: normalizeInstantNonce(nonce),
              batchHash: batchDataHash,
            },
          };
        } catch {
          fundingTxParams = undefined;
        }
      }
    }

    if (options.redirectUri) {
      updatePayload.redirectUri = options.redirectUri;
    }

    const response = await this.http.request({
      method: 'PATCH',
      path: `/v1/batch-payments/${encodeURIComponent(payoutId)}`,
      body: updatePayload,
      options: requestOptions,
    });
    const finalized =
      await this.parse<PayoutApiResponse<PayoutRecord>>(response);
    const finalizedPayout = finalized.data;
    const identifier =
      finalizedPayout.paymentType === 'Scheduled'
        ? finalizedPayout.merkleRoot || merkleRoot
        : finalizedPayout.batchDataHash || batchDataHash;

    // Build the signable funding tx alongside the URL so the developer can automate funding.
    // Best-effort: needs the chain's contract addresses from settings — URL-only if unavailable.
    let fundingTransaction: FundingTransactionBundle | undefined;
    if (fundingTxParams) {
      try {
        fundingTransaction = await this.createFundingTransaction({
          ...fundingTxParams,
          requestOptions,
        });
      } catch {
        fundingTransaction = undefined;
      }
    }

    return this.wrapFinalizationResponse({
      meta: finalized.meta,
      data: {
        payout: finalizedPayout,
        fundingUrl: identifier
          ? `${this.consentHost}/batch/${identifier}`
          : undefined,
        fundingTransaction,
        batchDataHash,
        batchHash,
        merkleRoot,
        proofs,
        escrowClaim,
      },
    });
  }

  private wrapPayoutResponse(
    response: PayoutApiResponse<PayoutRecord>,
  ): PayoutIntent {
    return new PayoutIntent(this, response.meta, response.data);
  }

  private wrapFinalizationResponse(
    response: PayoutApiResponse<FinalizePayoutData>,
  ): PayoutFinalization {
    return new PayoutFinalization(this, response.meta, response.data);
  }

  private async parse<T>(response: Response): Promise<T> {
    const body = await this.http.parseResponseBody<any>(response);

    if (!response.ok) {
      const message =
        body?.meta?.message ||
        body?.message ||
        body?.error ||
        `Pvium API request failed with status ${response.status}`;
      throw new Error(message);
    }

    return body as T;
  }
}
