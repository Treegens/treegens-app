import { describe, expect, it, vi } from 'vitest';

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
    detachEventsOfAccount: vi.fn(async () => 0),
    countEventsInAccount: vi.fn(async () => ({ count: 0, atLeast: false })),
  };
});
vi.mock('../../server/routes/public', () => ({ routes: [] }));
vi.mock('../../server/routes/webhooks', () => ({ routes: [] }));
vi.mock('../../server/cron', () => ({ runScheduled: async () => ({}) }));

import { handle } from '../../server/api';
import { rateLimitKey, sessionSetCookie } from '../../server/lib/auth';
import { open, randomToken, sha256Hex } from '../../server/lib/crypto';
import { GMAIL_SEND_SCOPE, GOOGLE_CALENDAR_SCOPES, readGoogleState } from '../../server/lib/google';
import * as repo from '../../server/lib/repo';
import { absoluteReturnUrl } from '../../server/routes/google';
import type { Host } from '../../shared/types';
import { accountIdFor } from '../../server/lib/googleAccounts';

/** The id the owner's first account gets: from its Google account id, never from the address. */
const OWNER_ACCOUNT = accountIdFor('host_owner', 'sub-jimi@example.com');
import { apiRequest, cookiePair, makeTestCtx, TEST_BASE_URL, TEST_NOW, type TestCtx, type TestCtxOptions } from '../helpers/ctx';

// ───────────────────────── helpers ─────────────────────────

const CLIENT_ID = '1234-abc.apps.googleusercontent.com';
const CLIENT_SECRET = 'GOCSPX-client-secret-value';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const APP_HOST = 'https://jimicohen-meeting.netlify.app/meeting';

interface World {
  ctx: TestCtx;
  /** the owner's dashboard session */
  cookie: string;
  alexToken: string;
  samToken: string;
}

async function addMember(ctx: TestCtx, id: string, name: string, email: string): Promise<string> {
  const token = randomToken(24);
  const host: Host = {
    id,
    role: 'member',
    name,
    email,
    title: '',
    avatarAssetId: null,
    timezone: 'UTC',
    timezoneMode: 'device',
    schedules: [{ id: 'sch_default', name: 'Working hours', weekly: { 0: [], 1: [], 2: [], 3: [], 4: [], 5: [], 6: [] }, overrides: [] }],
    defaultScheduleId: 'sch_default',
    google: null,
    icsFeeds: [],
    inviteTokenHash: sha256Hex(token),
    notify: { email: true, sms: false },
    calendarHealth: null,
    createdAt: TEST_NOW,
    updatedAt: TEST_NOW,
  };
  await repo.saveHost(ctx, host);
  return token;
}

async function world(opts: TestCtxOptions & { configured?: boolean } = {}): Promise<World> {
  const ctx = makeTestCtx(opts);
  await repo.getSite(ctx);
  await ctx.kv.setJSON('auth/admin', { passwordHash: 'not-used-in-these-tests', passwordVersion: 1, setupUsedAt: TEST_NOW });
  if (opts.configured !== false) await repo.saveSecrets(ctx, { google: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET } });
  const alexToken = await addMember(ctx, 'host_alex', 'Alex Rivera', 'alex@example.com');
  const samToken = await addMember(ctx, 'host_sam', 'Sam Okafor', 'sam@example.com');
  return { ctx, cookie: cookiePair(sessionSetCookie(ctx, 1)), alexToken, samToken };
}

interface ConnectOptions {
  host?: string | null;
  cookie?: string;
  t?: string;
  gmail?: string;
  returnTo?: string;
  /** send the Accept header of a browser navigation */
  browser?: boolean;
  /** the address the request arrives at (behind the proxy this is not the public one) */
  baseUrl?: string;
  /** switch=1: "Use a different Google account" */
  switchAccount?: boolean;
  headers?: Record<string, string>;
}

function connect(ctx: TestCtx, o: ConnectOptions = {}): Promise<Response> {
  const query = new URLSearchParams();
  if (o.host !== null) query.set('host', o.host ?? 'host_owner');
  if (o.gmail !== undefined) query.set('gmail', o.gmail);
  if (o.returnTo !== undefined) query.set('return', o.returnTo);
  if (o.t !== undefined) query.set('t', o.t);
  if (o.switchAccount) query.set('switch', '1');
  // A Connect button on one of the app's own pages, unless the test says where the click came from.
  const from = o.headers ?? { 'sec-fetch-site': 'same-origin' };
  const headers: Record<string, string> = { ...(o.browser ? { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' } : {}), ...from };
  return handle(apiRequest('GET', `/google/connect?${query.toString()}`, { cookie: o.cookie, headers, baseUrl: o.baseUrl }), ctx);
}

/** The cookie each started connection left in "its" browser, by state. */
const browserOf = new Map<string, string>();

/** Starts a connection and returns the `state` Google would send back. The browser's cookie is remembered for callback(). */
async function begin(ctx: TestCtx, o: ConnectOptions): Promise<string> {
  const res = await connect(ctx, o);
  expect(res.status, await res.clone().text()).toBe(302);
  const state = new URL(res.headers.get('location')!).searchParams.get('state')!;
  browserOf.set(state, cookiePair(res.headers.get('set-cookie')!));
  return state;
}

/** Google sending the browser back. By default the browser that started the connection, with its cookie. */
function callback(ctx: TestCtx, params: Record<string, string>, baseUrl?: string, cookie?: string | null): Promise<Response> {
  const sent = cookie === undefined ? browserOf.get(params.state ?? '') : (cookie ?? undefined);
  return handle(apiRequest('GET', `/google/callback?${new URLSearchParams(params).toString()}`, { baseUrl, cookie: sent }), ctx);
}

function b64url(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

/** Every address is its own Google account (sub-<address>) unless a test says otherwise. */
function idToken(email: string, sub = `sub-${email}`): string {
  return `${b64url({ alg: 'RS256', typ: 'JWT' })}.${b64url({ iss: 'https://accounts.google.com', aud: CLIENT_ID, sub, email, email_verified: true })}.signature`;
}

interface GoogleFake {
  calls: string[];
  /** bodies of the token requests */
  tokenForms: URLSearchParams[];
}

/** Google as it answers a successful sign-in: the token exchange, then the calendar's time zone. */
function fakeGoogle(ctx: TestCtx, o: { email?: string; scopes?: string[]; zone?: string; tokenStatus?: number; tokenError?: string } = {}): GoogleFake {
  const fake: GoogleFake = { calls: [], tokenForms: [] };
  ctx.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    fake.calls.push(url);
    if (url === TOKEN_URL) {
      fake.tokenForms.push(new URLSearchParams(String(init?.body ?? '')));
      if (o.tokenError) return Response.json({ error: o.tokenError }, { status: o.tokenStatus ?? 400 });
      return Response.json({
        access_token: 'access-token-1',
        expires_in: 3600,
        refresh_token: 'refresh-token-very-secret',
        scope: (o.scopes ?? GOOGLE_CALENDAR_SCOPES).join(' '),
        id_token: idToken(o.email ?? 'jimi@example.com'),
      });
    }
    if (url.endsWith('/users/me/settings/timezone')) return Response.json({ value: o.zone ?? 'America/New_York' });
    throw new Error(`Unexpected network call in a test: ${url}`);
  }) as typeof fetch;
  return fake;
}

function locationOf(res: Response): URL {
  expect(res.status).toBe(302);
  expect(res.headers.get('cache-control')).toBe('no-store');
  return new URL(res.headers.get('location')!);
}

// ───────────────────────── /google/connect ─────────────────────────

describe('GET /google/connect: who may start a connection', () => {
  it('nobody without a session or a link', async () => {
    const w = await world();
    for (const o of [{}, { host: 'host_alex' }, { t: 'not-a-real-token-not-a-real-token' }, { host: 'host_alex', t: '' }, { cookie: 'mtg_session=garbage' }] as ConnectOptions[]) {
      const res = await connect(w.ctx, o);
      expect(res.status).toBe(401);
      expect(res.headers.get('location')).toBeNull();
      expect((await res.json()).error.code).toBe('unauthorized');
    }
  });

  it('the signed-in owner, for anyone on the team', async () => {
    const w = await world();
    for (const host of ['host_owner', 'host_alex', 'host_sam']) {
      const to = locationOf(await connect(w.ctx, { cookie: w.cookie, host }));
      expect(`${to.origin}${to.pathname}`).toBe('https://accounts.google.com/o/oauth2/v2/auth');
      expect(to.searchParams.get('client_id')).toBe(CLIENT_ID);
      expect(to.searchParams.get('redirect_uri')).toBe(`${TEST_BASE_URL}/api/google/callback`);
      expect(to.searchParams.get('response_type')).toBe('code');
      expect(to.searchParams.get('access_type')).toBe('offline');
      expect(to.searchParams.get('prompt')).toBe('consent');
      expect(to.searchParams.get('scope')!.split(' ')).toEqual(GOOGLE_CALENDAR_SCOPES);
      expect(to.searchParams.get('state')!.length).toBeGreaterThan(40);
    }
    expect((await connect(w.ctx, { cookie: w.cookie, host: 'host_nobody' })).status).toBe(404);
    expect((await connect(w.ctx, { cookie: w.cookie, host: null })).status).toBe(400);
    expect((await connect(w.ctx, { cookie: w.cookie, host: '../site' })).status).toBe(400);
  });

  it('a co-host with their own link, for themselves only', async () => {
    const w = await world();
    const to = locationOf(await connect(w.ctx, { host: 'host_alex', t: w.alexToken }));
    expect(to.hostname).toBe('accounts.google.com');
    expect(to.searchParams.get('login_hint')).toBe('alex@example.com');

    const refused: ConnectOptions[] = [
      { host: 'host_sam', t: w.alexToken },
      { host: 'host_owner', t: w.alexToken },
      { host: 'host_alex', t: w.samToken },
      { host: 'host_alex', t: sha256Hex(w.alexToken) },
      { host: 'host_nobody', t: w.alexToken },
    ];
    for (const o of refused) {
      const res = await connect(w.ctx, o);
      expect(res.status, JSON.stringify(o)).toBe(401);
      expect(res.headers.get('location')).toBeNull();
    }
    // A replaced link is as good as none.
    await repo.updateHost(w.ctx, 'host_alex', (h) => ({ ...h, inviteTokenHash: sha256Hex(randomToken(24)) }));
    expect((await connect(w.ctx, { host: 'host_alex', t: w.alexToken })).status).toBe(401);
  });

  it('asks for Gmail only for the owner, and only when the owner asks', async () => {
    const w = await world();
    const scopeOf = async (o: ConnectOptions): Promise<string[]> => locationOf(await connect(w.ctx, o)).searchParams.get('scope')!.split(' ');
    expect(await scopeOf({ cookie: w.cookie, gmail: '1' })).toEqual([...GOOGLE_CALENDAR_SCOPES, GMAIL_SEND_SCOPE]);
    expect(await scopeOf({ cookie: w.cookie, gmail: '0' })).toEqual(GOOGLE_CALENDAR_SCOPES);
    expect(await scopeOf({ cookie: w.cookie, gmail: 'true' })).toEqual(GOOGLE_CALENDAR_SCOPES);
    expect(await scopeOf({ cookie: w.cookie, host: 'host_alex', gmail: '1' })).toEqual(GOOGLE_CALENDAR_SCOPES);
    expect(await scopeOf({ host: 'host_alex', t: w.alexToken, gmail: '1' })).toEqual(GOOGLE_CALENDAR_SCOPES);
  });

  it('only returns to a path inside the app', async () => {
    const w = await world();
    for (const returnTo of ['https://evil.example/meeting/admin', '//evil.example/meeting', '/elsewhere', '/meetingx/admin', '/meeting/../admin', '\\\\evil.example', 'javascript:alert(1)', '']) {
      const res = await connect(w.ctx, { cookie: w.cookie, returnTo });
      expect(res.status, returnTo).toBe(400);
      expect((await res.json()).error.code).toBe('invalid_return');
    }
    for (const returnTo of ['/meeting/admin/integrations', '/meeting/admin/team?tab=1', '/meeting']) {
      expect((await connect(w.ctx, { cookie: w.cookie, returnTo })).status, returnTo).toBe(302);
    }
  });

  it('explains when Google has not been set up yet', async () => {
    const w = await world({ configured: false });
    const res = await connect(w.ctx, { cookie: w.cookie });
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe('google_not_configured');
  });

  it('shows a refusal on a page, not as raw JSON, when a browser navigated here', async () => {
    const w = await world();
    const signedOut = locationOf(await connect(w.ctx, { browser: true }));
    expect(`${signedOut.origin}${signedOut.pathname}`).toBe(`${TEST_BASE_URL}/admin/integrations`);
    expect(signedOut.searchParams.get('google')).toBe('error');
    expect(signedOut.searchParams.get('reason')).toBe('Please sign in, then connect Google again.');

    const badLink = locationOf(await connect(w.ctx, { browser: true, host: 'host_alex', t: w.samToken }));
    expect(`${badLink.origin}${badLink.pathname}`).toBe(`${TEST_BASE_URL}/host/host_alex`);
    expect(badLink.searchParams.get('t')).toBe(w.samToken);
    expect(badLink.searchParams.get('google')).toBe('error');

    const unconfigured = await world({ configured: false });
    const to = locationOf(await connect(unconfigured.ctx, { browser: true, cookie: unconfigured.cookie }));
    expect(to.searchParams.get('reason')).toMatch(/client ID and client secret/);
    // The refusal page is always ours, whatever `return` asked for.
    const evil = locationOf(await connect(w.ctx, { browser: true, returnTo: 'https://evil.example/' }));
    expect(evil.origin).toBe(new URL(TEST_BASE_URL).origin);
  });

  it('builds the redirect address from the public address, not from where the request arrived', async () => {
    const w = await world({ env: { embedBaseUrl: APP_HOST } });
    const to = locationOf(await connect(w.ctx, { cookie: w.cookie, baseUrl: APP_HOST }));
    expect(to.searchParams.get('redirect_uri')).toBe(`${TEST_BASE_URL}/api/google/callback`);
    const refused = locationOf(await connect(w.ctx, { browser: true, baseUrl: APP_HOST }));
    expect(refused.href.startsWith(`${TEST_BASE_URL}/admin/integrations?`)).toBe(true);
  });

  it('is rate limited per visitor', async () => {
    const w = await world();
    await w.ctx.kv.setJSON(rateLimitKey(w.ctx, 'google-connect', w.ctx.ip ?? 'unknown', 600).key, { n: 30 });
    expect((await connect(w.ctx, { cookie: w.cookie })).status).toBe(429);
  });
});

// ───────────────────────── /google/callback ─────────────────────────

describe('GET /google/callback', () => {
  it('connects the owner, applies the defaults, and returns to where they started', async () => {
    const w = await world();
    const state = await begin(w.ctx, { cookie: w.cookie, returnTo: '/meeting/admin/integrations' });
    const google = fakeGoogle(w.ctx);
    const res = await callback(w.ctx, { state, code: 'auth-code-1', scope: 'ignored' });
    // The zone stays the device's, so the page has no new zone to announce.
    expect(locationOf(res).href).toBe(`${TEST_BASE_URL}/admin/integrations?google=connected&gresult=first&gaccount=${OWNER_ACCOUNT}`);

    expect(google.tokenForms).toHaveLength(1);
    expect(Object.fromEntries(google.tokenForms[0])).toEqual({ code: 'auth-code-1', client_id: CLIENT_ID, client_secret: CLIENT_SECRET, redirect_uri: `${TEST_BASE_URL}/api/google/callback`, grant_type: 'authorization_code' });

    const owner = (await repo.getHost(w.ctx, 'host_owner'))!;
    expect(owner.google).toMatchObject({ email: 'jimi@example.com', status: 'ok', busyCalendarIds: ['primary'], writeCalendarId: 'primary', gmailSend: false });
    expect(open(w.ctx, 'google-refresh', owner.google!.refreshTokenEnc)).toBe('refresh-token-very-secret');
    // The zone follows the device the owner uses, also after the first connection: the calendar's zone
    // (America/New_York here) does not take over, and is not even read.
    expect(owner.timezoneMode).toBe('device');
    expect(owner.timezone).toBe('UTC');
    expect(google.calls.filter((u) => u.endsWith('/settings/timezone'))).toHaveLength(0);
    // Nothing secret travels in the redirect, and the only cookie is the browser's connection mark, removed.
    expect(res.headers.get('location')).not.toContain('refresh');
    expect(res.headers.get('set-cookie')).toMatch(/^mtg_gstate=; Path=\/meeting\/api\/google; HttpOnly; Secure; SameSite=Lax; Max-Age=0/);
  });

  it('brings a co-host back to their own page, link and all', async () => {
    const w = await world();
    const returnTo = `/meeting/host/host_alex?t=${encodeURIComponent(w.alexToken)}`;
    const state = await begin(w.ctx, { host: 'host_alex', t: w.alexToken, returnTo });
    fakeGoogle(w.ctx, { email: 'alex@gmail.example', zone: 'Europe/Berlin' });
    const to = locationOf(await callback(w.ctx, { state, code: 'auth-code-2' }));
    expect(`${to.origin}${to.pathname}`).toBe(`${TEST_BASE_URL}/host/host_alex`);
    expect(to.searchParams.get('t')).toBe(w.alexToken);
    expect(to.searchParams.get('google')).toBe('connected');
    expect(to.searchParams.get('zone')).toBeNull();
    // The account goes by its id, never by its address.
    expect([...to.searchParams.keys()].sort()).toEqual(['gaccount', 'google', 'gresult', 't']);
    expect(to.searchParams.get('gaccount')).toBe(accountIdFor('host_alex', 'sub-alex@gmail.example'));

    const alex = (await repo.getHost(w.ctx, 'host_alex'))!;
    expect(alex.google).toMatchObject({ email: 'alex@gmail.example', status: 'ok' });
    // A co-host too keeps following their device: Berlin, the calendar's zone, does not take over.
    expect(alex.timezoneMode).toBe('device');
    expect(alex.timezone).toBe('UTC');
    // Only Alex was connected.
    expect((await repo.getHost(w.ctx, 'host_owner'))!.google ?? null).toBeNull();
    expect((await repo.getHost(w.ctx, 'host_sam'))!.google ?? null).toBeNull();
  });

  it('without a return path it uses the page the connection was started from', async () => {
    const w = await world();
    fakeGoogle(w.ctx);
    const admin = await begin(w.ctx, { cookie: w.cookie });
    expect(locationOf(await callback(w.ctx, { state: admin, code: 'c1' })).href).toBe(`${TEST_BASE_URL}/admin/integrations?google=connected&gresult=first&gaccount=${OWNER_ACCOUNT}`);
    const cohost = await begin(w.ctx, { host: 'host_alex', t: w.alexToken });
    fakeGoogle(w.ctx, { email: 'alex@gmail.example', zone: 'UTC' });
    expect(locationOf(await callback(w.ctx, { state: cohost, code: 'c2' })).href).toBe(
      `${TEST_BASE_URL}/host/host_alex?t=${w.alexToken}&google=connected&gresult=first&gaccount=${accountIdFor('host_alex', 'sub-alex@gmail.example')}`,
    );
    expect((await repo.getHost(w.ctx, 'host_alex'))!.timezoneMode).toBe('device');
  });

  it('leaves a chosen zone mode alone, and does not switch again on a reconnect', async () => {
    const w = await world();
    await repo.updateHost(w.ctx, 'host_owner', (h) => ({ ...h, timezoneMode: 'fixed', timezone: 'Africa/Nairobi' }));
    let google = fakeGoogle(w.ctx);
    await callback(w.ctx, { state: await begin(w.ctx, { cookie: w.cookie }), code: 'c1' });
    let owner = (await repo.getHost(w.ctx, 'host_owner'))!;
    expect(owner.google?.status).toBe('ok');
    expect(owner.timezoneMode).toBe('fixed');
    expect(owner.timezone).toBe('Africa/Nairobi');
    expect(google.calls.filter((u) => u.endsWith('/settings/timezone'))).toHaveLength(0);

    // Later the owner chooses "follow this device", then reconnects Google: it stays their choice.
    await repo.updateHost(w.ctx, 'host_owner', (h) => ({ ...h, timezoneMode: 'device', google: { ...h.google!, busyCalendarIds: ['primary', 'family'], writeCalendarId: 'family' } }));
    google = fakeGoogle(w.ctx);
    const res = await callback(w.ctx, { state: await begin(w.ctx, { cookie: w.cookie }), code: 'c2' });
    expect(locationOf(res).searchParams.get('google')).toBe('connected');
    owner = (await repo.getHost(w.ctx, 'host_owner'))!;
    expect(owner.timezoneMode).toBe('device');
    expect(owner.timezone).toBe('Africa/Nairobi');
    // The calendars they had picked for this account are kept.
    expect(owner.google).toMatchObject({ busyCalendarIds: ['primary', 'family'], writeCalendarId: 'family' });
  });

  it('fills in the calendar defaults when a connection has none', async () => {
    const w = await world();
    fakeGoogle(w.ctx);
    await callback(w.ctx, { state: await begin(w.ctx, { cookie: w.cookie }), code: 'c1' });
    // A record from an older version, or edited by hand: no calendars chosen at all.
    await repo.updateHost(w.ctx, 'host_owner', (h) => ({ ...h, google: { ...h.google!, email: 'someone-else@example.com', busyCalendarIds: [], writeCalendarId: '' } }));
    fakeGoogle(w.ctx);
    await callback(w.ctx, { state: await begin(w.ctx, { cookie: w.cookie }), code: 'c2' });
    expect((await repo.getHost(w.ctx, 'host_owner'))!.google).toMatchObject({ email: 'jimi@example.com', busyCalendarIds: ['primary'], writeCalendarId: 'primary' });
  });

  it('gives a host without an address the one of the account they connected, and never replaces a chosen one', async () => {
    const w = await world();
    // First-run setup asks for no email, so the owner has none: booking notices would go nowhere.
    await repo.updateHost(w.ctx, 'host_owner', (h) => ({ ...h, email: '' }));
    fakeGoogle(w.ctx, { email: 'jimi.calendar@example.com' });
    await callback(w.ctx, { state: await begin(w.ctx, { cookie: w.cookie }), code: 'c1' });
    expect((await repo.getHost(w.ctx, 'host_owner'))!.email).toBe('jimi.calendar@example.com');

    // An address the person chose stays, whatever account they connect later.
    await repo.updateHost(w.ctx, 'host_owner', (h) => ({ ...h, email: 'jimi@jimicohen.com' }));
    fakeGoogle(w.ctx, { email: 'other.account@example.com' });
    await callback(w.ctx, { state: await begin(w.ctx, { cookie: w.cookie, switchAccount: true }), code: 'c2' });
    expect((await repo.getHost(w.ctx, 'host_owner'))!).toMatchObject({ email: 'jimi@jimicohen.com', google: { email: 'other.account@example.com' } });

    // Two people never end up with the same address: one that a team mate already uses is not taken over.
    const alex = (await repo.getHost(w.ctx, 'host_alex'))!;
    await repo.updateHost(w.ctx, 'host_owner', (h) => ({ ...h, email: '' }));
    fakeGoogle(w.ctx, { email: alex.email.toUpperCase() });
    await callback(w.ctx, { state: await begin(w.ctx, { cookie: w.cookie, switchAccount: true }), code: 'c3' });
    expect((await repo.getHost(w.ctx, 'host_owner'))!).toMatchObject({ email: '', google: { email: alex.email.toUpperCase(), status: 'ok' } });
  });

  it('remembers that sending from Gmail was allowed', async () => {
    const w = await world();
    const state = await begin(w.ctx, { cookie: w.cookie, gmail: '1' });
    fakeGoogle(w.ctx, { scopes: [...GOOGLE_CALENDAR_SCOPES, GMAIL_SEND_SCOPE] });
    await callback(w.ctx, { state, code: 'c1' });
    expect((await repo.getHost(w.ctx, 'host_owner'))!.google?.gmailSend).toBe(true);
  });

  it('comes back with a readable reason when the person said no at Google', async () => {
    const w = await world();
    const state = await begin(w.ctx, { cookie: w.cookie, returnTo: '/meeting/admin/integrations' });
    const google = fakeGoogle(w.ctx);
    const to = locationOf(await callback(w.ctx, { state, error: 'access_denied' }));
    expect(`${to.origin}${to.pathname}`).toBe(`${TEST_BASE_URL}/admin/integrations`);
    expect(to.searchParams.get('google')).toBe('error');
    expect(to.searchParams.get('reason')).toBe('Google sign-in was cancelled, so nothing was connected.');
    expect(google.calls).toEqual([]);
    expect((await repo.getHost(w.ctx, 'host_owner'))!.google ?? null).toBeNull();
    expect((await repo.getHost(w.ctx, 'host_owner'))!.timezoneMode).toBe('device');
  });

  it('sends a tampered, foreign or missing state to the fallback page with an error', async () => {
    const w = await world();
    const good = await begin(w.ctx, { host: 'host_alex', t: w.alexToken, returnTo: `/meeting/host/host_alex?t=${w.alexToken}` });
    const google = fakeGoogle(w.ctx);
    const [body, signature] = good.split('.');
    const forgedPayload = Buffer.from(JSON.stringify({ d: { hostId: 'host_owner', returnTo: 'https://evil.example', gmail: true, n: 'x' }, exp: Date.parse(TEST_NOW) + 60_000 }), 'utf8').toString('base64url');
    const otherKey = makeTestCtx({ env: { secretKey: Buffer.alloc(32, 9).toString('base64') } });
    await repo.getSite(otherKey);
    await repo.saveSecrets(otherKey, { google: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET } });
    await otherKey.kv.setJSON('auth/admin', { passwordHash: 'x', passwordVersion: 1, setupUsedAt: TEST_NOW });
    const foreign = await begin(otherKey, { cookie: cookiePair(sessionSetCookie(otherKey, 1)) });

    for (const state of [`${body}x.${signature}`, `${body}.${signature}x`, `${forgedPayload}.${signature}`, foreign, 'garbage', '']) {
      const to = locationOf(await callback(w.ctx, state === '' ? { code: 'auth-code' } : { state, code: 'auth-code' }));
      expect(to.href.startsWith(`${TEST_BASE_URL}/admin/integrations?google=error&reason=`), state.slice(0, 20)).toBe(true);
      expect(to.searchParams.get('reason')).toBe('This Google sign-in link has expired. Please start again.');
    }
    expect(google.calls).toEqual([]);
    for (const id of ['host_owner', 'host_alex', 'host_sam']) expect((await repo.getHost(w.ctx, id))!.google ?? null).toBeNull();
  });

  it('accepts each state once, and not after ten minutes', async () => {
    const w = await world();
    fakeGoogle(w.ctx);
    const state = await begin(w.ctx, { cookie: w.cookie });
    expect(locationOf(await callback(w.ctx, { state, code: 'c1' })).searchParams.get('google')).toBe('connected');
    const replay = locationOf(await callback(w.ctx, { state, code: 'c1' }));
    expect(replay.searchParams.get('google')).toBe('error');
    expect(replay.searchParams.get('reason')).toMatch(/already used/);

    const stale = await begin(w.ctx, { cookie: w.cookie });
    w.ctx.clock.advance(11 * 60_000);
    const late = locationOf(await callback(w.ctx, { state: stale, code: 'c2' }));
    expect(late.searchParams.get('reason')).toMatch(/expired/);
  });

  it('reports what went wrong at Google in a sentence', async () => {
    const w = await world();
    fakeGoogle(w.ctx, { tokenError: 'invalid_client', tokenStatus: 401 });
    const to = locationOf(await callback(w.ctx, { state: await begin(w.ctx, { cookie: w.cookie }), code: 'c1' }));
    expect(to.searchParams.get('google')).toBe('error');
    expect(to.searchParams.get('reason')).toBe('Google rejected the client ID or client secret. Check them under Integrations.');
    expect((await repo.getHost(w.ctx, 'host_owner'))!.google ?? null).toBeNull();

    // Calendar permission was not ticked on the consent screen.
    fakeGoogle(w.ctx, { scopes: ['openid', 'email'] });
    const partial = locationOf(await callback(w.ctx, { state: await begin(w.ctx, { cookie: w.cookie }), code: 'c2' }));
    expect(partial.searchParams.get('reason')).toMatch(/Calendar access was not granted/);
  });

  it('a host who chose to follow Google Calendar gets its zone on a reconnect, and the page is told', async () => {
    const w = await world();
    await callback(w.ctx, { state: await begin(w.ctx, { cookie: w.cookie }), code: 'c1' });
    // Chosen on the Availability page, after the first connection.
    await repo.updateHost(w.ctx, 'host_owner', (h) => ({ ...h, timezoneMode: 'google', timezone: 'UTC' }));
    fakeGoogle(w.ctx, { zone: 'Asia/Tokyo' });
    const to = locationOf(await callback(w.ctx, { state: await begin(w.ctx, { cookie: w.cookie }), code: 'c2' }));
    expect(to.searchParams.get('zone')).toBe('Asia/Tokyo');
    expect((await repo.getHost(w.ctx, 'host_owner'))!).toMatchObject({ timezoneMode: 'google', timezone: 'Asia/Tokyo' });
  });

  it('still says "connected" when reading the calendar zone fails afterwards', async () => {
    const w = await world();
    // Only a host who chose to follow Google Calendar has its zone read on connecting.
    await repo.updateHost(w.ctx, 'host_owner', (h) => ({ ...h, timezoneMode: 'google' }));
    const state = await begin(w.ctx, { cookie: w.cookie });
    w.ctx.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === TOKEN_URL) return Response.json({ access_token: 'at', expires_in: 3600, refresh_token: 'rt', scope: GOOGLE_CALENDAR_SCOPES.join(' '), id_token: idToken('jimi@example.com') });
      return Response.json({ error: { code: 500 } }, { status: 500 });
    }) as typeof fetch;
    const to = locationOf(await callback(w.ctx, { state, code: 'c1' }));
    expect(to.searchParams.get('google')).toBe('connected');
    const owner = (await repo.getHost(w.ctx, 'host_owner'))!;
    expect(owner.google?.status).toBe('ok');
    expect(owner.timezoneMode).toBe('google');
    expect(owner.timezone).toBe('UTC');
  });

  it('always redirects to the public address, wherever the request arrived', async () => {
    const w = await world({ env: { embedBaseUrl: APP_HOST } });
    fakeGoogle(w.ctx);
    const state = await begin(w.ctx, { cookie: w.cookie, baseUrl: APP_HOST });
    const ok = locationOf(await callback(w.ctx, { state, code: 'c1' }, APP_HOST));
    expect(ok.href).toBe(`${TEST_BASE_URL}/admin/integrations?google=connected&gresult=first&gaccount=${OWNER_ACCOUNT}`);
    const bad = locationOf(await callback(w.ctx, { state: 'garbage' }, APP_HOST));
    expect(bad.origin).toBe('https://jimicohen.com');
    const hostile = await handle(new Request('https://evil.example/meeting/api/google/callback?state=garbage', { headers: { host: 'evil.example' } }), w.ctx);
    expect(locationOf(hostile).origin).toBe('https://jimicohen.com');
  });

  it('turns too many attempts into an error on the page', async () => {
    const w = await world();
    const state = await begin(w.ctx, { cookie: w.cookie });
    const google = fakeGoogle(w.ctx);
    await w.ctx.kv.setJSON(rateLimitKey(w.ctx, 'google-callback', w.ctx.ip ?? 'unknown', 600).key, { n: 30 });
    const to = locationOf(await callback(w.ctx, { state, code: 'c1' }));
    expect(`${to.origin}${to.pathname}`).toBe(`${TEST_BASE_URL}/admin/integrations`);
    expect(to.searchParams.get('reason')).toMatch(/Too many attempts/);
    expect(google.calls).toEqual([]);
    expect((await repo.getHost(w.ctx, 'host_owner'))!.google ?? null).toBeNull();
  });

  it('refuses to guess an address when the site does not know its own', async () => {
    const w = await world({ env: { publicBaseUrl: '' } });
    const res = await handle(new Request('https://jimicohen-meeting.netlify.app/meeting/api/google/callback?state=x'), w.ctx);
    expect(res.status).toBe(500);
    expect(res.headers.get('location')).toBeNull();
    expect((await res.json()).error.code).toBe('not_configured');
  });
});

// ───────────────────────── one browser, start to finish ─────────────────────────

describe('a connection belongs to the browser that started it', () => {
  it('marks the browser on the way to Google, briefly and out of reach of scripts', async () => {
    const w = await world();
    const res = await connect(w.ctx, { host: 'host_alex', t: w.alexToken });
    const state = new URL(res.headers.get('location')!).searchParams.get('state')!;
    const set = res.headers.get('set-cookie')!;
    expect(set).toMatch(/^mtg_gstate=[A-Za-z0-9_-]{16,}; Path=\/meeting\/api\/google; HttpOnly; Secure; SameSite=Lax; Max-Age=600$/);
    // The cookie holds the state's nonce, nothing else.
    expect(set).not.toContain(state.slice(0, 20));
    // The dev origin is plain http, where a Secure cookie would never come back.
    const dev = await world({ env: { publicBaseUrl: 'http://localhost:8850/meeting' } });
    const devSet = (await connect(dev.ctx, { host: 'host_alex', t: dev.alexToken })).headers.get('set-cookie')!;
    expect(devSet).not.toContain('Secure');
  });

  it('refuses to finish a co-host connection in another browser (the reviewer\'s case), before any code is exchanged', async () => {
    const w = await world();
    const returnTo = `/meeting/host/host_alex?t=${encodeURIComponent(w.alexToken)}`;
    // The co-host starts for their own record and forwards Google's page to someone else.
    const state = await begin(w.ctx, { host: 'host_alex', t: w.alexToken, returnTo });
    const google = fakeGoogle(w.ctx, { email: 'victim.owner@gmail.com' });
    for (const cookie of [null, 'mtg_gstate=AAAAAAAAAAAAAAAAAAAAAA', 'mtg_session=whatever']) {
      const to = locationOf(await callback(w.ctx, { state, code: 'auth-code-victim' }, undefined, cookie));
      expect(`${to.origin}${to.pathname}`).toBe(`${TEST_BASE_URL}/host/host_alex`);
      expect(to.searchParams.get('google')).toBe('error');
      expect(to.searchParams.get('reason')).toBe('This Google sign-in was not started in this browser, or it took too long. Please press Connect Google Calendar again on this page.');
    }
    expect(google.tokenForms).toHaveLength(0);
    expect((await repo.getHost(w.ctx, 'host_alex'))!.google ?? null).toBeNull();
    // The browser that started it still can.
    expect(locationOf(await callback(w.ctx, { state, code: 'auth-code-alex' })).searchParams.get('google')).toBe('connected');
    expect((await repo.getHost(w.ctx, 'host_alex'))!.google?.email).toBe('victim.owner@gmail.com');
  });

  it('sends the owner back to the dashboard with a plain sentence when the cookie went missing', async () => {
    const w = await world();
    const state = await begin(w.ctx, { cookie: w.cookie, returnTo: '/meeting/admin/team' });
    fakeGoogle(w.ctx);
    const to = locationOf(await callback(w.ctx, { state, code: 'c1' }, undefined, null));
    expect(`${to.origin}${to.pathname}`).toBe(`${TEST_BASE_URL}/admin/team`);
    expect(to.searchParams.get('reason')).toBe('This Google sign-in was not started in this browser, or it took too long. Please start the connection again from the dashboard.');
    expect((await repo.getHost(w.ctx, 'host_owner'))!.google ?? null).toBeNull();
  });

  it('lets two connections started in two tabs of one browser both finish', async () => {
    const w = await world();
    const first = await connect(w.ctx, { cookie: w.cookie });
    const firstState = new URL(first.headers.get('location')!).searchParams.get('state')!;
    const second = await connect(w.ctx, { cookie: `${w.cookie}; ${cookiePair(first.headers.get('set-cookie')!)}` });
    const secondState = new URL(second.headers.get('location')!).searchParams.get('state')!;
    const jar = cookiePair(second.headers.get('set-cookie')!);
    fakeGoogle(w.ctx);
    const done = await callback(w.ctx, { state: firstState, code: 'c1' }, undefined, jar);
    expect(locationOf(done).searchParams.get('google')).toBe('connected');
    // The finished one leaves the cookie, the other stays in it.
    const left = cookiePair(done.headers.get('set-cookie')!);
    fakeGoogle(w.ctx);
    expect(locationOf(await callback(w.ctx, { state: secondState, code: 'c2' }, undefined, left)).searchParams.get('google')).toBe('connected');
    expect(locationOf(await callback(w.ctx, { state: firstState, code: 'c1' }, undefined, left)).searchParams.get('reason')).toMatch(/not started in this browser/);
  });

  it('does not let a link on another site start a dashboard connection', async () => {
    const w = await world();
    const crossSite = await connect(w.ctx, { cookie: w.cookie, host: 'host_alex', headers: { 'sec-fetch-site': 'cross-site' } });
    expect(crossSite.status).toBe(403);
    expect((await crossSite.json()).error.code).toBe('start_from_dashboard');
    // A browser navigating gets the page, with a sentence.
    const page = locationOf(await connect(w.ctx, { cookie: w.cookie, host: 'host_alex', browser: true, headers: { 'sec-fetch-site': 'cross-site' } }));
    expect(`${page.origin}${page.pathname}`).toBe(`${TEST_BASE_URL}/admin/integrations`);
    expect(page.searchParams.get('reason')).toMatch(/only be connected from your dashboard/);
    // Older browsers without Sec-Fetch-Site are judged by where they say they came from.
    expect((await connect(w.ctx, { cookie: w.cookie, headers: { referer: 'https://evil.example/page' } })).status).toBe(403);
    // From our own pages it works.
    const ours: Record<string, string>[] = [{ 'sec-fetch-site': 'same-origin' }, { referer: `${TEST_BASE_URL}/admin/team` }];
    for (const headers of ours) {
      expect((await connect(w.ctx, { cookie: w.cookie, host: 'host_alex', headers })).status, JSON.stringify(headers)).toBe(302);
    }
    // A link opened from a mail app or typed in ("none"), or with nothing to say where it came from, is not one of our pages.
    for (const headers of [{ 'sec-fetch-site': 'none' }, {}] as Record<string, string>[]) {
      expect((await connect(w.ctx, { cookie: w.cookie, host: 'host_alex', headers })).status, JSON.stringify(headers)).toBe(403);
    }
  });

  it("does not let a co-host's connect link, sent to someone else, put that person's calendar on the co-host's record", async () => {
    const w = await world();
    // Whoever clicks goes through Google's consent screen with their own account, so where the click came from matters here too.
    for (const headers of [{ 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' }, { 'sec-fetch-site': 'none' }, { referer: 'https://evil.example/page' }, {}] as Record<string, string>[]) {
      const res = await connect(w.ctx, { host: 'host_alex', t: w.alexToken, switchAccount: true, headers });
      expect(res.status, JSON.stringify(headers)).toBe(403);
      expect((await res.json()).error.code).toBe('start_from_your_page');
      expect(res.headers.get('set-cookie')).toBeNull();
    }
    // A browser is sent to the co-host's own page (which names them), with a sentence.
    const page = locationOf(await connect(w.ctx, { host: 'host_alex', t: w.alexToken, browser: true, returnTo: '/meeting/admin/integrations', headers: { 'sec-fetch-site': 'cross-site' } }));
    expect(`${page.origin}${page.pathname}`).toBe(`${TEST_BASE_URL}/host/host_alex`);
    expect(page.searchParams.get('reason')).toMatch(/only be connected from this page/);
    // Pressing Connect on that page works, and the way back always leads to it, whatever the link asked for.
    const started = await connect(w.ctx, { host: 'host_alex', t: w.alexToken, returnTo: '/meeting/admin/integrations' });
    expect(started.status).toBe(302);
    const state = new URL(started.headers.get('location')!).searchParams.get('state')!;
    expect(readGoogleState(w.ctx, state)?.returnTo).toBe(`/meeting/host/host_alex?t=${encodeURIComponent(w.alexToken)}`);
  });

  it("turns a connection started on the app's own address away with a sentence, on the public address", async () => {
    const w = await world({ env: { embedBaseUrl: APP_HOST } });
    // The dashboard opened on the netlify.app address: the cookie would land there, but Google only comes back to the public one.
    // Before, this went on to Google and failed on the way back with "not started in this browser".
    const fromApp = { referer: `${APP_HOST}/admin/integrations`, 'sec-fetch-site': 'same-origin' };
    const owner = await connect(w.ctx, { cookie: w.cookie, browser: true, baseUrl: APP_HOST, headers: fromApp });
    expect(owner.headers.get('set-cookie')).toBeNull();
    const page = locationOf(owner);
    expect(`${page.origin}${page.pathname}`).toBe(`${TEST_BASE_URL}/admin/integrations`);
    expect(page.searchParams.get('google')).toBe('error');
    expect(page.searchParams.get('reason')).toMatch(/started on another one\. Please press Connect again on this page\./);
    // A co-host goes back to their own page on the public address, where Connect then works.
    const cohost = locationOf(await connect(w.ctx, { host: 'host_alex', t: w.alexToken, browser: true, baseUrl: APP_HOST, headers: { referer: `${APP_HOST}/host/host_alex?t=${w.alexToken}` } }));
    expect(`${cohost.origin}${cohost.pathname}`).toBe(`${TEST_BASE_URL}/host/host_alex`);
    expect(cohost.searchParams.get('t')).toBe(w.alexToken);
    expect(cohost.searchParams.get('reason')).toMatch(/press Connect again/);
    // Opened on the public address (behind the proxy the request itself still names the app's address), it goes to Google.
    const proxied = await connect(w.ctx, { cookie: w.cookie, baseUrl: APP_HOST, headers: { referer: `${TEST_BASE_URL}/admin/integrations`, 'sec-fetch-site': 'same-origin' } });
    expect(new URL(proxied.headers.get('location')!).origin).toBe('https://accounts.google.com');
    expect(proxied.headers.get('set-cookie')).toMatch(/^mtg_gstate=/);
  });
});

describe('another Google account', () => {
  it('asks Google for its account chooser and leaves out the hint for the old account', async () => {
    const w = await world();
    await repo.updateHost(w.ctx, 'host_alex', (h) => ({ ...h, google: { email: 'alex.wrong@gmail.example', refreshTokenEnc: 'v1.x', scopes: [], busyCalendarIds: ['primary'], writeCalendarId: 'primary', gmailSend: false, status: 'ok', connectedAt: TEST_NOW } }));
    const usual = locationOf(await connect(w.ctx, { host: 'host_alex', t: w.alexToken }));
    expect(usual.searchParams.get('prompt')).toBe('consent');
    expect(usual.searchParams.get('login_hint')).toBe('alex.wrong@gmail.example');
    const other = locationOf(await connect(w.ctx, { host: 'host_alex', t: w.alexToken, switchAccount: true }));
    expect(other.searchParams.get('prompt')).toBe('consent select_account');
    expect(other.searchParams.get('login_hint')).toBeNull();
    expect(other.searchParams.get('access_type')).toBe('offline');
  });

  it('replaces the connected account with the one picked, keeping the zone mode', async () => {
    const w = await world();
    fakeGoogle(w.ctx, { email: 'alex.wrong@gmail.example', zone: 'Europe/Berlin' });
    await callback(w.ctx, { state: await begin(w.ctx, { host: 'host_alex', t: w.alexToken }), code: 'c1' });
    // Alex chose to follow Google Calendar on their page.
    await repo.updateHost(w.ctx, 'host_alex', (h) => ({ ...h, timezoneMode: 'google', timezone: 'Europe/Berlin' }));
    expect((await repo.getHost(w.ctx, 'host_alex'))!).toMatchObject({ timezoneMode: 'google', timezone: 'Europe/Berlin', google: { email: 'alex.wrong@gmail.example' } });
    fakeGoogle(w.ctx, { email: 'alex.right@gmail.example', zone: 'Europe/Berlin' });
    const to = locationOf(await callback(w.ctx, { state: await begin(w.ctx, { host: 'host_alex', t: w.alexToken, switchAccount: true }), code: 'c2' }));
    expect(to.searchParams.get('google')).toBe('connected');
    expect(to.searchParams.get('zone')).toBeNull();
    expect((await repo.getHost(w.ctx, 'host_alex'))!.google).toMatchObject({ email: 'alex.right@gmail.example', busyCalendarIds: ['primary'], writeCalendarId: 'primary' });
  });
});

// ───────────────────────── return addresses ─────────────────────────

describe('absoluteReturnUrl', () => {
  const ctx = makeTestCtx();
  const fallback = `${TEST_BASE_URL}/admin/integrations`;

  it.each([
    ['/meeting/admin/integrations', `${TEST_BASE_URL}/admin/integrations`],
    ['/meeting/admin/team?x=1#people', `${TEST_BASE_URL}/admin/team?x=1#people`],
    ['/meeting/host/host_1?t=abc-_123', `${TEST_BASE_URL}/host/host_1?t=abc-_123`],
    ['/meeting', TEST_BASE_URL],
    ['/meeting?embed=1', `${TEST_BASE_URL}?embed=1`],
  ])('keeps %s inside the app', (input, expected) => {
    expect(absoluteReturnUrl(ctx, input)?.href).toBe(expected);
  });

  it.each([
    [null],
    [undefined],
    [''],
    ['https://evil.example/meeting/admin'],
    ['//evil.example/meeting/admin'],
    ['/meetingevil/admin'],
    ['/meeting/../../etc/passwd'],
    ['/meeting/%2e%2e/%2e%2e/secret'],
    ['/meeting//evil.example'],
    ['/meeting\\evil.example'],
    ['/meeting/admin\r\nSet-Cookie: x=1'],
    ['/other'],
    ['meeting/admin'],
    [`/meeting/${'a'.repeat(2000)}`],
  ])('sends %s to the fallback page', (input) => {
    expect(absoluteReturnUrl(ctx, input as string | null | undefined)?.href).toBe(fallback);
  });

  it('works with a public address that has another mount path, and gives up without one', () => {
    const custom = makeTestCtx({ env: { publicBaseUrl: 'https://example.org/book/' } });
    expect(absoluteReturnUrl(custom, '/meeting/admin/team')?.href).toBe('https://example.org/book/admin/team');
    expect(absoluteReturnUrl(custom, 'https://evil.example')?.href).toBe('https://example.org/book/admin/integrations');
    expect(absoluteReturnUrl(makeTestCtx({ env: { publicBaseUrl: '' } }), '/meeting/admin')).toBeNull();
    expect(absoluteReturnUrl(makeTestCtx({ env: { publicBaseUrl: 'ftp://example.org/meeting' } }), '/meeting/admin')).toBeNull();
  });
});
