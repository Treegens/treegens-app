// Findings of the live-infrastructure audit (2026-11-30), pinned down so they cannot come back:
//   live-infra-01       an operator needs two-step login, signed in to the app; never an API key
//   live-infra-missed-2 an organisation admin needs two-step login too
//   live-infra-missed-1 owners and admins hear it when the operator moves their account, or an organisation names
//                       a new owner or admin of it
//   live-infra-03/04/09/10  the headers every page and answer carries (HSTS, script and connect rules, COOP, CORP,
//                       X-Robots-Tag on private pages)
//   live-infra-11       the session cookie is __Host-ts_session over https, and the old name is read only for a while
//   live-infra-08       /security says what organisations and emergency access let operators and admins do
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { boot, Client, signUp, mailTo } from './helpers.ts';
import { totp, fromBase32, stepAt } from '../src/server/twostep.ts';

const OP = 'olive.operator@live.example';
process.env.OPERATOR_EMAILS = OP;
const { db } = await boot();
const PW = 'correct horse battery';
// The second step is asked for in this file, as on a live server (tests/helpers.ts leaves it out elsewhere).
process.env.STAFF_TWO_STEP = 'on';

const usedStep = new Map<string, number>();
let skew = 0;
const realNow = Date.now;
Date.now = () => realNow() + skew;
function code(secret: string): string {
  const last = usedStep.get(secret);
  if (last !== undefined && last >= stepAt()) skew += (last - stepAt() + 1) * 30_000;
  usedStep.set(secret, stepAt());
  return totp(fromBase32(secret));
}
async function switchOn(c: Client) {
  const s = await c.post('/me/two-step/setup', { password: PW });
  assert.equal(s.status, 200, JSON.stringify(s.data));
  const r = await c.post('/me/two-step/confirm', { code: code(s.data.secret) });
  assert.equal(r.status, 200, JSON.stringify(r.data));
}
const uid = (email: string) => db.get('SELECT id FROM users WHERE email=?', email).id as string;
const ownAccount = (email: string) => db.get("SELECT account_id FROM memberships WHERE user_id=? AND role='owner'", uid(email)).account_id as string;

let op: Client;

test('live-infra-01: an operator without two-step login reaches no operator page, and is told why', async () => {
  op = await signUp('Olive Operator', OP, '198.51.100.71');
  for (const path of ['/operator/queue', '/operator/orgs']) {
    const r = await op.get(path);
    assert.equal(r.status, 403, path);
    assert.equal(r.data.code, 'two_step_setup');
    assert.match(r.data.error, /two-step login/);
  }
  const me = (await op.get('/me')).data;
  assert.equal(me.operator, false);
  assert.equal(me.operator_needs_two_step, true);
  // Someone who is not listed still sees nothing at all.
  const other = await signUp('Pat Person', 'pat.person@live.example', '198.51.100.72');
  assert.equal((await other.get('/operator/queue')).status, 404);
  assert.equal((await other.get('/me')).data.operator_needs_two_step, false);
});

test('live-infra-01: with two-step login on, the operator gets in; an API key of the same login does not', async () => {
  await switchOn(op);
  assert.equal((await op.get('/operator/queue')).status, 200);
  assert.equal((await op.get('/operator/orgs')).status, 200);
  assert.equal((await op.get('/me')).data.operator, true);
  const key = `tsk_${crypto.randomBytes(18).toString('base64url')}`;
  db.run('INSERT INTO api_keys (id, account_id, user_id, name, prefix, key_hash, created_at, scope) VALUES (?,?,?,?,?,?,?,?)',
    'key_live01', ownAccount(OP), uid(OP), 'ops key', key.slice(0, 10), crypto.createHash('sha256').update(key).digest('hex'), new Date().toISOString(), 'admin');
  const viaKey = new Client();
  for (const path of ['/operator/queue', '/operator/orgs']) {
    const r = await viaKey.call('GET', path, undefined, { authorization: `Bearer ${key}` });
    assert.ok(r.status === 403 || r.status === 404, `${path} ${JSON.stringify(r.data)}`);
  }
});

test('live-infra-01: the test waiver for the second step never holds on a production server', async () => {
  const { staffTwoStepWaived } = await import('../src/server/routes-trust.ts');
  const was = { env: process.env.NODE_ENV, s: process.env.STAFF_TWO_STEP };
  try {
    process.env.STAFF_TWO_STEP = 'off';
    (process.env as any).NODE_ENV = 'production';
    assert.equal(staffTwoStepWaived(), false);
    (process.env as any).NODE_ENV = 'test';
    assert.equal(staffTwoStepWaived(), true);
  } finally {
    (process.env as any).NODE_ENV = was.env;
    process.env.STAFF_TWO_STEP = was.s;
  }
});

test('live-infra-missed-2 and missed-1: an organisation admin needs two-step login; owners hear of a move and of a new owner', async () => {
  const admin = await signUp('Ada Orgadmin', 'ada.orgadmin@live.example', '198.51.100.73');
  const owner = await signUp('Vera Victim', 'vera.victim@live.example', '198.51.100.74');
  await signUp('Nick Newowner', 'nick.newowner@live.example', '198.51.100.75');
  const made = await op.post('/operator/orgs', { name: 'Live Ministry', admin_email: 'ada.orgadmin@live.example' });
  assert.equal(made.status, 200, JSON.stringify(made.data));
  const orgId = made.data.org.id;
  const victim = ownAccount('vera.victim@live.example');

  const before = mailTo('vera.victim@live.example').length;
  const moved = await op.put(`/operator/accounts/${victim}/org`, { org_id: orgId });
  assert.equal(moved.status, 200, JSON.stringify(moved.data));
  const moveMail = mailTo('vera.victim@live.example').slice(before);
  assert.equal(moveMail.length, 1, 'the owner is emailed when the account is moved');
  assert.match(moveMail[0].subject, /is now part of Live Ministry/);
  assert.match(moveMail[0].html, /name its owners and admins/);

  // Without the second step the organisation admin opens nothing of the organisation.
  for (const [m, p, b] of [['GET', `/orgs/${orgId}`], ['POST', `/orgs/${orgId}/agencies/${victim}/people`, { email: 'nick.newowner@live.example', role: 'owner' }]] as const) {
    const r = await admin.call(m, p, b);
    assert.equal(r.status, 403, p);
    assert.equal(r.data.code, 'two_step_setup');
  }
  await switchOn(admin);
  assert.equal((await admin.get(`/orgs/${orgId}`)).status, 200);

  const n = mailTo('vera.victim@live.example').length;
  const named = await admin.post(`/orgs/${orgId}/agencies/${victim}/people`, { email: 'nick.newowner@live.example', role: 'owner' });
  assert.equal(named.status, 200, JSON.stringify(named.data));
  const told = mailTo('vera.victim@live.example').slice(n);
  assert.equal(told.length, 1, 'the existing owner is emailed when an organisation names a new owner');
  assert.match(told[0].subject, /Live Ministry invited an owner of/);
  assert.match(told[0].html, /nick\.newowner@live\.example/);
  assert.match(told[0].html, /security record/);

  // Taken out again: told again.
  const m = mailTo('vera.victim@live.example').length;
  assert.equal((await op.put(`/operator/accounts/${victim}/org`, { org_id: null })).status, 200);
  assert.match(mailTo('vera.victim@live.example').slice(m)[0].subject, /no longer part of Live Ministry/);
  void owner;
});

test('live-infra-03/04/09/10: the headers of every page and of the private ones', async () => {
  const cfg = (await import('../next.config.mjs')).default as any;
  const rules: { source: string; headers: { key: string; value: string }[]; has?: any; missing?: any }[] = await cfg.headers();
  const all = Object.fromEntries(rules.find((r) => r.source === '/:path*')!.headers.map((h) => [h.key, h.value]));
  // HSTS: two years, every subdomain.
  const hsts = /max-age=(\d+)/.exec(all['Strict-Transport-Security'] || '');
  assert.ok(hsts && Number(hsts[1]) >= 31536000, 'HSTS of at least a year');
  assert.match(all['Strict-Transport-Security'], /includeSubDomains/);
  assert.equal(all['Cross-Origin-Opener-Policy'], 'same-origin');
  assert.match(all['Permissions-Policy'], /microphone=\(\)/);
  assert.match(all['Permissions-Policy'], /geolocation=\(\)/);
  // The script rule: only this site's scripts, and a page talks only to this site.
  const csp = all['Content-Security-Policy'];
  const dir = (p: string, d: string) => (p.split(';').map((s) => s.trim()).find((s) => s.startsWith(`${d} `)) || '').split(/\s+/).slice(1);
  for (const d of ['script-src', 'connect-src', 'object-src', 'base-uri']) assert.ok(dir(csp, d).length, `${d} is set`);
  for (const d of ['script-src', 'connect-src']) for (const v of dir(csp, d)) assert.ok(!/^(\*|https?:|https?:\/\/)/.test(v), `${d} names no outside host: ${v}`);
  assert.deepEqual(dir(csp, 'object-src'), ["'none'"]);
  // Every page that sets its own frame rule repeats all of it: in next.config.mjs and in src/proxy.ts.
  for (const r of rules.filter((x) => x.source.startsWith('/agree')))
    for (const h of r.headers.filter((x) => x.key === 'Content-Security-Policy')) assert.ok(h.value.endsWith(csp), r.source);
  const proxy = fs.readFileSync(new URL('../src/proxy.ts', import.meta.url), 'utf8');
  assert.equal(/const BASE_POLICY = "([^"]+)"/.exec(proxy)?.[1], csp, 'src/proxy.ts sends the same rules');
  // API answers are not for other sites' pages; the public part, read by customers' websites, is left out.
  const corp = rules.find((r) => r.headers.some((h) => h.key === 'Cross-Origin-Resource-Policy'))!;
  const re = new RegExp(`^${corp.source.replace('/:path(', '/(')}$`);
  assert.ok(re.test('/api/envelopes/env_1/pdf') && re.test('/api/me'));
  assert.ok(!re.test('/api/public/agree/x/terms'));
  // Every path robots.txt keeps crawlers out of also says so in a header, for crawlers that never read robots.txt.
  const robots = (await import('../src/app/robots.ts')).default();
  const disallowed: string[] = (robots.rules as any)[0].disallow;
  const tagged = rules.filter((r) => r.headers.some((h) => h.key === 'X-Robots-Tag' && /noindex/.test(h.value) && /noarchive/.test(h.value))).map((r) => r.source);
  for (const p of disallowed) assert.ok(tagged.some((s) => s === p || s === `${p.replace(/\/$/, '')}/:path*`), `X-Robots-Tag on ${p}`);
});

test('live-infra-11: the session cookie is __Host- over https; the old name is read until the cut-off only', async () => {
  const { cookie, readCookie, SESSION_COOKIE, OLD_SESSION_COOKIE_UNTIL } = await import('../src/server/auth.ts');
  const set = cookie(SESSION_COOKIE, 'abc', 60, true);
  assert.match(set, /^__Host-ts_session=abc; Path=\/; HttpOnly; SameSite=Lax; Max-Age=60; Secure$/);
  assert.doesNotMatch(set, /Domain=/i);
  assert.match(cookie(SESSION_COOKIE, 'abc', 60, false), /^ts_session=abc;/);
  const req = (cookies: string, proto = 'https') => new Request('http://growsigning.test/api/me', { headers: { cookie: cookies, 'x-forwarded-proto': proto } });
  // The __Host- cookie wins over one of the old name that another host under the domain may have planted.
  assert.equal(readCookie(req('ts_session=planted; __Host-ts_session=mine'), SESSION_COOKIE), 'mine');
  const was = Date.now;
  try {
    Date.now = () => Date.parse(OLD_SESSION_COOKIE_UNTIL) - 1000;
    assert.equal(readCookie(req('ts_session=old'), SESSION_COOKIE), 'old', 'a browser signed in before the rename stays signed in');
    Date.now = () => Date.parse(OLD_SESSION_COOKIE_UNTIL) + 1000;
    assert.equal(readCookie(req('ts_session=old'), SESSION_COOKIE), null, 'after the cut-off only the __Host- cookie counts over https');
    assert.equal(readCookie(req('ts_session=old', 'http'), SESSION_COOKIE), 'old', 'plain http keeps the old name');
  } finally {
    Date.now = was;
  }
});

test('live-infra-08: /security says what organisations let operators and organisation admins do', async () => {
  const { WHO_CAN_SEE } = await import('../src/lib/policy.ts');
  const ops = WHO_CAN_SEE.find((w) => /run this server/.test(w.who))!.what;
  assert.match(ops, /two-step login/);
  assert.match(ops, /emergency access/);
  assert.match(ops, /name new owners or admins/);
  assert.match(ops, /emailed when it is moved, when someone is named, and when a document is opened/);
  assert.ok(!/—/.test(ops));
});

test('docs/security-vs-docusign.md exists, has its sections and no em dash', () => {
  const doc = fs.readFileSync(new URL('../docs/security-vs-docusign.md', import.meta.url), 'utf8');
  for (const h of ['As good or better', 'The same', 'Where DocuSign is ahead', 'What software cannot match']) assert.ok(doc.includes(h), h);
  for (const w of ['SOC 2', 'ISO 27001', 'penetration test', 'uptime', 'docusign.com/trust']) assert.ok(doc.includes(w), w);
  assert.ok(!/—/.test(doc), 'no em dash');
});
