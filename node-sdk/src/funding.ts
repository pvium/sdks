import { Contract, Interface, getAddress } from 'ethers';

export type HexString = `0x${string}`;

export const ZERO_ADDRESS: HexString =
  '0x0000000000000000000000000000000000000000';
export const ZERO_BYTES32: HexString =
  '0x0000000000000000000000000000000000000000000000000000000000000000';

/** Map a batch chain to a P2ID environment: testnets/localhost derive against the sandbox factory. */
export function p2idEnvironmentForChain(
  chain?: string,
): 'production' | 'sandbox' {
  const c = (chain ?? '').toLowerCase();
  if (c.includes('testnet') || c.includes('sepolia') || c.includes('local')) {
    return 'sandbox';
  }
  return 'production';
}

/**
 * Human-readable ABI fragments for the on-chain batch funding entry points. Every batch funding
 * type routes through the `UniversalDexRouter`, which (optionally swaps and then) forwards funds
 * into the Merkle/Escrow payout contract. (P2ID direct funding lives in `./p2id`.)
 */
export const UNIVERSAL_DEX_ROUTER_FUNDING_ABI = [
  'function batchPay((address receiver,uint256 amount,address token,string memo)[] payouts,(uint256 amountIn,uint256 amountOut,address[] path)[] payoutSummary,address tokenIn,uint256 deadline,uint256 feeBps,bytes32 batchHash,bytes salt) payable',
  'function createMerkleBatch(address merkleBatchPayoutContract,(uint256 amountIn,uint256 amountOut,address[] path) payoutSummary,bytes32 externalBatchId,uint256 timestamp,address signer,bytes32 merkleRoot,uint256 claimGracePeriod,uint256 disaprovalDeadline,address withdrawalWallet,bytes signature,uint256 fundingAmount,uint256 swapDeadline) payable',
  'function createEscrow(address escrowBatchPayoutContract,(uint256 amountIn,uint256 amountOut,address[] path) payoutSummary,bytes32 externalBatchId,uint256 timestamp,address signer,address fundingToken,uint256 fundingAmount,uint256 lockDuration,address withdrawalWallet,bytes signature,uint256 swapDeadline) payable returns (bytes32)',
  'function addFundsToEscrow(address escrowBatchPayoutContract,bytes32 escrowBatchId,(uint256 amountIn,uint256 amountOut,address[] path) payoutSummary,uint256 amount,uint256 swapDeadline) payable',
] as const;

export const ERC20_APPROVE_ABI = [
  'function approve(address spender,uint256 amount) returns (bool)',
] as const;

const routerInterface = new Interface(UNIVERSAL_DEX_ROUTER_FUNDING_ABI);
const erc20Interface = new Interface(ERC20_APPROVE_ABI);

/** A single unsigned transaction the caller signs and broadcasts with their own wallet/provider. */
export interface TransactionCall {
  /** EVM chain id, when known. */
  chainId?: number;
  /** Contract to call. */
  to: string;
  /** ABI-encoded calldata. */
  data: HexString;
  /** Native value to attach, as a base-unit decimal string (`'0'` for ERC-20 funding). */
  value: string;
  /** The function invoked (for inspection / re-encoding). */
  functionName: string;
  /** Minimal human-readable ABI for `functionName` (for inspection / re-encoding). */
  abi: readonly string[];
  /** Decoded arguments, in ABI order (bigints are returned as strings). */
  args: unknown[];
}

export type PayoutFundingType = 'Instant' | 'Scheduled' | 'Escrow' | 'Pool';

export interface FundingSwapSummary {
  amountIn: bigint | string;
  amountOut: bigint | string;
  /** token path; `path[0]` is the funder's input token (`0x0` = native), `path[last]` the funding token. */
  path: string[];
}

export interface InstantFundingPayout {
  receiver: string;
  /** base units */
  amount: bigint | string;
  token: string;
  memo?: string;
}

export interface BuildPayoutFundingTransactionParams {
  payoutType: PayoutFundingType | string;
  chainId?: number;
  /** UniversalDexRouter address (the funding entry contract). */
  routerAddress: string;
  /** Merkle (Scheduled) or Escrow (Pool/Escrow) payout contract. Not used for Instant. */
  payoutContractAddress?: string;
  /** ERC-20 funding token (the payout currency). `0x0` only when funding natively via a swap. */
  fundingToken: string;
  /** Total amount to fund, in base units. */
  fundingAmount: bigint | string;
  /** Payout id encoded as bytes32 (`externalBatchId`) — required for Scheduled / Pool / Escrow create. */
  externalBatchId?: HexString;
  timestamp?: number | bigint;
  /** The address that signed the funding digest (the batch signer). */
  signer?: string;
  /** Who may withdraw unclaimed funds; defaults to `signer`. */
  withdrawalWallet?: string;
  /** The funding signature bytes (just the signature; no `timestamp:signer:` prefix). */
  signature?: HexString | string;
  /** Scheduled only. */
  merkleRoot?: HexString;
  gracePeriod?: number | bigint;
  disapprovalDeadline?: number | bigint;
  /** Pool/Escrow only. */
  lockDuration?: number | bigint;
  /** Escrow/Pool top-up: fund an already-created escrow batch instead of creating one. */
  escrowBatchId?: HexString;
  topUp?: boolean;
  /** Instant only. */
  instant?: {
    payouts: InstantFundingPayout[];
    /** Nonce the instant batch hash was computed over, already normalized to bytes32. */
    salt: HexString;
    /** `generateInstantPayoutHash(payments, nonce)`. */
    batchHash: HexString;
    /** Max acceptable platform fee, basis points (contract max 30). Defaults to 30 (a ceiling, not a charge). */
    feeBps?: number | bigint;
  };
  /**
   * Explicit swap summary when the funder pays in a token other than the funding token. Omit for
   * the default direct funding (funder pays in the funding token, no swap).
   */
  payoutSummary?: FundingSwapSummary;
  /** Unix-seconds deadline for any swap; defaults to now + 20 minutes. */
  swapDeadline?: number | bigint;
}

/** Coerce to a bigint in base units, with a labelled error. Shared with `./p2id`. */
export function toBigInt(
  value: bigint | string | number,
  label: string,
): bigint {
  try {
    return typeof value === 'bigint' ? value : BigInt(value);
  } catch {
    throw new Error(`${label} must be an integer in base units`);
  }
}

/** Checksum a required address, with a labelled error. Shared with `./p2id`. */
export function addr(value: string, label: string): string {
  if (!value) throw new Error(`${label} is required`);
  return getAddress(value);
}

/** Make decoded args JSON-safe (bigints → strings). Shared with `./p2id`. */
export function serializeArgs(args: unknown[]): unknown[] {
  return args.map((arg) => {
    if (typeof arg === 'bigint') return arg.toString();
    if (Array.isArray(arg)) return serializeArgs(arg);
    if (arg && typeof arg === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(arg as Record<string, unknown>)) {
        out[k] =
          typeof v === 'bigint'
            ? v.toString()
            : Array.isArray(v)
              ? serializeArgs(v)
              : v;
      }
      return out;
    }
    return arg;
  });
}

function routerCall(
  functionName: string,
  args: unknown[],
  to: string,
  value: bigint,
  chainId?: number,
): TransactionCall {
  return {
    chainId,
    to,
    data: routerInterface.encodeFunctionData(functionName, args) as HexString,
    value: value.toString(),
    functionName,
    abi: [
      UNIVERSAL_DEX_ROUTER_FUNDING_ABI.find((f) =>
        f.includes(`function ${functionName}(`),
      )!,
    ],
    args: serializeArgs(args),
  };
}

/** Build an ERC-20 `approve` call (spender is the funding contract). Shared with `./p2id`. */
export function approveCall(
  token: string,
  spender: string,
  amount: bigint,
  chainId?: number,
): TransactionCall {
  return {
    chainId,
    to: token,
    data: erc20Interface.encodeFunctionData('approve', [
      spender,
      amount,
    ]) as HexString,
    value: '0',
    functionName: 'approve',
    abi: [...ERC20_APPROVE_ABI],
    args: serializeArgs([spender, amount]),
  };
}

/**
 * Build the unsigned on-chain funding transaction for a finalized payout, mirroring what the
 * funding URL would submit. The default path is direct funding — the funder pays in the funding
 * token with no swap (`path = [token, token]`, `amountIn == amountOut == fundingAmount`). Pass an
 * explicit `payoutSummary` to fund via a swap from another token.
 *
 * The SDK has no chain provider: this returns the transaction(s) to sign, it does not broadcast.
 * For ERC-20 funding, send `approve` first only if the funder's current allowance to the router is
 * below the amount (check that with your own provider).
 */
export function buildPayoutFundingTransaction(
  params: BuildPayoutFundingTransactionParams,
): FundingTransactionBundle {
  const router = addr(params.routerAddress, 'routerAddress');
  const fundingToken = addr(params.fundingToken, 'fundingToken');
  const fundingAmount = toBigInt(params.fundingAmount, 'fundingAmount');
  const chainId = params.chainId;
  const swapDeadline = params.swapDeadline
    ? toBigInt(params.swapDeadline, 'swapDeadline')
    : BigInt(Math.floor(Date.now() / 1000) + 20 * 60);

  const type = params.payoutType;

  if (type === 'Instant') {
    if (!params.instant) {
      throw new Error('instant payouts require the `instant` parameter');
    }
    const { payouts, salt, batchHash, feeBps } = params.instant;
    if (!payouts.length) throw new Error('instant payouts cannot be empty');

    const tokens = new Set(
      payouts.map((p) => addr(p.token, 'payout token').toLowerCase()),
    );
    if (tokens.size !== 1) {
      throw new Error(
        'buildPayoutFundingTransaction builds direct (no-swap) instant funding, which needs a single payout token; provide an explicit multi-token flow otherwise',
      );
    }
    const tokenIn = addr(payouts[0].token, 'payout token');
    const total = payouts.reduce(
      (sum, p) => sum + toBigInt(p.amount, 'payout amount'),
      0n,
    );
    const summary = params.payoutSummary ?? {
      amountIn: total,
      amountOut: total,
      path: [tokenIn, tokenIn],
    };
    const isNative = summary.path[0] === ZERO_ADDRESS;
    const amountIn = toBigInt(summary.amountIn, 'amountIn');

    const call = routerCall(
      'batchPay',
      [
        payouts.map((p) => ({
          receiver: addr(p.receiver, 'payout receiver'),
          amount: toBigInt(p.amount, 'payout amount'),
          token: addr(p.token, 'payout token'),
          memo: p.memo ?? '',
        })),
        [
          {
            amountIn,
            amountOut: toBigInt(summary.amountOut, 'amountOut'),
            path: summary.path.map((t) =>
              t === ZERO_ADDRESS ? ZERO_ADDRESS : addr(t, 'path token'),
            ),
          },
        ],
        isNative ? ZERO_ADDRESS : tokenIn,
        swapDeadline,
        feeBps === undefined ? 30n : toBigInt(feeBps, 'feeBps'),
        batchHash,
        salt,
      ],
      router,
      isNative ? amountIn : 0n,
      chainId,
    );
    return makeFundingBundle(
      isNative ? undefined : approveCall(tokenIn, router, amountIn, chainId),
      call,
    );
  }

  // Scheduled / Pool / Escrow all forward through the router into a payout contract.
  const summary = params.payoutSummary ?? {
    amountIn: fundingAmount,
    amountOut: fundingAmount,
    path: [fundingToken, fundingToken],
  };
  const tokenIn = summary.path[0];
  const isNative = tokenIn === ZERO_ADDRESS;
  const amountIn = toBigInt(summary.amountIn, 'amountIn');
  const summaryTuple = {
    amountIn,
    amountOut: toBigInt(summary.amountOut, 'amountOut'),
    path: summary.path.map((t) =>
      t === ZERO_ADDRESS ? ZERO_ADDRESS : addr(t, 'path token'),
    ),
  };
  const value = isNative ? amountIn : 0n;
  const approve = isNative
    ? undefined
    : approveCall(getAddress(tokenIn), router, amountIn, chainId);

  if (type === 'Scheduled') {
    const payoutContract = addr(
      params.payoutContractAddress ?? '',
      'payoutContractAddress (Merkle batch payout contract)',
    );
    if (!params.externalBatchId) throw new Error('externalBatchId is required');
    if (!params.merkleRoot) throw new Error('merkleRoot is required');
    if (!params.signer) throw new Error('signer is required');
    if (!params.signature) throw new Error('signature is required');
    const signer = addr(params.signer, 'signer');
    const call = routerCall(
      'createMerkleBatch',
      [
        payoutContract,
        summaryTuple,
        params.externalBatchId,
        toBigInt(params.timestamp ?? 0, 'timestamp'),
        signer,
        params.merkleRoot,
        toBigInt(params.gracePeriod ?? 0, 'gracePeriod'),
        toBigInt(params.disapprovalDeadline ?? 0, 'disapprovalDeadline'),
        params.withdrawalWallet ? addr(params.withdrawalWallet, 'withdrawalWallet') : signer,
        params.signature,
        fundingAmount,
        swapDeadline,
      ],
      router,
      value,
      chainId,
    );
    return makeFundingBundle(approve, call);
  }

  if (type === 'Escrow' || type === 'Pool') {
    const payoutContract = addr(
      params.payoutContractAddress ?? '',
      'payoutContractAddress (Escrow batch payout contract)',
    );

    if (params.topUp) {
      if (!params.escrowBatchId) {
        throw new Error('escrowBatchId is required to top up an escrow batch');
      }
      const call = routerCall(
        'addFundsToEscrow',
        [
          payoutContract,
          params.escrowBatchId,
          summaryTuple,
          fundingAmount,
          swapDeadline,
        ],
        router,
        value,
        chainId,
      );
      return makeFundingBundle(approve, call);
    }

    if (!params.externalBatchId) throw new Error('externalBatchId is required');
    if (!params.signer) throw new Error('signer is required');
    if (!params.signature) throw new Error('signature is required');
    if (params.lockDuration === undefined) {
      throw new Error('lockDuration is required to create an escrow batch');
    }
    const signer = addr(params.signer, 'signer');
    const call = routerCall(
      'createEscrow',
      [
        payoutContract,
        summaryTuple,
        params.externalBatchId,
        toBigInt(params.timestamp ?? 0, 'timestamp'),
        signer,
        fundingToken,
        fundingAmount,
        toBigInt(params.lockDuration, 'lockDuration'),
        params.withdrawalWallet ? addr(params.withdrawalWallet, 'withdrawalWallet') : signer,
        params.signature,
        swapDeadline,
      ],
      router,
      value,
      chainId,
    );
    return makeFundingBundle(approve, call);
  }

  throw new Error(`Unsupported payout type for funding transaction: ${type}`);
}

// ---------------------------------------------------------------------------
// Transaction bundles — an ordered set of unsigned transactions with a bound
// `send`. The builders stay the pure source of truth; `send` needs the caller's
// own provider/signer (the SDK never holds one), and so does Safe/multisig use,
// which feeds `bundle.transactions` straight in.
// ---------------------------------------------------------------------------

/** A raw transaction request, as both ethers and viem accept it. */
export interface EvmTransactionRequest {
  to: string;
  data: HexString;
  value: bigint;
  chainId?: number;
}

/** The result of broadcasting a transaction; an ethers `TransactionResponse` satisfies this. */
export interface SentTransaction {
  hash: string;
  wait?: (confirmations?: number) => Promise<unknown>;
}

/**
 * How to broadcast a bundle's transactions. Either:
 * - an **ethers-style signer** — an object with `sendTransaction` (a connected `Wallet`/`Signer`);
 *   when it also exposes `getAddress` + `provider`, the bundle can skip a redundant first step
 *   (an already-sufficient `approve`, or an already-deployed vault) by reading chain state first; or
 * - a **signing/send function** `(tx) => hash | SentTransaction`, for custom wallets, relays or
 *   bespoke signing. Make it resolve only once the tx is mined, or ordering between steps is not
 *   guaranteed.
 */
export type EvmTransactionSender =
  | ((tx: EvmTransactionRequest) => Promise<SentTransaction | string>)
  | {
      sendTransaction: (
        tx: EvmTransactionRequest,
      ) => Promise<SentTransaction | string>;
      getAddress?: () => Promise<string>;
      provider?: unknown;
    };

export interface BundleSendOptions {
  /** Confirmations to wait for each tx, when the sender returns a waitable response. */
  confirmations?: number;
  /** Funding bundles: skip the ERC-20 `approve` (you know the funder already approved enough). */
  skipApprove?: boolean;
  /** Claim bundles: skip the vault `deploy` (you know the vault is already deployed). */
  skipDeploy?: boolean;
}

/** The transaction hashes a bundle sent, in order (skipped optional steps omitted). */
export interface TransactionBundleResult {
  hashes: string[];
}

/**
 * An ordered set of unsigned transactions and a `send` to broadcast them. The SDK has no provider,
 * so it never signs or broadcasts: either `send` them with a signer you pass, or take the raw
 * `transactions` (e.g. into a Safe/multisig). Steps are ordered — a later step depends on earlier
 * ones having mined.
 */
export interface TransactionBundle {
  /** The ordered unsigned transactions. Feed these into a Safe/multisig as-is. */
  transactions: TransactionCall[];
  /** Broadcast the transactions in order with a signer or send-function; returns the hashes. */
  send(
    sender: EvmTransactionSender,
    options?: BundleSendOptions,
  ): Promise<TransactionBundleResult>;
}

/** Resolve a sender into a `(tx) => SentTransaction | string` and the signer object (if any). */
export function normalizeSender(sender: EvmTransactionSender): {
  signerObject: Extract<EvmTransactionSender, { sendTransaction: unknown }> | null;
  sendTx: (tx: EvmTransactionRequest) => Promise<SentTransaction | string>;
} {
  if (typeof sender === 'function') {
    return { signerObject: null, sendTx: sender };
  }
  return { signerObject: sender, sendTx: (tx) => sender.sendTransaction(tx) };
}

/** Broadcast one call and resolve to its hash (waiting for it to mine when the sender can wait). */
export async function sendStep(
  sendTx: (tx: EvmTransactionRequest) => Promise<SentTransaction | string>,
  call: TransactionCall,
  confirmations?: number,
): Promise<string> {
  const sent = await sendTx({
    to: call.to,
    data: call.data,
    value: BigInt(call.value),
    chainId: call.chainId,
  });
  if (typeof sent === 'string') return sent;
  if (sent && typeof sent.wait === 'function') await sent.wait(confirmations);
  return sent?.hash ?? String(sent);
}

/** A funding bundle: an optional ERC-20 `approve`, then the funding `call`. */
export interface FundingTransactionBundle extends TransactionBundle {
  /** ERC-20 approval the funder sends first (absent for native funding, or when none is needed). */
  approve?: TransactionCall;
  /** The funding call itself. */
  call: TransactionCall;
}

/** Broadcast a funding bundle: `approve` (if present and not already sufficient) then `call`. */
async function sendFundingBundle(
  approve: TransactionCall | undefined,
  call: TransactionCall,
  sender: EvmTransactionSender,
  options: BundleSendOptions,
): Promise<TransactionBundleResult> {
  const { signerObject, sendTx } = normalizeSender(sender);
  const hashes: string[] = [];

  if (approve && !options.skipApprove) {
    let needsApprove = true;
    // Best-effort allowance read: only with an ethers-style signer (address + provider).
    if (
      signerObject &&
      typeof signerObject.getAddress === 'function' &&
      signerObject.provider
    ) {
      try {
        const amount = BigInt(String((approve.args ?? [])[1] ?? '0'));
        const owner = await signerObject.getAddress();
        const erc20 = new Contract(
          approve.to,
          ['function allowance(address,address) view returns (uint256)'],
          signerObject as never,
        );
        const current: bigint = await erc20.allowance(owner, call.to);
        needsApprove = current < amount;
      } catch {
        needsApprove = true;
      }
    }
    if (needsApprove) hashes.push(await sendStep(sendTx, approve, options.confirmations));
  }

  hashes.push(await sendStep(sendTx, call, options.confirmations));
  return { hashes };
}

/** Broadcast a bundle's transactions in order, waiting for each; returns the hashes. */
export async function sendBundleTransactions(
  transactions: TransactionCall[],
  sender: EvmTransactionSender,
  options: BundleSendOptions = {},
): Promise<TransactionBundleResult> {
  const { sendTx } = normalizeSender(sender);
  const hashes: string[] = [];
  for (const call of transactions) {
    hashes.push(await sendStep(sendTx, call, options.confirmations));
  }
  return { hashes };
}

/**
 * Wrap transactions in a `TransactionBundle` (ordered, sent in sequence) merged with domain-specific
 * named fields. For bundles whose steps need no allowance/deploy skip logic (e.g. a single claim tx).
 */
export function makeBundle<T extends object>(
  transactions: TransactionCall[],
  named: T,
): T & TransactionBundle {
  return {
    ...named,
    transactions,
    send: (sender, options = {}) =>
      sendBundleTransactions(transactions, sender, options),
  } as T & TransactionBundle;
}

/** Assemble a funding bundle with its `send` bound. */
export function makeFundingBundle(
  approve: TransactionCall | undefined,
  call: TransactionCall,
): FundingTransactionBundle {
  const transactions = approve ? [approve, call] : [call];
  const bundle: FundingTransactionBundle = {
    approve,
    call,
    transactions,
    send: (sender, options = {}) =>
      sendFundingBundle(approve, call, sender, options),
  };
  return bundle;
}

