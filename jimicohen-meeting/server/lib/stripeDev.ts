/**
 * The local stand-in for Stripe's side of a plan, for the dev server and the browser tests only: what
 * happens when someone pays on the hosted Checkout page, ends the plan in the customer portal, or when a
 * month renews or a payment fails. Each of these becomes the events Stripe would send, which the dev server
 * signs with the webhook signing secret saved on the Platform page and posts to the real webhook route, so
 * the signature check and the event handling under test are the production ones.
 *
 * The API side of the stand-in (customers, sessions) is in server/lib/mocks.ts. Nothing here runs in production.
 */
import { randomBytes } from 'node:crypto';
import type { KV } from './ctx';
import { DEV_STRIPE_PREFIX } from './mocks';

export interface DevStripeSession {
  id: string;
  customer: string;
  clientReference: string;
  accountId: string;
  subscriptionAccountId: string;
  successUrl: string;
  cancelUrl: string;
  priceId: string;
  amount: number;
  currency: string;
  interval: string;
  product: string;
  status: 'open' | 'complete' | 'expired';
  subscription?: string;
}

export interface DevStripeSubscription {
  id: string;
  customer: string;
  accountId: string;
  status: 'active' | 'past_due' | 'canceled';
  amount: number;
}

export interface StripeEventBody {
  id: string;
  object: 'event';
  type: string;
  created: number;
  livemode: false;
  data: { object: Record<string, unknown> };
}

const hex = (n: number): string => randomBytes(n).toString('hex');

function event(type: string, object: Record<string, unknown>, nowMs: number): StripeEventBody {
  return { id: `evt_${hex(12)}`, object: 'event', type, created: Math.floor(nowMs / 1000), livemode: false, data: { object } };
}

export async function devCheckoutSession(kv: KV, id: string): Promise<DevStripeSession | null> {
  if (!/^cs_test_[0-9a-f]{24}$/.test(id)) return null;
  return kv.getJSON<DevStripeSession>(`${DEV_STRIPE_PREFIX}sessions/${id}`);
}

export async function devPortalSession(kv: KV, id: string): Promise<{ id: string; customer: string; returnUrl: string } | null> {
  if (!/^bps_[0-9a-f]{16}$/.test(id)) return null;
  return kv.getJSON(`${DEV_STRIPE_PREFIX}portals/${id}`);
}

/** The subscription of a customer, the newest one first. */
export async function devSubscriptionOf(kv: KV, customer: string): Promise<DevStripeSubscription | null> {
  const subs: DevStripeSubscription[] = [];
  for (const key of await kv.list(`${DEV_STRIPE_PREFIX}subscriptions/`)) {
    const sub = await kv.getJSON<DevStripeSubscription>(key);
    if (sub && sub.customer === customer) subs.push(sub);
  }
  return subs.find((s) => s.status !== 'canceled') ?? subs[0] ?? null;
}

function invoiceObject(sub: DevStripeSubscription, reason: string, paid: boolean): Record<string, unknown> {
  return {
    id: `in_${hex(10)}`,
    object: 'invoice',
    customer: sub.customer,
    subscription: sub.id,
    billing_reason: reason,
    currency: 'usd',
    amount_due: sub.amount,
    amount_paid: paid ? sub.amount : 0,
    status: paid ? 'paid' : 'open',
    parent: { type: 'subscription_details', subscription_details: { subscription: sub.id, metadata: { account_id: sub.accountId } } },
  };
}

function subscriptionObject(sub: DevStripeSubscription): Record<string, unknown> {
  return { id: sub.id, object: 'subscription', customer: sub.customer, status: sub.status, metadata: { account_id: sub.accountId } };
}

/** "Pay" on the Checkout page: the session completes, a subscription starts, and its first invoice is paid. */
export async function devCompleteCheckout(kv: KV, id: string, nowMs: number): Promise<{ events: StripeEventBody[]; successUrl: string } | null> {
  const session = await devCheckoutSession(kv, id);
  if (!session || session.status !== 'open') return null;
  const sub: DevStripeSubscription = { id: `sub_${hex(8)}`, customer: session.customer, accountId: session.subscriptionAccountId || session.accountId, status: 'active', amount: session.amount };
  await kv.setJSON(`${DEV_STRIPE_PREFIX}subscriptions/${sub.id}`, sub);
  await kv.setJSON(`${DEV_STRIPE_PREFIX}sessions/${id}`, { ...session, status: 'complete', subscription: sub.id });
  const completed = {
    id: session.id,
    object: 'checkout.session',
    mode: 'subscription',
    status: 'complete',
    payment_status: 'paid',
    customer: session.customer,
    subscription: sub.id,
    client_reference_id: session.clientReference || null,
    metadata: { account_id: session.accountId },
    amount_total: session.amount,
    currency: session.currency,
  };
  return {
    events: [event('checkout.session.completed', completed, nowMs), event('customer.subscription.updated', subscriptionObject(sub), nowMs), event('invoice.paid', invoiceObject(sub, 'subscription_create', true), nowMs)],
    successUrl: session.successUrl.replace('{CHECKOUT_SESSION_ID}', session.id),
  };
}

/** "Cancel plan" in the customer portal: the subscription ends now. */
export async function devCancelInPortal(kv: KV, portalId: string, nowMs: number): Promise<{ events: StripeEventBody[]; returnUrl: string } | null> {
  const portal = await devPortalSession(kv, portalId);
  if (!portal) return null;
  const sub = await devSubscriptionOf(kv, portal.customer);
  if (!sub || sub.status === 'canceled') return { events: [], returnUrl: portal.returnUrl };
  const ended: DevStripeSubscription = { ...sub, status: 'canceled' };
  await kv.setJSON(`${DEV_STRIPE_PREFIX}subscriptions/${sub.id}`, ended);
  return { events: [event('customer.subscription.deleted', subscriptionObject(ended), nowMs)], returnUrl: portal.returnUrl };
}

/** A month goes by: the next invoice is paid, or its payment fails. */
export async function devRenew(kv: KV, customer: string, nowMs: number, opts: { failed?: boolean } = {}): Promise<StripeEventBody[]> {
  const sub = await devSubscriptionOf(kv, customer);
  if (!sub || sub.status === 'canceled') return [];
  if (opts.failed) {
    const late: DevStripeSubscription = { ...sub, status: 'past_due' };
    await kv.setJSON(`${DEV_STRIPE_PREFIX}subscriptions/${sub.id}`, late);
    return [event('invoice.payment_failed', invoiceObject(late, 'subscription_cycle', false), nowMs), event('customer.subscription.updated', subscriptionObject(late), nowMs)];
  }
  const paid: DevStripeSubscription = { ...sub, status: 'active' };
  await kv.setJSON(`${DEV_STRIPE_PREFIX}subscriptions/${sub.id}`, paid);
  return [event('invoice.paid', invoiceObject(paid, 'subscription_cycle', true), nowMs), event('customer.subscription.updated', subscriptionObject(paid), nowMs)];
}
