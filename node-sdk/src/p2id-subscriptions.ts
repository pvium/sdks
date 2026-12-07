import { ApiMeta, PaginationMeta } from './types';

export type P2idSubscriptionKind = 'payment' | 'identity';
export type P2idSubscriptionStatus =
  | 'pending'
  | 'active'
  | 'completed'
  | 'expired'
  | 'canceled';
export interface SubscribeP2idPaymentInput {
  chain: string;
  transactionHash: string;
  depositId?: string;
  metadata?: Record<string, unknown>;
}
export interface SubscribeP2idIdentityInput {
  identityType: string;
  identityValue: string;
  metadata?: Record<string, unknown>;
}
export interface P2idSubscriptionsQuery {
  kind?: P2idSubscriptionKind;
  status?: P2idSubscriptionStatus;
  page?: number;
  perPage?: number;
}
export interface P2idSubscription {
  id: string;
  app: string;
  user: string | null;
  kind: P2idSubscriptionKind;
  status: P2idSubscriptionStatus;
  chain: string | null;
  transactionHash: string | null;
  depositId: string | null;
  matchedAt: string | null;
  expiresAt: string | null;
  identityType: string | null;
  identityValue: string | null;
  identityHash: string | null;
  vaultAddresses: string[] | null;
  metadata: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}
export interface P2idIdentity {
  type: string | null;
  value: string | null;
  hash: string | null;
}
/** Public payment projection returned by the backend, also used in webhooks. */
export interface P2idPayment {
  paymentId: number;
  chain: string;
  transactionHash: string;
  logIndex: number;
  vaultAddress: string;
  identity: P2idIdentity;
  token: string | null;
  amount: string;
  usdValue: string | null;
  funder: string | null;
  fundingType: 'deposit' | 'transfer';
  depositId: string | null;
  ref: string | null;
  /** The memo written into `ref` as zero-padded text (`toRef`), or null when the ref is zero or not text. */
  refText: string | null;
  verifier: string | null;
  constraint: string | null;
  status: 'funded' | 'claimed' | 'canceled';
  fundedAt: string | null;
  claimedAt: string | null;
  claimTransactionHash: string | null;
  canceledAt: string | null;
  cancelTransactionHash: string | null;
  claimId: string | null;
}
export interface P2idApiResponse<T> {
  meta: ApiMeta & { pagination?: PaginationMeta };
  data: T;
}
export interface P2idSubscriptionDetails {
  subscription: P2idSubscription;
  /** Present for payment subscriptions, omitted for identity subscriptions. */
  payments?: P2idPayment[];
}
export interface P2idWebhookSubscription {
  id: string;
  kind: P2idSubscriptionKind;
  metadata: Record<string, unknown> | null;
}
export interface P2idWebhookData {
  appId: string;
  eventId: string;
  subscriptions: P2idWebhookSubscription[];
}
export interface P2idPaymentWebhookData extends P2idWebhookData {
  payment: P2idPayment;
}
export interface P2idClaim {
  claimId: string;
  chain: string;
  transactionHash: string;
  logIndex: number;
  claimedAt: string | null;
  to: string | null;
}
export interface P2idPaymentClaimedWebhookData extends P2idPaymentWebhookData {
  claim: P2idClaim;
}
export interface P2idIdentitySweptWebhookData
  extends P2idWebhookData,
    P2idClaim {
  vaultAddress: string;
  identity: P2idIdentity;
  bucket: {
    kind: 'default' | 'constrained' | null;
    verifier: string | null;
    constraint: string | null;
  };
  token: string | null;
  amount: string | null;
  fee: string | null;
  depositsConsumed: number | null;
  paymentCount: number;
  payments: P2idPayment[];
  paymentsTruncated: boolean;
  paymentsUrl: string;
}
export interface P2idWebhookEventMap {
  'p2id.payment.funded': P2idPaymentWebhookData;
  'p2id.payment.refunded': P2idPaymentWebhookData;
  'p2id.payment.claimed': P2idPaymentClaimedWebhookData;
  'p2id.identity.swept': P2idIdentitySweptWebhookData;
}
export type P2idWebhookEvent = keyof P2idWebhookEventMap;
