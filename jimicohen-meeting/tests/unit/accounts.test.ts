/**
 * Accounts, the pieces on their own: address rules, the free code, the store views that keep accounts apart,
 * the keys bound to an account, when pages are open, and Stripe's webhook signatures.
 */
import { describe, expect, it } from 'vitest';
import {
  accountOpenState,
  codeMatches,
  normalizeCode,
  normalizeSlug,
  RESERVED_SLUGS,
  slugProblem,
  type Account,
  type PlatformSettings,
} from '../../server/lib/accounts';
import { signStripePayload, verifyStripeSignature } from '../../server/lib/billing';
import { hmacHex, open, seal, signPayload, verifyPayload } from '../../server/lib/crypto';
import type { Ctx } from '../../server/lib/ctx';
import { accountPrefix, guardKV, memoryKV, PLATFORM_PREFIXES, prefixKV } from '../../server/lib/store';
import { SHORT_LINK_ALIASES, SHORT_LINK_NAMES } from '../../shared/shortLinks';
import { makeTestCtx } from '../helpers/ctx';

const NOW = Date.parse('2026-12-05T12:00:00.000Z');
const DAY = 86_400_000;

function account(over: Partial<Account> = {}): Account {
  return {
    id: 'acc_aaaaaaaaaaaaaaaa',
    slug: 'ada',
    name: 'Ada Lovelace',
    email: 'ada@example.com',
    createdAt: '2026-12-01T00:00:00.000Z',
    verifiedAt: '2026-12-01T00:05:00.000Z',
    plan: 'active',
    planUpdatedAt: '2026-12-01T00:10:00.000Z',
    trees: 0,
    approval: 'approved',
    ...over,
  };
}

describe('addresses (slugs)', () => {
  it('takes lower case letters, numbers and hyphens, 3 to 30 of them', () => {
    expect(slugProblem('ada')).toBeNull();
    expect(slugProblem('ada-lovelace-2')).toBeNull();
    expect(slugProblem('a'.repeat(30))).toBeNull();
    expect(slugProblem('ab')).toMatch(/at least 3/);
    expect(slugProblem('a'.repeat(31))).toMatch(/at most 30/);
    expect(slugProblem('Ada')).toMatch(/lower case/);
    expect(slugProblem('ada lovelace')).toMatch(/lower case/);
    expect(slugProblem('ada_l')).toMatch(/lower case/);
    expect(slugProblem('adé')).toMatch(/lower case/);
    expect(slugProblem('-ada')).toMatch(/Start and end/);
    expect(slugProblem('ada-')).toMatch(/Start and end/);
    expect(slugProblem('ada--l')).toMatch(/one hyphen/);
  });

  it('lower-cases and trims what was typed before checking it', () => {
    expect(normalizeSlug('  Ada-Lovelace ')).toBe('ada-lovelace');
    expect(normalizeSlug(42)).toBe('');
  });

  it('never gives out a reserved name, the short pages or a top-level folder of the site', () => {
    const named = ['meeting', 'meet', 'pod', 'jimi', 'ecochampions', 'admin', 'api', 'signup', 'login', 'pricing', 'about', 'terms', 'privacy', 'assets', 'brand', 'og', 'host', 'booking', 'www', 'app', 'help', 'support'];
    for (const name of [...named, ...SHORT_LINK_NAMES, ...Object.keys(SHORT_LINK_ALIASES), 'embed', 'favicon', 'stripe', 'platform', 'account']) {
      expect(RESERVED_SLUGS.has(name), name).toBe(true);
      expect(slugProblem(name), name).toMatch(name.length < 3 ? /at least 3/ : /taken/);
    }
  });
});

describe('the free code', () => {
  const on: PlatformSettings = { freeCode: { enabled: true, code: 'TREEGEN' }, signupsOpen: true };

  it('matches whatever the capitals and the spaces around it', () => {
    for (const typed of ['TREEGEN', 'treegen', 'Treegen', ' tReEgEn  ', '\tTREEGEN\n']) expect(codeMatches(on, typed), typed).toBe(true);
    expect(normalizeCode('  treegen ')).toBe('TREEGEN');
  });

  it('does not match anything else, an empty code, or a code that is switched off', () => {
    for (const typed of ['TREEGENS', 'TREE GEN', 'TREEGE', '', '   ', null, 7]) expect(codeMatches(on, typed), String(typed)).toBe(false);
    expect(codeMatches({ ...on, freeCode: { enabled: false, code: 'TREEGEN' } }, 'TREEGEN')).toBe(false);
    expect(codeMatches({ ...on, freeCode: { enabled: true, code: '' } }, '')).toBe(false);
  });

  it('follows a new code the owner sets, and the old one stops working', () => {
    const changed: PlatformSettings = { ...on, freeCode: { enabled: true, code: 'Forest-2027' } };
    expect(codeMatches(changed, 'forest-2027')).toBe(true);
    expect(codeMatches(changed, 'TREEGEN')).toBe(false);
  });
});

describe('the store as each account sees it', () => {
  it('keeps every account inside its own prefix, for reads, writes, lists and blobs', async () => {
    const root = memoryKV();
    const a = prefixKV(root, accountPrefix('acc_aaaaaaaaaaaaaaaa'));
    const b = prefixKV(root, accountPrefix('acc_bbbbbbbbbbbbbbbb'));
    await a.setJSON('site', { name: 'A' });
    await a.setJSON('bookings/bk_1', { id: 'bk_1' });
    await a.setBlob('assets/ast_1', new Uint8Array([1, 2, 3]), { contentType: 'image/png' });
    expect(await b.getJSON('site')).toBeNull();
    expect(await b.getJSON('bookings/bk_1')).toBeNull();
    expect(await b.getBlob('assets/ast_1')).toBeNull();
    expect(await b.list('')).toEqual([]);
    expect(await a.list('')).toEqual(['assets/ast_1', 'bookings/bk_1', 'site']);
    expect(await root.list('')).toEqual(['t/acc_aaaaaaaaaaaaaaaa/assets/ast_1', 't/acc_aaaaaaaaaaaaaaaa/bookings/bk_1', 't/acc_aaaaaaaaaaaaaaaa/site']);
    const pages: string[] = [];
    for await (const page of a.listPages!('bookings/')) pages.push(...page);
    expect(pages).toEqual(['bookings/bk_1']);
  });

  it('cannot name a key of another account, the registry or the default account', async () => {
    const root = memoryKV();
    await root.setJSON('site', { name: 'Jimi' });
    await root.setJSON('accounts/acc_bbbbbbbbbbbbbbbb', { id: 'x' });
    await root.setJSON('t/acc_bbbbbbbbbbbbbbbb/site', { name: 'B' });
    const a = prefixKV(root, accountPrefix('acc_aaaaaaaaaaaaaaaa'));
    for (const key of ['site', '../acc_bbbbbbbbbbbbbbbb/site', 't/acc_bbbbbbbbbbbbbbbb/site', 'accounts/acc_bbbbbbbbbbbbbbbb']) expect(await a.getJSON(key), key).toBeNull();
    await expect(a.getJSON('')).rejects.toThrow(/empty/);
    await expect(a.getJSON('/site')).rejects.toThrow(/start with/);
    // Whatever is written lands under the prefix.
    await a.setJSON('../acc_bbbbbbbbbbbbbbbb/site', { evil: true });
    expect(await root.getJSON('t/acc_bbbbbbbbbbbbbbbb/site')).toEqual({ name: 'B' });
    expect(() => prefixKV(root, 'site/')).toThrow();
    expect(() => accountPrefix('../x')).toThrow();
  });

  it("gives the default account its keys where they always were, and none of the platform's", async () => {
    const root = memoryKV();
    await root.setJSON('site', { name: 'Jimi' });
    await root.setJSON('t/acc_aaaaaaaaaaaaaaaa/site', { name: 'A' });
    await root.setJSON('accounts/acc_aaaaaaaaaaaaaaaa', { id: 'acc_aaaaaaaaaaaaaaaa' });
    await root.setJSON('platform/settings', {});
    await root.setJSON('stripe-events/evt_1', {});
    const jimi = guardKV(root);
    expect(await jimi.getJSON('site')).toEqual({ name: 'Jimi' });
    expect(await jimi.list('')).toEqual(['site']);
    for (const prefix of PLATFORM_PREFIXES) {
      await expect(jimi.getJSON(`${prefix}x`), prefix).rejects.toThrow(/belongs to the platform/);
      await expect(jimi.setJSON(`${prefix}x`, 1), prefix).rejects.toThrow(/belongs to the platform/);
      await expect(jimi.delete(`${prefix}x`), prefix).rejects.toThrow(/belongs to the platform/);
    }
    expect(await jimi.list('t')).toEqual([]);
  });
});

describe('keys bound to the account', () => {
  const ctxA = (): Ctx => ({ ...makeTestCtx(), account: { id: 'acc_aaaaaaaaaaaaaaaa', slug: 'ada' } });
  const ctxB = (): Ctx => ({ ...makeTestCtx(), account: { id: 'acc_bbbbbbbbbbbbbbbb', slug: 'bob' } });
  const ctxJimi = (): Ctx => makeTestCtx();

  it("makes a token, a sealed value or a MAC of one account worthless for another", () => {
    const token = signPayload(ctxA(), 'session', { v: 1 }, 60);
    expect(verifyPayload(ctxA(), 'session', token)).toEqual({ v: 1 });
    expect(verifyPayload(ctxB(), 'session', token)).toBeNull();
    expect(verifyPayload(ctxJimi(), 'session', token)).toBeNull();
    const sealed = seal(ctxA(), 'secrets', 'twilio token');
    expect(open(ctxA(), 'secrets', sealed)).toBe('twilio token');
    expect(open(ctxB(), 'secrets', sealed)).toBeNull();
    expect(hmacHex(ctxA(), 'manage', 'bk_1')).not.toBe(hmacHex(ctxB(), 'manage', 'bk_1'));
  });

  it("keeps the default account's keys as they always were, so its sessions and links stay valid", () => {
    const before = signPayload(makeTestCtx(), 'session', { v: 3 }, 60);
    expect(verifyPayload({ ...makeTestCtx(), account: { id: 'default', slug: 'jimi' } }, 'session', before)).toEqual({ v: 3 });
    expect(hmacHex({ ...makeTestCtx(), account: { id: 'default', slug: 'jimi' } }, 'manage', 'bk_1')).toBe(hmacHex(makeTestCtx(), 'manage', 'bk_1'));
  });
});

describe('when an account’s pages are open', () => {
  it('is always for the default account', () => {
    expect(accountOpenState('default', NOW)).toEqual({ open: true });
  });

  it('opens a verified account with a free code or a running plan', () => {
    expect(accountOpenState(account({ plan: 'free_code' }), NOW).open).toBe(true);
    expect(accountOpenState(account({ plan: 'active' }), NOW).open).toBe(true);
  });

  it('keeps a free account closed until Jimi approves it, and closes a rejected one', () => {
    expect(accountOpenState(account({ plan: 'free_code', approval: 'pending' }), NOW)).toEqual({ open: false, reason: 'awaiting_approval', message: 'This page is waiting for approval. Please check back soon.' });
    expect(accountOpenState(account({ plan: 'free_code', approval: undefined }), NOW)).toMatchObject({ open: false, reason: 'awaiting_approval' });
    expect(accountOpenState(account({ plan: 'active', approval: undefined }), NOW).open).toBe(true);
    expect(accountOpenState(account({ plan: 'active', approval: 'rejected' }), NOW)).toMatchObject({ open: false, reason: 'rejected', message: 'This booking page is switched off.' });
  });

  it('keeps it closed until the email is proven, also with a free code', () => {
    expect(accountOpenState(account({ plan: 'free_code', verifiedAt: null }), NOW)).toMatchObject({ open: false, reason: 'unverified' });
  });

  it('keeps a signed-up account without a plan closed', () => {
    expect(accountOpenState(account({ plan: 'pending' }), NOW)).toMatchObject({ open: false, reason: 'pending' });
  });

  it('gives a failed payment 7 days, then closes', () => {
    const since = (days: number) => new Date(NOW - days * DAY).toISOString();
    expect(accountOpenState(account({ plan: 'past_due', pastDueSince: since(1) }), NOW).open).toBe(true);
    expect(accountOpenState(account({ plan: 'past_due', pastDueSince: since(7) }), NOW).open).toBe(true);
    expect(accountOpenState(account({ plan: 'past_due', pastDueSince: since(7.01) }), NOW)).toMatchObject({ open: false, reason: 'past_due' });
  });

  it('closes a canceled plan and a switched off account, with plain words for visitors', () => {
    expect(accountOpenState(account({ plan: 'canceled' }), NOW)).toEqual({ open: false, reason: 'canceled', message: 'This booking page is closed.' });
    expect(accountOpenState(account({ plan: 'free_code', disabledAt: '2026-12-02T00:00:00.000Z' }), NOW)).toMatchObject({ open: false, reason: 'off' });
  });
});

describe("Stripe's webhook signature", () => {
  const secret = 'whsec_test_secret_123456';
  const payload = JSON.stringify({ id: 'evt_1', type: 'invoice.paid' });
  const t = Math.floor(NOW / 1000);

  it('accepts a good signature', () => {
    expect(verifyStripeSignature(payload, signStripePayload(payload, secret, t), secret, NOW)).toBe('ok');
    // Stripe sends one v1 per active secret while a secret is being rolled; any of them may match.
    const both = `t=${t},v1=${'0'.repeat(64)},${signStripePayload(payload, secret, t).split(',')[1]}`;
    expect(verifyStripeSignature(payload, both, secret, NOW)).toBe('ok');
  });

  it('refuses a signature over other bytes, with another secret, or none at all', () => {
    expect(verifyStripeSignature(`${payload} `, signStripePayload(payload, secret, t), secret, NOW)).toBe('mismatch');
    expect(verifyStripeSignature(payload, signStripePayload(payload, 'whsec_other', t), secret, NOW)).toBe('mismatch');
    expect(verifyStripeSignature(payload, null, secret, NOW)).toBe('missing');
    expect(verifyStripeSignature(payload, 'v1=abc', secret, NOW)).toBe('malformed');
    expect(verifyStripeSignature(payload, `t=${t},v0=${'a'.repeat(64)}`, secret, NOW)).toBe('malformed');
  });

  it('refuses a signature older (or newer) than five minutes', () => {
    expect(verifyStripeSignature(payload, signStripePayload(payload, secret, t - 300), secret, NOW)).toBe('ok');
    expect(verifyStripeSignature(payload, signStripePayload(payload, secret, t - 301), secret, NOW)).toBe('stale');
    expect(verifyStripeSignature(payload, signStripePayload(payload, secret, t + 301), secret, NOW)).toBe('stale');
  });
});
