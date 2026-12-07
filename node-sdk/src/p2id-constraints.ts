import { ApiMeta, PaginationMeta } from './types';

/**
 * Compliance constraints for P2ID deposits (`/v1/p2id/constraints`).
 *
 * A payer who needs strict compliance creates a constraint for the payee's identity. Pvium hashes
 * the normalized policy with SHA-256 over canonical JSON, then computes the funded commitment as
 * `sha256(canonical({ v: 1, policyHash, identityHash, salt }))`. Canonical JSON sorts object keys;
 * the three bytes32 hex values in the commitment payload are lowercase. The payee then clears the requirements through Pvium (KYC, AML and
 * sanctions screening, tax forms); once every requirement has passed, Pvium's registered
 * constraint signer releases the commitment and the claim sweeps the bucket.
 */

/** Conditions a KYC-verified identity must meet, on top of being verified. */
export interface P2idIdentityConditions {
  /** Expected legal first name (compared normalized: case, accents, spacing; either name order). */
  firstName?: string;
  lastName?: string;
  /** Allowed residence countries, ISO 3166-1 alpha-2. One code or a list. */
  residenceCountry?: string | string[];
  /** Allowed document-issuing countries / nationalities, ISO 3166-1 alpha-2. */
  documentCountry?: string | string[];
  minAge?: number;
}

export interface P2idBackgroundCheckPolicy {
  aml?: boolean;
  sanctions?: boolean;
  pep?: boolean;
}

/** IRS forms the payee may be asked for; Pvium picks by the payee's jurisdiction when `true`. */
export type P2idTaxForm = 'w9' | 'w8ben' | 'w8bene';

/**
 * What the payee must satisfy. An empty policy (or none) requires everything: KYC identity,
 * AML / sanctions / PEP screening and a tax form for the payee's jurisdiction.
 */
export interface P2idConstraintPolicyInput {
  /** `true` = KYC verified; an object adds conditions on the verified identity. */
  identity?: boolean | P2idIdentityConditions;
  /** `true` = AML + sanctions + PEP; an object picks the screens. */
  backgroundCheck?: boolean | P2idBackgroundCheckPolicy;
  /** `true` = a form chosen by the payee's jurisdiction; or name the acceptable forms. */
  taxForms?: boolean | P2idTaxForm[];
}

export type CreateP2idConstraintInput = {
  policy?: P2idConstraintPolicyInput;
  /** 32-byte hex making the commitment unique; generated when omitted. */
  salt?: string;
} & (
  | { identityType: string; identityValue: string; identityHash?: undefined }
  | {
      identityHash: string;
      identityType?: undefined;
      identityValue?: undefined;
    }
);

export type P2idConstraintStatus =
  | 'active'
  | 'satisfied'
  | 'released'
  | 'revoked';
export type P2idRequirementStatus = 'pending' | 'passed' | 'failed' | 'skipped';

export interface P2idConstraintRequirement {
  status: P2idRequirementStatus;
  reason?: string | null;
  details?: Record<string, unknown> | null;
  checkedAt?: string | null;
  passedAt?: string | null;
}

/** The unsigned message a registered constraint signer signs on each chain. */
export interface P2idConstraintSigningTargets {
  evm: Array<{
    chain: string;
    chainId: number;
    verifier: string;
    circuitVersion: number;
    domain: {
      name: string;
      version: string;
      chainId: number;
      verifyingContract: string;
    };
    types: { Constraint: Array<{ name: string; type: string }> };
    primaryType: 'Constraint';
    message: { commitment: string };
    /** EIP-712 digest the 65-byte signature is over. */
    digest: string;
  }>;
  solana: Array<{
    environment: string;
    factory: string;
    router?: string;
    /** `"p2id.constraint.sol.v1" || factory || commitment`, signed with Ed25519. */
    messageHex: string;
    messageBase64: string;
  }>;
}

export interface P2idComplianceConstraint {
  /** The bytes32 to fund the deposit with (`fundIdentity({ constraint })`). */
  commitment: string;
  policyHash: string;
  /** Which requirement kinds the policy carries; what non-creators see. */
  summary: Record<string, unknown>;
  identityType: string;
  identityHash: string;
  status: P2idConstraintStatus;
  requirements: {
    identity?: P2idConstraintRequirement;
    backgroundCheck?: P2idConstraintRequirement;
    taxForms?: P2idConstraintRequirement;
  };
  /** Pvium user id of the payee once the identity is known to Pvium. */
  payee: string | null;
  lastValidatedAt: string | null;
  releasedAt: string | null;
  revokedAt: string | null;
  createdAt?: string;
  // Creator-only fields.
  identityValue?: string;
  policy?: Record<string, unknown>;
  policyCanonical?: string;
  /** Sorted-key JSON `{ v: 1, policyHash, identityHash, salt }` whose UTF-8 SHA-256 is the commitment. */
  commitmentPreimage?: string;
  salt?: string;
  /** What to share with the payee (P2ID URI parameters). */
  share?: {
    constraint: string;
    constraintPolicy: string;
    constraintSalt?: string;
    constraintSigner: string;
  };
  /** Release signatures, once every requirement passed. */
  releases?: Array<{
    chainFamily: 'evm' | 'solana';
    chainId?: number;
    chain?: string;
    verifier?: string;
    factory?: string;
    signer: string;
    signature: string;
    signedAt: string;
  }>;
  signing?: P2idConstraintSigningTargets;
}

export interface P2idConstraintsQuery {
  page?: number;
  perPage?: number;
}

export interface P2idConstraintsPage {
  rows: P2idComplianceConstraint[];
  count: number;
}

export interface P2idConstraintApiResponse<T> {
  meta: ApiMeta & { pagination?: PaginationMeta };
  data: T;
}
