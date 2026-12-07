import {
  AbiCoder,
  Interface,
  TypedDataEncoder,
  getAddress,
  getBytes,
  hexlify,
  sha256,
  toUtf8Bytes,
  zeroPadValue,
} from 'ethers';
import {
  identityHash as p2idIdentityHash,
  p2idAddress,
  p2idScheme,
  resolveIdentityType,
} from '@pvium/p2id-core';
import { PviumHttpClient, PviumSdkConfig } from './client';
import { RequestOptions } from './types';
import {
  CreateP2idConstraintInput,
  P2idComplianceConstraint,
  P2idConstraintApiResponse,
  P2idConstraintsPage,
  P2idConstraintsQuery,
} from './p2id-constraints';
import {
  P2idApiResponse,
  P2idSubscription,
  P2idSubscriptionDetails,
  P2idSubscriptionsQuery,
  P2idPayment,
  SubscribeP2idIdentityInput,
  SubscribeP2idPaymentInput,
} from './p2id-subscriptions';
import {
  BundleSendOptions,
  EvmTransactionSender,
  FundingTransactionBundle,
  HexString,
  TransactionBundle,
  TransactionBundleResult,
  TransactionCall,
  ZERO_ADDRESS,
  ZERO_BYTES32,
  addr,
  approveCall,
  makeFundingBundle,
  normalizeSender,
  p2idEnvironmentForChain,
  sendStep,
  serializeArgs,
  toBigInt,
} from './funding';
import {
  BuildP2idSolanaFundingTransactionParams,
  P2idSolanaChain,
  P2idSolanaFundingBundle,
  buildP2idSolanaFundingTransaction,
  isSolanaChain,
} from './p2id-solana';

/**
 * P2ID vault factory `fund`/`fundWith`. `fund` uses the factory's default verifier (the common
 * case); `fundWith` pins a custom verifier. ERC-20 funding pulls from the funder, so the funder
 * approves the FACTORY first; native funding is sent as `value` with `token = address(0)`.
 */
export const P2ID_FACTORY_FUNDING_ABI = [
  'function fund(bytes32 identityHash,address token,uint256 amount,bytes32 constraint,uint64 refundWindow,bytes32 ref) payable returns (address vault,uint256 depositId)',
  'function fundWith(bytes32 identityHash,address verifier,address token,uint256 amount,bytes32 constraint,uint64 refundWindow,bytes32 ref) payable returns (address vault,uint256 depositId)',
] as const;

const factoryInterface = new Interface(P2ID_FACTORY_FUNDING_ABI);

export interface BuildP2idFundingTransactionParams {
  /** Canonical p2id identity type (email, x, github, discord, telegram, …). */
  identityType: string;
  identityValue: string;
  /** Amount in base units. */
  amount: bigint | string;
  /** ERC-20 token to fund with, or `0x0`/omitted for the chain's native coin. */
  token?: string;
  /** P2ID environment; derived from `chain` when omitted, else defaults to production. */
  environment?: 'production' | 'sandbox';
  chain?: string;
  chainId?: number;
  /** Pin a custom funding verifier (uses `fundWith`); omit to use the factory default (`fund`). */
  verifier?: string;
  /** Seconds after which the funder may reclaim if unclaimed. Must sit within the factory's min/max. Defaults to 7 days. */
  refundWindowSeconds?: number | bigint;
  /** Optional 32-byte constraint / reference tags (default zero). */
  constraint?: HexString;
  ref?: HexString;
  /** Override the derived factory address (normally resolved from `@pvium/p2id-core`). */
  factoryAddress?: string;
}

/** Default refund window: 7 days. The factory clamps to its own min/max; stay within that range. */
export const DEFAULT_P2ID_REFUND_WINDOW_SECONDS = 7 * 24 * 60 * 60;

/**
 * Build the unsigned transaction(s) that fund a P2ID identity's vault directly through the vault
 * factory — a tracked, refundable deposit (`Funded` event; reclaimable after `refundWindow`). The
 * identity hash and factory address are derived from `@pvium/p2id-core`, so the only required
 * inputs are the identity, amount and token.
 *
 * The SDK has no chain provider: this returns the transaction(s) to sign, it does not broadcast.
 * For ERC-20 funding the `approve` spender is the FACTORY; send it first only if the funder's
 * allowance is below `amount`. Native funding omits `approve` and carries the amount as `call.value`.
 */
export function buildP2idFundingTransaction(
  params: BuildP2idFundingTransactionParams,
): FundingTransactionBundle {
  if (isSolanaChain(params.chain)) {
    throw new Error(
      `buildP2idFundingTransaction builds EVM transactions; for ${params.chain} use ` +
        'buildP2idSolanaFundingTransaction (or sdk.p2id.fundIdentity, which routes on `chain`)',
    );
  }
  const environment =
    params.environment ??
    (params.chain ? p2idEnvironmentForChain(params.chain) : 'production');

  let factory: string;
  if (params.factoryAddress) {
    factory = addr(params.factoryAddress, 'factoryAddress');
  } else {
    const schemeFactory = p2idScheme().factories[environment];
    if (!schemeFactory) {
      throw new Error(
        `No P2ID factory configured for environment "${environment}"`,
      );
    }
    factory = getAddress(schemeFactory);
  }

  const typeId = resolveIdentityType(params.identityType as never);
  if (typeId === undefined || typeId === null) {
    throw new Error(`Unknown P2ID identity type: ${params.identityType}`);
  }
  // identityHash normalizes the value internally (same as p2idAddress), so a `@`-strip is all
  // we add — the derived hash matches the vault paid in the create path.
  const identityValue = String(params.identityValue ?? '').replace(/^@/, '');
  const idHash = p2idIdentityHash(typeId, identityValue) as HexString;

  const amount = toBigInt(params.amount, 'amount');
  const token = params.token ? addr(params.token, 'token') : ZERO_ADDRESS;
  const isNative = token === ZERO_ADDRESS;
  const constraint = params.constraint ?? ZERO_BYTES32;
  const ref = params.ref ?? ZERO_BYTES32;
  const refundWindow = toBigInt(
    params.refundWindowSeconds ?? DEFAULT_P2ID_REFUND_WINDOW_SECONDS,
    'refundWindowSeconds',
  );
  const chainId = params.chainId;

  let functionName: string;
  let args: unknown[];
  if (params.verifier) {
    functionName = 'fundWith';
    args = [
      idHash,
      addr(params.verifier, 'verifier'),
      token,
      amount,
      constraint,
      refundWindow,
      ref,
    ];
  } else {
    functionName = 'fund';
    args = [idHash, token, amount, constraint, refundWindow, ref];
  }

  const call: TransactionCall = {
    chainId,
    to: factory,
    data: factoryInterface.encodeFunctionData(functionName, args) as HexString,
    value: isNative ? amount.toString() : '0',
    functionName,
    abi: [
      P2ID_FACTORY_FUNDING_ABI.find((f) =>
        f.includes(`function ${functionName}(`),
      )!,
    ],
    args: serializeArgs(args),
  };

  return makeFundingBundle(
    isNative ? undefined : approveCall(token, factory, amount, chainId),
    call,
  );
}

// ---------------------------------------------------------------------------
// P2ID claim — sweep a funded identity's vault to the proof-bound wallet.
// ---------------------------------------------------------------------------

/** The P2ID vault's claim entrypoints (a subset; claims never carry value). */
export const P2ID_VAULT_CLAIM_ABI = [
  'function sweep(address verifier,address token,uint256 depositCountLimit) returns (uint256 amount,uint256 consumed)',
  'function sweepUntracked(address token) returns (uint256 amount)',
  'function refreshProofAndSweep(address verifier,bytes proof,address token,uint256 depositCountLimit) returns (uint256 amount,uint256 consumed)',
  'function sweepBucket(address verifier,(bytes32 commitment,bytes signature) constraint,address token,bytes proof,uint256 depositCountLimit) returns (uint256 amount,uint256 consumed)',
  'function executeWithAttestation(bytes action,(uint256 nonce,uint256 deadline,bytes signature) attestation) returns (bytes)',
] as const;

/** The factory's `deploy` (idempotent): materialize the CREATE2 vault before its first claim. */
export const P2ID_FACTORY_DEPLOY_ABI = [
  'function deploy(bytes32 identityHash) returns (address vault)',
] as const;

const vaultClaimInterface = new Interface(P2ID_VAULT_CLAIM_ABI);
const factoryDeployInterface = new Interface(P2ID_FACTORY_DEPLOY_ABI);

/** Decode an attestation field that may be base64 (how the backend stores proofs) or 0x hex. */
function decodeAttestationBytes(value: string): Uint8Array {
  const trimmed = String(value || '').trim();
  if (/^0x/i.test(trimmed)) return getBytes(trimmed);
  const b64 = trimmed.replace(/-/g, '+').replace(/_/g, '/');
  if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(b64, 'base64'));
  const binary = (globalThis as { atob?: (s: string) => string }).atob!(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/** A resolved attestation (as returned by the proofs API): zk proof + public inputs. */
export interface P2idAttestation {
  proof: string;
  publicInputs: string;
  wallet?: string | null;
  issuedAt?: number;
  circuitVersion?: number;
  vkHash?: string;
}

/**
 * Encode the vault's `bytes proof` argument from a resolved attestation:
 * `abi.encode(bytes zkProof, bytes32[] publicInputs)`. Matches the web/mobile `encodeVaultProof`.
 */
export function encodeVaultProof(attestation: {
  proof: string;
  publicInputs: string;
}): HexString {
  const zkProof = decodeAttestationBytes(attestation.proof);
  const inputBytes = decodeAttestationBytes(attestation.publicInputs);
  if (inputBytes.length % 32 !== 0) {
    throw new Error(
      `publicInputs length ${inputBytes.length} is not a multiple of 32`,
    );
  }
  const fields: string[] = [];
  for (let i = 0; i < inputBytes.length; i += 32) {
    fields.push(hexlify(inputBytes.slice(i, i + 32)));
  }
  return AbiCoder.defaultAbiCoder().encode(
    ['bytes', 'bytes32[]'],
    [hexlify(zkProof), fields],
  ) as HexString;
}

/** A proof for a claim: either the already-encoded vault `bytes proof`, or an attestation to encode. */
export type P2idClaimProof = HexString | P2idAttestation;

// ---- Constraints (PviumVerifier) ------------------------------------------
//
// A payer can gate a P2ID deposit behind a constraint: the vault's bucket is keyed by
// (verifier, constraint, token), and a constrained bucket is claimed with `sweepBucket`, which the
// verifier releases only once it sees a registered constraint signer's signature over the commitment.
// The commitment is opaque to the chain. Pvium builds it as a screening commitment:
//   commitment = sha256(canonical({ v: 1, policyHash, identityHash, salt }))
// where `policyHash` is the SHA-256 hash of the canonical policy and `salt` makes each commitment
// unique. Canonical JSON sorts keys and lowercases the bytes32 hex values. At claim time `constraint.signature` is a raw 65-byte EIP-712 signature over
// `Constraint(bytes32 commitment)` in the verifier's domain (name "PviumVerifier", version "1", the
// chain id, the verifier address), produced by an address the verifier owner has registered as a
// constraint signer (`isConstraintSigner`). See PviumVerifier.sol (the deployed verifier).

/** EIP-712 domain name/version of the verifier that signs constraint commitments. */
export const P2ID_VERIFIER_EIP712_NAME = 'PviumVerifier';
export const P2ID_VERIFIER_EIP712_VERSION = '1';

/** The on-chain `Constraint` struct passed to `sweepBucket` — the funded commitment plus its signer authorization. */
export interface P2idConstraint {
  /** The 32-byte commitment the deposit was funded with. */
  commitment: HexString;
  /** A raw 65-byte EIP-712 signature over `Constraint(commitment)` by a registered constraint signer. */
  signature: HexString;
}

/** A signer for the constraint authorization: an ethers-style EIP-712 signer, or a raw digest signer. */
export type P2idConstraintSigner =
  | {
      signTypedData: (
        domain: Record<string, unknown>,
        types: Record<string, unknown>,
        value: Record<string, unknown>,
      ) => Promise<string>;
      getAddress?: () => Promise<string> | string;
    }
  | ((digest: HexString) => Promise<string> | string);

/** Resolve the payee identity hash a commitment binds to, from an explicit hash or identity type+value. */
function resolveConstraintIdentityHash(input: {
  identityHash?: HexString;
  identityType?: string;
  identityValue?: string;
}): HexString {
  if (input.identityHash) return input.identityHash;
  if (input.identityType && input.identityValue) {
    return p2idIdentityHash(
      resolveIdentityType(input.identityType as never),
      String(input.identityValue).replace(/^@/, ''),
    ) as HexString;
  }
  throw new Error(
    'A constraint needs the payee identity — pass identityHash, or identityType + identityValue',
  );
}

/**
 * Compute the screening commitment a payer funds a constrained deposit with:
 * SHA-256 over canonical JSON `{ v: 1, policyHash, identityHash, salt }`, matching the Pvium API.
 * Pass the result as `fundIdentity({ constraint })`; the same
 * `policyHash`/`salt` (and payee identity) must be used to rebuild it at claim time.
 */
export function p2idConstraintCommitment(input: {
  policyHash: HexString;
  salt: HexString;
  identityHash?: HexString;
  identityType?: string;
  identityValue?: string;
}): HexString {
  const identityHash = resolveConstraintIdentityHash(input);
  for (const [name, value] of [
    ['policyHash', input.policyHash],
    ['identityHash', identityHash],
    ['salt', input.salt],
  ] as const) {
    if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(value)) {
      throw new Error(`${name} must be 32 bytes of hex`);
    }
  }
  return sha256(toUtf8Bytes(JSON.stringify({
    identityHash: identityHash.toLowerCase(),
    policyHash: input.policyHash.toLowerCase(),
    salt: input.salt.toLowerCase(),
    v: 1,
  }))) as HexString;
}

/** The EIP-712 digest a constraint signer signs for a commitment (`PviumVerifier.constraintDigest`). */
export function p2idConstraintDigest(input: {
  verifier: string;
  chainId: number;
  commitment: HexString;
}): HexString {
  return TypedDataEncoder.hash(
    {
      name: P2ID_VERIFIER_EIP712_NAME,
      version: P2ID_VERIFIER_EIP712_VERSION,
      chainId: input.chainId,
      verifyingContract: getAddress(input.verifier),
    },
    { Constraint: [{ name: 'commitment', type: 'bytes32' }] },
    { commitment: input.commitment },
  ) as HexString;
}

/**
 * Produce a `P2idConstraint` (commitment + authorization) for a constrained claim: sign the verifier's
 * EIP-712 `Constraint(commitment)` digest with a **registered constraint signer** and return the raw
 * 65-byte signature as `constraint.signature`. Pass the `commitment` directly, or `policyHash` + `salt`
 * (+ the payee identity) to rebuild it — it must equal the commitment the deposit was funded with, and
 * `signer` must be an address the verifier owner registered (`isConstraintSigner`), or `sweepBucket`
 * reverts (`InvalidConstraintSigner` / `ConstraintsUnsupported`).
 */
export async function signP2idConstraint(input: {
  /** The verifier that releases the bucket (its address is the EIP-712 verifying contract). */
  verifier: string;
  chainId: number;
  /** A registered constraint signer. */
  signer: P2idConstraintSigner;
  /** The commitment to authorize; omit to rebuild it from `policyHash` + `salt` + identity. */
  commitment?: HexString;
  policyHash?: HexString;
  salt?: HexString;
  identityHash?: HexString;
  identityType?: string;
  identityValue?: string;
}): Promise<P2idConstraint> {
  let commitment = input.commitment;
  if (!commitment) {
    if (!input.policyHash || !input.salt) {
      throw new Error(
        'signP2idConstraint: pass `commitment`, or `policyHash` + `salt` (+ identity) to rebuild it',
      );
    }
    commitment = p2idConstraintCommitment({
      policyHash: input.policyHash,
      salt: input.salt,
      identityHash: input.identityHash,
      identityType: input.identityType,
      identityValue: input.identityValue,
    });
  }

  const domain = {
    name: P2ID_VERIFIER_EIP712_NAME,
    version: P2ID_VERIFIER_EIP712_VERSION,
    chainId: input.chainId,
    verifyingContract: getAddress(input.verifier),
  };
  const types = { Constraint: [{ name: 'commitment', type: 'bytes32' }] };
  const value = { commitment };

  let signature: string;
  if (typeof input.signer === 'function') {
    const digest = TypedDataEncoder.hash(domain, types, value) as HexString;
    signature = await input.signer(digest);
  } else {
    signature = await input.signer.signTypedData(domain, types, value);
  }

  return { commitment, signature: signature as HexString };
}

/** Normalize a claim constraint: drop a zero/absent commitment, require a signature when present. */
function normalizeClaimConstraint(
  c?: P2idConstraint,
): P2idConstraint | undefined {
  if (!c || !c.commitment || c.commitment === ZERO_BYTES32) return undefined;
  if (!c.signature || c.signature === '0x') {
    throw new Error(
      'A constrained claim needs the constraint signature — build it with signP2idConstraint',
    );
  }
  return c;
}

export interface BuildP2idClaimTransactionParams {
  /** Identity to claim for (needed to derive the vault/`deploy`, unless `vaultAddress` is given). */
  identityType?: string;
  identityValue?: string;
  /** The vault address, if already known (else derived from the identity). */
  vaultAddress?: string;
  /** The deposit's verifier. Required except for a pure `sweepUntracked`. */
  verifier?: string;
  /** ERC-20 token to claim, or `0x0`/omitted for the native coin. */
  token?: string;
  environment?: 'production' | 'sandbox';
  chain?: string;
  chainId?: number;
  /** Override the derived factory address (for `deploy`). */
  factoryAddress?: string;
  /**
   * For a constrained deposit: the commitment it was funded with plus its authorization — build it
   * with `signP2idConstraint`. Claims via `sweepBucket` (needs a `proof`). Omit for an unconstrained
   * claim.
   */
  constraint?: P2idConstraint;
  /** An identity proof → `refreshProofAndSweep`. Omit for a proof-less `sweep`. */
  proof?: P2idClaimProof;
  /** Claim bare-transfer (untracked) funds via `sweepUntracked` (proof-less). */
  untrackedOnly?: boolean;
  /** Alpha wrapper: wrap `refreshProofAndSweep` in `executeWithAttestation` (verifier in alpha). */
  alphaAttestation?: {
    nonce: number | string | bigint;
    deadline: number | string | bigint;
    signature: string;
  };
  /** `depositCountLimit` for the sweep; 0 (default) = no limit. */
  depositCountLimit?: number | bigint;
}

/** The unsigned transaction(s) to claim a P2ID deposit. Send `deploy` first only if the vault has no code. */
export interface P2idClaimBundle extends TransactionBundle {
  /**
   * `factory.deploy(identityHash)` — materializes the vault. Idempotent on-chain. The SDK has no
   * provider, so it cannot check whether the vault already exists: `send` does this first only when
   * the vault has no code (when the signer exposes a provider), and you should do the same with the
   * raw `transactions`. Absent when the identity hash is unknown (only `vaultAddress` was given).
   */
  deploy?: TransactionCall;
  /** The sweep transaction to the vault (pays the proof-bound owner wallet; never carries value). */
  claim: TransactionCall;
  /** The vault being claimed. */
  vaultAddress: string;
}

/** Broadcast a claim bundle: `deploy` (if present and the vault has no code) then `claim`. */
async function sendClaimBundle(
  bundle: P2idClaimBundle,
  sender: EvmTransactionSender,
  options: BundleSendOptions,
): Promise<TransactionBundleResult> {
  const { signerObject, sendTx } = normalizeSender(sender);
  const hashes: string[] = [];

  if (bundle.deploy && !options.skipDeploy) {
    let needsDeploy = true;
    // Best-effort: skip deploy when the vault already has code (needs a provider).
    const provider = (signerObject as { provider?: { getCode?: (a: string) => Promise<string> } } | null)?.provider;
    if (provider && typeof provider.getCode === 'function') {
      try {
        const code = await provider.getCode(bundle.vaultAddress);
        needsDeploy = !code || code === '0x';
      } catch {
        needsDeploy = true;
      }
    }
    if (needsDeploy) hashes.push(await sendStep(sendTx, bundle.deploy, options.confirmations));
  }

  hashes.push(await sendStep(sendTx, bundle.claim, options.confirmations));
  return { hashes };
}

/** Assemble a claim bundle with its `send` bound. */
function makeClaimBundle(
  deploy: TransactionCall | undefined,
  claim: TransactionCall,
  vaultAddress: string,
): P2idClaimBundle {
  const transactions = deploy ? [deploy, claim] : [claim];
  const bundle: P2idClaimBundle = {
    deploy,
    claim,
    vaultAddress,
    transactions,
    send: (sender, options = {}) => sendClaimBundle(bundle, sender, options),
  };
  return bundle;
}

/**
 * Build the unsigned transaction(s) to claim (sweep) a funded P2ID identity's vault to its
 * proof-bound wallet. Mirrors the web/mobile claim flow:
 * - with a `proof` → `refreshProofAndSweep(verifier, proof, token, 0)` (or wrapped in
 *   `executeWithAttestation` when `alphaAttestation` is given, for alpha verifiers);
 * - `untrackedOnly` → `sweepUntracked(token)` (proof-less, for bare transfers);
 * - otherwise → `sweep(verifier, token, 0)` (proof-less; requires a vault owner already registered).
 *
 * The SDK has no provider: it returns the transaction(s) to sign, and cannot check whether the
 * vault is deployed — send `deploy` first only when the vault has no code. Claiming is permissionless
 * at the contract (anyone may submit; funds go to the proof-bound owner). Constrained claims (non-zero
 * `constraint`) are not yet supported.
 */
export function buildP2idClaimTransaction(
  params: BuildP2idClaimTransactionParams,
): P2idClaimBundle {
  if (isSolanaChain(params.chain)) {
    throw new Error(
      'P2ID claims on Solana are not supported by the SDK yet — only funding is ' +
        '(sdk.p2id.fundIdentity with a solana chain)',
    );
  }
  const environment =
    params.environment ??
    (params.chain ? p2idEnvironmentForChain(params.chain) : 'production');

  const constraint = normalizeClaimConstraint(params.constraint);
  if (constraint && params.proof === undefined) {
    throw new Error('A constrained claim needs a `proof` (it sweeps via sweepBucket)');
  }

  const hasIdentity = Boolean(params.identityType && params.identityValue);
  const identityValue = String(params.identityValue ?? '').replace(/^@/, '');
  const idHash = hasIdentity
    ? (p2idIdentityHash(
        resolveIdentityType(params.identityType as never),
        identityValue,
      ) as HexString)
    : undefined;

  let vaultAddress: string;
  if (params.vaultAddress) {
    vaultAddress = addr(params.vaultAddress, 'vaultAddress');
  } else if (hasIdentity) {
    vaultAddress = p2idAddress({
      identityType: params.identityType as never,
      identityValue,
      environment,
    });
  } else {
    throw new Error('Provide either vaultAddress or identityType + identityValue');
  }

  const token = params.token ? addr(params.token, 'token') : ZERO_ADDRESS;
  const depositCountLimit = toBigInt(params.depositCountLimit ?? 0, 'depositCountLimit');
  const chainId = params.chainId;

  const asCall = (functionName: string, args: unknown[]): TransactionCall => ({
    chainId,
    to: vaultAddress,
    data: vaultClaimInterface.encodeFunctionData(functionName, args) as HexString,
    value: '0',
    functionName,
    abi: [P2ID_VAULT_CLAIM_ABI.find((f) => f.includes(`function ${functionName}(`))!],
    args: serializeArgs(args),
  });

  let claim: TransactionCall;
  if (params.proof !== undefined) {
    const verifier = addr(params.verifier ?? '', 'verifier');
    const proofBytes =
      typeof params.proof === 'string'
        ? params.proof
        : encodeVaultProof(params.proof);
    // Constrained deposits sweep from their (verifier, constraint, token) bucket via `sweepBucket`;
    // unconstrained deposits use `refreshProofAndSweep`. Either inner call is wrapped identically for
    // alpha circuits (the backend attests over its exact calldata).
    const innerFn = constraint ? 'sweepBucket' : 'refreshProofAndSweep';
    const innerArgs = constraint
      ? [verifier, [constraint.commitment, constraint.signature], token, proofBytes, depositCountLimit]
      : [verifier, proofBytes, token, depositCountLimit];
    if (params.alphaAttestation) {
      const action = vaultClaimInterface.encodeFunctionData(innerFn, innerArgs) as HexString;
      claim = asCall('executeWithAttestation', [
        action,
        {
          nonce: toBigInt(params.alphaAttestation.nonce, 'alphaAttestation.nonce'),
          deadline: toBigInt(params.alphaAttestation.deadline, 'alphaAttestation.deadline'),
          signature: params.alphaAttestation.signature,
        },
      ]);
    } else {
      claim = asCall(innerFn, innerArgs);
    }
  } else if (params.untrackedOnly) {
    claim = asCall('sweepUntracked', [token]);
  } else {
    const verifier = addr(params.verifier ?? '', 'verifier');
    claim = asCall('sweep', [verifier, token, depositCountLimit]);
  }

  let deploy: TransactionCall | undefined;
  if (idHash) {
    const factory = params.factoryAddress
      ? addr(params.factoryAddress, 'factoryAddress')
      : getAddress(
          (() => {
            const f = p2idScheme().factories[environment];
            if (!f) throw new Error(`No P2ID factory configured for environment "${environment}"`);
            return f;
          })(),
        );
    deploy = {
      chainId,
      to: factory,
      data: factoryDeployInterface.encodeFunctionData('deploy', [
        zeroPadValue(idHash, 32),
      ]) as HexString,
      value: '0',
      functionName: 'deploy',
      abi: [...P2ID_FACTORY_DEPLOY_ABI],
      args: serializeArgs([zeroPadValue(idHash, 32)]),
    };
  }

  return makeClaimBundle(deploy, claim, vaultAddress);
}

/** Map the SDK environment to a P2ID environment (test/sandbox derive against the sandbox factory). */
function p2idEnvironmentForSdk(
  environment?: PviumSdkConfig['environment'],
): 'production' | 'sandbox' {
  return environment === 'production' ? 'production' : 'sandbox';
}

/**
 * P2ID helpers. The protocol itself (address derivation, hashing) lives in `@pvium/p2id-core`;
 * this service builds funding transactions and manages webhook subscriptions through the API.
 * Funding plans are signed and broadcast by the caller.
 */
export class PviumP2idService {
  private readonly defaultEnvironment: 'production' | 'sandbox';
  private readonly http: PviumHttpClient;

  constructor(config: PviumSdkConfig) {
    this.defaultEnvironment = p2idEnvironmentForSdk(config.environment);
    this.http = new PviumHttpClient(config);
  }

  /** Track all deposits in a funding transaction, or one depositId. */
  async subscribePayment(
    input: SubscribeP2idPaymentInput,
    options?: RequestOptions,
  ): Promise<
    P2idApiResponse<P2idSubscriptionDetails & { payments: P2idPayment[] }>
  > {
    const response = await this.http.request({
      method: 'POST',
      path: '/v1/p2id/subscriptions/payments',
      body: input,
      options,
    });
    return this.http.parseResponseBody(response);
  }

  /** Track future indexed activity for an identity, regardless of funder. */
  async subscribeIdentity(
    input: SubscribeP2idIdentityInput,
    options?: RequestOptions,
  ): Promise<P2idApiResponse<P2idSubscription>> {
    const response = await this.http.request({
      method: 'POST',
      path: '/v1/p2id/subscriptions/identities',
      body: input,
      options,
    });
    return this.http.parseResponseBody(response);
  }

  async getSubscriptions(
    query: P2idSubscriptionsQuery = {},
    options?: RequestOptions,
  ): Promise<P2idApiResponse<P2idSubscription[]>> {
    const response = await this.http.request({
      method: 'GET',
      path: '/v1/p2id/subscriptions',
      query: { ...query },
      options,
    });
    return this.http.parseResponseBody(response);
  }

  async getSubscription(
    id: string,
    options?: RequestOptions,
  ): Promise<P2idApiResponse<P2idSubscriptionDetails>> {
    const response = await this.http.request({
      method: 'GET',
      path: `/v1/p2id/subscriptions/${encodeURIComponent(id)}`,
      options,
    });
    return this.http.parseResponseBody(response);
  }

  async cancelSubscription(
    id: string,
    options?: RequestOptions,
  ): Promise<P2idApiResponse<P2idSubscription>> {
    const response = await this.http.request({
      method: 'DELETE',
      path: `/v1/p2id/subscriptions/${encodeURIComponent(id)}`,
      options,
    });
    return this.http.parseResponseBody(response);
  }

  /**
   * Create a compliance constraint for a payee: the policy they must satisfy before a constrained
   * deposit is released. Returns the `commitment` to fund with
   * (`fundIdentity({ ..., constraint: commitment })`), the `share` parameters to hand the payee,
   * and the unsigned `signing` messages per chain. Omit `policy` to require everything (KYC
   * identity, AML / sanctions / PEP screening, a tax form for the payee's jurisdiction).
   *
   * ```ts
   * const { data } = await pvium.p2id.newConstraint({
   *   identityType: 'email', identityValue: 'ada@example.com',
   *   policy: { identity: { residenceCountry: 'NG' }, backgroundCheck: true, taxForms: ['w8ben'] },
   * });
   * await pvium.p2id.fundIdentity({ ..., constraint: data.commitment }).send(funder);
   * ```
   */
  async newConstraint(
    input: CreateP2idConstraintInput,
    options?: RequestOptions,
  ): Promise<P2idConstraintApiResponse<P2idComplianceConstraint>> {
    const response = await this.http.request({
      method: 'POST',
      path: '/v1/p2id/constraints',
      body: input,
      options,
    });
    return this.http.parseResponseBody(response);
  }

  /** Constraints created with this API key (or by its app), newest first. */
  async listConstraints(
    query: P2idConstraintsQuery = {},
    options?: RequestOptions,
  ): Promise<P2idConstraintApiResponse<P2idConstraintsPage>> {
    const response = await this.http.request({
      method: 'GET',
      path: '/v1/p2id/constraints',
      query: { ...query },
      options,
    });
    return this.http.parseResponseBody(response);
  }

  /**
   * One constraint by its commitment, with the requirement statuses. The policy, salt, share
   * parameters, release signatures and signing messages are included for the creator only.
   */
  async getConstraint(
    commitment: string,
    options?: RequestOptions,
  ): Promise<P2idConstraintApiResponse<P2idComplianceConstraint>> {
    const response = await this.http.request({
      method: 'GET',
      path: `/v1/p2id/constraints/${encodeURIComponent(commitment)}`,
      options,
    });
    return this.http.parseResponseBody(response);
  }

  /** Page through the payments referenced by a p2id.identity.swept event. */
  async getClaimPayments(
    claimId: string,
    query: Pick<P2idSubscriptionsQuery, 'page' | 'perPage'> = {},
    options?: RequestOptions,
  ): Promise<P2idApiResponse<P2idPayment[]>> {
    const response = await this.http.request({
      method: 'GET',
      path: `/v1/p2id/claims/${encodeURIComponent(claimId)}/payments`,
      query: { ...query },
      options,
    });
    return this.http.parseResponseBody(response);
  }

  /**
   * Build the unsigned transaction(s) to fund a P2ID identity's vault directly on-chain — a
   * tracked, refundable deposit through the vault factory. The funder signs and broadcasts with
   * their own wallet (the SDK has no provider).
   *
   * The identity hash and factory address are derived from `@pvium/p2id-core`; the only required
   * inputs are the identity, the amount (base units) and the token (omit for the native coin).
   * The P2ID environment defaults to the SDK's environment, or is taken from `chain`/`environment`.
   *
   * The returned plan exposes the raw `approve`/`call` descriptors (sign/broadcast them
   * yourself, or feed them into a Safe) and a `send` convenience that broadcasts them with a
   * signer you supply:
   *
   * It is a tracked, refundable deposit: `refundWindowSeconds` (default 7 days) sets how long
   * the funder must wait to reclaim an unclaimed deposit.
   *
   * ```ts
   * const plan = sdk.p2id.fundIdentity({
   *   identityType: 'github', identityValue: 'octocat',
   *   token: usdcAddress, amount: 5_000_000n, // 5 USDC (6 decimals)
   *   refundWindowSeconds: 7 * 24 * 60 * 60,  // reclaimable after 7 days if unclaimed
   * });
   *
   * // (a) do it yourself: send plan.approve (if present) then plan.call; or
   * // (b) let the SDK drive it with your signer (an ethers Wallet, or a (tx) => hash fn):
   * const { approveHash, hash } = await plan.send(wallet);
   * ```
   *
   * With `chain: 'solana'` or `'solana-testnet'` the same call builds the Solana funding
   * instruction instead (vault = the identity's PDA; `token` is the SPL mint, omitted for native
   * SOL; `funder` is required) and returns a `P2idSolanaFundingBundle` whose `send` takes a
   * Solana sender — see `./p2id-solana`.
   */
  fundIdentity(
    params: Omit<BuildP2idSolanaFundingTransactionParams, 'chain' | 'environment'> & {
      chain: P2idSolanaChain;
      environment?: 'production' | 'sandbox';
    },
  ): P2idSolanaFundingBundle;
  fundIdentity(
    params: Omit<BuildP2idFundingTransactionParams, 'environment'> & {
      environment?: 'production' | 'sandbox';
    },
  ): FundingTransactionBundle;
  fundIdentity(
    params: (
      | Omit<BuildP2idFundingTransactionParams, 'environment'>
      | Omit<BuildP2idSolanaFundingTransactionParams, 'environment'>
    ) & { environment?: 'production' | 'sandbox' },
  ): FundingTransactionBundle | P2idSolanaFundingBundle {
    const environment =
      params.environment ??
      (params.chain ? undefined : this.defaultEnvironment);
    if (isSolanaChain(params.chain)) {
      return buildP2idSolanaFundingTransaction({
        ...(params as BuildP2idSolanaFundingTransactionParams),
        environment,
      });
    }
    return buildP2idFundingTransaction({
      ...(params as BuildP2idFundingTransactionParams),
      environment,
    });
  }

  /**
   * Resolve the identity's zk attestation from the proofs API (`GET /proofs/resolve`). Returns the
   * bound `wallet` and the `attestation` (zk `proof` + `publicInputs`, base64 or hex), or a null
   * attestation when none has been generated yet. Pass `vkHash` to match the deposit's verifier
   * circuit and `wallet` to scope to a wallet the claimant holds.
   */
  async resolveProof(
    params: {
      identityType: string;
      identityValue: string;
      vkHash?: string;
      wallet?: string;
    },
    options?: RequestOptions,
  ): Promise<{ wallet: string | null; attestation: P2idAttestation | null }> {
    const response = await this.http.request({
      method: 'GET',
      path: '/v1/proofs/resolve',
      query: {
        identityType: params.identityType,
        identityValue: params.identityValue,
        include: 'attestation',
        vkHash: params.vkHash,
        wallet: params.wallet,
      },
      options,
    });
    const body = await this.http.parseResponseBody<{
      data?: { wallet: string | null; attestation: P2idAttestation | null };
    }>(response);
    return (
      body?.data ?? { wallet: null, attestation: null }
    );
  }

  /**
   * Build the unsigned transaction(s) to claim (sweep) a funded P2ID identity's vault — see
   * `buildP2idClaimTransaction`. When no `proof` is supplied (and it isn't a proof-less
   * `untrackedOnly`/`sweep` claim), the proof is resolved from the proofs API for the identity; pass
   * `vkHash`/`wallet` to target the right circuit and bound wallet. Returns a `{ deploy?, claim }`
   * plan the caller signs — send `deploy` first only if the vault has no code.
   */
  async claim(
    params: Omit<BuildP2idClaimTransactionParams, 'environment' | 'proof'> & {
      environment?: 'production' | 'sandbox';
      proof?: P2idClaimProof;
      /** vkHash to match the verifier circuit when resolving the proof. */
      vkHash?: string;
      /** Resolve the proof scoped to this wallet (the one the claimant holds). */
      wallet?: string;
      /**
       * The circuit is still in alpha on the factory: wrap the claim in `executeWithAttestation`
       * with an alpha attestation fetched from the backend. Requires `caller` (the submitter).
       */
      alpha?: boolean;
      /** The address that will submit the claim tx (needed to request an alpha attestation). */
      caller?: string;
    },
    options?: RequestOptions,
  ): Promise<P2idClaimBundle> {
    if (isSolanaChain(params.chain)) {
      throw new Error(
        'P2ID claims on Solana are not supported by the SDK yet — only funding is ' +
          '(sdk.p2id.fundIdentity with a solana chain)',
      );
    }
    const environment =
      params.environment ??
      (params.chain ? p2idEnvironmentForChain(params.chain) : this.defaultEnvironment);

    let proof = params.proof;
    const needsProof = proof === undefined && !params.untrackedOnly && Boolean(params.verifier);
    if (needsProof) {
      if (!params.identityType || !params.identityValue) {
        throw new Error(
          'A proof is required for this claim: pass `proof`, or `identityType` + `identityValue` to resolve one',
        );
      }
      const { attestation } = await this.resolveProof(
        {
          identityType: params.identityType,
          identityValue: params.identityValue,
          vkHash: params.vkHash,
          wallet: params.wallet,
        },
        options,
      );
      if (!attestation?.proof || !attestation?.publicInputs) {
        throw new Error(
          'No proof is available yet for this identity — it may still be generating; retry shortly',
        );
      }
      proof = attestation;
    }

    // Alpha circuits require the claim to be wrapped in `executeWithAttestation` with a backend
    // attestation over the exact inner calldata (`refreshProofAndSweep`, or `sweepBucket` for a
    // constrained deposit), bound to the submitting `caller`.
    let alphaAttestation = params.alphaAttestation;
    if (params.alpha && !alphaAttestation) {
      if (!params.caller) {
        throw new Error('An alpha claim needs `caller` (the address that will submit the tx)');
      }
      const base = buildP2idClaimTransaction({
        ...params,
        environment,
        proof,
        alphaAttestation: undefined,
      });
      if (!base.deploy) {
        throw new Error('An alpha claim needs the identity (to resolve the factory for the attestation)');
      }
      alphaAttestation = await this.requestAlphaAttestation(
        {
          chain: params.chain ?? '',
          factory: base.deploy.to,
          vault: base.vaultAddress,
          caller: params.caller,
          action: base.claim.data,
        },
        options,
      );
    }

    return buildP2idClaimTransaction({ ...params, environment, proof, alphaAttestation });
  }

  /**
   * Request an alpha authorization from the backend for a claim whose circuit is still in alpha:
   * `POST /proofs/alpha-attestation` over the exact claim calldata (`action` — `refreshProofAndSweep`
   * or `sweepBucket`; the backend whitelists both), bound to the vault and the submitting `caller`.
   * Returns `{ nonce, deadline, signature }` to wrap in `executeWithAttestation`.
   */
  async requestAlphaAttestation(
    params: {
      chain: string;
      factory: string;
      vault: string;
      caller: string;
      action: string;
    },
    options?: RequestOptions,
  ): Promise<{ nonce: string; deadline: number; signature: string }> {
    const response = await this.http.request({
      method: 'POST',
      path: '/v1/proofs/alpha-attestation',
      body: params,
      options,
    });
    const body = await this.http.parseResponseBody<{
      data?: { nonce: string; deadline: number; signature: string };
    }>(response);
    const att = body?.data;
    if (!att?.signature) {
      throw new Error('alpha attestation request returned no signature');
    }
    return att;
  }
}
