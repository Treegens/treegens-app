/**
 * Request context injected into every server function. Nothing in server/lib may read
 * process.env, call the global fetch, or call Date.now() directly: go through Ctx so
 * the whole backend runs unchanged on Netlify, in the local dev server and in tests.
 */

export interface KVSetOptions {
  /** write only if the key does not exist yet */
  onlyIfNew?: boolean;
  /** write only if the stored etag still matches (optimistic concurrency) */
  onlyIfMatch?: string;
}

export interface KV {
  getJSON<T>(key: string): Promise<T | null>;
  getJSONWithEtag<T>(key: string): Promise<{ value: T; etag: string } | null>;
  /** modified=false means a condition (onlyIfNew / onlyIfMatch) failed and nothing was written */
  setJSON(key: string, value: unknown, opts?: KVSetOptions): Promise<{ modified: boolean; etag?: string }>;
  delete(key: string): Promise<void>;
  /** all keys starting with prefix, in ascending lexicographic order */
  list(prefix: string): Promise<string[]>;
  /**
   * The same keys a page at a time, each page fetched only when it is asked for: a caller that stops
   * iterating stops the listing. Pages are not sorted against each other. Optional: use
   * `listKeyPages` (store.ts), which falls back to `list` for a store without it.
   */
  listPages?(prefix: string): AsyncIterable<string[]>;
  getBlob(key: string): Promise<{ data: Uint8Array; metadata: Record<string, string> } | null>;
  setBlob(key: string, data: Uint8Array, metadata: Record<string, string>): Promise<void>;
}

export interface Env {
  /** base64 32-byte master secret; every key (sessions, sealing, tokens) is derived from it */
  secretKey: string;
  /** sha256 hex of the one-time setup code; null once unused/unset */
  setupCodeHash: string | null;
  /** public origin + base path, no trailing slash, e.g. https://jimicohen.com/meeting */
  publicBaseUrl: string;
  /**
   * Direct origin + base path of the app's own site (e.g. https://jimicohen-meeting.netlify.app/meeting).
   * Third-party embeds must load from here: the proxying domain forbids framing. Falls back to publicBaseUrl.
   */
  embedBaseUrl?: string;
  /** true in local dev / tests: provider calls go to in-process mocks */
  mockProviders: boolean;
  /**
   * Origin of the multi-account platform, no trailing slash (https://treely.si). Each account's pages live
   * at <platformBaseUrl>/<slug>. Falls back to the origin of publicBaseUrl.
   */
  platformBaseUrl?: string;
  /**
   * Absolute base of the API for this account, no trailing slash. Webhook and image addresses are built
   * from it. Absent: `${publicBaseUrl}/api` (the default account, as before accounts existed).
   */
  apiBaseUrl?: string;
  /** Where Google sends a sign-in back to. Absent: `${publicBaseUrl}/api/google/callback`. */
  googleRedirectUri?: string;
  /** The verified sender address of the platform's Resend, used by accounts that send through the platform. */
  platformFromEmail?: string;
  /** optional env-level credentials; they win over values saved in the dashboard */
  overrides: {
    googleClientId?: string;
    googleClientSecret?: string;
    twilioAccountSid?: string;
    twilioAuthToken?: string;
    twilioFromNumber?: string;
    telnyxApiKey?: string;
    telnyxApplicationId?: string;
    telnyxFromNumber?: string;
    telnyxPublicKey?: string;
    telnyxMessagingProfileId?: string;
    /** TELNYX_SMS_ENABLED as set ("true" turns Telnyx texts on; any other value keeps them off; unset: the dashboard decides) */
    telnyxSmsEnabled?: string;
    anthropicApiKey?: string;
    resendApiKey?: string;
    /** the platform's Stripe keys (treely.si plans); normally pasted on the Platform page instead */
    stripeSecretKey?: string;
    stripeWebhookSecret?: string;
    stripePriceId?: string;
  };
}

export type LogLevel = 'info' | 'warn' | 'error';

/** Which account a request or a scheduled run is for. Absent on a context means the default account. */
export interface AccountRef {
  id: string;
  slug: string;
  /** the address the account signed up with (and proved); absent for the default account */
  email?: string;
}

/** Jimi's account: the data that was there before accounts existed, unprefixed. */
export const DEFAULT_ACCOUNT_ID = 'default';
export const DEFAULT_ACCOUNT_SLUG = 'jimi';

export interface Ctx {
  /**
   * The store as this account sees it. For an account other than the default one it is a prefixed view
   * (server/lib/store.ts prefixKV): it cannot name a key outside `t/<id>/`.
   */
  kv: KV;
  /** The account this context belongs to. Absent: the default account. Keys for signing and sealing are bound to it (crypto.ts). */
  account?: AccountRef;
  /** Set while the account's public pages are closed (sign-up not finished, no plan, switched off): what visitors are told. */
  closed?: { reason: string; message: string };
  env: Env;
  fetch: typeof fetch;
  now: () => Date;
  /** keep the invocation alive until the promise settles (after the response is sent) */
  waitUntil: (p: Promise<unknown>) => void;
  log: (level: LogLevel, msg: string, data?: unknown) => void;
  ip: string | null;
  requestId: string;
}

/** URL path prefix the app is mounted at. Must match vite `base` and the function `path`. */
export const BASE_PATH = '/meeting';
export const API_PREFIX = '/meeting/api';

/** True for the default account (Jimi's), and for a context made before accounts existed. */
export function isDefaultAccount(ctx: Pick<Ctx, 'account'>): boolean {
  return !ctx.account || ctx.account.id === DEFAULT_ACCOUNT_ID;
}

/** The path the account's pages are mounted at: "/meeting" for the default account, "/<slug>" for any other. */
export function appRoot(ctx: Pick<Ctx, 'account'>): string {
  return isDefaultAccount(ctx) ? BASE_PATH : `/${ctx.account!.slug}`;
}

/** The API path of this account for addresses that cannot carry a header (images, downloads, webhooks): "/meeting/api" or "/meeting/api/a/<slug>". */
export function apiPath(ctx: Pick<Ctx, 'account'>): string {
  return isDefaultAccount(ctx) ? API_PREFIX : `${API_PREFIX}/a/${ctx.account!.slug}`;
}

/** Absolute API base of this account, no trailing slash: "https://jimicohen.com/meeting/api", "https://treely.si/meeting/api/a/<slug>". */
export function apiBaseUrl(ctx: Pick<Ctx, 'env'>): string {
  return (ctx.env.apiBaseUrl ?? `${ctx.env.publicBaseUrl.replace(/\/+$/, '')}/api`).replace(/\/+$/, '');
}

/** The platform origin (https://treely.si), else the origin of the public address. */
export function platformBaseUrl(ctx: Pick<Ctx, 'env'>): string {
  const explicit = (ctx.env.platformBaseUrl ?? '').replace(/\/+$/, '');
  if (explicit) return explicit;
  try {
    return new URL(ctx.env.publicBaseUrl).origin;
  } catch {
    return '';
  }
}
