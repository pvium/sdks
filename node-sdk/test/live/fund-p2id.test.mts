// Live, opt-in: broadcasts a REAL direct P2ID deposit on-chain (spends funds). TypeScript, run via:
//
//   yarn test:fund-p2id        # builds, then runs this against the chain in .env
//
// SKIPs unless these are set in node-sdk/.env (gitignored):
//   PVIUM_FUNDER_PRIVATE_KEY   funded key (gas + token) on the target chain
//   MOCK_USDC_TOKEN_ADDRESS    ERC-20 to fund with (or set P2ID_TOKEN)
// Optional: RPC_URL (default https://sepolia.base.org), PVIUM_CHAIN (default base-testnet),
//   P2ID_IDENTITY ("github:octocat"), P2ID_AMOUNT (base units; default 1 whole token).
//
// Exercises sdk.p2id.fundIdentity(...) end to end: derive the vault, approve the factory, fund,
// and assert the vault balance increased by the funded amount.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  Contract,
  Interface,
  JsonRpcProvider,
  Wallet,
  formatUnits,
  id,
} from 'ethers';
import { p2idAddress } from '@pvium/p2id-core';
import sdkPkg from '../../dist/index.js';

const { PviumSdk, P2ID_FACTORY_FUNDING_ABI } =
  sdkPkg as typeof import('../../dist/index.js');

// The vault's funding event — `ref` is the last (non-indexed) field.
const FUNDED_EVENT_ABI = [
  'event Funded(uint256 indexed depositId, address indexed funder, address indexed token, uint256 amount, address verifier, bytes32 constraint, uint64 refundWindow, uint16 feeBps, bytes32 ref)',
];

const pk = process.env.PVIUM_FUNDER_PRIVATE_KEY;
const token = process.env.P2ID_TOKEN || process.env.MOCK_USDC_TOKEN_ADDRESS;
const RPC = process.env.RPC_URL || 'https://sepolia.base.org';
const chain = process.env.PVIUM_CHAIN || 'base-testnet';
const environment = /testnet|sepolia|local/i.test(chain) ? 'sandbox' : 'production';
const [idType, idVal] = (process.env.P2ID_IDENTITY || 'github:octocat').split(':');

const skip = !pk
  ? 'set PVIUM_FUNDER_PRIVATE_KEY in .env to run the live fund test'
  : !token
    ? 'set MOCK_USDC_TOKEN_ADDRESS (or P2ID_TOKEN) in .env to run the live fund test'
    : false;

const ERC20 = [
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address,address) view returns (uint256)',
  'function approve(address,uint256) returns (bool)',
];

test('live: fund a P2ID identity directly on-chain and confirm the vault balance increases', { skip }, async () => {
  const provider = new JsonRpcProvider(RPC);
  const wallet = new Wallet(pk as string, provider);
  const sdk = PviumSdk.init({ environment: environment as 'sandbox' | 'production', clientId: 'fund-p2id' });

  const erc20 = new Contract(token as string, ERC20, wallet);
  const decimals: bigint = await erc20.decimals();
  const symbol: string = await erc20.symbol().catch(() => '?');
  const amount = process.env.P2ID_AMOUNT
    ? BigInt(process.env.P2ID_AMOUNT)
    : 10n ** BigInt(decimals);

  const ethBal: bigint = await provider.getBalance(wallet.address);
  const tokenBal: bigint = await erc20.balanceOf(wallet.address);
  console.log(`funder ${wallet.address} | ${formatUnits(ethBal, 18)} ETH | ${formatUnits(tokenBal, Number(decimals))} ${symbol}`);
  assert.ok(ethBal > 0n, 'funder needs ETH for gas');
  assert.ok(tokenBal >= amount, `funder needs at least ${formatUnits(amount, Number(decimals))} ${symbol}`);

  // A reference tag the factory stores with the deposit (e.g. an invoice / correlation id).
  const ref = id(`pvium:p2id-live:${idType}:${idVal}:${Date.now()}`) as `0x${string}`;

  const plan = sdk.p2id.fundIdentity({
    identityType: idType,
    identityValue: idVal,
    token: token as string,
    amount,
    chain,
    refundWindowSeconds: 7 * 24 * 60 * 60,
    ref,
  });
  const factory = plan.call.to;

  // the SDK must encode our `ref` into the fund calldata
  const fundArgs = new Interface(P2ID_FACTORY_FUNDING_ABI).decodeFunctionData(
    plan.call.functionName,
    plan.call.data,
  );
  assert.equal(fundArgs.ref, ref, 'fund calldata must carry the ref we passed');
  // The vault is derived deterministically off-chain by the SDK (same value the create-path pays
  // and the factory's vaultFor would return) — no RPC lookup needed.
  const vault = p2idAddress({
    identityType: idType as never,
    identityValue: idVal,
    environment: environment as 'sandbox' | 'production',
  });
  console.log(`factory ${factory} | vault ${vault}`);

  const vaultBefore: bigint = await erc20.balanceOf(vault);

  // Drive the whole thing through the SDK executor: it checks the allowance, sends `approve`
  // (waiting for it to mine) when needed, then sends the fund `call`.
  const { hashes } = await plan.send(wallet, { confirmations: 1 });
  const hash = hashes[hashes.length - 1];
  hashes.slice(0, -1).forEach((h) => console.log('approve tx:', `https://sepolia.basescan.org/tx/${h}`));
  console.log('fund tx:', `https://sepolia.basescan.org/tx/${hash}`);

  const receipt = await provider.getTransactionReceipt(hash);
  assert.equal(receipt?.status, 1, 'fund transaction must succeed');

  // The vault emits `Funded`; decode it and confirm our `ref` round-tripped on-chain.
  const fundedIface = new Interface(FUNDED_EVENT_ABI);
  const fundedTopic = fundedIface.getEvent('Funded')!.topicHash;
  const fundedLog = (receipt?.logs ?? []).find((l) => l.topics[0] === fundedTopic);
  assert.ok(fundedLog, 'fund tx should emit a Funded event');
  const funded = fundedIface.parseLog({
    topics: [...fundedLog!.topics],
    data: fundedLog!.data,
  });
  assert.equal(funded?.args.ref, ref, 'on-chain Funded event must carry our ref');
  console.log(`Funded: depositId=${funded?.args.depositId} ref=${funded?.args.ref}`);

  const vaultAfter: bigint = await erc20.balanceOf(vault);
  assert.equal(
    vaultAfter - vaultBefore,
    amount,
    `vault balance should increase by the funded amount (${formatUnits(amount, Number(decimals))} ${symbol})`,
  );
  console.log(`vault balance: ${formatUnits(vaultBefore, Number(decimals))} → ${formatUnits(vaultAfter, Number(decimals))} ${symbol}`);
});
