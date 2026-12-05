/**
 * Plans through Stripe: $9 a month, which plants 90 trees every month.
 *
 * Starting a plan: the dashboard asks for a Checkout session (mode subscription) for the account's Stripe
 * customer, made once and remembered (stripe-customers/<id> points back at the account). The price is the
 * one pasted on the Platform page, or, without one, $9.00 USD monthly through price_data.
 *
 * Stripe reports back to POST /meeting/api/stripe/webhook. A request counts only with a valid
 * Stripe-Signature (HMAC-SHA256 over "<timestamp>.<raw body>" with the webhook signing secret, at most five
 * minutes old, compared in constant time). Each event is handled once (stripe-events/<id>), every change is
 * a compare-and-swap on the account, and the account an event is for comes from Stripe's own data (the
 * metadata we put on the customer, the subscription and the session, or the customer id), never from the
 * request. An event older than the one that last set the plan does not change it again, and an invoice adds
 * its trees once however often it is reported.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  forgetPlatformTrees,
  getAccount,
  getPlatformSecrets,
  isAccountId,
  monthOf,
  PLAN_PRICE_CENTS,
  PLATFORM_NAME,
  TREES_PER_MONTH,
  updateAccount,
  type Account,
  type Plan,
} from './accounts';
import { sha256Hex } from './crypto';
import type { Ctx } from './ctx';
import { HttpError } from './http';

const STRIPE_API = 'https://api.stripe.com/v1';
const STRIPE_TIMEOUT_MS = 10_000;
/** How old a signed webhook may be. Stripe's own libraries use five minutes. */
export const SIGNATURE_TOLERANCE_SEC = 300;
const KEEP_INVOICES = 36;

const customerKey = (id: string) => `stripe-customers/${id}`;
const eventKey = (id: string) => `stripe-events/${id}`;

// ───────────────────────── the API ─────────────────────────

/** Stripe's form encoding: nested objects as a[b][c]=v, arrays as a[0][b]=v. */
export function stripeForm(params: Record<string, unknown>): string {
  const out = new URLSearchParams();
  const add = (key: string, value: unknown): void => {
    if (value === undefined || value === null) return;
    if (Array.isArray(value)) value.forEach((v, i) => add(`${key}[${i}]`, v));
    else if (typeof value === 'object') for (const [k, v] of Object.entries(value as Record<string, unknown>)) add(`${key}[${k}]`, v);
    else out.append(key, String(value));
  };
  for (const [k, v] of Object.entries(params)) add(k, v);
  return out.toString();
}

async function stripeCall<T>(ctx: Ctx, secretKey: string, path: string, params: Record<string, unknown>, idempotencyKey?: string): Promise<T> {
  let res: Response;
  try {
    res = await ctx.fetch(`${STRIPE_API}${path}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secretKey}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
      },
      body: stripeForm(params),
      signal: AbortSignal.timeout(STRIPE_TIMEOUT_MS),
    });
  } catch (err) {
    ctx.log('warn', 'stripe: no answer', { path, error: err instanceof Error ? err.name : 'unknown' });
    throw new HttpError(502, 'stripe_unreachable', 'Stripe did not answer. Please try again in a moment.');
  }
  const text = await res.text().catch(() => '');
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!res.ok) {
    const message = (body as { error?: { message?: unknown } } | null)?.error?.message;
    ctx.log('warn', 'stripe: request refused', { path, status: res.status, message: typeof message === 'string' ? message.slice(0, 300) : '' });
    throw new HttpError(502, 'stripe_failed', res.status === 401 ? 'Stripe did not accept the platform key. Check it on the Platform page.' : 'Stripe could not start this. Please try again in a moment.');
  }
  return body as T;
}

async function requireStripeKey(base: Ctx): Promise<{ secretKey: string; priceId?: string }> {
  const secrets = await getPlatformSecrets(base);
  if (!secrets.stripeSecretKey) throw new HttpError(503, 'billing_not_ready', 'Payments are not set up yet. Please try again later.');
  return { secretKey: secrets.stripeSecretKey, ...(secrets.stripePriceId ? { priceId: secrets.stripePriceId } : {}) };
}

/** The account's Stripe customer: made the first time (once, whatever races), then remembered. */
async function ensureCustomer(base: Ctx, secretKey: string, account: Account): Promise<string> {
  if (account.stripe?.customerId) return account.stripe.customerId;
  const customer = await stripeCall<{ id?: unknown }>(
    base,
    secretKey,
    '/customers',
    { email: account.email, name: account.name, metadata: { account_id: account.id, slug: account.slug } },
    `customer-${account.id}`,
  );
  if (typeof customer?.id !== 'string' || !/^cus_[A-Za-z0-9]+$/.test(customer.id)) throw new HttpError(502, 'stripe_failed', 'Stripe could not start this. Please try again in a moment.');
  const id = customer.id;
  await base.kv.setJSON(customerKey(id), { id: account.id });
  const saved = await updateAccount(base, account.id, (a) => (a.stripe?.customerId ? null : { ...a, stripe: { ...a.stripe, customerId: id } }));
  return saved?.stripe?.customerId ?? id;
}

/** A Checkout session for the plan. Answers the address to send the browser to. */
export async function startCheckout(base: Ctx, account: Account, urls: { success: string; cancel: string }): Promise<string> {
  const { secretKey, priceId } = await requireStripeKey(base);
  const customer = await ensureCustomer(base, secretKey, account);
  const lineItem = priceId
    ? { price: priceId, quantity: 1 }
    : {
        price_data: {
          currency: 'usd',
          unit_amount: PLAN_PRICE_CENTS,
          recurring: { interval: 'month' },
          product_data: { name: `${PLATFORM_NAME} plan (plants ${TREES_PER_MONTH} trees every month)` },
        },
        quantity: 1,
      };
  // The same Checkout for the same plan state on the same day (Stripe keeps an idempotency key for 24 hours):
  // pressing "Start my plan" twice, or in two tabs, cannot start two subscriptions.
  const attempt = sha256Hex([account.id, account.plan, account.stripe?.statusAt ?? 0, priceId ?? 'price_data', customer, base.now().toISOString().slice(0, 10)].join('|')).slice(0, 40);
  const session = await stripeCall<{ url?: unknown }>(base, secretKey, '/checkout/sessions', {
    mode: 'subscription',
    customer,
    client_reference_id: account.id,
    line_items: [lineItem],
    success_url: urls.success,
    cancel_url: urls.cancel,
    metadata: { account_id: account.id },
    subscription_data: { metadata: { account_id: account.id } },
  }, `checkout-${attempt}`);
  if (typeof session?.url !== 'string' || !/^https?:\/\//.test(session.url)) throw new HttpError(502, 'stripe_failed', 'Stripe could not start this. Please try again in a moment.');
  return session.url;
}

/** Stripe's customer portal, where the owner changes the card, sees invoices or ends the plan. */
export async function openPortal(base: Ctx, account: Account, returnUrl: string): Promise<string> {
  const { secretKey } = await requireStripeKey(base);
  if (!account.stripe?.customerId) throw new HttpError(409, 'no_billing', 'There is no plan to manage yet.');
  const session = await stripeCall<{ url?: unknown }>(base, secretKey, '/billing_portal/sessions', { customer: account.stripe.customerId, return_url: returnUrl });
  if (typeof session?.url !== 'string' || !/^https?:\/\//.test(session.url)) throw new HttpError(502, 'stripe_failed', 'Stripe could not open billing. Please try again in a moment.');
  return session.url;
}

// ───────────────────────── webhook signatures ─────────────────────────

export type SignatureCheck = 'ok' | 'missing' | 'malformed' | 'stale' | 'mismatch';

/** The value of a Stripe-Signature header for `payload`, signed now (or at `timestampSec`). For tests and the local stand-in. */
export function signStripePayload(payload: string, secret: string, timestampSec: number): string {
  const sig = createHmac('sha256', secret).update(`${timestampSec}.${payload}`, 'utf8').digest('hex');
  return `t=${timestampSec},v1=${sig}`;
}

/**
 * Checks a Stripe-Signature header: "t=<unix seconds>,v1=<hex>[,v1=<hex>...]". Any v1 that matches the
 * HMAC-SHA256 of "<t>.<raw body>" under the signing secret is accepted, compared in constant time, as long
 * as t is within the tolerance of now (either side, for clocks that differ).
 */
export function verifyStripeSignature(payload: string, header: string | null, secret: string, nowMs: number, toleranceSec = SIGNATURE_TOLERANCE_SEC): SignatureCheck {
  if (!header || !secret) return 'missing';
  if (header.length > 2000) return 'malformed';
  let timestamp: number | null = null;
  const signatures: Buffer[] = [];
  for (const part of header.split(',')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key === 't' && /^\d{1,12}$/.test(value)) timestamp = Number(value);
    else if (key === 'v1' && /^[0-9a-f]{64}$/i.test(value)) signatures.push(Buffer.from(value, 'hex'));
  }
  if (timestamp === null || signatures.length === 0) return 'malformed';
  if (Math.abs(nowMs / 1000 - timestamp) > toleranceSec) return 'stale';
  const expected = createHmac('sha256', secret).update(`${timestamp}.${payload}`, 'utf8').digest();
  return signatures.some((sig) => sig.length === expected.length && timingSafeEqual(sig, expected)) ? 'ok' : 'mismatch';
}

// ───────────────────────── events ─────────────────────────

interface StripeEvent {
  id: string;
  type: string;
  created: number;
  data: { object: Record<string, unknown> };
}

function obj(v: unknown): Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/** A string id, or the id of an expanded object. */
function idOf(v: unknown): string {
  return typeof v === 'string' ? v : str(obj(v).id);
}

export function parseStripeEvent(raw: string): StripeEvent | null {
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return null;
  }
  const e = obj(body);
  if (typeof e.id !== 'string' || !/^evt_[A-Za-z0-9_]{1,200}$/.test(e.id) || typeof e.type !== 'string') return null;
  return { id: e.id, type: e.type, created: typeof e.created === 'number' ? e.created : 0, data: { object: obj(obj(e.data).object) } };
}

/** Every place Stripe may carry our account id on this object, in the order they are trusted. */
function accountIdsIn(o: Record<string, unknown>): string[] {
  const candidates = [
    str(obj(o.metadata).account_id),
    str(obj(obj(o.subscription_details).metadata).account_id),
    str(obj(obj(obj(o.parent).subscription_details).metadata).account_id),
    str(o.client_reference_id),
  ];
  return candidates.filter(isAccountId);
}

/**
 * The account an event is for. The customer id is checked first when it is known to us: an account id in
 * metadata that disagrees with the customer's account is not taken.
 */
async function accountOfEvent(base: Ctx, o: Record<string, unknown>): Promise<Account | null> {
  const customer = idOf(o.customer);
  if (customer) {
    const pointer = await base.kv.getJSON<{ id?: string }>(customerKey(customer));
    if (pointer && isAccountId(pointer.id)) return getAccount(base, pointer.id);
  }
  for (const id of accountIdsIn(o)) {
    const account = await getAccount(base, id);
    if (!account) continue;
    // An account that already has another customer is not this event's.
    if (customer && account.stripe?.customerId && account.stripe.customerId !== customer) continue;
    return account;
  }
  return null;
}

/** Stripe's subscription status as our plan. */
export function planOfStatus(status: string): Plan | null {
  switch (status) {
    case 'active':
    case 'trialing':
      return 'active';
    case 'past_due':
    case 'unpaid':
      return 'past_due';
    case 'canceled':
    case 'incomplete_expired':
      return 'canceled';
    case 'incomplete':
    case 'paused':
      return 'pending';
    default:
      return null;
  }
}

/** The plan an event sets, applied only when no newer event has set it already. A free account stays free. */
function withPlan(a: Account, plan: Plan, event: StripeEvent, nowIso: string): Account {
  if (a.plan === 'free_code') return a;
  const at = a.stripe?.statusAt ?? 0;
  if (event.created < at) return a;
  const next: Account = { ...a, stripe: { ...a.stripe, statusAt: event.created } };
  if (a.plan !== plan) {
    next.plan = plan;
    next.planUpdatedAt = nowIso;
  }
  if (plan === 'past_due') next.pastDueSince = a.pastDueSince ?? nowIso;
  else next.pastDueSince = null;
  // A paid plan approves the account by itself. One Jimi rejected stays rejected.
  if (plan === 'active' && a.approval !== 'approved' && a.approval !== 'rejected') {
    next.approval = 'approved';
    next.approvalChangedAt = nowIso;
  }
  return next;
}

export type EventOutcome = { handled: true; accountId: string; plan?: Plan; treesAdded?: number } | { handled: false; reason: string };

/** Applies one verified event. Safe to run twice for the same event. */
export async function applyStripeEvent(base: Ctx, event: StripeEvent): Promise<EventOutcome> {
  const o = event.data.object;
  const nowIso = base.now().toISOString();
  const known = ['checkout.session.completed', 'customer.subscription.updated', 'customer.subscription.deleted', 'invoice.paid', 'invoice.payment_failed'];
  if (!known.includes(event.type)) return { handled: false, reason: 'ignored_type' };
  const account = await accountOfEvent(base, o);
  if (!account) {
    base.log('warn', 'stripe: an event names no account we know', { type: event.type, event: event.id });
    return { handled: false, reason: 'unknown_account' };
  }
  const customer = idOf(o.customer);
  if (customer && !account.stripe?.customerId) await base.kv.setJSON(customerKey(customer), { id: account.id });

  let treesAdded = 0;
  const saved = await updateAccount(base, account.id, (a) => {
    treesAdded = 0;
    let next: Account = { ...a, stripe: { ...a.stripe } };
    if (customer && !next.stripe!.customerId) next.stripe!.customerId = customer;
    switch (event.type) {
      case 'checkout.session.completed': {
        const sub = idOf(o.subscription);
        if (sub) next.stripe!.subscriptionId = sub;
        // Only money that arrived counts: a session can be complete while a bank debit is still clearing
        // (payment_status 'unpaid'); invoice.paid opens the plan once it does.
        const paid = ['paid', 'no_payment_required'].includes(str(o.payment_status));
        if (paid) next = withPlan(next, 'active', event, nowIso);
        break;
      }
      case 'customer.subscription.updated':
      case 'customer.subscription.deleted': {
        const sub = idOf(o.id);
        // Another subscription of the same customer (an old one ending) says nothing about the current one.
        if (sub && next.stripe!.subscriptionId && sub !== next.stripe!.subscriptionId && event.type === 'customer.subscription.deleted') break;
        if (sub && !next.stripe!.subscriptionId) next.stripe!.subscriptionId = sub;
        const status = event.type === 'customer.subscription.deleted' ? 'canceled' : str(o.status);
        next.stripe!.status = status;
        const plan = planOfStatus(status);
        if (plan) next = withPlan(next, plan, event, nowIso);
        break;
      }
      case 'invoice.paid': {
        const invoice = str(o.id);
        const counted = next.paidInvoices ?? [];
        if (invoice && !counted.includes(invoice) && (Number(o.amount_paid) > 0 || o.amount_paid === undefined)) {
          const month = monthOf(base.now());
          treesAdded = TREES_PER_MONTH;
          next.trees = (next.trees ?? 0) + TREES_PER_MONTH;
          next.treeMonths = { ...next.treeMonths, [month]: (next.treeMonths?.[month] ?? 0) + TREES_PER_MONTH };
          next.paidInvoices = [...counted, invoice].slice(-KEEP_INVOICES);
        } else if (invoice && !counted.includes(invoice)) {
          next.paidInvoices = [...counted, invoice].slice(-KEEP_INVOICES);
        }
        next = withPlan(next, 'active', event, nowIso);
        break;
      }
      case 'invoice.payment_failed':
        next = withPlan(next, 'past_due', event, nowIso);
        break;
    }
    return next;
  });
  if (treesAdded > 0) await forgetPlatformTrees(base);
  return { handled: true, accountId: account.id, ...(saved ? { plan: saved.plan } : {}), treesAdded };
}

/** True when this event was handled before. */
export async function eventSeen(base: Ctx, id: string): Promise<boolean> {
  return (await base.kv.getJSON(eventKey(id))) !== null;
}

export async function markEventSeen(base: Ctx, event: StripeEvent, outcome: EventOutcome): Promise<void> {
  await base.kv.setJSON(eventKey(event.id), { type: event.type, at: base.now().toISOString(), handled: outcome.handled }, { onlyIfNew: true });
}

export type { StripeEvent };
