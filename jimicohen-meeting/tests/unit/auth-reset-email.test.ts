import { describe, expect, it, vi } from 'vitest';

// The booking engine and the public routes belong to another module. These tests are about the
// forgotten password, so they are replaced with stand-ins (as in auth-routes.test.ts).
vi.mock('../../server/lib/booking', async () => {
  const { hmacHex } = await import('../../server/lib/crypto');
  return {
    manageToken: (ctx: never, id: string) => hmacHex(ctx, 'manage', id),
    verifyManageToken: vi.fn(() => false),
    cancelBooking: vi.fn(),
    confirmAttendance: vi.fn(),
    rescheduleBooking: vi.fn(),
    createBooking: vi.fn(),
    getSlots: vi.fn(),
    toPublicSite: vi.fn(),
    toPublicEventType: vi.fn(),
    toPublicBooking: vi.fn(),
    syncBookingToCalendar: vi.fn(),
  };
});
vi.mock('../../server/routes/public', () => ({ routes: [] }));
vi.mock('../../server/routes/webhooks', () => ({ routes: [] }));
vi.mock('../../server/cron', () => ({ runScheduled: async () => ({}) }));

import { handle } from '../../server/api';
import { DEVICE_COOKIE, EMAIL_RESET_TTL_MIN, getAdminAuth, rateLimitKey, SESSION_COOKIE } from '../../server/lib/auth';
import { sha256Hex } from '../../server/lib/crypto';
import { getSite, saveSecrets, saveSite, updateHost } from '../../server/lib/repo';
import { resetAddress } from '../../server/lib/resetEmail';
import { FORGOT_ANSWER } from '../../server/routes/auth';
import { apiRequest, cookiePair, makeTestCtx, TEST_BASE_URL, type TestCtx } from '../helpers/ctx';

const SETUP_CODE = 'first-run-code-123';
const PASSWORD = 'correct horse battery';
const NEW_PASSWORD = 'a brand new sentence here';
const OWNER_EMAIL = 'jimi.owner@example.com';
const RESEND = 'https://api.resend.com/emails';

interface Sent {
  to: string[];
  subject: string;
  text: string;
  html: string;
}

/** A site with the dashboard set up and, with `email`, Resend connected. Every email it sends is kept in `sent`. */
async function site(opts: { email?: boolean; ownerEmail?: string; ip?: string } = {}): Promise<{ ctx: TestCtx; cookie: string; device: string; sent: Sent[] }> {
  const sent: Sent[] = [];
  const ctx = makeTestCtx({
    env: { setupCodeHash: sha256Hex(SETUP_CODE) },
    ip: opts.ip,
    fetch: (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url !== RESEND) throw new Error(`Unexpected network call in a test: ${url}`);
      sent.push(JSON.parse(String(init?.body)));
      return Response.json({ id: `email_${sent.length}` });
    }) as typeof fetch,
  });
  const res = await post(ctx, '/auth/setup', { code: SETUP_CODE, password: PASSWORD, email: opts.ownerEmail ?? OWNER_EMAIL });
  expect(res.status).toBe(200);
  const cookies = res.headers.getSetCookie();
  if (opts.ownerEmail === '') await updateHost(ctx, (await getSite(ctx)).ownerHostId, (h) => ({ ...h, email: '' }));
  if (opts.email !== false) {
    const current = await getSite(ctx);
    await saveSite(ctx, { ...current, email: { ...current.email, provider: 'auto', fromEmail: 'meetings@jimicohen.com' } });
    await saveSecrets(ctx, { resend: { apiKey: 're_test_key' } });
  }
  return {
    ctx,
    cookie: cookiePair(cookies.find((c) => c.startsWith(`${SESSION_COOKIE}=`)) ?? ''),
    device: cookiePair(cookies.find((c) => c.startsWith(`${DEVICE_COOKIE}=`)) ?? ''),
    sent,
  };
}

function post(ctx: TestCtx, path: string, body: unknown, opts: { cookie?: string; origin?: string | null; headers?: Record<string, string> } = {}): Promise<Response> {
  return handle(apiRequest('POST', path, { body, ...opts }), ctx);
}

async function signedIn(ctx: TestCtx, cookie: string): Promise<boolean> {
  const res = await handle(apiRequest('GET', '/auth/state', { cookie }), ctx);
  return (await res.json()).authenticated === true;
}

/** Asks for a link and waits until it has been sent. Answers what the visitor saw. */
async function forgot(ctx: TestCtx, opts: { cookie?: string; email?: string } = {}): Promise<{ status: number; body: unknown }> {
  const res = await post(ctx, '/auth/forgot', { email: opts.email ?? OWNER_EMAIL }, opts);
  const body = await res.json();
  await ctx.settle();
  return { status: res.status, body };
}

/** The token inside the link of an email. */
function tokenOf(email: Sent): string {
  const match = email.text.match(/https:\/\/jimicohen\.com\/meeting\/admin\/reset\?t=([A-Za-z0-9_-]+)/);
  expect(match, 'the link in the email').not.toBeNull();
  return decodeURIComponent(match![1]);
}

async function check(ctx: TestCtx, token: string): Promise<boolean> {
  const res = await post(ctx, '/auth/reset/check', { token });
  expect(res.status).toBe(200);
  return (await res.json()).valid;
}

/** Every value stored, as one string. */
async function everythingStored(ctx: TestCtx): Promise<string> {
  const keys = await ctx.kv.list('');
  const values = await Promise.all(keys.map(async (k) => `${k}=${JSON.stringify(await ctx.kv.getJSON(k).catch(() => null))}`));
  return values.join('\n');
}

describe('"Forgot your password?" by email', () => {
  it('says whether a link can be emailed, never where to', async () => {
    const withEmail = await site();
    const res = await handle(apiRequest('GET', '/auth/forgot'), withEmail.ctx);
    const body = await res.json();
    expect(body).toEqual({ byEmail: true });
    expect(JSON.stringify(body)).not.toContain('jimi');

    const without = await site({ email: false });
    expect(await (await handle(apiRequest('GET', '/auth/forgot'), without.ctx)).json()).toEqual({ byEmail: false });

    // Email set up, but no address on file at all (no notices address, no Google account).
    const noAddress = await site({ ownerEmail: '' });
    expect(await (await handle(apiRequest('GET', '/auth/forgot'), noAddress.ctx)).json()).toEqual({ byEmail: false });

    // Before setup there is nothing to reset.
    expect(await (await handle(apiRequest('GET', '/auth/forgot'), makeTestCtx())).json()).toEqual({ byEmail: false });
  });

  it('answers the same with email, without email, without an address and before setup', async () => {
    const answers: { status: number; body: unknown }[] = [];
    const withEmail = await site();
    answers.push(await forgot(withEmail.ctx));
    expect(withEmail.sent).toHaveLength(1);

    const without = await site({ email: false });
    answers.push(await forgot(without.ctx));
    expect(without.sent).toHaveLength(0);

    const noAddress = await site({ ownerEmail: '' });
    answers.push(await forgot(noAddress.ctx));
    expect(noAddress.sent).toHaveLength(0);

    const fresh = makeTestCtx();
    const res = await post(fresh, '/auth/forgot', { email: OWNER_EMAIL });
    answers.push({ status: res.status, body: await res.json() });

    for (const answer of answers) expect(answer).toEqual({ status: 200, body: FORGOT_ANSWER });
    expect(FORGOT_ANSWER.message).toBe('If that address belongs to this dashboard, a link is on its way. Check your inbox, and your spam folder too.');
    // The address never shows, in full or in part.
    expect(JSON.stringify(answers)).not.toMatch(/jimi|example\.com|@/);
  });

  it('emails a short, plain message with the link to the address on file', async () => {
    const { ctx, sent } = await site();
    await forgot(ctx);
    expect(sent).toHaveLength(1);
    const [email] = sent;
    expect(email.to).toEqual([`Jimi Cohen <${OWNER_EMAIL}>`]);
    expect(email.subject).toBe('Your link to choose a new password');
    expect(email.text).toContain(`${TEST_BASE_URL}/admin/reset?t=`);
    expect(email.text).toContain('works once, for the next 30 minutes');
    expect(email.text).toContain('If you did not ask for this, you can ignore this email.');
    expect(email.html).toContain('Choose a new password');
    expect(`${email.subject}${email.text}`).not.toMatch(/—/);
    // At least 32 random bytes.
    expect(Buffer.from(tokenOf(email), 'base64url').length).toBeGreaterThanOrEqual(32);
  });

  it('goes to the address for booking notices, else to the main Google account', async () => {
    const { ctx } = await site();
    expect(await resetAddress(ctx)).toEqual({ email: OWNER_EMAIL, name: 'Jimi Cohen' });
    const ownerId = (await getSite(ctx)).ownerHostId;
    await updateHost(ctx, ownerId, (h) => ({
      ...h,
      email: '',
      google: { email: 'jimi.google@gmail.example', refreshTokenEnc: 'v1.x', scopes: [], busyCalendarIds: ['primary'], writeCalendarId: 'primary', gmailSend: false, status: 'ok', connectedAt: ctx.now().toISOString() },
    }));
    expect(await resetAddress(ctx)).toEqual({ email: 'jimi.google@gmail.example', name: 'Jimi Cohen' });
    await updateHost(ctx, ownerId, (h) => ({ ...h, google: null }));
    expect(await resetAddress(ctx)).toBeNull();
  });

  it('keeps only a keyed hash of the token, and the token is in no log and nowhere in the store', async () => {
    const { ctx, sent } = await site();
    await forgot(ctx);
    const token = tokenOf(sent[0]);
    const admin = (await getAdminAuth(ctx))!;
    expect(admin.emailReset).toMatchObject({ tokenHash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(admin.emailReset!.tokenHash).not.toBe(sha256Hex(token));
    expect(await everythingStored(ctx)).not.toContain(token);
    expect(JSON.stringify(ctx.logs)).not.toContain(token);
    expect(JSON.stringify(ctx.logs)).not.toContain(OWNER_EMAIL);

    // Using it keeps it out of the logs too.
    expect((await post(ctx, '/auth/reset', { token, password: NEW_PASSWORD })).status).toBe(200);
    expect(JSON.stringify(ctx.logs)).not.toContain(token);
    expect(await everythingStored(ctx)).not.toContain(token);
  });

  it('works for 30 minutes and not a moment longer', async () => {
    const { ctx, sent } = await site();
    await forgot(ctx);
    const token = tokenOf(sent[0]);
    expect((await getAdminAuth(ctx))!.emailReset!.expiresAt).toBe(new Date(ctx.now().getTime() + EMAIL_RESET_TTL_MIN * 60_000).toISOString());
    ctx.clock.advance(29 * 60_000);
    expect(await check(ctx, token)).toBe(true);
    ctx.clock.advance(60_000);
    expect(await check(ctx, token)).toBe(false);
    const late = await post(ctx, '/auth/reset', { token, password: NEW_PASSWORD });
    expect(late.status).toBe(410);
    expect((await late.json()).error.message).toBe('This link has ended or was already used. Ask for a new one on the sign-in page.');
    expect(late.headers.get('set-cookie')).toBeNull();
  });

  it('works once', async () => {
    const { ctx, sent } = await site();
    await forgot(ctx);
    const token = tokenOf(sent[0]);
    expect((await post(ctx, '/auth/reset', { token, password: NEW_PASSWORD })).status).toBe(200);
    expect(await check(ctx, token)).toBe(false);
    expect((await post(ctx, '/auth/reset', { token, password: 'yet another sentence' })).status).toBe(410);
    expect((await post(ctx, '/auth/login', { password: NEW_PASSWORD })).status).toBe(200);
    expect((await getAdminAuth(ctx))!.emailReset ?? null).toBeNull();
  });

  it('a newer request replaces the link: only the latest works', async () => {
    const { ctx, sent } = await site();
    await forgot(ctx);
    await forgot(ctx);
    expect(sent).toHaveLength(2);
    const [first, second] = sent.map(tokenOf);
    expect(first).not.toBe(second);
    expect(await check(ctx, first)).toBe(false);
    expect((await post(ctx, '/auth/reset', { token: first, password: NEW_PASSWORD })).status).toBe(410);
    expect(await check(ctx, second)).toBe(true);
    expect((await post(ctx, '/auth/reset', { token: second, password: NEW_PASSWORD })).status).toBe(200);
  });

  it('a later request ends the link even when it cannot be emailed itself', async () => {
    const { ctx, sent } = await site();
    await forgot(ctx);
    const token = tokenOf(sent[0]);
    const current = await getSite(ctx);
    await saveSite(ctx, { ...current, email: { ...current.email, provider: 'none' } });
    expect((await forgot(ctx)).body).toEqual(FORGOT_ANSWER);
    expect(sent).toHaveLength(1);
    expect(await check(ctx, token)).toBe(false);
    expect((await getAdminAuth(ctx))!.emailReset ?? null).toBeNull();
  });

  it('refuses a wrong, short, missing or look-alike token', async () => {
    const { ctx, sent } = await site();
    await forgot(ctx);
    const token = tokenOf(sent[0]);
    const flipped = `${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`;
    const bads = [flipped, token.slice(0, 20), '', 12345, null, (await getAdminAuth(ctx))!.emailReset!.tokenHash];
    for (const [i, bad] of bads.entries()) {
      // Each from a visitor of its own, so the limit per visitor does not get in the way.
      const visitor = makeTestCtx({ kv: ctx.kv, env: ctx.env, fetch: ctx.fetch, ip: `198.51.100.${i + 1}` });
      expect(await check(visitor, bad as string)).toBe(false);
      expect((await post(visitor, '/auth/reset', { token: bad, password: NEW_PASSWORD })).status).toBe(410);
    }
    // None of that used the real link up.
    expect(await check(ctx, token)).toBe(true);
  });

  it('a password that needs fixing keeps the link usable', async () => {
    const { ctx, sent } = await site();
    await forgot(ctx);
    const token = tokenOf(sent[0]);
    const short = await post(ctx, '/auth/reset', { token, password: 'short' });
    expect(short.status).toBe(422);
    expect((await short.json()).error.fields.password).toMatch(/at least 10/);
    expect((await post(ctx, '/auth/reset', { token, password: NEW_PASSWORD })).status).toBe(200);
  });

  it('a successful reset signs this browser in and every other session out', async () => {
    const { ctx, cookie, sent } = await site();
    expect(await signedIn(ctx, cookie)).toBe(true);
    const versionBefore = (await getAdminAuth(ctx))!.passwordVersion;
    await forgot(ctx);
    const res = await post(ctx, '/auth/reset', { token: tokenOf(sent[0]), password: NEW_PASSWORD });
    expect(res.status).toBe(200);
    const cookies = res.headers.getSetCookie();
    const fresh = cookiePair(cookies.find((c) => c.startsWith(`${SESSION_COOKIE}=`)) ?? '');
    expect(cookies.some((c) => c.startsWith(`${DEVICE_COOKIE}=`))).toBe(true);
    expect(await signedIn(ctx, fresh)).toBe(true);
    // The session from before is over, and so is the old password.
    expect(await signedIn(ctx, cookie)).toBe(false);
    expect((await getAdminAuth(ctx))!.passwordVersion).toBe(versionBefore + 1);
    expect((await post(ctx, '/auth/login', { password: PASSWORD })).status).toBe(401);
    expect((await post(ctx, '/auth/login', { password: NEW_PASSWORD })).status).toBe(200);
  });

  it('the setup code way still works, and it ends a link that was emailed', async () => {
    const { ctx, sent } = await site();
    await forgot(ctx);
    const token = tokenOf(sent[0]);
    const NEXT_CODE = 'a-brand-new-setup-code-456';
    ctx.env.setupCodeHash = sha256Hex(NEXT_CODE);
    expect((await post(ctx, '/auth/setup', { code: NEXT_CODE, password: NEW_PASSWORD })).status).toBe(200);
    expect(await check(ctx, token)).toBe(false);
    // The same code does not work twice, as before.
    expect((await post(ctx, '/auth/setup', { code: NEXT_CODE, password: 'yet another sentence' })).status).toBe(409);
  });

  it('a changed password ends a link that was emailed', async () => {
    const { ctx, cookie, sent } = await site();
    await forgot(ctx);
    const token = tokenOf(sent[0]);
    expect((await post(ctx, '/auth/password', { current: PASSWORD, next: NEW_PASSWORD }, { cookie })).status).toBe(200);
    expect(await check(ctx, token)).toBe(false);
  });

  it('allows 8 requests per visitor in 10 minutes', async () => {
    const { ctx, sent } = await site();
    for (let i = 0; i < 8; i++) expect((await forgot(ctx)).status).toBe(200);
    const ninth = await post(ctx, '/auth/forgot', { email: OWNER_EMAIL });
    expect(ninth.status).toBe(429);
    expect(ninth.headers.get('retry-after')).toBeTruthy();
    await ctx.settle();
    expect(sent).toHaveLength(8);
    // Someone else is not held back by it.
    const other = makeTestCtx({ kv: ctx.kv, env: ctx.env, fetch: ctx.fetch, ip: '198.51.100.20' });
    expect((await post(other, '/auth/forgot', { email: OWNER_EMAIL })).status).toBe(200);
    // And the window ends.
    ctx.clock.advance(10 * 60_000);
    expect((await post(ctx, '/auth/forgot', { email: OWNER_EMAIL })).status).toBe(200);
  });

  it('caps requests from everyone together at 40 an hour, except for a browser that signed in before', async () => {
    const { ctx, device, sent } = await site();
    await ctx.kv.setJSON(rateLimitKey(ctx, 'forgot-all', 'everyone', 60 * 60).key, { n: 40 });
    const stranger = await post(ctx, '/auth/forgot', {});
    expect(stranger.status).toBe(429);
    await ctx.settle();
    expect(sent).toHaveLength(0);
    // The owner's own browser still gets a link.
    expect((await forgot(ctx, { cookie: device })).status).toBe(200);
    expect(sent).toHaveLength(1);
  });

  it('limits tries of a link per visitor too', async () => {
    const { ctx } = await site();
    for (let i = 0; i < 8; i++) await post(ctx, '/auth/reset/check', { token: 'x'.repeat(43) });
    expect((await post(ctx, '/auth/reset/check', { token: 'x'.repeat(43) })).status).toBe(429);
    expect((await post(ctx, '/auth/reset', { token: 'x'.repeat(43), password: NEW_PASSWORD })).status).toBe(429);
  });

  it('checks the origin of every request', async () => {
    const { ctx, sent } = await site();
    for (const [path, body] of [
      ['/auth/forgot', {}],
      ['/auth/reset/check', { token: 'x'.repeat(43) }],
      ['/auth/reset', { token: 'x'.repeat(43), password: NEW_PASSWORD }],
    ] as const) {
      expect((await post(ctx, path, body, { origin: 'https://evil.example' })).status, path).toBe(403);
      expect((await post(ctx, path, body, { origin: null })).status, path).toBe(403);
      expect((await post(ctx, path, body, { headers: { 'x-requested-with': 'nope' } })).status, path).toBe(403);
    }
    await ctx.settle();
    expect(sent).toHaveLength(0);
    expect((await getAdminAuth(ctx))!.emailReset ?? null).toBeNull();
  });

  it('compares the token in constant time', async () => {
    const crypto = await import('../../server/lib/crypto');
    const spy = vi.spyOn(crypto, 'safeEqual');
    const { ctx, sent } = await site();
    await forgot(ctx);
    spy.mockClear();
    await check(ctx, tokenOf(sent[0]));
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  it('sends the link only to a typed address that is the owner\'s, in any letter case, and to a connected Google account', async () => {
    const { ctx, sent } = await site();
    // Someone else's address: the same answer, nothing sent, and a link already on its way keeps working.
    await forgot(ctx);
    const token = tokenOf(sent[0]);
    expect((await forgot(ctx, { email: 'stranger@example.com' })).body).toEqual(FORGOT_ANSWER);
    expect(sent).toHaveLength(1);
    expect(await check(ctx, token)).toBe(true);

    // The owner's own address, typed in capitals.
    await forgot(ctx, { email: OWNER_EMAIL.toUpperCase() });
    expect(sent).toHaveLength(2);
    expect(sent[1].to).toEqual([`Jimi Cohen <${OWNER_EMAIL}>`]);

    // A Google account the owner connected.
    const ownerId = (await getSite(ctx)).ownerHostId;
    await updateHost(ctx, ownerId, (h) => ({
      ...h,
      google: { email: 'jimi.google@gmail.example', refreshTokenEnc: 'v1.x', scopes: [], busyCalendarIds: ['primary'], writeCalendarId: 'primary', gmailSend: false, status: 'ok', connectedAt: ctx.now().toISOString() },
    }));
    await forgot(ctx, { email: 'jimi.google@gmail.example' });
    expect(sent).toHaveLength(3);
    expect(sent[2].to).toEqual(['Jimi Cohen <jimi.google@gmail.example>']);
  });

  it('asks for an email address', async () => {
    const { ctx, sent } = await site();
    const res = await post(ctx, '/auth/forgot', {});
    expect(res.status).toBe(422);
    expect(((await res.json()) as { error: { fields: Record<string, string> } }).error.fields.email).toBe('Enter the email address you use for this dashboard.');
    await ctx.settle();
    expect(sent).toHaveLength(0);
  });
});
