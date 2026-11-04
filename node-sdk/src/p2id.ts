import { Interface, getAddress } from 'ethers';
import {
  identityHash as p2idIdentityHash,
  p2idScheme,
  resolveIdentityType,
} from '@pvium/p2id-core';
import { PviumSdkConfig } from './client';
import {
  ExecutableFundingPlan,
  FundingTransactionCall,
  FundingTransactionPlan,
  HexString,
  ZERO_ADDRESS,
  ZERO_BYTES32,
  addr,
  approveCall,
  p2idEnvironmentForChain,
  serializeArgs,
  toBigInt,
  toExecutableFundingPlan,
} from './funding';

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
): FundingTransactionPlan {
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

  const call: FundingTransactionCall = {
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

  return {
    approve: isNative ? undefined : approveCall(token, factory, amount, chainId),
    call,
  };
}

/** Map the SDK environment to a P2ID environment (test/sandbox derive against the sandbox factory). */
function p2idEnvironmentForSdk(
  environment?: PviumSdkConfig['environment'],
): 'production' | 'sandbox' {
  return environment === 'production' ? 'production' : 'sandbox';
}

/**
 * P2ID helpers. The protocol itself (address derivation, hashing) lives in `@pvium/p2id-core`;
 * this service adds the transaction building that depends on SDK configuration (the default
 * environment). It never touches the network or broadcasts — it returns the transaction(s) to sign.
 */
export class PviumP2idService {
  private readonly defaultEnvironment: 'production' | 'sandbox';

  constructor(config: PviumSdkConfig) {
    this.defaultEnvironment = p2idEnvironmentForSdk(config.environment);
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
   */
  fundIdentity(
    params: Omit<BuildP2idFundingTransactionParams, 'environment'> & {
      environment?: 'production' | 'sandbox';
    },
  ): ExecutableFundingPlan {
    const environment =
      params.environment ??
      (params.chain ? undefined : this.defaultEnvironment);
    return toExecutableFundingPlan(
      buildP2idFundingTransaction({ ...params, environment }),
    );
  }
}
