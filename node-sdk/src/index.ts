import { PviumEndpoints } from "./endpoints";
import { PviumHttpClient, PviumSdkConfig } from "./client";
import { PviumInviteService } from "./invites";
import { PviumOAuth } from "./oauth";
import { PviumPayoutService } from "./payout";
import { PviumP2idService } from "./p2id";
export {
  PviumApiError,
  getPviumAuthErrorCode,
  isAuthorizationRevokedError,
  isAuthorizationSupersededError,
  isTokenExpiredError,
} from "./client";
export type { PviumAuthErrorCode, PviumSdkConfig } from "./client";
export type {
  CreateInvoiceData,
  CreateInvoiceRequest,
  CreateInvoiceResponse,
  CancelInvoiceResponse,
  InvoiceListItem,
  InstallmentPayment,
  InvoiceStatusResponse,
  ListInvoicesResponse,
  OAuthAuthorizationStatus,
  OAuthAuthorizationStatusApp,
  OAuthAuthorizationStatusData,
  OAuthAuthorizationStatusResponse,
  OAuthLinkedAccount,
  OAuthSocialHandle,
  OAuthTokenData,
  OAuthTokenResponse,
  OAuthUserInfo,
  OAuthUserInfoResponse,
  RequestOptions,
} from "./types";
export { PviumOAuth } from "./oauth";
export type {
  ExchangeAuthorizationCodeInput,
  RefreshAccessTokenInput,
} from "./oauth";
export {
  PVIUM_SIGNATURE_DOMAIN,
  createSignerFromPrivateKey,
  hashAbiEncodedPayload,
  hashCreateClaimRequest,
  hashCreateProjectAttestation,
  hashCreateProjectRequest,
  hashDisputeRequest,
  hashFinalizeClaimRequest,
  hashRelayedCallRequest,
  hashResolveDisputeRequest,
  signCreateClaimRequest,
  signCreateProjectAttestation,
  signCreateProjectRequest,
  signDisputeRequest,
  signFinalizeClaimRequest,
  signMessageHash,
  signRelayedCallRequest,
  signResolveDisputeRequest,
  signatureDomainFromText,
} from "./signing";
export type {
  CreateClaimRequestPayload,
  CreateProjectRequestPayload,
  CreateProjectSignatureOptions,
  FinalizeClaimRequestPayload,
  HexString,
  MessageSigner,
  Numeric,
  RelayedCallRequestPayload,
  ResolveDisputeRequestPayload,
  SignerInput,
} from "./signing";
export {
  buildInviteMasterSecretMessage,
  createInviteNonce,
  createInviteSecret,
  createRootNonce,
  DERIVED_ORG_CLIENT_ID_DOMAIN_V2,
  DERIVED_ORG_CLIENT_ID_PREFIX,
  deriveInviteSecret,
  deriveMasterSecret,
  deriveOrgClientId,
  detectInviteIdentityType,
  generateBatchInviteMerkleDataV2,
  normalizeOrgReferenceId,
  normalizeIdentityValue,
  normalizeSigningKeyRequest,
  SUPPORTED_INVITE_IDENTITY_TYPES,
  validateIdentityValue,
  verifyBatchInviteProofV2,
} from "./invite-merkle";
export {
  resolvePviumWebhookPayload,
  verifyPviumWebhookToken,
} from "./webhooks";
export type {
  PviumWebhookTokenPayload,
  VerifyPviumWebhookTokenOptions,
} from "./webhooks";
export type {
  BatchInviteMerkleDataV2,
  BatchInviteMerkleInputV2,
  BatchInviteMerkleInviteV2,
  BatchInviteProofVerificationInputV2,
  BatchInviteProofVerificationResultV2,
  InviteIdentityType,
  InviteSigningKeyRequest,
} from "./invite-merkle";
export { PviumInviteService } from "./invites";
export {
  computeSigningKeyAuthorizationHash,
  computeScheduledPayoutHash,
  computePayoutSnapshotHash,
  createPayoutNonce,
  generateInstantPayoutHash,
  IsPoolPayoutType,
  PayoutFinalization,
  PayoutIntent,
  PayoutCurrency,
  PayoutType,
  PviumPayoutService,
} from "./payout";
export type {
  AppInviteRecord,
  FindAppInviteByIdentityInput,
  FindAppInviteByIdentityResult,
  InviteMessageSignature,
  InviteSigningChain,
  OpenOrganizationInviteCommitResult,
  OpenOrganizationInviteDraft,
  OpenOrganizationInviteInput,
  OAuthInviteBatchData,
  OAuthInviteBundleDraft,
  OAuthInviteBundleInput,
  OAuthInviteCommitResult,
  OAuthInviteIdentity,
  OAuthInviteSigner,
  OAuthInviteStateParams,
  OAuthScope,
  SignedOpenOrganizationInvite,
  SignedOAuthInviteBundle,
} from "./invites";
export type {
  AddPayoutPaymentsInput,
  AddPayoutRecipientsInput,
  AddPayoutRecipientsResult,
  CreatePayoutInput,
  FinalizePayoutData,
  PayoutApiResponse,
  PayoutChain,
  PayoutComplianceMode,
  PayoutCurrencyInput,
  PayoutFinalizeOptions,
  PayoutFundingCall,
  PayoutFundingContracts,
  PayoutListQuery,
  PayoutMessageSignature,
  PayoutMessageSigner,
  PayoutPayment,
  PayoutIdentityReceiver,
  CreatePayoutPaymentInput,
  CreatePayoutPaymentWithoutTokenInput,
  PayoutPaymentsListQuery,
  PayoutPayabilityIdentity,
  PayoutPayabilityBlocker,
  PayoutPayabilityRecipient,
  PayoutPayabilityResult,
  PayoutProviderSigner,
  PayoutRecipient,
  PayoutRecipientError,
  PayoutRecipientResult,
  PayoutRecipientAttestation,
  PayoutAttestation,
  P2idIdentityType,
  PayoutRecord,
  PayoutSigningKeyAuthorization,
  PayoutSigningKeyAuthorizationData,
  PayoutSigningKeyNetworkType,
  PayoutSigningKeySignatureResult,
  PayoutSigningKeySignerInput,
  PayoutSignerInput,
  PayoutTypeInput,
  PayoutTypeValue,
  RemovePayoutPaymentsInput,
  ResolvePayoutRecipient,
  ResolvePayoutRecipientsInput,
  ResolvePayoutRecipientsResult,
  ResolveRecipientsOptions,
  UnregisteredIdentityPolicy,
  PayoutMappingVerifier,
  UpdatePayoutPaymentInput,
} from "./payout";

export class PviumSdk {
  readonly http: PviumHttpClient;
  readonly endpoints: PviumEndpoints;
  readonly invites: PviumInviteService;
  readonly oauth: PviumOAuth;
  readonly payout: PviumPayoutService;
  readonly p2id: PviumP2idService;

  constructor(config: PviumSdkConfig) {
    this.http = new PviumHttpClient(config);
    this.endpoints = new PviumEndpoints(this.http);
    this.invites = new PviumInviteService(this.http, config);
    this.oauth = new PviumOAuth(this.http, config);
    this.payout = new PviumPayoutService(this.http, config);
    this.p2id = new PviumP2idService(config);
  }

  static init(config: PviumSdkConfig): PviumSdk {
    return new PviumSdk(config);
  }
}
export { P2ID_IDENTITY_TYPES } from './payout';
export {
  PviumP2idService,
  buildP2idFundingTransaction,
  DEFAULT_P2ID_REFUND_WINDOW_SECONDS,
  P2ID_FACTORY_FUNDING_ABI,
} from './p2id';
export type { BuildP2idFundingTransactionParams } from './p2id';
export {
  buildPayoutFundingTransaction,
  sendFundingPlan,
  toExecutableFundingPlan,
  p2idEnvironmentForChain,
  UNIVERSAL_DEX_ROUTER_FUNDING_ABI,
  ERC20_APPROVE_ABI,
  ZERO_ADDRESS,
  ZERO_BYTES32,
} from './funding';
export type {
  BuildPayoutFundingTransactionParams,
  EvmTransactionRequest,
  EvmTransactionSender,
  ExecutableFundingPlan,
  FundingSendOptions,
  FundingSendResult,
  FundingSwapSummary,
  FundingTransactionCall,
  FundingTransactionPlan,
  InstantFundingPayout,
  PayoutFundingType,
  SentTransaction,
} from './funding';
