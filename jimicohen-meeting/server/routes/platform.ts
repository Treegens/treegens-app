/**
 * The platform: signing up for an account of one's own, its plan, and the Platform page of the default
 * account's dashboard. Every handler here gets the runtime's own context (the whole store) and makes an
 * account's context itself where it needs one, so nothing here ever reads an account from a header without
 * checking that account's own session.
 *
 *   GET  /platform/info                     PlatformInfo (treely.si: the price, whether sign-ups are open)
 *   GET  /platform/slug?name=               { slug, available, problem? }  is an address free
 *   POST /platform/signup                   SignupRequest → 201 SignupResponse, signed in to the new account
 *   POST /platform/verify                   { slug, t } → { slug, dashboardUrl }  the emailed link, used once
 *
 *   GET  /account/plan                      PublicPlan of the account in X-Meeting-Account (its session)
 *   POST /account/checkout                  { url }  a Stripe Checkout session for the plan
 *   POST /account/portal                    { url }  Stripe's customer portal
 *   POST /account/verify/resend             emails the link that proves the address again
 *
 *   GET  /platform/admin                    PlatformSettingsView        (the default account's session)
 *   PUT  /platform/admin                    { freeCode?, signupsOpen?, stripe?: { secretKey?, webhookSecret?, priceId? } }
 *   GET  /platform/admin/accounts           { accounts: PlatformAccountRow[], trees }
 *   PUT  /platform/admin/accounts/:id       { disabled } switches an account off or on again
 *
 *   POST /stripe/webhook                    Stripe's events, verified by their signature (billing.ts)
 */
import type { PlatformAccountRow, PlatformInfo, SignupResponse } from '../../shared/types';
import {
  accountBySlug,
  accountCtx,
  accountOpenState,
  approvalOf,
  claimAccountNames,
  codeMatches,
  consumeVerifyToken,
  DEFAULT_ACCOUNT_REF,
  defaultCtx,
  getAccount,
  getPlatformSecrets,
  getPlatformSettings,
  getStoredPlatformSecrets,
  issueVerifyToken,
  KEYS,
  listAccounts,
  normalizeSlug,
  PLAN_PRICE_CENTS,
  PLATFORM_NAME,
  platformTrees,
  platformView,
  publicPlan,
  savePlatformSecrets,
  savePlatformSettings,
  slugAvailable,
  slugProblem,
  updateAccount,
  VERIFY_TTL_HOURS,
  type Account,
} from '../lib/accounts';
import { assertSameOrigin, createAdminAuth, deviceSetCookie, getAdminAuth, rateLimit, requireAdmin, sessionSetCookie } from '../lib/auth';
import { applyStripeEvent, eventSeen, markEventSeen, openPortal, parseStripeEvent, startCheckout, verifyStripeSignature } from '../lib/billing';
import { MAX_PASSWORD_LENGTH } from '../lib/crypto';
import { BASE_PATH, platformBaseUrl, type Ctx } from '../lib/ctx';
import { renderEmailHtml, resendCanGoOut, renderEmailText, sendEmail } from '../lib/email';
import { HttpError, json, readJson, readText, route, type Route } from '../lib/http';
import { getSite, listEventTypes, updateHost, updateSite } from '../lib/repo';
import { resetAddress } from '../lib/resetEmail';
import { getTreeTotals } from '../lib/trees';
import { FieldErrors, cleanText, isEmail, isZone } from '../lib/validate';
import { MIN_PASSWORD_LENGTH } from './auth';

/** The header the app sends with every API call made from an account's pages: the account's address. */
export const ACCOUNT_HEADER = 'x-meeting-account';

const SIGNUPS_PER_VISITOR = 5;
const SIGNUPS_PER_HOUR = 100;
const HOUR_SEC = 60 * 60;
const SLUG_CHECKS_PER_MINUTE = 60;
const VERIFY_TRIES_PER_VISITOR = 20;
const RESENDS_PER_HOUR = 5;
const WEBHOOK_BODY_LIMIT = 512 * 1024;
/** Platform mail about approvals (to Jimi, and to owners Jimi approved), from everyone together. */
const APPROVAL_MAILS_PER_HOUR = 30;

const SIGNUPS_SOON = 'Sign-ups open soon. Please come back in a little while.';

function visitor(ctx: Ctx): string {
  return ctx.ip ?? 'unknown';
}

/** The address of the dashboard of an account. */
function dashboardUrl(base: Ctx, slug: string): string {
  return `${platformBaseUrl(base)}/${slug}/admin`;
}

/** The address Stripe sends its events to: the app's own address, which works whatever the domains do. */
export function stripeWebhookUrl(base: Ctx): string {
  const own = base.env.embedBaseUrl ?? base.env.publicBaseUrl;
  try {
    return `${new URL(own).origin}${BASE_PATH}/api/stripe/webhook`;
  } catch {
    return `${BASE_PATH}/api/stripe/webhook`;
  }
}

/** Signed in to that account: its own session and device cookies. */
function signedInTo(ctx: Ctx, passwordVersion: number, body: unknown, status = 200): Response {
  const res = json(body, status, { 'Set-Cookie': sessionSetCookie(ctx, passwordVersion) });
  res.headers.append('Set-Cookie', deviceSetCookie(ctx, passwordVersion));
  return res;
}

/** The account the request's header names (its pages send it), signed in. 'default' without a header. */
async function signedInAccount(base: Ctx, req: Request): Promise<{ account: Account | 'default'; ctx: Ctx }> {
  const slug = (req.headers.get(ACCOUNT_HEADER) ?? '').trim();
  const account = slug === '' ? 'default' : await accountBySlug(base, slug);
  if (!account) throw new HttpError(404, 'account_not_found', 'There is no page at this address.');
  const ctx = await accountCtx(base, account);
  await requireAdmin(ctx, req);
  return { account, ctx };
}

/** The platform's email can go out: the default account's Resend (or the local stand-in), never Jimi's own Gmail. */
async function platformCanEmail(base: Ctx): Promise<boolean> {
  try {
    return await resendCanGoOut(defaultCtx(base));
  } catch {
    return false;
  }
}

/** Emails the link that proves the address. Sent the way the default account sends its alerts (Resend first). */
async function sendVerifyEmail(base: Ctx, account: Account, token: string): Promise<boolean> {
  const url = `${platformBaseUrl(base)}/signup/verify?a=${encodeURIComponent(account.slug)}&t=${encodeURIComponent(token)}`;
  const tenant = await accountCtx(base, account);
  const site = await getSite(tenant);
  const content = {
    heading: 'Confirm your email',
    paragraphs: [
      `Hi ${account.name.split(/\s+/)[0] || 'there'}, thanks for signing up to ${PLATFORM_NAME}.`,
      `Open the link below to confirm this address. Your booking page at ${platformBaseUrl(base).replace(/^https?:\/\//, '')}/${account.slug} opens once you have.`,
      `The link works for ${VERIFY_TTL_HOURS} hours. If you did not sign up, you can ignore this email.`,
    ],
    actions: [{ label: 'Confirm my email', url, primary: true }],
    footer: `Sent by ${PLATFORM_NAME}.`,
    linkUrls: [url],
  };
  const sent = await sendEmail(
    defaultCtx(base),
    {
      to: account.email,
      toName: account.name,
      subject: `Confirm your email for ${PLATFORM_NAME}`,
      text: renderEmailText(content),
      html: renderEmailHtml({ ...content, site, preheader: 'One tap and your booking page is open.' }),
      fromName: PLATFORM_NAME,
    },
    { resendOnly: true },
  );
  if (!sent.ok) base.log('warn', 'platform: the sign-up email could not be sent', { account: account.id, provider: sent.provider, reason: sent.skipped ?? 'send failed' });
  return sent.ok;
}

function firstName(name: string): string {
  return name.trim().split(/\s+/)[0] ?? '';
}

/** Sets up the new account's own data: the starter data every site starts from, with the owner's name, email and zone. */
async function seedAccount(base: Ctx, account: Account, p: { password: string; timezone: string | null }): Promise<number> {
  const ctx = await accountCtx(base, account);
  const site = await getSite(ctx);
  await updateHost(ctx, site.ownerHostId, (h) => ({
    ...h,
    name: account.name,
    email: account.email,
    ...(p.timezone ? { timezone: p.timezone, timezoneMode: 'device' as const } : {}),
  }));
  await updateSite(ctx, (s) => ({
    ...s,
    profile: { ...s.profile, name: account.name, headline: `Book time with ${firstName(account.name) || account.name}` },
    email: { ...s.email, fromName: account.name, fromEmail: '', replyTo: '' },
  }));
  const admin = await createAdminAuth(ctx, p.password, '');
  if (!admin) throw new Error('platform: the new account already had a password');
  return admin.passwordVersion;
}

function toRow(base: Ctx, a: Account, trees = 0): PlatformAccountRow {
  return {
    id: a.id,
    name: a.name,
    slug: a.slug,
    email: a.email,
    plan: a.plan,
    createdAt: a.createdAt,
    trees,
    verified: !!a.verifiedAt,
    disabled: !!a.disabledAt,
    url: `${platformBaseUrl(base)}/${a.slug}`,
    approval: approvalOf(a),
  };
}

/** "treely.si/ada" */
function pageLabel(base: Ctx, slug: string): string {
  return `${platformBaseUrl(base).replace(/^https?:\/\//, '')}/${slug}`;
}

/**
 * Tells Jimi, once, that a free account proved its email and waits for him: one email to his notices
 * address through the platform's Resend only. Never throws.
 */
export async function askJimiToApprove(base: Ctx, id: string): Promise<boolean> {
  try {
    let mine = false;
    const account = await updateAccount(base, id, (a) => {
      mine = false;
      if (a.approvalRequestedAt || approvalOf(a) !== 'pending') return null;
      mine = true;
      return { ...a, approvalRequestedAt: base.now().toISOString() };
    });
    if (!account || !mine) return false;
    try {
      await rateLimit(base, 'approval-request', 'everyone', APPROVAL_MAILS_PER_HOUR, HOUR_SEC);
    } catch {
      base.log('warn', 'platform: too many approval requests this hour; this one is only on the Platform page', { account: id });
      return false;
    }
    const jimi = defaultCtx(base);
    const to = await resetAddress(jimi);
    if (!to) {
      base.log('warn', 'platform: no address on file to tell Jimi about a new sign-up', { account: id });
      return false;
    }
    const url = `${jimi.env.publicBaseUrl.replace(/\/+$/, '')}/admin/platform`;
    const label = pageLabel(base, account.slug);
    const site = await getSite(jimi);
    const content = {
      heading: 'A new sign-up is waiting',
      paragraphs: [`${account.name} (${account.email}) signed up with the free code and confirmed their email. Their page at ${label} stays closed until you approve it.`],
      actions: [{ label: 'Open the Platform page', url, primary: true }],
      footer: `Sent by ${PLATFORM_NAME}.`,
      linkUrls: [url],
    };
    const sent = await sendEmail(
      jimi,
      { to: to.email, toName: to.name, subject: `New ${PLATFORM_NAME} sign-up waiting: ${account.name} (${label})`, text: renderEmailText(content), html: renderEmailHtml({ ...content, site }), fromName: PLATFORM_NAME },
      { resendOnly: true },
    );
    if (!sent.ok) base.log('warn', 'platform: the approval request could not be emailed', { account: id, provider: sent.provider });
    return sent.ok;
  } catch (err) {
    base.log('warn', 'platform: the approval request failed', { account: id, error: err instanceof Error ? err.name : 'unknown' });
    return false;
  }
}

/** Tells the owner, once, that Jimi approved the account and the page is live. Resend only. Never throws. */
async function tellOwnerApproved(base: Ctx, id: string): Promise<boolean> {
  try {
    let mine = false;
    const account = await updateAccount(base, id, (a) => {
      mine = false;
      if (a.approvalNoticeSentAt || approvalOf(a) !== 'approved') return null;
      mine = true;
      return { ...a, approvalNoticeSentAt: base.now().toISOString() };
    });
    if (!account || !mine) return false;
    try {
      await rateLimit(base, 'approval-notice', 'everyone', APPROVAL_MAILS_PER_HOUR, HOUR_SEC);
    } catch {
      base.log('warn', 'platform: too many approval notices this hour', { account: id });
      return false;
    }
    const page = `${platformBaseUrl(base)}/${account.slug}`;
    const content = {
      heading: 'Your booking page is live',
      paragraphs: [`Hi ${firstName(account.name) || 'there'}, your account is approved. People can now book time with you at ${pageLabel(base, account.slug)}.`],
      actions: [
        { label: 'See my page', url: page, primary: true },
        { label: 'Open my dashboard', url: dashboardUrl(base, account.slug) },
      ],
      footer: `Sent by ${PLATFORM_NAME}.`,
      linkUrls: [page, dashboardUrl(base, account.slug)],
    };
    const site = await getSite(await accountCtx(base, account));
    const sent = await sendEmail(
      defaultCtx(base),
      { to: account.email, toName: account.name, subject: `Your ${PLATFORM_NAME} page is live`, text: renderEmailText(content), html: renderEmailHtml({ ...content, site }), fromName: PLATFORM_NAME },
      { resendOnly: true },
    );
    if (!sent.ok) base.log('warn', 'platform: the approval notice could not be emailed', { account: id, provider: sent.provider });
    return sent.ok;
  } catch (err) {
    base.log('warn', 'platform: the approval notice failed', { account: id, error: err instanceof Error ? err.name : 'unknown' });
    return false;
  }
}

/** The Platform page belongs to the default account's dashboard: its session, and nobody else's. */
async function requirePlatformAdmin(base: Ctx, req: Request): Promise<void> {
  await requireAdmin(defaultCtx(base), req);
}

const STRIPE_KEY = /^(sk|rk)_(test|live)_[A-Za-z0-9]{8,250}$/;
const WEBHOOK_SECRET = /^whsec_[A-Za-z0-9+/=_-]{8,250}$/;
const PRICE_ID = /^price_[A-Za-z0-9]{4,250}$/;
const FREE_CODE = /^[A-Za-z0-9_-]{3,40}$/;

export const routes: Route[] = [
  // ───────────── treely.si ─────────────

  route('GET', '/platform/info', async ({ ctx: base }) => {
    const [settings, canEmail] = await Promise.all([getPlatformSettings(base), platformCanEmail(base)]);
    const info: PlatformInfo = {
      name: PLATFORM_NAME,
      signupsOpen: settings.signupsOpen,
      canEmail,
      codeEnabled: settings.freeCode.enabled && settings.freeCode.code.trim() !== '',
      priceCents: PLAN_PRICE_CENTS,
    };
    return json(info);
  }),

  route('GET', '/platform/slug', async ({ ctx: base, url }) => {
    await rateLimit(base, 'slug-check-ip', visitor(base), SLUG_CHECKS_PER_MINUTE, 60);
    const slug = normalizeSlug(url.searchParams.get('name'));
    const problem = slugProblem(slug);
    if (problem) return json({ slug, available: false, problem });
    const available = await slugAvailable(base, slug);
    return json(available ? { slug, available } : { slug, available, problem: 'That name is taken. Try another one.' });
  }),

  route('POST', '/platform/signup', async ({ ctx: base, req }) => {
    assertSameOrigin(base, req);
    const settings = await getPlatformSettings(base);
    if (!settings.signupsOpen) throw new HttpError(403, 'signups_closed', SIGNUPS_SOON);
    // Without email nobody could prove their address, so nothing is created at all.
    if (!(await platformCanEmail(base))) throw new HttpError(503, 'signups_soon', SIGNUPS_SOON);
    await rateLimit(base, 'signup-ip', visitor(base), SIGNUPS_PER_VISITOR, HOUR_SEC);
    await rateLimit(base, 'signup-all', 'everyone', SIGNUPS_PER_HOUR, HOUR_SEC);

    const body = await readJson<Record<string, unknown>>(req);
    const errors = new FieldErrors();
    const name = cleanText(body.name, 80);
    if (name === '') errors.add('name', 'Tell us your name.');
    const email = typeof body.email === 'string' ? body.email.trim() : '';
    if (!isEmail(email) || email.length > 254) errors.add('email', 'That email address does not look right.');
    const password = typeof body.password === 'string' ? body.password : '';
    if (password.length < MIN_PASSWORD_LENGTH) errors.add('password', `Use at least ${MIN_PASSWORD_LENGTH} characters.`);
    else if (password.length > MAX_PASSWORD_LENGTH) errors.add('password', `Use at most ${MAX_PASSWORD_LENGTH} characters.`);
    const slug = normalizeSlug(body.slug);
    const problem = slugProblem(slug);
    if (problem) errors.add('slug', problem);
    const typedCode = typeof body.code === 'string' ? body.code.trim() : '';
    const free = typedCode !== '' && codeMatches(settings, typedCode);
    if (typedCode !== '' && !free) errors.add('code', 'That code is not right. Leave it empty to start a paid plan.');
    errors.throwIfAny();
    const timezone = isZone(body.timezone) ? (body.timezone as string) : null;

    const id = await claimAccountNames(base, slug, email);
    const now = base.now().toISOString();
    const account: Account = {
      id,
      slug,
      name,
      email,
      createdAt: now,
      verifiedAt: null,
      plan: free ? 'free_code' : 'pending',
      // Jimi approves every free account himself; a paid plan approves itself (billing.ts).
      approval: 'pending',
      planUpdatedAt: now,
      trees: 0,
    };
    if (!(await base.kv.setJSON(KEYS.account(id), account, { onlyIfNew: true })).modified) throw new Error('platform: a new account id was already in use');
    const passwordVersion = await seedAccount(base, account, { password, timezone });
    base.log('info', 'platform: a new account signed up', { account: id, plan: account.plan });

    const token = await issueVerifyToken(base, id);
    if (token) base.waitUntil(sendVerifyEmail(base, account, token));
    const response: SignupResponse = { slug, plan: account.plan, dashboardUrl: dashboardUrl(base, slug) };
    return signedInTo(await accountCtx(base, account), passwordVersion, response, 201);
  }),

  route('POST', '/platform/verify', async ({ ctx: base, req }) => {
    assertSameOrigin(base, req);
    await rateLimit(base, 'verify-ip', visitor(base), VERIFY_TRIES_PER_VISITOR, 10 * 60);
    const body = await readJson<{ slug?: unknown; t?: unknown }>(req);
    const ended = new HttpError(410, 'link_ended', 'This link has ended or was already used. Sign in to your dashboard to have a new one sent.');
    const found = typeof body.slug === 'string' ? await accountBySlug(base, body.slug) : null;
    if (!found || found === 'default') throw ended;
    if (found.verifiedAt) return json({ slug: found.slug, dashboardUrl: dashboardUrl(base, found.slug), already: true });
    const done = await consumeVerifyToken(base, found.id, typeof body.t === 'string' ? body.t : '');
    if (done === 'invalid') throw ended;
    base.log('info', 'platform: an account proved its email', { account: done.id });
    // A free account now waits for Jimi: he hears about it once.
    if (done.plan === 'free_code' && approvalOf(done) === 'pending') base.waitUntil(askJimiToApprove(base, done.id));
    const ctx = await accountCtx(base, done);
    const admin = await getAdminAuth(ctx);
    const answer = { slug: done.slug, dashboardUrl: dashboardUrl(base, done.slug) };
    return typeof admin?.passwordVersion === 'number' ? signedInTo(ctx, admin.passwordVersion, answer) : json(answer);
  }),

  // ───────────── an account's own plan ─────────────

  route('GET', '/account/plan', async ({ ctx: base, req }) => {
    const { account, ctx } = await signedInAccount(base, req);
    const fresh = account === 'default' ? 'default' : ((await getAccount(base, account.id)) ?? account);
    const [secrets, trees] = await Promise.all([getPlatformSecrets(base), getTreeTotals(ctx)]);
    return json(publicPlan(base, fresh, !!secrets.stripeSecretKey, trees.total));
  }),

  route('POST', '/account/checkout', async ({ ctx: base, req }) => {
    const { account, ctx } = await signedInAccount(base, req);
    if (account === 'default') throw new HttpError(400, 'never_billed', 'This account is never billed.');
    if (!account.verifiedAt) throw new HttpError(409, 'unverified', 'Please confirm your email first. The link is in your inbox.');
    if (account.plan === 'free_code' || account.plan === 'active') throw new HttpError(409, 'already_on_plan', 'Your plan is already running.');
    // The plan is still there, only its payment failed: a second Checkout would start a second subscription.
    if (account.plan === 'past_due') throw new HttpError(409, 'use_portal', 'Your plan is still running. Update your card under Manage billing.');
    const back = `${ctx.env.publicBaseUrl}/admin/plan`;
    return json({ url: await startCheckout(base, account, { success: `${back}?checkout=done`, cancel: `${back}?checkout=canceled` }) });
  }),

  route('POST', '/account/portal', async ({ ctx: base, req }) => {
    const { account, ctx } = await signedInAccount(base, req);
    if (account === 'default') throw new HttpError(400, 'never_billed', 'This account is never billed.');
    return json({ url: await openPortal(base, account, `${ctx.env.publicBaseUrl}/admin/plan`) });
  }),

  route('POST', '/account/verify/resend', async ({ ctx: base, req }) => {
    const { account } = await signedInAccount(base, req);
    if (account === 'default' || account.verifiedAt) return json({ ok: true, already: true });
    await rateLimit(base, 'verify-resend', account.id, RESENDS_PER_HOUR, HOUR_SEC);
    const token = await issueVerifyToken(base, account.id);
    if (token) base.waitUntil(sendVerifyEmail(base, account, token));
    return json({ ok: true });
  }),

  // ───────────── the Platform page (default account only) ─────────────

  route('GET', '/platform/admin', async ({ ctx: base, req }) => {
    await requirePlatformAdmin(base, req);
    const [settings, secrets] = await Promise.all([getPlatformSettings(base), getPlatformSecrets(base)]);
    return json(platformView(settings, secrets, stripeWebhookUrl(base)));
  }),

  route('PUT', '/platform/admin', async ({ ctx: base, req }) => {
    await requirePlatformAdmin(base, req);
    const body = await readJson<Record<string, unknown>>(req);
    const errors = new FieldErrors();
    const settings = await getPlatformSettings(base);
    const next = structuredClone(settings);
    const code = body.freeCode as { enabled?: unknown; code?: unknown } | undefined;
    if (code && typeof code === 'object') {
      if (typeof code.enabled === 'boolean') next.freeCode.enabled = code.enabled;
      if (code.code !== undefined) {
        const text = typeof code.code === 'string' ? code.code.trim() : '';
        if (!FREE_CODE.test(text)) errors.add('freeCode.code', 'Use 3 to 40 letters, numbers, hyphens or underscores.');
        else next.freeCode.code = text;
      }
    }
    if (typeof body.signupsOpen === 'boolean') next.signupsOpen = body.signupsOpen;

    const stripe = body.stripe as Record<string, unknown> | undefined;
    const stored = await getStoredPlatformSecrets(base);
    const secrets = { ...stored };
    let secretsChanged = false;
    if (stripe && typeof stripe === 'object') {
      const take = (field: 'secretKey' | 'webhookSecret' | 'priceId', key: 'stripeSecretKey' | 'stripeWebhookSecret' | 'stripePriceId', test: RegExp, message: string) => {
        if (stripe[field] === undefined) return;
        const value = typeof stripe[field] === 'string' ? (stripe[field] as string).trim() : '';
        if (value !== '' && !test.test(value)) return errors.add(`stripe.${field}`, message);
        secretsChanged = true;
        if (value === '') delete secrets[key];
        else secrets[key] = value;
      };
      take('secretKey', 'stripeSecretKey', STRIPE_KEY, 'A Stripe secret key starts with sk_live_ or sk_test_. Copy it again from Stripe.');
      take('webhookSecret', 'stripeWebhookSecret', WEBHOOK_SECRET, 'A webhook signing secret starts with whsec_. Copy it again from Stripe.');
      take('priceId', 'stripePriceId', PRICE_ID, 'A price id starts with price_. Leave it empty to use $9 a month.');
    }
    errors.throwIfAny();
    const saved = await savePlatformSettings(base, next);
    if (secretsChanged) await savePlatformSecrets(base, secrets);
    base.log('info', 'platform: settings saved', { freeCode: saved.freeCode.enabled, signupsOpen: saved.signupsOpen, stripeKeys: secretsChanged });
    return json(platformView(saved, await getPlatformSecrets(base), stripeWebhookUrl(base)));
  }),

  route('GET', '/platform/admin/accounts', async ({ ctx: base, req }) => {
    await requirePlatformAdmin(base, req);
    const accounts = await listAccounts(base);
    const { perAccount, ...trees } = await platformTrees(base, accounts);
    return json({ accounts: accounts.map((a) => toRow(base, a, perAccount[a.id] ?? 0)), trees });
  }),

  route('PUT', '/platform/admin/accounts/:id', async ({ ctx: base, req, params }) => {
    await requirePlatformAdmin(base, req);
    const body = await readJson<{ disabled?: unknown; approval?: unknown }>(req);
    const off = body.disabled;
    const approval = body.approval;
    const validApproval = approval === 'approved' || approval === 'rejected' || approval === 'pending';
    if ((off !== undefined && typeof off !== 'boolean') || (approval !== undefined && !validApproval) || (off === undefined && approval === undefined)) {
      throw new HttpError(422, 'invalid', 'Send { disabled: true | false } or { approval: "approved" | "rejected" | "pending" }.');
    }
    const at = base.now().toISOString();
    const saved = await updateAccount(base, params.id, (a) => {
      const next: Account = { ...a };
      if (typeof off === 'boolean') next.disabledAt = off ? (a.disabledAt ?? at) : null;
      if (validApproval && approvalOf(a) !== approval) {
        next.approval = approval as Account['approval'];
        next.approvalChangedAt = at;
      }
      return next;
    });
    if (!saved) throw new HttpError(404, 'not_found', 'That account does not exist.');
    if (typeof off === 'boolean') base.log('warn', off ? 'platform: an account was switched off' : 'platform: an account was switched on again', { account: saved.id });
    if (validApproval) base.log('warn', `platform: an account is now ${approval}`, { account: saved.id });
    if (approval === 'approved') base.waitUntil(tellOwnerApproved(base, saved.id));
    return json({ account: toRow(base, saved, (await getTreeTotals(await accountCtx(base, saved))).total) });
  }),

  // What a waiting account has put on its page, as text, for Jimi to read before he approves it.
  route('GET', '/platform/admin/accounts/:id/preview', async ({ ctx: base, req, params }) => {
    await requirePlatformAdmin(base, req);
    const account = await getAccount(base, params.id);
    if (!account) throw new HttpError(404, 'not_found', 'That account does not exist.');
    const tenant = await accountCtx(base, account);
    const [site, eventTypes] = await Promise.all([getSite(tenant), listEventTypes(tenant)]);
    return json({
      profile: { name: site.profile.name, headline: site.profile.headline, welcome: site.profile.welcome, links: site.profile.links ?? [] },
      eventTypes: eventTypes.map((e) => ({ title: e.title, description: e.description ?? '', active: e.active, slug: e.slug })),
      url: `${platformBaseUrl(base)}/${account.slug}`,
    });
  }),

  // ───────────── Stripe ─────────────

  route('POST', '/stripe/webhook', async ({ ctx: base, req }) => {
    const secrets = await getPlatformSecrets(base);
    // Not set up yet: Stripe keeps the event and tries again later.
    if (!secrets.stripeWebhookSecret) throw new HttpError(503, 'not_configured', 'Payments are not set up yet.');
    const raw = await readText(req, WEBHOOK_BODY_LIMIT);
    const check = verifyStripeSignature(raw, req.headers.get('stripe-signature'), secrets.stripeWebhookSecret, base.now().getTime());
    if (check !== 'ok') {
      base.log('warn', 'stripe: a webhook was turned away', { check });
      throw new HttpError(400, 'bad_signature', 'The signature of this request is not valid.');
    }
    const event = parseStripeEvent(raw);
    if (!event) throw new HttpError(400, 'invalid_event', 'This is not a Stripe event.');
    if (await eventSeen(base, event.id)) return json({ received: true, duplicate: true });
    const outcome = await applyStripeEvent(base, event);
    await markEventSeen(base, event, outcome);
    return json({ received: true, ...outcome });
  }),
];

/** For tests: the reference the default account goes by. */
export { DEFAULT_ACCOUNT_REF, accountOpenState };
