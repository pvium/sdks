import { Contract, JsonRpcProvider } from 'ethers';
const FACTORY_PROD = '0x58982A37b8B0d48A10aB370e000a837cF916526a';
const FACTORY_SANDBOX = '0x06663e26Fd76A9D075a83D9a987ADD6d08a85A98';
const V1 = { prod: '0x310020527Bc13a765F85976217A34c394bF2F1f2', sandbox: '0x2BF1c5Addbf202dB65779829Bb9deC183409ec48' };
const V2 = { prod: '0x08766Fb58780AF3C6b6747AbbB8EeD87dC9FbaA1', sandbox: '0xBAd220346ba9800627f83009234F955eB1738110' };
const abi = [
  'function defaultVerifier() view returns (address)',
  'function proposedDefaultVerifier() view returns (address)',
  'function proposedDefaultEta() view returns (uint64)',
  'function DEFAULT_VERIFIER_DELAY() view returns (uint64)',
];
const targets = [
  ['Base mainnet (8453)', 'https://mainnet.base.org', FACTORY_PROD, V1.prod, V2.prod],
  ['Ethereum (1)', 'https://eth.llamarpc.com', FACTORY_PROD, V1.prod, V2.prod],
  ['BSC (56)', 'https://bsc-dataseed.binance.org', FACTORY_PROD, V1.prod, V2.prod],
  ['Base Sepolia (84532)', 'https://sepolia.base.org', FACTORY_SANDBOX, V1.sandbox, V2.sandbox],
];
const label = (a, v1, v2) => a==='0x0000000000000000000000000000000000000000' ? 'none' : a.toLowerCase()===v1.toLowerCase() ? 'V1' : a.toLowerCase()===v2.toLowerCase() ? 'V2' : a;
for (const [name, rpc, factory, v1, v2] of targets) {
  try {
    const f = new Contract(factory, abi, new JsonRpcProvider(rpc));
    const [def, prop, eta] = await Promise.all([f.defaultVerifier(), f.proposedDefaultVerifier().catch(()=>'0x0000000000000000000000000000000000000000'), f.proposedDefaultEta().catch(()=>0n)]);
    const etaN = Number(eta);
    const when = etaN ? new Date(etaN*1000).toISOString() : '—';
    console.log(`${name}: default=${label(def,v1,v2)} | proposed=${label(prop,v1,v2)}${etaN?` (activates ${when})`:''}`);
  } catch(e){ console.log(`${name}: probe failed (${e.shortMessage||e.code})`); }
}
