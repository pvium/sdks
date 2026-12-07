import { PviumHttpClient, PviumSdkConfig } from "./client";
import { ApiMeta, RequestOptions } from "./types";

/**
 * Intents: the embedded integration surface.
 *
 *   const intent = pvium.intent();
 *   const onboarding = intent.newOnboardingIntent({ user, scopes, destination });
 *   const session = await onboarding.newSession({ redirectUri, state, hostOrigin });
 *   // open session.url in a popup or redirect; the host receives an OAuth code
 *
 * An Intent is a local description of the goal: nothing is sent until
 * `newSession()` creates the durable session on the server (`POST /v1/intents`).
 * One intent can produce several sessions (retry, reopen, a second device).
 *
 * `onboarding` extends the OAuth invite flow: the hosted page confirms the
 * email, shows the scopes with Pvium's terms, and approves through the same
 * authorization-code generator, so the host exchanges the resulting `code`
 * with `pvium.oauth.exchangeCodeForToken()` exactly as before.
 */

export type IntentType = "onboarding" | "deposit" | "cashout" | "payout" | "verify";
export type IntentStatus = "created" | "requires_action" | "processing" | "succeeded" | "failed" | "cancelled" | "expired";

export interface IntentUser {
  /** Host's own identifier for the user; echoed back in results and webhooks. */
  ref?: string;
  /** Prefilled on the hosted page and confirmed with a code. Omit to let the user enter it. */
  email?: string;
}

export interface IntentDestination {
  address: string;
  chain: "solana" | "base" | "ethereum" | "bsc";
  /** What the host calls this wallet in its own UI, e.g. "Momintz account". */
  label?: string;
}

export interface IntentAmount {
  value: string;
  currency: "USDC" | "USDT";
  chain: IntentDestination["chain"];
}

/**
 * Who the account is for. Omit `type` to let the user choose on the hosted
 * page. "individual" locks the grant to the person: no business can be
 * substituted later. For "organization", `ref` is optional: with your stable
 * id the organization is provisioned as a derived org you can reference later
 * (as a payer or subject); without it, the organization is whichever business
 * the user picks or adds, and its Pvium id is returned on the session.
 */
export interface IntentSubject {
  type?: "individual" | "organization";
  ref?: string;
  name?: string;
}

/** Required level: KYC for individuals, KYB for organizations (2+ also verifies the person acting). */
export interface IntentVerification {
  level?: 1 | 2 | 3;
}

/**
 * Payment relationship: who pays whom. Omit the object to onboard without
 * one; tax forms are collected only once a payer is known. For role "payee",
 * omit `payers` to mean your own organization, or list your ids for the
 * paying organizations (use your own client app id to include yourself).
 * One signed form is linked to every payer. Pvium decides which form
 * (W-9, W-8BEN or W-8BEN-E) follows from the payee's classification.
 */
export interface IntentRelationship {
  role: "payer" | "payee" | "none";
  payers?: Array<{ ref: string; name?: string }>;
}

/** What the goal is. Fixed per intent. */
export interface IntentDefinition {
  user: IntentUser;
  subject?: IntentSubject;
  verification?: IntentVerification;
  relationship?: IntentRelationship;
  destination?: IntentDestination;
  amount?: IntentAmount;
  sources?: Array<"balance" | "fiat">;
  scopes?: string[];
  metadata?: Record<string, string>;
  /** Required with a JWT; implied by an API key. */
  clientId?: string;
}

export interface OnboardingIntentInput extends Omit<IntentDefinition, "scopes" | "amount" | "sources"> {
  /** Scopes for the resulting grant. Locked at session creation. */
  scopes: string[];
}

/** How this particular session is delivered and returned. */
export interface NewSessionOptions {
  /** Must be registered on the client app. Omit when opening as a popup. */
  redirectUri?: string;
  /** Opaque; returned untouched with the code. */
  state?: string;
  /** Origin of the page that opens the popup; `pvium:done` is posted there. */
  hostOrigin?: string;
  metadata?: Record<string, string>;
  request?: RequestOptions;
}

export interface IntentSessionRecord {
  id: string;
  sessionId: string;
  type: IntentType;
  status: IntentStatus;
  /** Hosted page to open in a popup or redirect to. */
  url: string;
  nextAction: { type: string; [k: string]: unknown } | null;
  user: { ref: string | null; email: string | null };
  scopes: string[];
  redirectUri: string | null;
  state: string | null;
  request: Record<string, unknown>;
  result: Record<string, unknown> | null;
  failure: { code: string; message: string } | null;
  expiresAt: string;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface Envelope<T> { meta: ApiMeta; data: T }

// ------------------------------------------------------------- transport

/** Low-level calls. Prefer `pvium.intent()` for the builder API. */
export class PviumIntents {
  constructor(
    private readonly http: PviumHttpClient,
    private readonly config: PviumSdkConfig,
  ) {}

  async create(body: Record<string, unknown>, options?: RequestOptions): Promise<Envelope<IntentSessionRecord>> {
    const response = await this.http.request({
      method: "POST",
      path: "/v1/intents",
      body: { ...body, clientId: body.clientId ?? this.config.clientId },
      options,
    });
    return this.http.parseResponseBody<Envelope<IntentSessionRecord>>(response);
  }

  async get(sessionId: string, options?: RequestOptions): Promise<Envelope<IntentSessionRecord>> {
    const response = await this.http.request({
      method: "GET",
      path: `/v1/intents/${encodeURIComponent(sessionId)}`,
      options,
    });
    return this.http.parseResponseBody<Envelope<IntentSessionRecord>>(response);
  }
}

// --------------------------------------------------------------- session

/** A server-side intent session. Fields are at the top level; helpers call the API. */
export class IntentSession implements IntentSessionRecord {
  [key: string]: unknown;

  readonly meta!: ApiMeta;
  readonly data!: IntentSessionRecord;
  private readonly service!: PviumIntents;

  id!: string;
  sessionId!: string;
  type!: IntentType;
  status!: IntentStatus;
  url!: string;
  nextAction!: IntentSessionRecord["nextAction"];
  user!: IntentSessionRecord["user"];
  scopes!: string[];
  redirectUri!: string | null;
  state!: string | null;
  request!: Record<string, unknown>;
  result!: Record<string, unknown> | null;
  failure!: IntentSessionRecord["failure"];
  expiresAt!: string;
  completedAt!: string | null;
  createdAt!: string;
  updatedAt!: string;

  constructor(service: PviumIntents, meta: ApiMeta, data: IntentSessionRecord) {
    Object.assign(this, data);
    Object.defineProperty(this, "service", { value: service, enumerable: false });
    Object.defineProperty(this, "meta", { value: meta, enumerable: true });
    Object.defineProperty(this, "data", { value: data, enumerable: true });
  }

  /** Re-read the session from the server and update this object in place. */
  async refresh(options?: RequestOptions): Promise<IntentSession> {
    const { meta, data } = await this.service.get(this.sessionId, options);
    Object.assign(this, data);
    Object.defineProperty(this, "meta", { value: meta, enumerable: true });
    Object.defineProperty(this, "data", { value: data, enumerable: true });
    return this;
  }

  get isOpen(): boolean {
    return this.status === "created" || this.status === "requires_action";
  }

  get isDone(): boolean {
    return this.status === "succeeded";
  }
}

// ---------------------------------------------------------------- intent

/** Local description of a goal. Sending happens in `newSession()`. */
export abstract class Intent {
  abstract readonly type: IntentType;

  protected constructor(
    protected readonly service: PviumIntents,
    readonly definition: IntentDefinition,
  ) {}

  /** Body for `POST /v1/intents`. Subclasses may narrow it. */
  toRequest(options: NewSessionOptions = {}): Record<string, unknown> {
    const { user, subject, verification, relationship, destination, amount, sources, scopes, metadata, clientId } = this.definition;
    return {
      type: this.type,
      clientId,
      user,
      subject,
      verification,
      relationship,
      destination,
      amount,
      sources,
      scopes,
      redirectUri: options.redirectUri,
      state: options.state,
      hostOrigin: options.hostOrigin,
      metadata: options.metadata ? { ...(metadata ?? {}), ...options.metadata } : metadata,
    };
  }

  /** Create the durable session on the server. This is the only request an Intent makes. */
  async newSession(options: NewSessionOptions = {}): Promise<IntentSession> {
    const { meta, data } = await this.service.create(this.toRequest(options), options.request);
    return new IntentSession(this.service, meta, data);
  }
}

export class OnboardingIntent extends Intent {
  readonly type = "onboarding" as const;

  constructor(service: PviumIntents, input: OnboardingIntentInput) {
    if (!input?.user?.email && !input?.user?.ref) throw new Error("onboarding intent requires user.email or user.ref");
    for (const p of input.relationship?.payers ?? []) if (!p?.ref) throw new Error("relationship.payers[].ref is required");
    const scopes = Array.from(new Set((input.scopes ?? []).map((s) => s.trim()).filter(Boolean)));
    if (!scopes.length) throw new Error("onboarding intent requires at least one scope");
    super(service, { ...input, scopes });
  }
}

// --------------------------------------------------------------- factory

/** Returned by `pvium.intent()`. */
export class PviumIntentFactory {
  constructor(private readonly service: PviumIntents) {}

  newOnboardingIntent(input: OnboardingIntentInput): OnboardingIntent {
    return new OnboardingIntent(this.service, input);
  }

  /** Load an existing session by id. */
  async session(sessionId: string, options?: RequestOptions): Promise<IntentSession> {
    const { meta, data } = await this.service.get(sessionId, options);
    return new IntentSession(this.service, meta, data);
  }
}
