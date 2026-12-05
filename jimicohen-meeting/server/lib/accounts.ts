/**
 * Accounts: anyone can sign up and get their own booking pages at treely.si/<slug>.
 *
 * The registry lives in the root of the store, next to (and out of reach of) the default account's data:
 *
 *   accounts/<id>                   the account (Account below)
 *   slugs/<slug>                    { id }   who has the address
 *   emails/<sha256(lower email)>    { id }   one account per email address
 *   stripe-customers/<customer id>  { id }   whose Stripe customer it is (server/lib/billing.ts)
 *   stripe-events/<event id>        a Stripe event that was handled (idempotency)
 *   platform/settings               the free code and whether sign-ups are open
 *   platform/secrets                the Stripe keys, sealed like the dashboard's own keys
 *
 * Every account's own data sits under `t/<id>/`, reached only through prefixKV (store.ts), so the modules
 * that were written for one owner work unchanged per account. Jimi's account is the default one: id
 * "default", slug "jimi", and its data stays where it always was, unprefixed (guardKV keeps it from the
 * keys above).
 *
 * Only this module, billing.ts and the platform routes hold the root store. Everything they hand to the
 * rest of the server is an account's context (accountCtx).
 */
import { isEmail } from './validate';
import { normalizeSlug, PAST_DUE_GRACE_DAYS, PLAN_PRICE_CENTS, slugProblem, TREES_PER_MONTH } from '../../shared/accounts';
import type { PlatformSettingsView, PublicPlan } from '../../shared/types';
import { hmacHex, open, randomId, randomToken, safeEqual, seal, sha256Hex } from './crypto';
import { BASE_PATH, DEFAULT_ACCOUNT_ID, DEFAULT_ACCOUNT_SLUG, platformBaseUrl, type AccountRef, type Ctx, type Env } from './ctx';
import { HttpError } from './http';
import { getSecrets, getSite } from './repo';
import { accountPrefix, guardKV, prefixKV } from './store';

// ───────────────────────── the product (shared/accounts.ts) ─────────────────────────

export { PAST_DUE_GRACE_DAYS, PLAN_PRICE_CENTS, PLATFORM_NAME, TREES_PER_MONTH } from '../../shared/accounts';
const DAY_MS = 86_400_000;

// ───────────────────────── the record ─────────────────────────

export type Plan = 'free_code' | 'active' | 'past_due' | 'canceled' | 'pending';

export interface Account {
  id: string;
  slug: string;
  /** the owner's name */
  name: string;
  /** the owner's email, as typed */
  email: string;
  createdAt: string;
  /** when the owner opened the link that proves the address; null until then */
  verifiedAt: string | null;
  plan: Plan;
  planUpdatedAt: string;
  /** when a payment first failed and has not been made up since */
  pastDueSince?: string | null;
  /** Stripe ids, and the `created` time (seconds) of the last event that set the plan, so an older event never undoes a newer one */
  stripe?: { customerId?: string; subscriptionId?: string; status?: string; statusAt?: number };
  /** trees pledged so far: TREES_PER_MONTH for every paid month */
  trees: number;
  /** trees pledged per calendar month (UTC), "2026-12" → 90 */
  treeMonths?: Record<string, number>;
  /** the invoices already counted (newest last, a few kept), so a repeated invoice.paid never counts twice */
  paidInvoices?: string[];
  /** switched off on the Platform page: the pages close and scheduled work stops */
  disabledAt?: string | null;
  /** the link that proves the address: only a keyed hash of its token is kept */
  verify?: { tokenHash: string; expiresAt: string; sentAt: string } | null;
}

export const KEYS = {
  account: (id: string) => `accounts/${id}`,
  accountPrefix: 'accounts/',
  slug: (slug: string) => `slugs/${slug}`,
  email: (email: string) => `emails/${sha256Hex(email.trim().toLowerCase())}`,
  settings: 'platform/settings',
  secrets: 'platform/secrets',
  cronCursor: 'platform/cron-cursor',
} as const;

const ACCOUNT_ID = /^acc_[a-z2-7]{16}$/;
const CAS_ATTEMPTS = 16;

// ───────────────────────── addresses (slugs) ─────────────────────────

export { RESERVED_SLUGS, SLUG_MAX, SLUG_MIN, normalizeSlug, slugProblem } from '../../shared/accounts';

// ───────────────────────── the free code ─────────────────────────

export interface PlatformSettings {
  freeCode: { enabled: boolean; code: string };
  signupsOpen: boolean;
  updatedAt?: string;
}

export const DEFAULT_FREE_CODE = 'TREEGEN';

const DEFAULT_SETTINGS: PlatformSettings = { freeCode: { enabled: true, code: DEFAULT_FREE_CODE }, signupsOpen: true };

/** A code as it is compared: trimmed, capitals ignored. */
export function normalizeCode(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().toUpperCase() : '';
}

/** True when `typed` is the free code and the free code is switched on. Compared in constant time. */
export function codeMatches(settings: PlatformSettings, typed: unknown): boolean {
  const wanted = normalizeCode(settings.freeCode.code);
  const given = normalizeCode(typed);
  if (!settings.freeCode.enabled || wanted === '' || given === '') return false;
  return safeEqual(given, wanted);
}

export async function getPlatformSettings(base: Ctx): Promise<PlatformSettings> {
  const stored = await base.kv.getJSON<Partial<PlatformSettings>>(KEYS.settings);
  const code = typeof stored?.freeCode?.code === 'string' ? stored.freeCode.code : DEFAULT_SETTINGS.freeCode.code;
  return {
    freeCode: { enabled: typeof stored?.freeCode?.enabled === 'boolean' ? stored.freeCode.enabled : true, code },
    signupsOpen: typeof stored?.signupsOpen === 'boolean' ? stored.signupsOpen : true,
    ...(stored?.updatedAt ? { updatedAt: stored.updatedAt } : {}),
  };
}

export async function savePlatformSettings(base: Ctx, next: PlatformSettings): Promise<PlatformSettings> {
  const saved: PlatformSettings = { freeCode: { enabled: next.freeCode.enabled, code: next.freeCode.code.trim() }, signupsOpen: next.signupsOpen, updatedAt: base.now().toISOString() };
  await base.kv.setJSON(KEYS.settings, saved);
  return saved;
}

// ───────────────────────── the platform's Stripe keys ─────────────────────────

export interface PlatformSecrets {
  stripeSecretKey?: string;
  stripeWebhookSecret?: string;
  stripePriceId?: string;
}

const PLATFORM_SECRETS_PURPOSE = 'platform-secrets';

function clean(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

/** What the Platform page saved, without environment values. Sealed with the default account's keys, like its own secrets. */
export async function getStoredPlatformSecrets(base: Ctx): Promise<PlatformSecrets> {
  const record = await base.kv.getJSON<{ sealed?: string }>(KEYS.secrets);
  if (!record || typeof record.sealed !== 'string') return {};
  const plain = open(base, PLATFORM_SECRETS_PURPOSE, record.sealed);
  if (plain === null) {
    base.log('error', 'platform: the Stripe keys could not be decrypted; treating them as empty');
    return {};
  }
  try {
    const parsed = JSON.parse(plain) as PlatformSecrets;
    const out: PlatformSecrets = {};
    if (clean(parsed.stripeSecretKey)) out.stripeSecretKey = clean(parsed.stripeSecretKey);
    if (clean(parsed.stripeWebhookSecret)) out.stripeWebhookSecret = clean(parsed.stripeWebhookSecret);
    if (clean(parsed.stripePriceId)) out.stripePriceId = clean(parsed.stripePriceId);
    return out;
  } catch {
    return {};
  }
}

/** The keys in use: an environment value (STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, STRIPE_PRICE_ID) wins over the saved one. */
export async function getPlatformSecrets(base: Ctx): Promise<PlatformSecrets> {
  const stored = await getStoredPlatformSecrets(base);
  const o = base.env.overrides ?? {};
  const out: PlatformSecrets = {};
  const key = clean(o.stripeSecretKey) || stored.stripeSecretKey;
  const hook = clean(o.stripeWebhookSecret) || stored.stripeWebhookSecret;
  const price = clean(o.stripePriceId) || stored.stripePriceId;
  if (key) out.stripeSecretKey = key;
  if (hook) out.stripeWebhookSecret = hook;
  if (price) out.stripePriceId = price;
  return out;
}

export async function savePlatformSecrets(base: Ctx, next: PlatformSecrets): Promise<void> {
  const tidy: PlatformSecrets = {};
  if (clean(next.stripeSecretKey)) tidy.stripeSecretKey = clean(next.stripeSecretKey);
  if (clean(next.stripeWebhookSecret)) tidy.stripeWebhookSecret = clean(next.stripeWebhookSecret);
  if (clean(next.stripePriceId)) tidy.stripePriceId = clean(next.stripePriceId);
  await base.kv.setJSON(KEYS.secrets, { sealed: seal(base, PLATFORM_SECRETS_PURPOSE, JSON.stringify(tidy)) });
}

// ───────────────────────── the registry ─────────────────────────

export function isAccountId(id: unknown): id is string {
  return typeof id === 'string' && ACCOUNT_ID.test(id);
}

export async function getAccount(base: Ctx, id: string): Promise<Account | null> {
  if (!isAccountId(id)) return null;
  return base.kv.getJSON<Account>(KEYS.account(id));
}

/** The account at an address: 'default' for Jimi's, null when nobody has it. */
export async function accountBySlug(base: Ctx, raw: string): Promise<Account | 'default' | null> {
  const slug = normalizeSlug(raw);
  if (slug === DEFAULT_ACCOUNT_SLUG || slug === BASE_PATH.slice(1)) return 'default';
  if (slugProblem(slug) !== null) return null;
  const pointer = await base.kv.getJSON<{ id?: string }>(KEYS.slug(slug));
  if (!pointer || !isAccountId(pointer.id)) return null;
  const account = await getAccount(base, pointer.id);
  return account && account.slug === slug ? account : null;
}

export async function accountByEmail(base: Ctx, email: string): Promise<Account | null> {
  const pointer = await base.kv.getJSON<{ id?: string }>(KEYS.email(email));
  return pointer && isAccountId(pointer.id) ? getAccount(base, pointer.id) : null;
}

/** Every account, oldest first. */
export async function listAccounts(base: Ctx): Promise<Account[]> {
  const keys = await base.kv.list(KEYS.accountPrefix);
  const out: Account[] = [];
  const ids = keys.map((k) => k.slice(KEYS.accountPrefix.length)).filter(isAccountId);
  for (let i = 0; i < ids.length; i += 16) {
    const batch = await Promise.all(ids.slice(i, i + 16).map((id) => getAccount(base, id)));
    for (const a of batch) if (a) out.push(a);
  }
  return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

/** Compare-and-swap on one account. `fn` may run several times and returns null to change nothing. */
export async function updateAccount(base: Ctx, id: string, fn: (a: Account) => Account | null): Promise<Account | null> {
  if (!isAccountId(id)) return null;
  for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
    const found = await base.kv.getJSONWithEtag<Account>(KEYS.account(id));
    if (!found) return null;
    const next = fn(structuredClone(found.value));
    if (!next) return found.value;
    const saved: Account = { ...next, id: found.value.id, slug: found.value.slug, createdAt: found.value.createdAt };
    const written = await base.kv.setJSON(KEYS.account(id), saved, { onlyIfMatch: found.etag });
    if (written.modified) return saved;
    await Promise.resolve();
  }
  throw new HttpError(503, 'busy', 'The server is busy right now. Please try again in a moment.');
}

/**
 * Takes an address and an email for a new account, create-only, so two sign-ups racing for one name (or one
 * address) cannot both win. Answers the new id, or throws 409 with the field that is taken.
 */
export async function claimAccountNames(base: Ctx, slug: string, email: string): Promise<string> {
  const id = randomId('acc');
  const at = base.now().toISOString();
  const emailKey = KEYS.email(email);
  const takenEmail = (): HttpError =>
    new HttpError(409, 'email_taken', 'There is already an account with this email.', { email: 'There is already an account with this email. Sign in from your own page, or use another address.' });
  if (!(await base.kv.setJSON(emailKey, { id, at }, { onlyIfNew: true })).modified) {
    // A claim whose account was never written (a sign-up that failed half way) is free again.
    const held = await base.kv.getJSONWithEtag<{ id?: string }>(emailKey);
    const orphan = held && (!isAccountId(held.value.id) || !(await getAccount(base, held.value.id!)));
    if (!held || !orphan || !(await base.kv.setJSON(emailKey, { id, at }, { onlyIfMatch: held.etag })).modified) throw takenEmail();
  }
  const slugKey = KEYS.slug(slug);
  if (!(await base.kv.setJSON(slugKey, { id, at }, { onlyIfNew: true })).modified) {
    const held = await base.kv.getJSONWithEtag<{ id?: string }>(slugKey);
    const orphan = held && (!isAccountId(held.value.id) || !(await getAccount(base, held.value.id!)));
    if (!held || !orphan || !(await base.kv.setJSON(slugKey, { id, at }, { onlyIfMatch: held.etag })).modified) {
      await base.kv.delete(emailKey).catch(() => undefined);
      throw new HttpError(409, 'slug_taken', 'That name is taken.', { slug: 'That name is taken. Try another one.' });
    }
  }
  return id;
}

/** True when nobody has the address (and it may be used). */
export async function slugAvailable(base: Ctx, slug: string): Promise<boolean> {
  if (slugProblem(slug) !== null) return false;
  const held = await base.kv.getJSON<{ id?: string }>(KEYS.slug(slug));
  if (!held) return true;
  return !isAccountId(held.id) || !(await getAccount(base, held.id!));
}

// ───────────────────────── email verification ─────────────────────────

/** How long the link that proves the address works. */
export const VERIFY_TTL_HOURS = 48;
const VERIFY_PURPOSE = 'signup-verify';

function verifyHash(base: Ctx, token: string): string {
  return hmacHex(base, VERIFY_PURPOSE, token);
}

/** A new link token for the account (any earlier one stops working). The token is to be emailed, never stored. */
export async function issueVerifyToken(base: Ctx, id: string): Promise<string | null> {
  const token = randomToken(32);
  const now = base.now();
  const verify = { tokenHash: verifyHash(base, token), expiresAt: new Date(now.getTime() + VERIFY_TTL_HOURS * 3_600_000).toISOString(), sentAt: now.toISOString() };
  const saved = await updateAccount(base, id, (a) => (a.verifiedAt ? null : { ...a, verify }));
  return saved && !saved.verifiedAt ? token : null;
}

/** True when `token` is the one of the link sent last, and that link has not ended. Constant-time compare. */
export function verifyTokenMatches(base: Ctx, account: Account, token: unknown): boolean {
  if (typeof token !== 'string' || token.length < 32 || token.length > 512) return false;
  const pending = account.verify;
  if (!pending || typeof pending.tokenHash !== 'string') return false;
  const ends = Date.parse(pending.expiresAt);
  if (!Number.isFinite(ends) || ends <= base.now().getTime()) return false;
  return safeEqual(verifyHash(base, token), pending.tokenHash);
}

/** Uses the link once: marks the address as proven. 'invalid' for a link that is not (or no longer) the one sent. */
export async function consumeVerifyToken(base: Ctx, id: string, token: string): Promise<Account | 'invalid'> {
  let ok = false;
  const saved = await updateAccount(base, id, (a) => {
    ok = false;
    if (a.verifiedAt || !verifyTokenMatches(base, a, token)) return null;
    ok = true;
    return { ...a, verifiedAt: base.now().toISOString(), verify: null };
  });
  return saved && ok ? saved : 'invalid';
}

// ───────────────────────── open or closed ─────────────────────────

export type ClosedReason = 'unverified' | 'pending' | 'past_due' | 'canceled' | 'off';

/** Words for visitors of a closed account's pages. Plain, no detail about the owner's billing. */
const VISITOR_WORDS: Record<ClosedReason, string> = {
  unverified: 'This booking page is not open yet. Please check back soon.',
  pending: 'This booking page is not open yet. Please check back soon.',
  past_due: 'This booking page is closed for now. Please check back soon.',
  canceled: 'This booking page is closed.',
  off: 'This booking page is switched off.',
};

/** Whether an account's public pages are open, and if not, why. The default account is always open. */
export function accountOpenState(account: Account | 'default', nowMs: number): { open: true } | { open: false; reason: ClosedReason; message: string } {
  if (account === 'default') return { open: true };
  const closed = (reason: ClosedReason) => ({ open: false as const, reason, message: VISITOR_WORDS[reason] });
  if (account.disabledAt) return closed('off');
  if (!account.verifiedAt) return closed('unverified');
  switch (account.plan) {
    case 'free_code':
    case 'active':
      return { open: true };
    case 'past_due': {
      const since = Date.parse(account.pastDueSince ?? account.planUpdatedAt);
      return Number.isFinite(since) && nowMs - since <= PAST_DUE_GRACE_DAYS * DAY_MS ? { open: true } : closed('past_due');
    }
    case 'canceled':
      return closed('canceled');
    default:
      return closed('pending');
  }
}

/** The calendar month an instant falls in (UTC): "2026-12". */
export function monthOf(date: Date): string {
  return date.toISOString().slice(0, 7);
}

/** Trees pledged by every account together: all of them, and this month's. */
export async function platformTrees(base: Ctx, accounts?: Account[]): Promise<{ total: number; thisMonth: number; payingAccounts: number }> {
  const all = accounts ?? (await listAccounts(base));
  const month = monthOf(base.now());
  let total = 0;
  let thisMonth = 0;
  let paying = 0;
  for (const a of all) {
    total += Number.isFinite(a.trees) ? a.trees : 0;
    thisMonth += a.treeMonths?.[month] ?? 0;
    if (a.plan === 'active' || a.plan === 'past_due') paying++;
  }
  return { total, thisMonth, payingAccounts: paying };
}

/** What the account's dashboard shows about its plan. */
export function publicPlan(base: Ctx, account: Account | 'default', billingReady: boolean): PublicPlan {
  if (account === 'default') return { isDefault: true, slug: DEFAULT_ACCOUNT_SLUG, plan: 'free_code', open: true, verified: true, trees: 0, treesPerMonth: TREES_PER_MONTH, priceCents: PLAN_PRICE_CENTS, billingReady, hasBilling: false };
  const state = accountOpenState(account, base.now().getTime());
  const out: PublicPlan = {
    isDefault: false,
    slug: account.slug,
    plan: account.plan,
    open: state.open,
    verified: !!account.verifiedAt,
    email: account.email,
    trees: account.trees ?? 0,
    treesPerMonth: TREES_PER_MONTH,
    priceCents: PLAN_PRICE_CENTS,
    billingReady,
    hasBilling: !!account.stripe?.customerId,
  };
  if (!state.open) out.closedReason = state.reason;
  if (account.plan === 'past_due' && account.pastDueSince) {
    out.graceEndsAt = new Date(Date.parse(account.pastDueSince) + PAST_DUE_GRACE_DAYS * DAY_MS).toISOString();
  }
  if (account.disabledAt) out.disabled = true;
  return out;
}

export function platformView(settings: PlatformSettings, secrets: PlatformSecrets, webhookUrl: string): PlatformSettingsView {
  return {
    freeCode: { enabled: settings.freeCode.enabled, code: settings.freeCode.code },
    signupsOpen: settings.signupsOpen,
    stripe: {
      secretKeySet: !!secrets.stripeSecretKey,
      secretKeyHint: secrets.stripeSecretKey ? `${secrets.stripeSecretKey.slice(0, 8)}…${secrets.stripeSecretKey.slice(-4)}` : '',
      webhookSecretSet: !!secrets.stripeWebhookSecret,
      priceId: secrets.stripePriceId ?? '',
      testMode: (secrets.stripeSecretKey ?? '').startsWith('sk_test_'),
    },
    webhookUrl,
    webhookEvents: [...STRIPE_EVENTS],
  };
}

/** The Stripe events the webhook endpoint needs. */
export const STRIPE_EVENTS = ['checkout.session.completed', 'customer.subscription.updated', 'customer.subscription.deleted', 'invoice.paid', 'invoice.payment_failed'] as const;

// ───────────────────────── an account's context ─────────────────────────

export const DEFAULT_ACCOUNT_REF: AccountRef = { id: DEFAULT_ACCOUNT_ID, slug: DEFAULT_ACCOUNT_SLUG };

/**
 * The default account's context: the store minus the platform's keys (guardKV), everything else as it was.
 * `base` is the context the runtime made, which holds the whole store.
 */
export function defaultCtx(base: Ctx): Ctx {
  return { ...base, kv: guardKV(base.kv), account: DEFAULT_ACCOUNT_REF };
}

function originOf(url: string | undefined): string {
  if (!url) return '';
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

/**
 * What every account borrows from the platform: the Google client (one registered app, one redirect address)
 * and the platform's Resend key with its verified sender. Read from the default account's settings.
 */
async function platformProviders(base: Ctx): Promise<{ overrides: Env['overrides']; fromEmail: string }> {
  const dflt = defaultCtx(base);
  const [secrets, site] = await Promise.all([getSecrets(dflt), getSite(dflt)]);
  const overrides: Env['overrides'] = {};
  if (secrets.google?.clientId && secrets.google.clientSecret) {
    overrides.googleClientId = secrets.google.clientId;
    overrides.googleClientSecret = secrets.google.clientSecret;
  }
  if (secrets.resend?.apiKey) overrides.resendApiKey = secrets.resend.apiKey;
  return { overrides, fromEmail: isEmail(site.email?.fromEmail) ? site.email.fromEmail.trim() : '' };
}

/**
 * The context of one account other than the default one. Its store is prefixed (it cannot name a key outside
 * `t/<id>/`), its keys for signing and sealing are its own (crypto.ts), its links point at
 * https://treely.si/<slug>, and only the platform's Google client and email are lent to it: the
 * environment's Twilio and Anthropic keys are not.
 */
export async function accountCtx(base: Ctx, account: Account | 'default'): Promise<Ctx> {
  if (account === 'default') return defaultCtx(base);
  if (!isAccountId(account.id)) throw new Error('accountCtx: invalid account id');
  const platform = platformBaseUrl(base);
  const lent = await platformProviders(base);
  const embedOrigin = originOf(base.env.embedBaseUrl) || platform;
  const env: Env = {
    ...base.env,
    setupCodeHash: null,
    publicBaseUrl: `${platform}/${account.slug}`,
    embedBaseUrl: `${embedOrigin}/${account.slug}`,
    platformBaseUrl: platform,
    apiBaseUrl: `${platform}${BASE_PATH}/api/a/${account.slug}`,
    googleRedirectUri: `${platform}${BASE_PATH}/api/google/callback`,
    overrides: lent.overrides,
    ...(lent.fromEmail ? { platformFromEmail: lent.fromEmail } : {}),
  };
  return { ...base, kv: prefixKV(base.kv, accountPrefix(account.id)), env, account: { id: account.id, slug: account.slug } };
}
