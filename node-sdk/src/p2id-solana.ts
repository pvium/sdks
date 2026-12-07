/**
 * P2ID funding on Solana. The public entrypoint is `sdk.p2id.fundIdentity({ chain: 'solana', ... })`
 * (or `'solana-testnet'`), which routes here; the EVM logic stays in `./p2id`.
 *
 * The protocol (PDA derivation, account lists, recorded program ids and factories) comes from
 * `@pvium/p2id-core/solana`, which — like this module — has no `@solana/web3.js` dependency.
 * Everything is derived offline except one value: the vault's `deposit_seq`, the sequence number
 * the on-chain router demands the new deposit record's PDA be derived from. `send` resolves it
 * with a single `getAccountInfo` read (via `rpcUrl` or a reader on the sender) unless the caller
 * passes `depositId` explicitly.
 */
import {
  identityHash as p2idIdentityHash,
  resolveIdentityType,
} from '@pvium/p2id-core';
import {
  depositAddress,
  fundAccounts,
  p2idAddressForHash,
  solanaFactory,
  solanaPrograms,
} from '@pvium/p2id-core/solana';
import { HexString, ZERO_BYTES32, toBigInt } from './funding';

/** A Solana address or program id, base58. */
export type SolanaPubkey = string;

export interface SolanaAccountMeta {
  pubkey: SolanaPubkey;
  isSigner: boolean;
  isWritable: boolean;
}

/**
 * One instruction, client-agnostic: base58 pubkeys and raw data bytes. Adapt to `@solana/web3.js`
 * v1 with
 * ```ts
 * new TransactionInstruction({
 *   programId: new PublicKey(ix.programId),
 *   keys: ix.keys.map((k) => ({ ...k, pubkey: new PublicKey(k.pubkey) })),
 *   data: Buffer.from(ix.data),
 * })
 * ```
 * (`@solana/kit` consumes the base58 strings directly.)
 */
export interface SolanaInstruction {
  programId: SolanaPubkey;
  keys: SolanaAccountMeta[];
  data: Uint8Array;
}

/** Return an account's raw data, or null when the account does not exist. */
export type SolanaAccountReader = (
  address: SolanaPubkey,
) => Promise<Uint8Array | null>;

/**
 * Broadcasts the funding instruction with whatever Solana client the caller uses: a plain
 * function (sign + send the instruction, return the signature), or an object whose
 * `getAccountData` also lets the bundle read the vault's `deposit_seq` (and retry cleanly when
 * two funders race on the same vault).
 */
export type SolanaInstructionSender =
  | ((instructions: SolanaInstruction[]) => Promise<string>)
  | {
      sendInstructions: (
        instructions: SolanaInstruction[],
      ) => Promise<string>;
      getAccountData?: SolanaAccountReader;
    };

export interface SolanaBundleSendOptions {
  /** The vault's current `deposit_seq`; skips the read (you own the counter). */
  depositId?: number | bigint;
  /** JSON-RPC endpoint to read `deposit_seq` from, when the sender cannot. */
  rpcUrl?: string;
  /** Collision retries when the deposit id was read (two funders racing one vault). Default 3. */
  retries?: number;
  /**
   * Prepend the permissionless `deploy_vault` instruction (the vault account does not exist yet —
   * always true together with `depositId: 0` for a never-funded identity). Detected automatically
   * when the deposit id is read instead of passed.
   */
  deployVault?: boolean;
}

export interface SolanaFundingSendResult {
  signature: string;
  /** The deposit id the landed instruction used (= the deposit record's PDA seed). */
  depositId: bigint;
  depositAddress: SolanaPubkey;
}

/**
 * The Solana counterpart of `FundingTransactionBundle`: everything derivable offline is on the
 * bundle; the one live value (`deposit_seq`) is resolved at `send`, or passed as `depositId`.
 */
export interface P2idSolanaFundingBundle {
  /** Discriminant against the EVM `FundingTransactionBundle` (which has `call`/`transactions`). */
  readonly kind: 'solana-funding';
  readonly environment: 'production' | 'sandbox';
  /** The identity's vault PDA — where the funds sit until claimed. */
  readonly vaultAddress: SolanaPubkey;
  /** The implementation program the instruction calls. */
  readonly program: SolanaPubkey;
  readonly instructionName: 'fund_sol' | 'fund_token';
  /** The deposit record PDA for a given id. */
  depositAddress(depositId: number | bigint): SolanaPubkey;
  /** Build the complete funding instruction for a known deposit id (pure, offline). */
  instruction(depositId: number | bigint): SolanaInstruction;
  /**
   * The permissionless router `deploy_vault` instruction that creates the vault account (the
   * funder pays its rent). Needed once per identity, in the same transaction before the first
   * funding instruction; `send` prepends it automatically when it reads the vault as missing.
   */
  deployVaultInstruction(): SolanaInstruction;
  /** Resolve the deposit id (unless given), build, broadcast, and retry on an id collision. */
  send(
    sender: SolanaInstructionSender,
    options?: SolanaBundleSendOptions,
  ): Promise<SolanaFundingSendResult>;
}

export interface BuildP2idSolanaFundingTransactionParams {
  identityType: string;
  identityValue: string;
  /** Amount in base units (lamports for SOL, the mint's base units for a token). */
  amount: bigint | string;
  /** SPL token mint (base58) to fund with; omit for native SOL. */
  token?: string;
  /** The mint's token program when it is Token-2022; defaults to classic SPL Token. */
  tokenProgram?: SolanaPubkey;
  /** P2ID environment; derived from `chain` when omitted (production unless a testnet). */
  environment?: 'production' | 'sandbox';
  chain?: string;
  /** Pin a verifier PROGRAM; omit for the newest recorded for the environment. */
  verifier?: SolanaPubkey;
  /** Seconds after which the funder may reclaim if unclaimed. Defaults to 7 days. */
  refundWindowSeconds?: number | bigint;
  /** Optional 32-byte constraint commitment / reference tags (default zero). */
  constraint?: HexString;
  ref?: HexString;
  /** The one account allowed to reclaim after the refund window (defaults to the funder). */
  refunder?: SolanaPubkey;
  /** Who pays and signs. Required (it is part of the instruction's account list). */
  funder: SolanaPubkey;
  /** Derive against another factory than the environment's recorded one. */
  factoryAddress?: SolanaPubkey;
  /** Required with a custom `factoryAddress`: that factory's policy account. */
  policy?: SolanaPubkey;
  /** The vault's current `deposit_seq`, if you track it; otherwise resolved at `send`. */
  depositId?: number | bigint;
  /** JSON-RPC endpoint for the `deposit_seq` read at `send` time. */
  rpcUrl?: string;
}

/** The Solana payout chains: mainnet and devnet (the sandbox environment). */
export type P2idSolanaChain = 'solana' | 'solana-testnet';

/** `true` for the Solana payout chains (`solana`, `solana-testnet`, …). */
export function isSolanaChain(chain?: string): boolean {
  return (chain ?? '').toLowerCase().includes('solana');
}

// ---------------------------------------------------------------------------
// Instruction encoding (Anchor): 8-byte discriminator + Borsh-encoded args.
// ---------------------------------------------------------------------------

/** sha256("global:fund_sol")[0..8] — fixed by the instruction's name, pinned from the IDL. */
const FUND_SOL_DISCRIMINATOR = new Uint8Array([156, 129, 219, 34, 161, 214, 231, 56]);
/** sha256("global:fund_token")[0..8]. */
const FUND_TOKEN_DISCRIMINATOR = new Uint8Array([97, 117, 153, 75, 80, 119, 17, 52]);
/** sha256("global:deploy_vault")[0..8] — the router's permissionless vault creation. */
const DEPLOY_VAULT_DISCRIMINATOR = new Uint8Array([41, 91, 234, 223, 0, 198, 251, 170]);

const SOLANA_SYSTEM_PROGRAM_ID: SolanaPubkey = '11111111111111111111111111111111';

/**
 * Where `deposit_seq` sits in the router's Vault account:
 * 8 (discriminator) + 1 version + 32 factory + 32 identity_hash + 32 ns_hash + 32 owner
 * + 8 latest_proof_iat + 8 owner_revision + 32 owner_verifier + 8 owner_key_set_revision.
 */
const VAULT_DEPOSIT_SEQ_OFFSET = 193;

function u64le(value: bigint, label: string): Uint8Array {
  if (value < 0n || value > 0xffffffffffffffffn) {
    throw new Error(`${label} must fit an unsigned 64-bit integer`);
  }
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, value, true);
  return out;
}

function i64le(value: bigint, label: string): Uint8Array {
  if (value < -(2n ** 63n) || value >= 2n ** 63n) {
    throw new Error(`${label} must fit a signed 64-bit integer`);
  }
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigInt64(0, value, true);
  return out;
}

function bytes32(value: HexString | undefined, label: string): Uint8Array {
  const hex = (value ?? ZERO_BYTES32).replace(/^0x/, '');
  if (hex.length !== 64 || !/^[0-9a-fA-F]*$/.test(hex)) {
    throw new Error(`${label} must be 32 bytes of hex`);
  }
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

const BASE58_ALPHABET =
  '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

/** Decode a base58 pubkey to its 32 bytes (p2id-core exposes one too; local to stay type-light). */
function base58ToBytes(value: string, label: string): Uint8Array {
  let n = 0n;
  for (const ch of value) {
    const digit = BASE58_ALPHABET.indexOf(ch);
    if (digit < 0) throw new Error(`${label} is not base58: ${value}`);
    n = n * 58n + BigInt(digit);
  }
  const out = new Uint8Array(32);
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  if (n !== 0n) throw new Error(`${label} must be a 32-byte base58 key: ${value}`);
  // Leading '1's encode leading zero bytes; the fixed 32-byte width already accounts for them
  // unless the value is too short overall.
  let leading = 0;
  for (const ch of value) {
    if (ch !== '1') break;
    leading++;
  }
  let nonZero = 0;
  while (nonZero < 32 && out[nonZero] === 0) nonZero++;
  if (leading > nonZero) throw new Error(`${label} must be a 32-byte base58 key: ${value}`);
  return out;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value); // global in Node ≥ 16 and every browser
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/**
 * The instruction data of `fund_sol`/`fund_token`:
 * `discriminator ‖ amount u64le ‖ constraint[32] ‖ refund_window i64le ‖ refunder Option<Pubkey> ‖ reference[32]`.
 */
function encodeFundInstructionData(input: {
  discriminator: Uint8Array;
  amount: bigint;
  constraint?: HexString;
  refundWindowSeconds: bigint;
  refunder?: SolanaPubkey;
  ref?: HexString;
}): Uint8Array {
  return concatBytes(
    input.discriminator,
    u64le(input.amount, 'amount'),
    bytes32(input.constraint, 'constraint'),
    i64le(input.refundWindowSeconds, 'refundWindowSeconds'),
    input.refunder
      ? concatBytes(new Uint8Array([1]), base58ToBytes(input.refunder, 'refunder'))
      : new Uint8Array([0]),
    bytes32(input.ref, 'ref'),
  );
}

/** Read a vault account's `deposit_seq`; a missing vault account means 0 (first deposit). */
export function decodeVaultDepositSeq(data: Uint8Array | null): bigint {
  if (!data) return 0n;
  if (data.length < VAULT_DEPOSIT_SEQ_OFFSET + 8) {
    throw new Error(`vault account data is too short (${data.length} bytes) to hold deposit_seq`);
  }
  return new DataView(data.buffer, data.byteOffset + VAULT_DEPOSIT_SEQ_OFFSET, 8).getBigUint64(0, true);
}

/** A `SolanaAccountReader` over plain JSON-RPC (`getAccountInfo`, base64), no client library. */
export function solanaRpcAccountReader(rpcUrl: string): SolanaAccountReader {
  return async (address: SolanaPubkey) => {
    const response = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'getAccountInfo',
        params: [address, { encoding: 'base64', commitment: 'confirmed' }],
      }),
    });
    if (!response.ok) {
      throw new Error(`getAccountInfo failed: HTTP ${response.status}`);
    }
    const body = (await response.json()) as {
      error?: { message?: string };
      result?: { value: { data: [string, string] } | null };
    };
    if (body.error) throw new Error(`getAccountInfo failed: ${body.error.message}`);
    const value = body.result?.value;
    return value ? base64ToBytes(value.data[0]) : null;
  };
}

// ---------------------------------------------------------------------------
// The funding bundle.
// ---------------------------------------------------------------------------

/**
 * Build the Solana funding plan for a P2ID identity — the counterpart of
 * `buildP2idFundingTransaction`. SPL tokens need no `approve` step (the funder signs the
 * transfer directly), so the bundle holds exactly one instruction; it is fully derivable
 * offline except the deposit id (see `send`).
 */
export function buildP2idSolanaFundingTransaction(
  params: BuildP2idSolanaFundingTransactionParams,
): P2idSolanaFundingBundle {
  const environment =
    params.environment ??
    ((params.chain ?? '').toLowerCase().match(/testnet|devnet|local/)
      ? 'sandbox'
      : 'production');

  const typeId = resolveIdentityType(params.identityType as never);
  if (typeId === undefined || typeId === null) {
    throw new Error(`Unknown P2ID identity type: ${params.identityType}`);
  }
  const identityValue = String(params.identityValue ?? '').replace(/^@/, '');
  const idHash = p2idIdentityHash(typeId, identityValue) as HexString;

  if (!params.funder) {
    throw new Error(
      'Solana funding needs `funder` (the paying wallet is part of the instruction account list)',
    );
  }
  if (params.factoryAddress && !params.policy) {
    throw new Error('pass `policy` with a custom `factoryAddress`');
  }

  const amount = toBigInt(params.amount, 'amount');
  const refundWindow = toBigInt(
    params.refundWindowSeconds ?? 7 * 24 * 60 * 60,
    'refundWindowSeconds',
  );
  const mint = params.token;

  const envOptions = {
    environment,
    ...(params.factoryAddress ? { factory: params.factoryAddress } : {}),
  } as const;
  const vaultAddress = p2idAddressForHash(idHash, envOptions);
  const data = encodeFundInstructionData({
    discriminator: mint ? FUND_TOKEN_DISCRIMINATOR : FUND_SOL_DISCRIMINATOR,
    amount,
    constraint: params.constraint,
    refundWindowSeconds: refundWindow,
    refunder: params.refunder,
    ref: params.ref,
  });

  const buildInstruction = (depositId: number | bigint): SolanaInstruction => {
    const { program, accounts } = fundAccounts({
      identityHash: idHash,
      depositId,
      funder: params.funder,
      ...envOptions,
      ...(params.verifier ? { verifierProgram: params.verifier } : {}),
      ...(params.policy ? { policy: params.policy } : {}),
      ...(mint
        ? { mint, ...(params.tokenProgram ? { tokenProgram: params.tokenProgram } : {}) }
        : {}),
    } as Parameters<typeof fundAccounts>[0]);

    // Metas in the exact order and mutability of the Anchor instruction (pinned from the IDL).
    const meta = (
      pubkey: SolanaPubkey,
      isWritable = false,
      isSigner = false,
    ): SolanaAccountMeta => ({ pubkey, isWritable, isSigner });
    const a = accounts as typeof accounts & {
      vaultMint?: SolanaPubkey;
      mint?: SolanaPubkey;
      funderTokenAccount?: SolanaPubkey;
      vaultTokenAccount?: SolanaPubkey;
      tokenProgram?: SolanaPubkey;
      associatedTokenProgram?: SolanaPubkey;
    };
    const keys = mint
      ? [
          meta(a.factory),
          meta(a.verifierConfig),
          meta(a.vault, true),
          meta(a.deposit, true),
          meta(a.vaultMint!, true),
          meta(a.policy),
          meta(a.policyProgram),
          meta(a.funder, true, true),
          meta(a.implAuthority),
          meta(a.mint!),
          meta(a.funderTokenAccount!, true),
          meta(a.vaultTokenAccount!, true),
          meta(a.routerProgram),
          meta(a.tokenProgram!),
          meta(a.associatedTokenProgram!),
          meta(a.systemProgram),
        ]
      : [
          meta(a.factory),
          meta(a.verifierConfig),
          meta(a.vault, true),
          meta(a.deposit, true),
          meta(a.policy),
          meta(a.policyProgram),
          meta(a.funder, true, true),
          meta(a.implAuthority),
          meta(a.routerProgram),
          meta(a.systemProgram),
        ];
    return { programId: program, keys, data };
  };

  const deployVaultInstruction = (): SolanaInstruction => {
    const factory =
      params.factoryAddress ?? solanaFactory({ environment })?.address;
    if (!factory) {
      throw new Error(
        `no Solana factory is recorded for the ${environment} environment; pass \`factoryAddress\``,
      );
    }
    return {
      programId: solanaPrograms(envOptions).router,
      keys: [
        { pubkey: factory, isWritable: false, isSigner: false },
        { pubkey: vaultAddress, isWritable: true, isSigner: false },
        { pubkey: params.funder, isWritable: true, isSigner: true },
        { pubkey: SOLANA_SYSTEM_PROGRAM_ID, isWritable: false, isSigner: false },
      ],
      data: concatBytes(DEPLOY_VAULT_DISCRIMINATOR, bytes32(idHash, 'identityHash')),
    };
  };

  const resolveReader = (
    sender: SolanaInstructionSender,
    options?: SolanaBundleSendOptions,
  ): SolanaAccountReader | undefined => {
    const rpcUrl = options?.rpcUrl ?? params.rpcUrl;
    if (rpcUrl) return solanaRpcAccountReader(rpcUrl);
    if (typeof sender === 'object' && sender.getAccountData) {
      return sender.getAccountData.bind(sender);
    }
    return undefined;
  };

  return {
    kind: 'solana-funding',
    environment,
    vaultAddress,
    program: solanaPrograms(envOptions).implementation,
    instructionName: mint ? 'fund_token' : 'fund_sol',
    depositAddress: (depositId) => depositAddress(vaultAddress, depositId, envOptions),
    instruction: buildInstruction,
    deployVaultInstruction,
    async send(sender, options) {
      const dispatch =
        typeof sender === 'function'
          ? sender
          : sender.sendInstructions.bind(sender);
      const reader = resolveReader(sender, options);

      let depositId = options?.depositId ?? params.depositId;
      let deploy = options?.deployVault ?? false;
      if (depositId === undefined) {
        if (!reader) {
          throw new Error(
            'The deposit id is on-chain state (the vault\'s deposit_seq): pass `depositId`, ' +
              'an `rpcUrl`, or a sender with `getAccountData`',
          );
        }
        const vaultData = await reader(vaultAddress);
        depositId = decodeVaultDepositSeq(vaultData);
        deploy = options?.deployVault ?? vaultData === null;
      }

      // Retry a deposit-id collision (another funder landed first) only when we can re-read the
      // counter and something moved — an explicit, unchanged id is the caller's to manage.
      const retries = options?.retries ?? 3;
      let id = BigInt(depositId);
      for (let attempt = 0; ; attempt++) {
        try {
          const instructions = deploy
            ? [deployVaultInstruction(), buildInstruction(id)]
            : [buildInstruction(id)];
          const signature = await dispatch(instructions);
          return {
            signature,
            depositId: id,
            depositAddress: depositAddress(vaultAddress, id, envOptions),
          };
        } catch (error) {
          if (!reader || attempt >= retries) throw error;
          const vaultData = await reader(vaultAddress);
          const current = decodeVaultDepositSeq(vaultData);
          const deployNow = vaultData === null;
          if (current === id && deployNow === deploy) throw error; // not a race — surface it
          id = current;
          deploy = deployNow;
        }
      }
    },
  };
}

// Deeper derivation (deposit/verifier-config/factory addresses, constraint messages, …) lives in
// `@pvium/p2id-core/solana`; these two mints' token-program ids are repeated here so `tokenProgram`
// can be set without importing it.
export const SOLANA_TOKEN_PROGRAM_ID: SolanaPubkey =
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const SOLANA_TOKEN_2022_PROGRAM_ID: SolanaPubkey =
  'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';

/** The P2ID vault PDA for an identity hash you already have — `p2idSolanaAddress` without the identity. */
export function p2idSolanaAddressForHash(
  identityHash: HexString,
  options: {
    environment?: 'production' | 'sandbox';
    factoryAddress?: SolanaPubkey;
  } = {},
): SolanaPubkey {
  return p2idAddressForHash(identityHash, {
    environment: options.environment ?? 'production',
    ...(options.factoryAddress ? { factory: options.factoryAddress } : {}),
  });
}

/** The P2ID vault PDA for an identity (base58): where to pay it on Solana, deployed or not. */
export function p2idSolanaAddress(input: {
  identityType: string;
  identityValue: string;
  environment?: 'production' | 'sandbox';
  chain?: string;
  factoryAddress?: SolanaPubkey;
}): SolanaPubkey {
  const typeId = resolveIdentityType(input.identityType as never);
  if (typeId === undefined || typeId === null) {
    throw new Error(`Unknown P2ID identity type: ${input.identityType}`);
  }
  const value = String(input.identityValue ?? '').replace(/^@/, '');
  const environment =
    input.environment ??
    ((input.chain ?? '').toLowerCase().match(/testnet|devnet|local/)
      ? 'sandbox'
      : 'production');
  return p2idAddressForHash(p2idIdentityHash(typeId, value) as HexString, {
    environment,
    ...(input.factoryAddress ? { factory: input.factoryAddress } : {}),
  });
}
