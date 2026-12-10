/**
 * Accounts through the real API: signing up (with and without the free code), proving the email, rate
 * limits, plans through Stripe (checkout, webhook signatures, idempotency, trees), the Platform page, the
 * scheduled run across accounts, and above all that no request for one account ever reaches another's data.
 */
import { describe, expect, it } from 'vitest';
import { handle, requestAccount } from '../../server/api';
import { runPlatformScheduled } from '../../server/cron';
import { accountBySlug, accountCtx, defaultCtx, getAccount, KEYS, listAccounts, updateAccount, type Account } from '../../server/lib/accounts';
import { rateLimitKey } from '../../server/lib/auth';
import { signStripePayload } from '../../server/lib/billing';
import { sha256Hex, signPayload } from '../../server/lib/crypto';
import type { Ctx, Env } from '../../server/lib/ctx';
import type { EventType } from '../../shared/types';
import { buildGoogleAuthUrl, stateAccountSlug } from '../../server/lib/google';
import { createMockFetch } from '../../server/lib/mocks';
import { getBooking, getCall, getSecrets, getSite, listEventTypes, listJobs, putJob, saveEventType, saveSecrets, updateHost, updateSite } from '../../server/lib/repo';
import { memoryKV } from '../../server/lib/store';
import { publicRequestUrls } from '../../server/lib/twilio';
import { createBooking } from '../../server/lib/booking';
import { startReminderCall } from '../../server/lib/voice';
import { inboundText, telnyxEvent, telnyxForm, telnyxKeyPair } from '../helpers/telnyx';
import { readOutbox } from '../../server/routes/dev';
import { apiRequest, makeTestCtx, type TestCtx } from '../helpers/ctx';
import { setMain } from '../helpers/google';

const PLATFORM = 'https://treely.si';
/** Monday 09:00 UTC. A new account works Monday to Friday, 09:00 to 17:00 in its zone (UTC here). */
const NOW = '2026-11-16T09:00:00.000Z';
const WED_14 = '2026-11-18T14:00:00.000Z';
const SETUP = 'platform-setup-code-1';
const JIMI_PASSWORD = 'jimi password 123';
const PASSWORD = 'a long enough password';
const WEBHOOK_SECRET = 'whsec_unit_test_secret_value';

let nextIp = 10;
const freshIp = (): string => `198.51.100.${nextIp++ % 250}`;

function platform(env: Partial<Env> = {}): TestCtx {
  const kv = memoryKV();
  const holder: { ctx?: TestCtx } = {};
  const fetch = createMockFetch({ kv, now: () => holder.ctx!.now() });
  holder.ctx = makeTestCtx({ kv, now: NOW, fetch, env: { mockProviders: true, platformBaseUrl: PLATFORM, setupCodeHash: sha256Hex(SETUP), ...env } });
  return holder.ctx;
}

/** A browser: its own cookies and address. */
class Client {
  cookies = new Map<string, string>();
  ip = freshIp();
  constructor(
    readonly ctx: TestCtx,
    readonly origin = PLATFORM,
  ) {}

  async call(method: string, path: string, opts: { body?: unknown; account?: string; headers?: Record<string, string>; raw?: boolean } = {}): Promise<Response> {
    const headers: Record<string, string> = { ...opts.headers };
    if (opts.account) headers['x-meeting-account'] = opts.account;
    const req = apiRequest(method, path, { body: opts.body, headers, origin: this.origin, baseUrl: `${this.origin}/meeting`, cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ') || undefined });
    const ip = this.ctx.ip;
    this.ctx.ip = this.ip;
    try {
      const res = await handle(req, this.ctx);
      for (const line of res.headers.getSetCookie()) {
        const [pair] = line.split(';');
        const eq = pair.indexOf('=');
        const value = pair.slice(eq + 1);
        if (value === '' || /max-age=0/i.test(line)) this.cookies.delete(pair.slice(0, eq));
        else this.cookies.set(pair.slice(0, eq), value);
      }
      return res;
    } finally {
      this.ctx.ip = ip;
    }
  }

  async json<T = Record<string, unknown>>(method: string, path: string, opts: Parameters<Client['call']>[2] = {}): Promise<{ status: number; body: T }> {
    const res = await this.call(method, path, opts);
    return { status: res.status, body: (await res.json()) as T };
  }
}

async function signUp(ctx: TestCtx, p: { slug: string; email?: string; code?: string; name?: string }, client = new Client(ctx)): Promise<{ client: Client; status: number; body: Record<string, unknown> }> {
  const res = await client.json('POST', '/platform/signup', {
    body: { name: p.name ?? `Owner ${p.slug}`, email: p.email ?? `${p.slug}@example.com`, password: PASSWORD, slug: p.slug, timezone: 'UTC', ...(p.code !== undefined ? { code: p.code } : {}) },
  });
  await ctx.settle();
  return { client, status: res.status, body: res.body };
}

/** The link in the sign-up email to `email`, as the owner would tap it. */
async function verifyLinkOf(ctx: TestCtx, email: string): Promise<{ slug: string; t: string }> {
  const sent = (await readOutbox(ctx.kv)) as { kind?: string; to?: string[]; text?: string; subject?: string }[];
  const mail = sent.filter((e) => e.kind === 'email' && e.to?.includes(email) && /Confirm your email/.test(e.subject ?? '')).pop();
  const m = /https:\/\/treely\.si\/signup\/verify\?a=([a-z0-9-]+)&t=([A-Za-z0-9_-]+)/.exec(mail?.text ?? '');
  if (!m) throw new Error(`no sign-up email to ${email}`);
  return { slug: m[1], t: m[2] };
}

/**
 * Signed up and email proven. A free account is then also approved, as Jimi would on the Platform page
 * (a shortcut straight on the record; the approval routes have tests of their own), unless `approve: false`.
 */
async function verified(ctx: TestCtx, p: { slug: string; code?: string; approve?: boolean }): Promise<Client> {
  const { client, status } = await signUp(ctx, p);
  expect(status).toBe(201);
  const link = await verifyLinkOf(ctx, `${p.slug}@example.com`);
  const done = await client.json('POST', '/platform/verify', { body: { slug: link.slug, t: link.t } });
  expect(done.status).toBe(200);
  if (p.code !== undefined && p.approve !== false) {
    const account = (await accountBySlug(ctx, p.slug)) as Account;
    await updateAccount(ctx, account.id, (a) => ({ ...a, approval: 'approved' }));
  }
  return client;
}

async function jimi(ctx: TestCtx): Promise<Client> {
  const client = new Client(ctx, 'https://jimicohen.com');
  const res = await client.call('POST', '/auth/setup', { body: { code: SETUP, password: JIMI_PASSWORD } });
  expect(res.status).toBe(200);
  return client;
}

async function setStripe(ctx: TestCtx, admin: Client, extra: Record<string, unknown> = {}): Promise<void> {
  const res = await admin.call('PUT', '/platform/admin', { body: { stripe: { secretKey: 'sk_test_unitkey12345', webhookSecret: WEBHOOK_SECRET, ...extra } } });
  expect(res.status).toBe(200);
}

async function webhook(ctx: TestCtx, event: Record<string, unknown>, opts: { secret?: string; at?: number } = {}): Promise<Response> {
  const payload = JSON.stringify({ object: 'event', created: Math.floor(ctx.now().getTime() / 1000), livemode: false, ...event });
  const sig = signStripePayload(payload, opts.secret ?? WEBHOOK_SECRET, opts.at ?? Math.floor(ctx.now().getTime() / 1000));
  return handle(
    new Request('https://jimicohen-meeting.netlify.app/meeting/api/stripe/webhook', { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': sig }, body: payload }),
    ctx,
  );
}

const invoicePaid = (id: string, account: Account, invoice: string, customer = account.stripe?.customerId ?? 'cus_x') => ({
  id,
  type: 'invoice.paid',
  data: { object: { id: invoice, object: 'invoice', customer, amount_paid: 900, parent: { subscription_details: { metadata: { account_id: account.id } } } } },
});

async function book(client: Client, slug: string): Promise<{ status: number; body: { booking: { id: string }; manageToken: string } }> {
  return client.json('POST', '/public/bookings', { account: slug, body: { slug: 'intro', start: WED_14, durationMin: 15, name: 'Grace Hopper', email: 'grace@example.com', timezone: 'UTC', elapsedMs: 5200 } });
}

// ───────────────────────── signing up ─────────────────────────

describe('signing up', () => {
  it('with the free code, any capitals, the account is free at once and its pages open once the email is proven', async () => {
    const ctx = platform();
    const { client, status, body } = await signUp(ctx, { slug: 'ada', code: '  tReEgEn ', name: 'Ada Lovelace', email: 'Ada@Example.com' });
    expect(status).toBe(201);
    expect(body).toEqual({ slug: 'ada', plan: 'free_code', dashboardUrl: 'https://treely.si/ada/admin' });
    // Signed in to the new account, by a cookie of its own.
    const account = (await accountBySlug(ctx, 'ada')) as Account;
    expect([...client.cookies.keys()]).toEqual([`mtg_session_${account.id}`, `mtg_device_${account.id}`]);
    expect((await client.json('GET', '/auth/state', { account: 'ada' })).body).toEqual({ setupRequired: false, authenticated: true });
    // Starter data with the owner's name, email and zone.
    const tenant = await accountCtx(ctx, account);
    const site = await getSite(tenant);
    expect(site.profile).toMatchObject({ name: 'Ada Lovelace', headline: 'Book time with Ada' });
    expect(site.email).toMatchObject({ fromName: 'Ada Lovelace', fromEmail: '' });
    const boot = await client.json<{ hosts: { name: string; email: string; timezone: string }[]; account: unknown; eventTypes: { slug: string }[] }>('GET', '/admin/bootstrap', { account: 'ada' });
    expect(boot.body.hosts[0]).toMatchObject({ name: 'Ada Lovelace', email: 'Ada@Example.com', timezone: 'UTC' });
    expect(boot.body.account).toEqual({ slug: 'ada', isDefault: false });
    expect(boot.body.eventTypes.map((e) => e.slug)).toEqual(['intro', 'meeting']);

    // Closed until the link is opened.
    const visitor = new Client(ctx);
    expect((await visitor.json('GET', '/public/event/intro', { account: 'ada' })).body).toMatchObject({ error: { code: 'account_closed' } });
    const closed = await visitor.json<{ closed?: { reason: string }; eventTypes: unknown[] }>('GET', '/public/site', { account: 'ada' });
    expect(closed.body.closed).toEqual({ reason: 'unverified', message: 'This booking page is not open yet. Please check back soon.' });
    expect(closed.body.eventTypes).toEqual([]);

    const link = await verifyLinkOf(ctx, 'Ada@Example.com');
    expect(link.slug).toBe('ada');
    const fresh = new Client(ctx);
    const done = await fresh.json('POST', '/platform/verify', { body: { slug: 'ada', t: link.t } });
    expect(done).toEqual({ status: 200, body: { slug: 'ada', dashboardUrl: 'https://treely.si/ada/admin' } });
    // The link signs that browser in too, and works once.
    expect((await fresh.json('GET', '/auth/state', { account: 'ada' })).body).toMatchObject({ authenticated: true });
    expect((await new Client(ctx).json('POST', '/platform/verify', { body: { slug: 'ada', t: link.t } })).body).toMatchObject({ already: true });

    // Free accounts then wait for Jimi.
    expect((await visitor.json('GET', '/public/site', { account: 'ada' })).body).toMatchObject({ closed: { reason: 'awaiting_approval' }, eventTypes: [] });
    const admin = await jimi(ctx);
    const ada = (await accountBySlug(ctx, 'ada')) as Account;
    expect((await admin.call('PUT', `/platform/admin/accounts/${ada.id}`, { body: { approval: 'approved' } })).status).toBe(200);

    const open = await visitor.json<{ eventTypes: { slug: string }[]; profile: { name: string } }>('GET', '/public/site', { account: 'ada' });
    expect(open.body.profile.name).toBe('Ada Lovelace');
    expect(open.body.eventTypes.map((e) => e.slug)).toEqual(['intro', 'meeting']);
    const booked = await book(visitor, 'ada');
    expect(booked.status).toBe(201);
  });

  it('without a code, the account waits for a plan; a wrong code is said so and creates nothing', async () => {
    const ctx = platform();
    expect((await signUp(ctx, { slug: 'bob' })).body).toMatchObject({ plan: 'pending' });
    const wrong = await signUp(ctx, { slug: 'cat', code: 'TREEGENS' });
    expect(wrong.status).toBe(422);
    expect(wrong.body).toMatchObject({ error: { fields: { code: 'That code is not right. Leave it empty to start a paid plan.' } } });
    expect(await accountBySlug(ctx, 'cat')).toBeNull();
  });

  it('follows the code Jimi sets, and refuses the code once it is switched off', async () => {
    const ctx = platform();
    const admin = await jimi(ctx);
    expect((await admin.call('PUT', '/platform/admin', { body: { freeCode: { code: 'FOREST' } } })).status).toBe(200);
    expect((await signUp(ctx, { slug: 'old-code', code: 'treegen' })).status).toBe(422);
    expect((await signUp(ctx, { slug: 'new-code', code: 'forest' })).body).toMatchObject({ plan: 'free_code' });
    expect((await admin.call('PUT', '/platform/admin', { body: { freeCode: { enabled: false } } })).status).toBe(200);
    expect((await signUp(ctx, { slug: 'code-off', code: 'forest' })).status).toBe(422);
    expect((await new Client(ctx).json('GET', '/platform/info')).body).toMatchObject({ codeEnabled: false });
  });

  it('checks the address: rules, reserved names, taken names and taken emails', async () => {
    const ctx = platform();
    const visitor = new Client(ctx);
    expect((await visitor.json('GET', '/platform/slug?name=Ada')).body).toEqual({ slug: 'ada', available: true });
    expect((await visitor.json('GET', '/platform/slug?name=pod')).body).toMatchObject({ available: false, problem: 'That name is taken. Try another one.' });
    expect((await visitor.json('GET', '/platform/slug?name=a_b')).body).toMatchObject({ available: false, problem: 'Use only lower case letters, numbers and hyphens.' });
    await signUp(ctx, { slug: 'ada' });
    expect((await visitor.json('GET', '/platform/slug?name=ada')).body).toMatchObject({ available: false });
    expect((await signUp(ctx, { slug: 'ada', email: 'other@example.com' })).body).toMatchObject({ error: { code: 'slug_taken' } });
    expect((await signUp(ctx, { slug: 'other', email: 'ADA@example.com' })).body).toMatchObject({ error: { code: 'email_taken' } });
    for (const slug of ['meeting', 'meet', 'jimi', 'admin', 'signup']) expect((await signUp(ctx, { slug })).status, slug).toBe(422);
    // A refused name never left its email claimed.
    expect((await signUp(ctx, { slug: 'other-2', email: 'other@example.com' })).status).toBe(201);
  });

  it('says plainly that sign-ups open soon and creates nothing when the platform cannot email', async () => {
    const ctx = platform({ mockProviders: false });
    const res = await signUp(ctx, { slug: 'ada', code: 'TREEGEN' });
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: { code: 'signups_soon', message: 'Sign-ups open soon. Please come back in a little while.' } });
    // No account, no address and no email were taken.
    for (const prefix of ['accounts/', 'slugs/', 'emails/', 't/']) expect(await ctx.kv.list(prefix), prefix).toEqual([]);
    expect((await new Client(ctx).json('GET', '/platform/info')).body).toMatchObject({ canEmail: false });
  });

  it('can be switched off on the Platform page', async () => {
    const ctx = platform();
    const admin = await jimi(ctx);
    await admin.call('PUT', '/platform/admin', { body: { signupsOpen: false } });
    expect((await signUp(ctx, { slug: 'ada' })).body).toMatchObject({ error: { code: 'signups_closed' } });
    expect(await accountBySlug(ctx, 'ada')).toBeNull();
  });

  it('is rate limited per visitor and for everyone together', async () => {
    const ctx = platform();
    const one = new Client(ctx);
    for (let i = 0; i < 5; i++) expect((await signUp(ctx, { slug: `rate-${i}` }, one)).status).toBe(201);
    expect((await signUp(ctx, { slug: 'rate-5' }, one)).status).toBe(429);
    expect((await signUp(ctx, { slug: 'rate-6' }, new Client(ctx))).status).toBe(201);
    // Everyone together: 100 an hour.
    const { key } = rateLimitKey(ctx, 'signup-all', 'everyone', 3600);
    await ctx.kv.setJSON(key, { n: 100 });
    const crowd = await signUp(ctx, { slug: 'rate-7' }, new Client(ctx));
    expect(crowd.status).toBe(429);
    expect(await accountBySlug(ctx, 'rate-7')).toBeNull();
  });

  it('refuses an old or a wrong link, and sends a new one on request', async () => {
    const ctx = platform();
    const { client } = await signUp(ctx, { slug: 'ada', code: 'TREEGEN' });
    const first = await verifyLinkOf(ctx, 'ada@example.com');
    expect((await new Client(ctx).json('POST', '/platform/verify', { body: { slug: 'ada', t: `${first.t}x` } })).status).toBe(410);
    expect((await client.json('POST', '/account/verify/resend', { account: 'ada', body: {} })).status).toBe(200);
    await ctx.settle();
    const second = await verifyLinkOf(ctx, 'ada@example.com');
    expect(second.t).not.toBe(first.t);
    expect((await new Client(ctx).json('POST', '/platform/verify', { body: { slug: 'ada', t: first.t } })).status).toBe(410);
    ctx.clock.advance(49 * 3_600_000);
    expect((await new Client(ctx).json('POST', '/platform/verify', { body: { slug: 'ada', t: second.t } })).status).toBe(410);
  });
});

// ───────────────────────── isolation ─────────────────────────

describe('two accounts never see each other', () => {
  async function two(): Promise<{ ctx: TestCtx; a: Client; b: Client; A: Account; B: Account }> {
    const ctx = platform();
    const a = await verified(ctx, { slug: 'ada', code: 'TREEGEN' });
    const b = await verified(ctx, { slug: 'bob', code: 'TREEGEN' });
    return { ctx, a, b, A: (await accountBySlug(ctx, 'ada')) as Account, B: (await accountBySlug(ctx, 'bob')) as Account };
  }

  it('dashboard: a session opens its own account only, whatever header or cookie name it is sent under', async () => {
    const { ctx, a, b, A, B } = await two();
    expect((await a.call('GET', '/admin/bootstrap', { account: 'ada' })).status).toBe(200);
    expect((await a.call('GET', '/admin/bootstrap', { account: 'bob' })).status).toBe(401);
    expect((await a.call('GET', '/admin/bootstrap')).status).toBe(401);
    // Ada's session copied under Bob's cookie name is still no session for Bob: it is signed with Ada's keys and names Ada.
    const forged = new Client(ctx);
    forged.cookies.set(`mtg_session_${B.id}`, a.cookies.get(`mtg_session_${A.id}`)!);
    expect((await forged.call('GET', '/admin/bootstrap', { account: 'bob' })).status).toBe(401);
    // A session signed with Bob's own keys and his password version, but naming Ada, is still no session for Bob.
    const bob = await accountCtx(ctx, B);
    const bobAuth = (await bob.kv.getJSON<{ passwordVersion: number }>('auth/admin'))!;
    const misnamed = new Client(ctx);
    misnamed.cookies.set(`mtg_session_${B.id}`, signPayload(bob, 'session', { v: bobAuth.passwordVersion, a: A.id }, 600));
    expect((await misnamed.call('GET', '/admin/bootstrap', { account: 'bob' })).status).toBe(401);
    misnamed.cookies.set(`mtg_session_${B.id}`, signPayload(bob, 'session', { v: bobAuth.passwordVersion, a: B.id }, 600));
    expect((await misnamed.call('GET', '/admin/bootstrap', { account: 'bob' })).status).toBe(200);
    // One browser signed in to both.
    const both = new Client(ctx);
    for (const [k, v] of [...a.cookies, ...b.cookies]) both.cookies.set(k, v);
    const sa = await both.json<{ site: { profile: { name: string } } }>('GET', '/admin/bootstrap', { account: 'ada' });
    const sb = await both.json<{ site: { profile: { name: string } } }>('GET', '/admin/bootstrap', { account: 'bob' });
    expect([sa.body.site.profile.name, sb.body.site.profile.name]).toEqual(['Owner ada', 'Owner bob']);
  });

  it('dashboard writes change their own account only', async () => {
    const { ctx, a, A, B } = await two();
    const res = await a.call('PUT', '/admin/site', { account: 'ada', body: { profile: { headline: 'Only Ada' } } });
    expect(res.status).toBe(200);
    expect((await getSite(await accountCtx(ctx, A))).profile.headline).toBe('Only Ada');
    expect((await getSite(await accountCtx(ctx, B))).profile.headline).toBe('Book time with Owner');
    expect((await getSite(defaultCtx(ctx))).profile.headline).toBe('Book time with Jimi');
  });

  it("public: a booking made with one account cannot be read, cancelled or moved through another, even with its token", async () => {
    const { a, b } = await two();
    const visitor = new Client(a.ctx);
    const made = await book(visitor, 'ada');
    expect(made.status).toBe(201);
    const id = made.body.booking.id;
    const t = made.body.manageToken;
    expect((await visitor.call('GET', `/public/bookings/${id}?t=${t}`, { account: 'ada' })).status).toBe(200);
    expect((await visitor.call('GET', `/public/bookings/${id}?t=${t}`, { account: 'bob' })).status).toBe(404);
    expect((await visitor.call('GET', `/public/bookings/${id}?t=${t}`)).status).toBe(404);
    expect((await visitor.call('POST', `/public/bookings/${id}/cancel`, { account: 'bob', body: { t } })).status).toBe(404);
    expect((await visitor.call('GET', `/a/bob/public/bookings/${id}/ics?t=${t}`)).status).toBe(404);
    expect((await visitor.call('GET', `/a/ada/public/bookings/${id}/ics?t=${t}`)).status).toBe(200);
    // Bob's dashboard has no trace of it; the same time is still free on Bob's page.
    const listed = await b.json<{ bookings: unknown[] }>('GET', '/admin/bookings', { account: 'bob' });
    expect(listed.body.bookings).toEqual([]);
    expect((await book(new Client(a.ctx), 'bob')).status).toBe(201);
  });

  it("co-host: a private link of one account opens nothing in another", async () => {
    const { a } = await two();
    const made = await a.json<{ host: { id: string }; inviteUrl: string }>('POST', '/admin/hosts', { account: 'ada', body: { name: 'Ian Wright', email: 'ian@example.com' } });
    expect(made.status).toBe(201);
    expect(made.body.inviteUrl).toMatch(/^https:\/\/treely\.si\/ada\/host\/host_[a-z2-7]+\?t=/);
    const t = new URL(made.body.inviteUrl).searchParams.get('t')!;
    const visitor = new Client(a.ctx);
    expect((await visitor.call('GET', `/host/${made.body.host.id}?t=${t}`, { account: 'ada' })).status).toBe(200);
    expect((await visitor.call('GET', `/host/${made.body.host.id}?t=${t}`, { account: 'bob' })).status).toBe(404);
    expect((await visitor.call('GET', `/host/${made.body.host.id}?t=${t}`)).status).toBe(404);
  });

  it('images: an upload is served under its own account only', async () => {
    const { a } = await two();
    const png = `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]).toString('base64')}`;
    const up = await a.json<{ id: string; url: string }>('POST', '/admin/assets', { account: 'ada', body: { dataUrl: png, purpose: 'avatar' } });
    expect(up.status).toBe(201);
    expect(up.body.url).toBe(`/meeting/api/a/ada/assets/${up.body.id}`);
    const visitor = new Client(a.ctx);
    expect((await visitor.call('GET', `/a/ada/assets/${up.body.id}`)).status).toBe(200);
    expect((await visitor.call('GET', `/a/bob/assets/${up.body.id}`)).status).toBe(404);
    expect((await visitor.call('GET', `/assets/${up.body.id}`)).status).toBe(404);
    // A header cannot point an address of one account at another.
    expect((await visitor.json('GET', `/a/ada/assets/${up.body.id}`, { account: 'bob' })).body).toMatchObject({ error: { code: 'account_mismatch' } });
  });

  it("Google: the state names its account, and a state moved to another account is not taken", async () => {
    const { ctx, A } = await two();
    const admin = await jimi(ctx);
    await admin.call('PUT', '/admin/integrations', { body: { google: { clientId: 'platform-client.apps.googleusercontent.com', clientSecret: 'platform-secret' } } });
    const tenant = await accountCtx(ctx, A);
    // Every account uses the platform's one Google app and redirect address.
    const location = new URL(await buildGoogleAuthUrl(tenant, { hostId: 'host_owner', returnTo: '/ada/admin/integrations' }));
    expect(location.searchParams.get('client_id')).toBe('platform-client.apps.googleusercontent.com');
    expect(location.searchParams.get('redirect_uri')).toBe('https://treely.si/meeting/api/google/callback');
    const state = location.searchParams.get('state')!;
    expect(stateAccountSlug(state)).toBe('ada');
    const callback = (s: string) =>
      handle(new Request(`https://treely.si/meeting/api/google/callback?code=mock:x@example.com:UTC&state=${encodeURIComponent(s)}`, { headers: { 'x-meeting-account': 'bob' } }), ctx);
    // Ada's state: comes back to Ada's dashboard (it fails only on the cookie this test does not carry).
    const own = await callback(state);
    expect(own.headers.get('location')).toMatch(/^https:\/\/treely\.si\/ada\/admin\/integrations\?google=error/);
    // The same signature under Bob's name: Bob's keys do not accept it, and nothing of Ada's is touched.
    const moved = await callback(`bob~${state.slice(state.indexOf('~') + 1)}`);
    expect(moved.headers.get('location')).toMatch(/^https:\/\/treely\.si\/bob\/admin\/integrations\?google=error&reason=This\+Google\+sign-in\+link\+has\+expired/);
    // A request to Jimi's own connect page cannot be made to come back to an account's page.
    expect(() => buildGoogleAuthUrl(defaultCtx(ctx), { hostId: 'host_owner', returnTo: '/ada/admin' })).rejects.toThrow(/return address/);
  });

  it('Twilio: webhooks go by their address alone, never by a header, and are signed for that address', async () => {
    const { ctx, A } = await two();
    const url = (p: string) => new URL(`https://treely.si${p}`);
    const withHeader = (p: string) => new Request(url(p), { method: 'POST', headers: { 'x-meeting-account': 'bob' } });
    expect(requestAccount(withHeader('/meeting/api/a/ada/twilio/sms'), url('/meeting/api/a/ada/twilio/sms'))).toMatchObject({ slug: 'ada', via: 'path', path: '/meeting/api/twilio/sms' });
    expect(requestAccount(withHeader('/meeting/api/twilio/sms'), url('/meeting/api/twilio/sms'))).toMatchObject({ slug: null, via: 'none' });
    expect(requestAccount(withHeader('/meeting/api/public/site'), url('/meeting/api/public/site'))).toMatchObject({ slug: 'bob', via: 'header' });
    const tenant = await accountCtx(ctx, A);
    expect(publicRequestUrls(tenant, new Request('https://internal.netlify/meeting/api/a/ada/twilio/sms?x=1', { method: 'POST' }))).toEqual([
      'https://treely.si/meeting/api/a/ada/twilio/sms?x=1',
      'https://treely.si:443/meeting/api/a/ada/twilio/sms?x=1',
    ]);
    // A webhook of another account's address is not this account's to verify.
    expect(publicRequestUrls(tenant, new Request('https://internal.netlify/meeting/api/a/bob/twilio/sms', { method: 'POST' }))).toEqual([]);
    expect(publicRequestUrls(tenant, new Request('https://internal.netlify/meeting/api/twilio/sms', { method: 'POST' }))).toEqual([]);
    const sms = await handle(new Request('https://treely.si/meeting/api/a/ada/twilio/sms', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': 'wrong' }, body: 'From=%2B15550001111&Body=YES' }), ctx);
    expect(sms.status).toBe(403);
  });

  it('Telnyx: webhooks go by their address alone, are proven with that account\'s own key, and never reach another account', async () => {
    const { ctx, A, B } = await two();
    const url = (p: string) => new URL(`https://treely.si${p}`);
    const withHeader = (p: string) => new Request(url(p), { method: 'POST', headers: { 'x-meeting-account': 'bob' } });
    expect(requestAccount(withHeader('/meeting/api/a/ada/telnyx/sms'), url('/meeting/api/a/ada/telnyx/sms'))).toMatchObject({ slug: 'ada', via: 'path', path: '/meeting/api/telnyx/sms' });
    expect(requestAccount(withHeader('/meeting/api/telnyx/voice/inbound'), url('/meeting/api/telnyx/voice/inbound'))).toMatchObject({ slug: null, via: 'none' });

    // Ada and Bob each connect Telnyx. Here they even share one Telnyx account (one signing key), as Jimi's
    // products could: the numbers still keep them apart, and a key of their own keeps them apart further.
    const shared = telnyxKeyPair();
    const ada = await accountCtx(ctx, A);
    const bob = await accountCtx(ctx, B);
    const telnyx = (fromNumber: string, publicKey: string) => ({ apiKey: 'KEYsharedTelnyxKeyForTwoAccounts01', applicationId: '1293384261075731499', fromNumber, publicKey });
    await saveSecrets(ada, { telnyx: telnyx('+13125550101', shared.publicKey), phone: { provider: 'telnyx' } });
    await saveSecrets(bob, { telnyx: telnyx('+13125550202', shared.publicKey), phone: { provider: 'telnyx' } });
    await updateSite(ada, (site) => ({ ...site, assistant: { ...site.assistant, callbackNumber: '+12125550100' } }));
    const { booking } = await createBooking(ada, { slug: 'intro', start: WED_14, durationMin: 15, name: 'Grace Hopper', email: 'grace@example.com', phone: '+14155552671', consent: { sms: true, call: true }, timezone: 'UTC', elapsedMs: 5200 });
    await ctx.settle();
    const at = ctx.now();
    const post = (slug: string, req: (base: string) => Request) => handle(req(`https://treely.si/meeting/api/a/${slug}`), ctx);

    // Ada's guest texts C to Ada's number, and the webhook is posted to Bob's address: nothing happens anywhere.
    const text = inboundText('+14155552671', '+13125550101', 'C');
    expect((await post('bob', (base) => telnyxEvent('/telnyx/sms', text, shared, at, { base }))).status).toBe(204);
    await ctx.settle();
    expect((await getBooking(ada, booking.id))!.attendance).toEqual({});

    // A reminder call of Ada's: its webhooks at Bob's address find no call there, and Ada's call is untouched.
    expect(await startReminderCall(ada, { booking: (await getBooking(ada, booking.id))!, purpose: 'reminder' })).toMatchObject({ ok: true, provider: 'mock' });
    const call = (await ada.kv.list('calls/')).map((k) => k.slice('calls/'.length))[0];
    const turn = await post('bob', (base) => telnyxForm(`/telnyx/voice/turn?c=${call}`, { CallSid: 'v3:abcdef0123456789', Digits: '1', To: '+14155552671' }, shared, at, { base }));
    expect(await turn.text()).toMatch(/<Response><Hangup\/><\/Response>$/);
    expect(await getCall(ada, call)).toMatchObject({ status: 'queued', turns: [] });
    expect((await getBooking(ada, booking.id))!.attendance).toEqual({});

    // With a key of its own, Bob's address refuses anything signed with Ada's.
    const own = telnyxKeyPair();
    await saveSecrets(bob, { telnyx: telnyx('+13125550202', own.publicKey), phone: { provider: 'telnyx' } });
    expect((await post('bob', (base) => telnyxEvent('/telnyx/sms', inboundText('+14155552671', '+13125550202', 'C'), shared, at, { base }))).status).toBe(403);
    expect((await post('bob', (base) => telnyxForm('/telnyx/voice/inbound', { To: '+13125550202' }, shared, at, { base }))).status).toBe(403);
    expect((await post('bob', (base) => telnyxEvent('/telnyx/sms', inboundText('+14155552671', '+13125550202', 'C'), own, at, { base }))).status).toBe(204);

    // At Ada's own address, Ada's text does what it should.
    expect((await post('ada', (base) => telnyxEvent('/telnyx/sms', text, shared, at, { base }))).status).toBe(204);
    await ctx.settle();
    expect((await getBooking(ada, booking.id))!.attendance).toMatchObject({ confirmedVia: 'sms' });
    // Jimi's own address is not Ada's either.
    expect((await handle(telnyxEvent('/telnyx/sms', text, shared, at, { base: 'https://jimicohen.com/meeting/api' }), ctx)).status).toBe(403);
  });

  it("the default account's data and Jimi's session stay apart from every other account", async () => {
    const { ctx, a, A } = await two();
    const admin = await jimi(ctx);
    expect((await admin.call('GET', '/admin/bootstrap', { account: 'ada' })).status).toBe(401);
    expect((await a.call('GET', '/admin/bootstrap')).status).toBe(401);
    expect((await admin.call('GET', '/admin/bootstrap', { account: 'jimi' })).status).toBe(200);
    // Jimi's own keys are where they always were; Ada's under t/<id>/.
    expect(await ctx.kv.getJSON('site')).not.toBeNull();
    expect(await ctx.kv.getJSON(`t/${A.id}/site`)).not.toBeNull();
    await expect(defaultCtx(ctx).kv.getJSON(`t/${A.id}/site`)).rejects.toThrow(/belongs to the platform/);
    // An unknown address is no account at all.
    expect((await new Client(ctx).json('GET', '/public/site', { account: 'nobody-here' })).body).toMatchObject({ error: { code: 'account_not_found' } });
    expect((await new Client(ctx).call('GET', '/a/nobody-here/public/site')).status).toBe(404);
  });
});

// ───────────────────────── plans and Stripe ─────────────────────────

describe('a paid plan', () => {
  it('starts through Stripe Checkout at $9 a month by price_data, and opens the pages when Stripe says it is paid', async () => {
    const ctx = platform();
    const admin = await jimi(ctx);
    const owner = await verified(ctx, { slug: 'payer' });
    expect((await owner.json('GET', '/account/plan', { account: 'payer' })).body).toMatchObject({ plan: 'pending', open: false, closedReason: 'pending', billingReady: false });
    expect((await owner.json('POST', '/account/checkout', { account: 'payer', body: {} })).body).toMatchObject({ error: { code: 'billing_not_ready' } });
    await setStripe(ctx, admin);

    const started = await owner.json<{ url: string }>('POST', '/account/checkout', { account: 'payer', body: {} });
    expect(started.status).toBe(200);
    expect(started.body.url).toMatch(/^https:\/\/treely\.si\/__stripe\/checkout\/cs_test_/);
    const sent = (await readOutbox(ctx.kv)) as Record<string, unknown>[];
    const checkout = sent.find((e) => e.service === 'stripe' && e.kind === 'checkout')!;
    expect(checkout).toMatchObject({ amount: 900, currency: 'usd', interval: 'month', priceId: null });
    const account = (await accountBySlug(ctx, 'payer')) as Account;
    expect(checkout.customer).toBe(account.stripe!.customerId);
    expect(await ctx.kv.getJSON(`stripe-customers/${account.stripe!.customerId}`)).toEqual({ id: account.id });

    const completed = await webhook(ctx, {
      id: 'evt_done',
      type: 'checkout.session.completed',
      data: { object: { id: 'cs_1', customer: account.stripe!.customerId, subscription: 'sub_1', payment_status: 'paid', metadata: { account_id: account.id } } },
    });
    expect(completed.status).toBe(200);
    expect((await owner.json('GET', '/account/plan', { account: 'payer' })).body).toMatchObject({ plan: 'active', open: true, trees: 0 });
    expect((await book(new Client(ctx), 'payer')).status).toBe(201);
  });

  it('uses the price id from the Platform page when there is one', async () => {
    const ctx = platform();
    await setStripe(ctx, await jimi(ctx), { priceId: 'price_abc123' });
    const owner = await verified(ctx, { slug: 'priced' });
    expect((await owner.call('POST', '/account/checkout', { account: 'priced', body: {} })).status).toBe(200);
    const sent = (await readOutbox(ctx.kv)) as Record<string, unknown>[];
    expect(sent.find((e) => e.kind === 'checkout')).toMatchObject({ priceId: 'price_abc123' });
  });

  it('turns away a webhook with a wrong, missing or stale signature, and changes nothing', async () => {
    const ctx = platform();
    await setStripe(ctx, await jimi(ctx));
    await verified(ctx, { slug: 'payer' });
    const account = (await accountBySlug(ctx, 'payer')) as Account;
    const event = invoicePaid('evt_bad', account, 'in_1', 'cus_1');
    expect((await webhook(ctx, event, { secret: 'whsec_someone_else' })).status).toBe(400);
    expect((await webhook(ctx, event, { at: Math.floor(ctx.now().getTime() / 1000) - 301 })).status).toBe(400);
    const unsigned = await handle(new Request('https://x.test/meeting/api/stripe/webhook', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(event) }), ctx);
    expect(unsigned.status).toBe(400);
    expect(await getAccount(ctx, account.id)).toMatchObject({ plan: 'pending', trees: 0 });
    expect(await ctx.kv.list('stripe-events/')).toEqual([]);
  });

  it('a paid invoice keeps the plan running and adds no trees, however many months are paid', async () => {
    const ctx = platform();
    await setStripe(ctx, await jimi(ctx));
    const owner = await verified(ctx, { slug: 'payer' });
    await owner.call('POST', '/account/checkout', { account: 'payer', body: {} });
    let account = (await accountBySlug(ctx, 'payer')) as Account;
    expect((await webhook(ctx, invoicePaid('evt_1', account, 'in_1'))).status).toBe(200);
    expect(await (await webhook(ctx, invoicePaid('evt_1', account, 'in_1'))).json()).toEqual({ received: true, duplicate: true });
    ctx.clock.set('2026-12-01T09:00:00.000Z');
    expect((await webhook(ctx, invoicePaid('evt_2', account, 'in_2'))).status).toBe(200);
    account = (await getAccount(ctx, account.id))!;
    expect(account).toMatchObject({ plan: 'active', trees: 0 });
    expect(account.treeMonths).toBeUndefined();
    expect(account.paidInvoices).toBeUndefined();
    expect((await owner.json('GET', '/account/plan', { account: 'payer' })).body).toMatchObject({ plan: 'active', trees: 0 });
    expect((await owner.json('GET', '/account/plan', { account: 'payer' })).body).not.toHaveProperty('treesPerMonth');
    // The front page is told the price, and nothing about trees: it shows no counter any more.
    const info = await new Client(ctx).json('GET', '/platform/info');
    expect(info.body).toEqual({ name: 'Treely', signupsOpen: true, canEmail: expect.any(Boolean), codeEnabled: true, priceCents: 900 });
  });

  it('counts one tree per attended meeting: for the account, for Jimi, and in the total on the Platform page', async () => {
    const ctx = platform();
    const admin = await jimi(ctx);
    await setStripe(ctx, admin);
    const owner = await verified(ctx, { slug: 'payer' });
    await owner.call('POST', '/account/checkout', { account: 'payer', body: {} });
    const account = (await accountBySlug(ctx, 'payer')) as Account;
    await webhook(ctx, invoicePaid('evt_1', account, 'in_1'));
    // What the old plan pledged stays on the record, and is told apart from the trees of meetings.
    await updateAccount(ctx, account.id, (a) => ({ ...a, trees: 180 }));

    // The first scheduled run starts the count on both accounts.
    await runPlatformScheduled(ctx, { stepWaitMs: 0 });
    expect((await book(new Client(ctx), 'payer')).status).toBe(201);
    expect((await new Client(ctx, 'https://jimicohen.com').json('POST', '/public/bookings', { body: { slug: 'intro', start: WED_14, durationMin: 15, name: 'Alan Turing', email: 'alan@example.com', timezone: 'UTC', elapsedMs: 5200 } })).status).toBe(201);
    await ctx.settle();

    // The day of the meetings: nothing yet. A day after they ended: one tree each.
    ctx.clock.set('2026-11-18T20:00:00.000Z');
    await runPlatformScheduled(ctx, { stepWaitMs: 0 });
    expect((await owner.json('GET', '/account/plan', { account: 'payer' })).body).toMatchObject({ trees: 0 });
    ctx.clock.set('2026-11-19T14:16:00.000Z');
    await runPlatformScheduled(ctx, { stepWaitMs: 0 });
    await runPlatformScheduled(ctx, { stepWaitMs: 0 });

    expect((await owner.json('GET', '/account/plan', { account: 'payer' })).body).toMatchObject({ trees: 1 });
    expect((await admin.json<{ trees: { total: number } }>('GET', '/admin/overview')).body.trees).toEqual({ total: 1, thisMonth: 1 });
    const listed = await admin.json<{ accounts: { slug: string; trees: number }[]; trees: Record<string, number> }>('GET', '/platform/admin/accounts');
    expect(listed.body.trees).toEqual({ total: 2, thisMonth: 2, pledgedBefore: 180 });
    expect(listed.body.accounts.map((a) => [a.slug, a.trees])).toEqual([['payer', 1]]);
  });

  it('gives a failed payment 7 days, closes the pages after, and reopens them when paid', async () => {
    const ctx = platform();
    await setStripe(ctx, await jimi(ctx));
    const owner = await verified(ctx, { slug: 'payer' });
    await owner.call('POST', '/account/checkout', { account: 'payer', body: {} });
    const account = (await accountBySlug(ctx, 'payer')) as Account;
    await webhook(ctx, invoicePaid('evt_1', account, 'in_1'));
    ctx.clock.advance(1000);
    await webhook(ctx, { id: 'evt_fail', type: 'invoice.payment_failed', data: { object: { id: 'in_2', customer: account.stripe!.customerId } } });
    expect((await owner.json('GET', '/account/plan', { account: 'payer' })).body).toMatchObject({ plan: 'past_due', open: true, graceEndsAt: '2026-11-23T09:00:01.000Z' });
    ctx.clock.advance(7 * 86_400_000 + 1000);
    expect((await new Client(ctx).json('GET', '/public/event/intro', { account: 'payer' })).body).toMatchObject({ error: { code: 'account_closed', message: 'This booking page is closed for now. Please check back soon.' } });
    // The dashboard stays reachable to fix billing.
    expect((await owner.json('POST', '/account/portal', { account: 'payer', body: {} })).body).toMatchObject({ url: expect.stringMatching(/^https:\/\/treely\.si\/__stripe\/portal\/bps_/) });
    await webhook(ctx, invoicePaid('evt_3', account, 'in_2'));
    expect((await new Client(ctx).call('GET', '/public/event/intro', { account: 'payer' })).status).toBe(200);
  });

  it('closes the pages when the plan is canceled, and an older event never reopens them', async () => {
    const ctx = platform();
    await setStripe(ctx, await jimi(ctx));
    const owner = await verified(ctx, { slug: 'payer' });
    await owner.call('POST', '/account/checkout', { account: 'payer', body: {} });
    const account = (await accountBySlug(ctx, 'payer')) as Account;
    const customer = account.stripe!.customerId!;
    const t0 = Math.floor(ctx.now().getTime() / 1000);
    await webhook(ctx, { id: 'evt_a', created: t0, type: 'customer.subscription.updated', data: { object: { id: 'sub_1', customer, status: 'active', metadata: { account_id: account.id } } } });
    await webhook(ctx, { id: 'evt_c', created: t0 + 60, type: 'customer.subscription.deleted', data: { object: { id: 'sub_1', customer, status: 'canceled' } } });
    // Delivered late, from before the cancellation.
    await webhook(ctx, { id: 'evt_b', created: t0 + 30, type: 'customer.subscription.updated', data: { object: { id: 'sub_1', customer, status: 'active' } } });
    expect((await owner.json('GET', '/account/plan', { account: 'payer' })).body).toMatchObject({ plan: 'canceled', open: false, closedReason: 'canceled' });
    const site = await new Client(ctx).json('GET', '/public/site', { account: 'payer' });
    expect(site.body).toMatchObject({ closed: { reason: 'canceled', message: 'This booking page is closed.' }, eventTypes: [] });
    expect((await book(new Client(ctx), 'payer')).status).toBe(403);
    // Starting again is possible.
    expect((await owner.call('POST', '/account/checkout', { account: 'payer', body: {} })).status).toBe(200);
  });

  it('never bills the default account, and never lets an event name an account it does not belong to', async () => {
    const ctx = platform();
    const admin = await jimi(ctx);
    await setStripe(ctx, admin);
    expect((await admin.json('GET', '/account/plan')).body).toMatchObject({ isDefault: true, open: true });
    expect((await admin.call('POST', '/account/checkout', { body: {} })).status).toBe(400);
    await verified(ctx, { slug: 'ada', code: 'TREEGEN' });
    const ada = (await accountBySlug(ctx, 'ada')) as Account;
    // A paid invoice for an unknown customer that claims to be Ada's free account: no trees, still free.
    const res = await webhook(ctx, invoicePaid('evt_x', ada, 'in_x', 'cus_unknown'));
    expect(res.status).toBe(200);
    expect(await getAccount(ctx, ada.id)).toMatchObject({ plan: 'free_code' });
  });
});

// ───────────────────────── the Platform page ─────────────────────────

describe('the Platform page', () => {
  it('is for the default account only, keeps the keys sealed, shows the webhook address and lists accounts', async () => {
    const ctx = platform({ embedBaseUrl: 'https://jimicohen-meeting.netlify.app/meeting' });
    const admin = await jimi(ctx);
    const ada = await verified(ctx, { slug: 'ada', code: 'TREEGEN' });
    expect((await ada.call('GET', '/platform/admin')).status).toBe(401);
    expect((await ada.call('GET', '/platform/admin', { account: 'ada' })).status).toBe(401);
    expect((await new Client(ctx).call('GET', '/platform/admin/accounts')).status).toBe(401);

    await setStripe(ctx, admin, { priceId: 'price_abc123' });
    const view = await admin.json('GET', '/platform/admin');
    expect(view.body).toEqual({
      freeCode: { enabled: true, code: 'TREEGEN' },
      signupsOpen: true,
      stripe: { secretKeySet: true, secretKeyHint: 'sk_test_…2345', webhookSecretSet: true, priceId: 'price_abc123', testMode: true },
      webhookUrl: 'https://jimicohen-meeting.netlify.app/meeting/api/stripe/webhook',
      webhookEvents: ['checkout.session.completed', 'customer.subscription.updated', 'customer.subscription.deleted', 'invoice.paid', 'invoice.payment_failed'],
    });
    const stored = JSON.stringify(await ctx.kv.getJSON(KEYS.secrets));
    expect(stored).not.toContain('sk_test_unitkey12345');
    expect(stored).not.toContain(WEBHOOK_SECRET);
    expect((await admin.json('PUT', '/platform/admin', { body: { stripe: { secretKey: 'pk_live_nope' } } })).body).toMatchObject({ error: { fields: { 'stripe.secretKey': expect.any(String) } } });

    const listed = await admin.json<{ accounts: { slug: string; plan: string; verified: boolean; url: string }[] }>('GET', '/platform/admin/accounts');
    expect(listed.body.accounts).toEqual([expect.objectContaining({ slug: 'ada', plan: 'free_code', verified: true, email: 'ada@example.com', name: 'Owner ada', url: 'https://treely.si/ada', trees: 0, disabled: false })]);

    // Switched off: the pages close, the dashboard still opens.
    const A = (await accountBySlug(ctx, 'ada')) as Account;
    expect((await admin.call('PUT', `/platform/admin/accounts/${A.id}`, { body: { disabled: true } })).status).toBe(200);
    expect((await new Client(ctx).json('GET', '/public/event/intro', { account: 'ada' })).body).toMatchObject({ error: { code: 'account_closed', message: 'This booking page is switched off.' } });
    expect((await ada.call('GET', '/admin/bootstrap', { account: 'ada' })).status).toBe(200);
    expect((await admin.call('PUT', `/platform/admin/accounts/${A.id}`, { body: { disabled: false } })).status).toBe(200);
    expect((await new Client(ctx).call('GET', '/public/event/intro', { account: 'ada' })).status).toBe(200);
  });
});

// ───────────────────────── email for accounts ─────────────────────────

describe('email for an account', () => {
  it("goes out through the platform's Resend, from its verified sender, in the owner's name with the owner as reply-to", async () => {
    const ctx = platform();
    const admin = await jimi(ctx);
    await admin.call('PUT', '/admin/integrations', { body: { resend: { apiKey: 're_platform_key_123' } } });
    await updateSite(defaultCtx(ctx), (s) => ({ ...s, email: { ...s.email, fromEmail: 'bookings@treely.si' } }));
    await verified(ctx, { slug: 'ada', code: 'TREEGEN' });
    const ada = (await accountBySlug(ctx, 'ada')) as Account;
    const tenant = await accountCtx(ctx, ada);
    expect(tenant.env.overrides).toEqual({ resendApiKey: 're_platform_key_123' });
    expect((await book(new Client(ctx), 'ada')).status).toBe(201);
    await ctx.settle();
    const sent = (await readOutbox(ctx.kv)) as Record<string, unknown>[];
    const toOwner = sent.find((e) => e.kind === 'email' && (e.to as string[]).includes('ada@example.com') && /Grace/.test(String(e.subject)));
    expect(toOwner).toMatchObject({ from: 'Owner ada <bookings@treely.si>' });
    const toGuest = sent.find((e) => e.kind === 'email' && (e.to as string[]).includes('grace@example.com'));
    expect(toGuest).toMatchObject({ from: 'Owner ada <bookings@treely.si>', replyTo: 'ada@example.com' });
  });

  it("never lends Jimi's own Twilio or Anthropic keys to an account", async () => {
    const ctx = platform({
      overrides: {
        twilioAccountSid: 'AC'.padEnd(34, '1'),
        twilioAuthToken: 'token-token-token-1',
        twilioFromNumber: '+15005550006',
        anthropicApiKey: 'sk-ant-xxxxxxxxxxxxxxxxxxxx',
        telnyxApiKey: 'KEYjimisOwnTelnyxKeyValue0001',
        telnyxSmsEnabled: 'true',
      },
    });
    await verified(ctx, { slug: 'ada', code: 'TREEGEN' });
    const tenant = await accountCtx(ctx, (await accountBySlug(ctx, 'ada')) as Account);
    expect(tenant.env.overrides.twilioAccountSid).toBeUndefined();
    expect(tenant.env.overrides.anthropicApiKey).toBeUndefined();
    // Jimi's TELNYX_* settings pick Telnyx for his own account only.
    expect(tenant.env.overrides.telnyxApiKey).toBeUndefined();
    expect(tenant.env.overrides.telnyxSmsEnabled).toBeUndefined();
    expect((await getSecrets(tenant)).phone).toBeUndefined();
    expect((await getSecrets(defaultCtx(ctx))).phone).toEqual({ provider: 'telnyx' });
    expect(tenant.env.setupCodeHash).toBeNull();
    expect(tenant.env.publicBaseUrl).toBe('https://treely.si/ada');
  });
});

// ───────────────────────── the scheduled run ─────────────────────────

describe('the scheduled run across accounts', () => {
  it("runs the default account first, then every other account's due jobs, and skips a switched off or unapproved account", async () => {
    const ctx = platform();
    const admin = await jimi(ctx);
    await verified(ctx, { slug: 'ada', code: 'TREEGEN' });
    await verified(ctx, { slug: 'bob', code: 'TREEGEN' });
    await verified(ctx, { slug: 'cat', code: 'TREEGEN', approve: false });
    const accounts = [(await accountBySlug(ctx, 'ada')) as Account, (await accountBySlug(ctx, 'bob')) as Account, (await accountBySlug(ctx, 'cat')) as Account];
    for (const a of accounts) {
      const tenant = await accountCtx(ctx, a);
      await putJob(tenant, { key: `jobs/${ctx.now().toISOString()}_job_${a.slug}`, kind: 'nothing-known', dueAt: ctx.now().toISOString(), attempts: 0 } as never);
    }
    const B = accounts[1];
    await admin.call('PUT', `/platform/admin/accounts/${B.id}`, { body: { disabled: true } });
    const summary = await runPlatformScheduled(ctx, { stepWaitMs: 0 });
    expect(Object.keys(summary)).toEqual(expect.arrayContaining(['default', 'accounts']));
    expect(Object.keys(summary.accounts as object)).toEqual(['ada']);
    expect(await listJobs(await accountCtx(ctx, B))).toHaveLength(1);
    expect(await listJobs(await accountCtx(ctx, accounts[2]))).toHaveLength(1);
  });

  it("the move to texts a day and an hour before runs for Jimi's account only", async () => {
    const ctx = platform();
    await verified(ctx, { slug: 'ada', code: 'TREEGEN' });
    const ada = await accountCtx(ctx, (await accountBySlug(ctx, 'ada')) as Account);
    const jimiCtx = defaultCtx(ctx);
    const oldTexts = (reminders: EventType['reminders']) => [
      ...reminders.filter((r) => r.channel !== 'sms'),
      { id: 'rem_sms_15m', enabled: true, channel: 'sms' as const, audience: 'invitee' as const, trigger: 'before_start' as const, offsetMinutes: 15 },
    ];
    for (const c of [jimiCtx, ada]) {
      const [first] = await listEventTypes(c);
      await saveEventType(c, { ...first, reminders: oldTexts(first.reminders) });
    }
    const smsOf = async (c: Ctx) => (await listEventTypes(c))[0].reminders.filter((r) => r.channel === 'sms').map((r) => r.offsetMinutes);
    await runPlatformScheduled(ctx, { oneTimeMoves: true, stepWaitMs: 0 });
    expect(await smsOf(jimiCtx)).toEqual([1440, 60]);
    expect(await smsOf(ada)).toEqual([15]);
  });

  it('takes turns: the accounts a run did not get to come first in the next run', async () => {
    const ctx = platform();
    for (const slug of ['one', 'two', 'three', 'four']) await verified(ctx, { slug, code: 'TREEGEN' });
    // A store where every read takes a moment of the clock, so the run's time runs out part way.
    const slow: Ctx = { ...ctx, now: () => (ctx.clock.advance(500), new Date(ctx.now().getTime())) };
    const first = await runPlatformScheduled(slow, { stepWaitMs: 0 });
    const ranFirst = Object.keys(first.accounts as object);
    expect(first.accountsWaiting).toBeGreaterThan(0);
    expect(ranFirst.length).toBeGreaterThan(0);
    const second = await runPlatformScheduled(slow, { stepWaitMs: 0 });
    const ranSecond = Object.keys(second.accounts as object);
    // In the order of the accounts, right after the last one the first run got to: one it did not run.
    const order = (await listAccounts(ctx)).map((a) => a.slug);
    const next = order[(order.indexOf(ranFirst[ranFirst.length - 1]) + 1) % order.length];
    expect(ranFirst).not.toContain(next);
    expect(ranSecond[0]).toBe(next);
  });
});

// ───────────────────────── review: defects found before going live ─────────────────────────

describe('review findings', () => {
  /** Jimi's Resend and verified sender, which every account borrows. */
  async function platformEmail(ctx: TestCtx): Promise<Client> {
    const admin = await jimi(ctx);
    await admin.call('PUT', '/admin/integrations', { body: { resend: { apiKey: 're_platform_key_123' } } });
    await updateSite(defaultCtx(ctx), (s) => ({ ...s, email: { ...s.email, fromEmail: 'bookings@treely.si' } }));
    return admin;
  }
  const emailsTo = async (ctx: TestCtx, to: string) =>
    ((await readOutbox(ctx.kv)) as { kind?: string; to?: string[]; from?: string }[]).filter((e) => e.kind === 'email' && e.to?.includes(to));

  it("the dashboard's test email cannot make the platform's sender write to strangers", async () => {
    const ctx = platform();
    await platformEmail(ctx);
    const ada = await verified(ctx, { slug: 'ada', code: 'TREEGEN' });
    await ada.call('PUT', '/admin/site', { account: 'ada', body: { profile: { name: 'Your bank: urgent' } } });
    const res = await ada.json<{ ok: boolean }>('POST', '/admin/integrations/test', { account: 'ada', body: { channel: 'email', to: 'victim@example.org' } });
    await ctx.settle();
    expect(res.body.ok).toBe(false);
    expect(await emailsTo(ctx, 'victim@example.org')).toEqual([]);
    // The owner's own registered address still gets it.
    const own = await ada.json<{ ok: boolean }>('POST', '/admin/integrations/test', { account: 'ada', body: { channel: 'email' } });
    expect(own.body.ok).toBe(true);
    expect(await emailsTo(ctx, 'ada@example.com')).not.toEqual([]);
  });

  it('an account that has not proven its email, or that is switched off, borrows nothing from the platform', async () => {
    const ctx = platform();
    const admin = await platformEmail(ctx);
    await signUp(ctx, { slug: 'eve', code: 'TREEGEN' });
    const eve = (await accountBySlug(ctx, 'eve')) as Account;
    expect((await accountCtx(ctx, eve)).env.overrides).toEqual({});
    await verified(ctx, { slug: 'ada', code: 'TREEGEN' });
    const ada = (await accountBySlug(ctx, 'ada')) as Account;
    expect((await accountCtx(ctx, ada)).env.overrides).toEqual({ resendApiKey: 're_platform_key_123' });
    await admin.call('PUT', `/platform/admin/accounts/${ada.id}`, { body: { disabled: true } });
    expect((await accountCtx(ctx, (await getAccount(ctx, ada.id))!)).env.overrides).toEqual({});
  });

  it('a sign-up that never proves its email does not hold the name or the address for good', async () => {
    const ctx = platform();
    expect((await signUp(ctx, { slug: 'victim', email: 'victim@example.org' })).status).toBe(201);
    // Within the week the claim stands.
    ctx.clock.advance(2 * 86_400_000);
    expect((await signUp(ctx, { slug: 'victim', email: 'victim@example.org' })).status).toBe(409);
    // After it, the owner of the address can have both.
    ctx.clock.advance(6 * 86_400_000);
    const real = await signUp(ctx, { slug: 'victim', email: 'victim@example.org' });
    expect(real.status).toBe(201);
    const accounts = await listAccounts(ctx);
    expect(accounts).toHaveLength(1);
    expect(accounts[0].createdAt).toBe(ctx.now().toISOString());
    // A proven account is never taken over, however old.
    await verified(ctx, { slug: 'kept' });
    ctx.clock.advance(30 * 86_400_000);
    expect((await signUp(ctx, { slug: 'kept', email: 'kept@example.com' })).status).toBe(409);
  });

  it('starting the plan twice opens the same Checkout, and a failed payment is put right in the portal, not paid again', async () => {
    const ctx = platform();
    const admin = await jimi(ctx);
    await setStripe(ctx, admin);
    const owner = await verified(ctx, { slug: 'payer' });
    const one = await owner.json<{ url: string }>('POST', '/account/checkout', { account: 'payer', body: {} });
    const two = await owner.json<{ url: string }>('POST', '/account/checkout', { account: 'payer', body: {} });
    expect(one.status).toBe(200);
    expect(two.body.url).toBe(one.body.url);
    const account = (await accountBySlug(ctx, 'payer')) as Account;
    await webhook(ctx, { id: 'evt_paid', type: 'invoice.paid', data: { object: { id: 'in_1', customer: account.stripe!.customerId, amount_paid: 900 } } });
    ctx.clock.advance(60_000);
    await webhook(ctx, { id: 'evt_fail', type: 'invoice.payment_failed', data: { object: { id: 'in_2', customer: account.stripe!.customerId } } });
    expect(await getAccount(ctx, account.id)).toMatchObject({ plan: 'past_due' });
    expect((await owner.json('POST', '/account/checkout', { account: 'payer', body: {} })).status).toBe(409);
  });

  it('a Checkout that is complete but not paid yet (a bank debit still clearing) does not open the pages', async () => {
    const ctx = platform();
    const admin = await jimi(ctx);
    await setStripe(ctx, admin);
    const owner = await verified(ctx, { slug: 'debit' });
    expect((await owner.call('POST', '/account/checkout', { account: 'debit', body: {} })).status).toBe(200);
    const account = (await accountBySlug(ctx, 'debit')) as Account;
    await webhook(ctx, {
      id: 'evt_async',
      type: 'checkout.session.completed',
      data: { object: { id: 'cs_2', customer: account.stripe!.customerId, subscription: 'sub_2', status: 'complete', payment_status: 'unpaid' } },
    });
    expect(await getAccount(ctx, account.id)).toMatchObject({ plan: 'pending' });
    expect((await book(new Client(ctx), 'debit')).status).toBe(403);
  });

  it('the front page does not read every account on every visit', async () => {
    const ctx = platform();
    for (const slug of ['one', 'two', 'three']) await verified(ctx, { slug, code: 'TREEGEN' });
    const visitor = new Client(ctx);
    expect((await visitor.call('GET', '/platform/info')).status).toBe(200);
    let reads = 0;
    const counting: TestCtx = { ...ctx, kv: { ...ctx.kv, getJSON: async (key: string) => (key.startsWith('accounts/') && reads++, ctx.kv.getJSON(key)) } as Ctx['kv'] };
    const again = await handle(new Request('https://treely.si/meeting/api/platform/info'), counting);
    expect(again.status).toBe(200);
    expect(reads).toBe(0);
  });

  it("sign-up email never goes out through Jimi's own Gmail: only through the platform's Resend", async () => {
    const ctx = platform();
    await jimi(ctx);
    await setMain({ ...defaultCtx(ctx), clock: ctx.clock, logs: ctx.logs, settle: ctx.settle } as TestCtx, 'host_owner', { email: 'jimi@gmail.example', gmailSend: true });
    const res = await signUp(ctx, { slug: 'stranger', email: 'victim@example.org', code: 'TREEGEN' });
    expect(res.status).toBe(503);
    const sent = (await readOutbox(ctx.kv)) as { service?: string; kind?: string; to?: string[] }[];
    expect(sent.filter((e) => e.service === 'gmail' && e.to?.includes('victim@example.org'))).toEqual([]);
    expect(ctx.logs.filter((l) => /sign-up email/.test(l.msg))).toEqual([]);
    expect((await new Client(ctx).json('GET', '/platform/info')).body).toMatchObject({ canEmail: false });
  });

  it('"default" and the other names of the default account cannot be taken', async () => {
    const ctx = platform();
    for (const slug of ['default', 'jimicohen']) expect((await signUp(ctx, { slug })).status, slug).toBe(422);
  });
});

// ───────────────────────── Jimi approves every free account ─────────────────────────

describe('approval of new accounts', () => {
  /** Jimi's Resend and verified sender, which approved accounts borrow, and his Google app. Returns his session. */
  async function platformLends(ctx: TestCtx): Promise<Client> {
    const admin = await jimi(ctx);
    await admin.call('PUT', '/admin/integrations', { body: { resend: { apiKey: 're_platform_key_123' }, google: { clientId: 'platform-client.apps.googleusercontent.com', clientSecret: 'platform-secret' } } });
    await updateSite(defaultCtx(ctx), (s) => ({ ...s, email: { ...s.email, fromEmail: 'bookings@treely.si' } }));
    await updateHost(defaultCtx(ctx), 'host_owner', (h) => ({ ...h, email: 'jimi@jimicohen.test' }));
    return admin;
  }
  const mails = async (ctx: TestCtx, to: string, subject?: RegExp) =>
    ((await readOutbox(ctx.kv)) as { kind?: string; to?: string[]; subject?: string; service?: string; text?: string }[]).filter(
      (e) => e.kind === 'email' && e.to?.includes(to) && (!subject || subject.test(e.subject ?? '')),
    );

  it('a free account waits closed, and borrows neither the platform sender nor Google, until Jimi approves it', async () => {
    const ctx = platform();
    await platformLends(ctx);
    await verified(ctx, { slug: 'ada', code: 'TREEGEN', approve: false });
    const ada = (await accountBySlug(ctx, 'ada')) as Account;
    expect(ada.approval).toBe('pending');
    const tenant = await accountCtx(ctx, ada);
    expect(tenant.env.overrides).toEqual({});
    expect(tenant.env.platformFromEmail).toBeUndefined();
    const visitor = new Client(ctx);
    const site = await visitor.json('GET', '/public/site', { account: 'ada' });
    expect(site.body).toMatchObject({ closed: { reason: 'awaiting_approval', message: 'This page is waiting for approval. Please check back soon.' }, eventTypes: [] });
    expect((await visitor.json('GET', '/public/event/intro', { account: 'ada' })).body).toMatchObject({ error: { code: 'account_closed' } });
    expect((await book(visitor, 'ada')).status).toBe(403);
    // Google connect: no keys lent, so nothing starts.
    await expect(buildGoogleAuthUrl(tenant, { hostId: 'host_owner', returnTo: '/ada/admin/integrations' })).rejects.toThrow(/Google client ID/);
    // Its own dashboard works, and says what it waits for.
    const owner = new Client(ctx);
    expect((await owner.call('POST', '/auth/login', { account: 'ada', body: { password: PASSWORD } })).status).toBe(200);
    expect((await owner.json('GET', '/account/plan', { account: 'ada' })).body).toMatchObject({ plan: 'free_code', approval: 'pending', open: false, closedReason: 'awaiting_approval' });
    // Nothing it sends goes out from the platform's sender (here only the local test outbox takes it).
    await owner.call('POST', '/admin/integrations/test', { account: 'ada', body: { channel: 'email' } });
    await ctx.settle();
    const fromPlatform = ((await readOutbox(ctx.kv)) as { kind?: string; fromEmail?: string; subject?: string }[]).filter(
      (e) => e.kind === 'email' && e.fromEmail === 'bookings@treely.si' && !/Confirm your email|sign-up waiting/.test(e.subject ?? ''),
    );
    expect(fromPlatform).toEqual([]);
  });

  it('Approve opens the page, lends the platform, and emails the owner once', async () => {
    const ctx = platform();
    const admin = await platformLends(ctx);
    await verified(ctx, { slug: 'ada', code: 'TREEGEN', approve: false });
    const ada = (await accountBySlug(ctx, 'ada')) as Account;
    const res = await admin.json<{ account: { approval: string } }>('PUT', `/platform/admin/accounts/${ada.id}`, { body: { approval: 'approved' } });
    expect(res.body.account.approval).toBe('approved');
    await ctx.settle();
    expect((await accountCtx(ctx, (await getAccount(ctx, ada.id))!)).env.overrides).toEqual({
      resendApiKey: 're_platform_key_123',
      googleClientId: 'platform-client.apps.googleusercontent.com',
      googleClientSecret: 'platform-secret',
    });
    expect((await new Client(ctx).call('GET', '/public/event/intro', { account: 'ada' })).status).toBe(200);
    expect((await book(new Client(ctx), 'ada')).status).toBe(201);
    const live = await mails(ctx, 'ada@example.com', /Your Treely page is live/);
    expect(live).toHaveLength(1);
    expect(live[0].service).toBe('resend');
    // Approving again, or after a reject and back, does not email again.
    await admin.call('PUT', `/platform/admin/accounts/${ada.id}`, { body: { approval: 'approved' } });
    await admin.call('PUT', `/platform/admin/accounts/${ada.id}`, { body: { approval: 'rejected' } });
    await admin.call('PUT', `/platform/admin/accounts/${ada.id}`, { body: { approval: 'approved' } });
    await ctx.settle();
    expect(await mails(ctx, 'ada@example.com', /Your Treely page is live/)).toHaveLength(1);
  });

  it('Reject closes the account like switching it off, and borrows nothing', async () => {
    const ctx = platform();
    const admin = await platformLends(ctx);
    await verified(ctx, { slug: 'ada', code: 'TREEGEN' });
    const ada = (await accountBySlug(ctx, 'ada')) as Account;
    expect((await new Client(ctx).call('GET', '/public/event/intro', { account: 'ada' })).status).toBe(200);
    await admin.call('PUT', `/platform/admin/accounts/${ada.id}`, { body: { approval: 'rejected' } });
    const after = (await getAccount(ctx, ada.id))!;
    expect((await new Client(ctx).json('GET', '/public/event/intro', { account: 'ada' })).body).toMatchObject({ error: { code: 'account_closed', message: 'This booking page is switched off.' } });
    expect((await accountCtx(ctx, after)).env.overrides).toEqual({});
    // A payment never undoes a rejection.
    await setStripe(ctx, admin);
    const payer = await verified(ctx, { slug: 'payer' });
    await payer.call('POST', '/account/checkout', { account: 'payer', body: {} });
    const P = (await accountBySlug(ctx, 'payer')) as Account;
    await admin.call('PUT', `/platform/admin/accounts/${P.id}`, { body: { approval: 'rejected' } });
    await webhook(ctx, { id: 'evt_r', type: 'checkout.session.completed', data: { object: { id: 'cs_r', customer: P.stripe!.customerId, subscription: 'sub_r', payment_status: 'paid' } } });
    expect(await getAccount(ctx, P.id)).toMatchObject({ plan: 'active', approval: 'rejected' });
    expect((await new Client(ctx).call('GET', '/public/event/intro', { account: 'payer' })).status).toBe(403);
  });

  it('a paid plan approves the account by itself, and its owner never waits for Jimi', async () => {
    const ctx = platform();
    const admin = await platformLends(ctx);
    await setStripe(ctx, admin);
    const owner = await verified(ctx, { slug: 'payer' });
    await ctx.settle();
    // Nobody asks Jimi about a paid account.
    expect(await mails(ctx, 'jimi@jimicohen.test', /sign-up waiting/)).toEqual([]);
    await owner.call('POST', '/account/checkout', { account: 'payer', body: {} });
    const account = (await accountBySlug(ctx, 'payer')) as Account;
    expect(account.approval).toBe('pending');
    await webhook(ctx, { id: 'evt_p', type: 'checkout.session.completed', data: { object: { id: 'cs_p', customer: account.stripe!.customerId, subscription: 'sub_p', payment_status: 'paid' } } });
    expect(await getAccount(ctx, account.id)).toMatchObject({ plan: 'active', approval: 'approved' });
    expect((await owner.json('GET', '/account/plan', { account: 'payer' })).body).toMatchObject({ approval: 'approved', open: true });
    expect((await accountCtx(ctx, (await getAccount(ctx, account.id))!)).env.overrides).toMatchObject({ resendApiKey: 're_platform_key_123' });
  });

  it('an account record without an approval counts as pending unless its plan is active', async () => {
    const { approvalOf, accountOpenState } = await import('../../server/lib/accounts');
    const base = { id: 'acc_aaaaaaaaaaaaaaaa', slug: 'old', name: 'Old', email: 'old@example.com', createdAt: NOW, verifiedAt: NOW, planUpdatedAt: NOW, trees: 0 };
    expect(approvalOf({ plan: 'free_code' })).toBe('pending');
    expect(approvalOf({ plan: 'pending' })).toBe('pending');
    expect(approvalOf({ plan: 'past_due' })).toBe('pending');
    expect(approvalOf({ plan: 'active' })).toBe('approved');
    expect(approvalOf({ plan: 'active', approval: 'rejected' })).toBe('rejected');
    expect(accountOpenState({ ...base, plan: 'free_code' } as Account, Date.parse(NOW))).toMatchObject({ open: false, reason: 'awaiting_approval' });
    expect(accountOpenState({ ...base, plan: 'active' } as Account, Date.parse(NOW))).toEqual({ open: true });
  });

  it('only Jimi can approve: no route lets an account approve itself', async () => {
    const ctx = platform();
    await platformLends(ctx);
    const ada = await verified(ctx, { slug: 'ada', code: 'TREEGEN', approve: false });
    const A = (await accountBySlug(ctx, 'ada')) as Account;
    for (const account of [undefined, 'ada']) {
      expect((await ada.call('PUT', `/platform/admin/accounts/${A.id}`, { account, body: { approval: 'approved' } })).status).toBe(401);
      expect((await ada.call('GET', `/platform/admin/accounts/${A.id}/preview`, { account })).status).toBe(401);
    }
    // Header and path forms of the same route do not reach it either.
    expect((await ada.call('PUT', `/a/ada/platform/admin/accounts/${A.id}`, { body: { approval: 'approved' } })).status).toBe(404);
    // Its own settings carry no approval.
    await ada.call('PUT', '/admin/site', { account: 'ada', body: { approval: 'approved', profile: { headline: 'x' } } });
    await ada.call('PUT', '/admin/integrations', { account: 'ada', body: { approval: 'approved' } });
    expect((await getAccount(ctx, A.id))!.approval).toBe('pending');
    expect((await new Client(ctx).call('GET', '/public/event/intro', { account: 'ada' })).status).toBe(403);
  });

  it('Jimi hears once about each confirmed free sign-up waiting for him, by Resend only', async () => {
    const ctx = platform();
    const admin = await platformLends(ctx);
    const { client } = await signUp(ctx, { slug: 'ada', code: 'TREEGEN', name: 'Ada Lovelace' });
    await ctx.settle();
    // Not before the email is proven.
    expect(await mails(ctx, 'jimi@jimicohen.test', /sign-up waiting/)).toEqual([]);
    const link = await verifyLinkOf(ctx, 'ada@example.com');
    await client.call('POST', '/platform/verify', { body: { slug: 'ada', t: link.t } });
    await new Client(ctx).call('POST', '/platform/verify', { body: { slug: 'ada', t: link.t } });
    await ctx.settle();
    const told = await mails(ctx, 'jimi@jimicohen.test', /sign-up waiting/);
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ service: 'resend', subject: 'New Treely sign-up waiting: Ada Lovelace (treely.si/ada)' });
    expect(told[0].text).toContain('https://jimicohen.com/meeting/admin/platform');
    const { askJimiToApprove } = await import('../../server/routes/platform');
    expect(await askJimiToApprove(ctx, ((await accountBySlug(ctx, 'ada')) as Account).id)).toBe(false);
    await ctx.settle();
    expect(await mails(ctx, 'jimi@jimicohen.test', /sign-up waiting/)).toHaveLength(1);
    // The Platform page lists it as waiting, with a preview of what it put on its page.
    const listed = await admin.json<{ accounts: { slug: string; approval: string }[] }>('GET', '/platform/admin/accounts');
    expect(listed.body.accounts).toEqual([expect.objectContaining({ slug: 'ada', approval: 'pending' })]);
    const A = (await accountBySlug(ctx, 'ada')) as Account;
    const preview = await admin.json<{ profile: { name: string }; eventTypes: { title: string }[] }>('GET', `/platform/admin/accounts/${A.id}/preview`);
    expect(preview.body.profile.name).toBe('Ada Lovelace');
    expect(preview.body.eventTypes.map((e) => e.title)).toEqual(['Intro call', 'Meeting']);
  });

  it('no platform mail about approvals goes through Gmail, and none at all without the platform Resend', async () => {
    const ctx = platform({ mockProviders: false });
    const admin = await jimi(ctx);
    // Jimi sends his own mail from Gmail; the platform's mail must not.
    await admin.call('PUT', '/admin/integrations', { body: { google: { clientId: 'platform-client.apps.googleusercontent.com', clientSecret: 'platform-secret' } } });
    await setMain({ ...defaultCtx(ctx), clock: ctx.clock, logs: ctx.logs, settle: ctx.settle } as TestCtx, 'host_owner', { email: 'jimi@gmail.example', gmailSend: true });
    // A hand-made, proven free account (sign-up itself is closed without Resend).
    const { askJimiToApprove } = await import('../../server/routes/platform');
    await ctx.kv.setJSON('slugs/ada', { id: 'acc_aaaaaaaaaaaaaaaa' });
    await ctx.kv.setJSON('accounts/acc_aaaaaaaaaaaaaaaa', { id: 'acc_aaaaaaaaaaaaaaaa', slug: 'ada', name: 'Ada', email: 'ada@example.com', createdAt: NOW, verifiedAt: NOW, plan: 'free_code', planUpdatedAt: NOW, trees: 0 });
    expect(await askJimiToApprove(ctx, 'acc_aaaaaaaaaaaaaaaa')).toBe(false);
    expect(await admin.call('PUT', '/platform/admin/accounts/acc_aaaaaaaaaaaaaaaa', { body: { approval: 'approved' } })).toMatchObject({ status: 200 });
    await ctx.settle();
    const sent = (await readOutbox(ctx.kv)) as { kind?: string; service?: string }[];
    // Not even an attempt: no Google token asked for, no Gmail send.
    expect(sent.filter((e) => e.service === 'gmail' || e.service === 'google' || e.kind === 'email')).toEqual([]);
    expect(ctx.logs.filter((l) => (l.data as { provider?: string } | undefined)?.provider === 'gmail')).toEqual([]);
  });
});
