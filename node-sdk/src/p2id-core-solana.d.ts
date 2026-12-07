/**
 * `@pvium/p2id-core` exposes its Solana API only through the package `exports` map
 * (`@pvium/p2id-core/solana`), which this package's classic `node` module resolution cannot see.
 * Node itself resolves the subpath fine at runtime (the package ships a CJS build), so this shim
 * only teaches TypeScript where the declarations live. None of these types appear in the SDK's
 * public surface — `src/p2id-solana.ts` re-declares what it exports — so consumers never need
 * this mapping themselves.
 */
declare module '@pvium/p2id-core/solana' {
  export * from '@pvium/p2id-core/dist/esm/solana/index';
}
