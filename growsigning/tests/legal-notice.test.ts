// The terms, the data processing agreement and the privacy notice reach every account (src/server/legalnotice.ts,
// createLogin in src/server/routes-account.ts): a new login agrees at sign-up and the version is kept with it and its
// workspace; the owners of older accounts are emailed, once per version; a planned sub-processor is announced; and
// a sub-processor switched on without notice is told to the operators. Nothing happens without LEGAL_PAGES=on.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { boot, Client, mailTo, type Server } from './helpers.ts';
import { legalVersion, EXISTING_ACCOUNT_DAYS } from '../src/lib/legal.ts';

let db: Server['db'];
let legal: typeof import('../src/server/legalnotice.ts');
const PW = 'correct horse battery';
const LIVE = {
  OPERATOR_NAME: 'Example Operator Inc., Delaware, USA', SUPPORT_EMAIL: 'help@example.org', OPERATOR_EMAILS: 'ops@example.org',
  DATA_HOST: 'Example Host Inc.', DATA_REGION: 'Frankfurt, Germany', DATA_BACKUPS: 'Daily, kept 7 days.',
};

let n = 0;
async function signUp(name: string) {
  const c = new Client();
  c.ip = `198.51.100.${++n}`;
  const email = `${name.toLowerCase()}${n}@legal.example`;
  const r = await c.post('/auth/signup', { name: `${name} Tester`, email, password: PW });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const u = db.get('SELECT * FROM users WHERE email=?', email);
  return { c, email, user: u, account: db.get('SELECT * FROM accounts WHERE id=?', u.last_account_id) };
}

before(async () => {
  const s = await boot();
  db = s.db;
  legal = await import('../src/server/legalnotice.ts');
});

test('without LEGAL_PAGES nothing is recorded and nobody is emailed', async () => {
  delete process.env.LEGAL_PAGES;
  const a = await signUp('Off');
  assert.equal(a.user.legal_accepted, null);
  assert.equal(a.account.legal_version, null);
  assert.deepEqual(await legal.legalTick(), { emailed: 0, unannounced: [] });
  assert.ok(!mailTo(a.email).some((m: any) => /terms/i.test(m.subject)));
});

test('with LEGAL_PAGES=on a new login agrees at sign-up: the version is kept with the login and its workspace', async () => {
  Object.assign(process.env, LIVE, { LEGAL_PAGES: 'on' });
  const a = await signUp('New');
  const v = legalVersion();
  assert.equal(a.user.legal_accepted, v);
  assert.ok(a.user.legal_accepted_at);
  assert.deepEqual([a.account.legal_version, a.account.legal_how, a.account.legal_by], [v, 'accepted', a.user.id]);
});

test('owners of accounts opened before are emailed once, with the day the documents apply from', async () => {
  // The account from the first test was opened before the pages were published.
  const old = db.get("SELECT a.id, u.email FROM accounts a JOIN memberships m ON m.account_id=a.id AND m.role='owner' JOIN users u ON u.id=m.user_id WHERE u.email LIKE 'off%'");
  let total = 0;
  for (let i = 0; i < 20; i++) {
    const r = await legal.legalTick();
    total += r.emailed;
    if (!r.emailed) break;
  }
  assert.ok(total >= 1);
  const mails = mailTo(old.email).filter((m: any) => m.subject === 'Our terms and data processing agreement');
  assert.equal(mails.length, 1);
  assert.match(mails[0].html, new RegExp(`They apply to your account from \\d{1,2} \\w+ \\d{4}\\. If you keep using GrowSigning after that day, you agree to them\\.`));
  assert.match(mails[0].html, /\/legal/);
  const acc = db.get('SELECT * FROM accounts WHERE id=?', old.id);
  assert.deepEqual([acc.legal_version, acc.legal_how], [legalVersion(), 'emailed']);
  assert.equal(EXISTING_ACCOUNT_DAYS, 30);
  // The account that agreed at sign-up is not emailed, and a second run sends nothing again.
  const fresh = db.get("SELECT u.email FROM users u WHERE u.email LIKE 'new%'");
  assert.equal(mailTo(fresh.email).filter((m: any) => /terms/i.test(m.subject)).length, 0);
  assert.equal((await legal.legalTick()).emailed, 0);
});

test('a planned sub-processor is announced to every owner, as a change', async () => {
  process.env.SUBPROCESSORS_PLANNED = '2027-03-01 Example Texts Inc., United States: text messages';
  let total = 0;
  for (let i = 0; i < 20; i++) {
    const r = await legal.legalTick();
    total += r.emailed;
    if (!r.emailed) break;
  }
  assert.ok(total >= 2);
  const fresh = db.get("SELECT u.email FROM users u WHERE u.email LIKE 'new%'");
  const m = mailTo(fresh.email).find((x: any) => x.subject === 'Changes to our terms and data processing agreement');
  assert.ok(m);
  assert.match(m.html, /Planned: Example Texts Inc\., United States: text messages, from 1 March 2027\./);
  assert.ok(db.get("SELECT 1 x FROM legal_state WHERE key LIKE 'planned:%'"));
});

test('a sub-processor switched on without notice is told to the operators, and owners are emailed of the change', async () => {
  const before = mailTo('ops@example.org').length;
  // Mail is switched on: a new sub-processor of documents that nobody announced.
  Object.assign(process.env, { SMTP_URL: 'smtp://user:pass@127.0.0.1:1', MAIL_PROVIDER_NAME: 'Unannounced Mail Inc.', MAIL_PROVIDER_COUNTRY: 'United States' });
  try {
    const r = await legal.legalTick();
    assert.equal(r.unannounced.length, 1);
    assert.match(r.unannounced[0], /^Unannounced Mail Inc\. \(United States\)/);
    const ops = mailTo('ops@example.org').slice(before);
    assert.ok(ops.some((m: any) => m.subject === 'A sub-processor was switched on without notice to customers'));
    // Said once: the next run knows the new list.
    assert.equal((await legal.legalTick()).unannounced.length, 0);
  } finally {
    for (const k of ['SMTP_URL', 'MAIL_PROVIDER_NAME', 'MAIL_PROVIDER_COUNTRY', 'SUBPROCESSORS_PLANNED', 'LEGAL_PAGES']) delete process.env[k];
  }
});

test('a sub-processor announced long enough before is no surprise', async () => {
  Object.assign(process.env, { LEGAL_PAGES: 'on', SUBPROCESSORS_PLANNED: '2026-01-01 Announced Texts Inc., United States: text messages' });
  try {
    await legal.legalTick();
    // Announced 31 days ago.
    db.run("UPDATE legal_state SET at=? WHERE key LIKE 'planned:%Announced Texts%'", new Date(Date.now() - 31 * 864e5).toISOString());
    Object.assign(process.env, { SMS_WEBHOOK_URL: 'https://texts.example.org/send', SMS_PROVIDER_NAME: 'Announced Texts Inc.', SMS_PROVIDER_COUNTRY: 'United States' });
    const r = await legal.legalTick();
    assert.deepEqual(r.unannounced, []);
  } finally {
    for (const k of ['SMS_WEBHOOK_URL', 'SMS_PROVIDER_NAME', 'SMS_PROVIDER_COUNTRY', 'SUBPROCESSORS_PLANNED', 'LEGAL_PAGES']) delete process.env[k];
  }
});
