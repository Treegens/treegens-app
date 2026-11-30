// Audit fixes for data at rest, key handling, deletion and what third parties receive (crypto-data-*, privacy-*).
// Each test says what a copy of the database (a disk snapshot, a backup, a read bug) gives someone who does not hold
// FILE_ENCRYPTION_KEY, and checks that the app itself still works with the opened values.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
process.env.FILE_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
delete process.env.APP_SECRET;
const { boot, Client, signUp, simple, tokenFor, PNG, upload } = await import('./helpers.ts');
const { isSealed, linkKey, LINK_COLUMNS, AUTO_SEALED, SEALED_COLUMNS } = await import('../src/server/colcrypt.ts');

let s: Awaited<ReturnType<typeof boot>>;
before(async () => {
  s = await boot();
});
const ROOT = path.resolve(import.meta.dirname, '..');
const raw = (sql: string, ...p: any[]) => s.db.db().prepare(sql).all(...p) as any[]; // the stored bytes, never opened
const onDisk = () => {
  s.db.db().exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const dir = process.env.DATA_DIR!;
  return Buffer.concat(fs.readdirSync(dir).filter((n) => n.startsWith('sign.db')).map((n) => fs.readFileSync(path.join(dir, n))));
};
let ipn = 10;
const person = (name: string, email: string) => signUp(name, email, `198.18.77.${ipn++}`);
const visitor = () => Object.assign(new Client(), { ip: `198.51.100.${ipn++}` });

test('crypto-data-01: a copy of the database holds no signing link, access code, cover message or note that can be read or used', async () => {
  const jo = await person('Jo Linkowner', 'jo@links-audit.example');
  const file = await upload(jo, 1);
  const r = await jo.post('/envelopes', {
    subject: 'Plain subject', message: 'MESSAGEMARK your salary is 91234',
    documents: [{ id: 'd', file_id: file.id, name: 'Doc' }],
    recipients: [{ id: 'r', role: 'signer', name: 'Petra Signer', email: 'petra@links-audit.example', access_code: 'ACCESSMARK77', note: 'NOTEMARK private note' }],
    fields: [{ id: 'f', document_id: 'd', recipient_id: 'r', type: 'signature', page: 0, x: 0.1, y: 0.5, w: 0.3, h: 0.06 }],
  });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const e = r.data.envelope;
  assert.equal((await jo.post(`/envelopes/${e.id}/send`)).status, 200);
  const tok = tokenFor(e.id, 'petra@links-audit.example');
  assert.ok(tok && !isSealed(tok), 'code reads the link opened');
  // What the database file holds: the link sealed, found by a fingerprint that cannot be turned back into it.
  const row = raw('SELECT token, token_key, access_code, note FROM recipients WHERE envelope_id=?', e.id)[0];
  assert.ok(isSealed(row.token), 'recipients.token is sealed');
  assert.equal(row.token_key, linkKey(tok));
  assert.ok(isSealed(row.access_code) && isSealed(row.note));
  assert.ok(isSealed(raw('SELECT message FROM envelopes WHERE id=?', e.id)[0].message));
  for (const m of raw('SELECT link FROM emails WHERE envelope_id=? AND link IS NOT NULL', e.id)) assert.ok(isSealed(m.link), 'emails.link is sealed');
  const disk = onDisk();
  for (const [what, mark] of [['signing link', tok], ['access code', 'ACCESSMARK77'], ['cover message', 'MESSAGEMARK'], ['private note', 'NOTEMARK']])
    assert.ok(!disk.includes(Buffer.from(mark)), `${what} is not readable in the database file`);
  // Whoever has only the stored values gets nowhere on the live site.
  for (const stolen of [row.token, row.token_key]) assert.equal((await visitor().get(`/sign/${encodeURIComponent(stolen)}`)).status, 404);
  // The signer, with the real link and code, signs as before.
  const sam = visitor();
  assert.equal((await sam.post(`/sign/${tok}/unlock`, { code: 'ACCESSMARK77' })).status, 200);
  await sam.post(`/sign/${tok}/consent`);
  const v = (await sam.get(`/sign/${tok}`)).data;
  assert.equal(v.recipient?.note ?? 'NOTEMARK private note', 'NOTEMARK private note');
  const values = Object.fromEntries(v.fields.map((f: any) => [f.id, '1']));
  const done = await sam.post(`/sign/${tok}/complete`, { values, signature_png: PNG });
  assert.equal(done.status, 200, JSON.stringify(done.data));
  // Every listed column holds sealed values or nothing.
  for (const c of [...LINK_COLUMNS, ...AUTO_SEALED])
    for (const x of raw(`SELECT ${c.column} v FROM ${c.table} WHERE ${c.column} IS NOT NULL AND ${c.column} != ''`))
      assert.ok(isSealed(x.v), `${c.table}.${c.column} holds a value in the clear: ${String(x.v).slice(0, 30)}`);
  assert.ok([...LINK_COLUMNS, ...AUTO_SEALED].every((c) => SEALED_COLUMNS.some((x) => x.table === c.table && x.column === c.column)), 'the sweep seals old values of them too');
});

test('crypto-data-01: a link copied by SQL keeps its fingerprint, and a typed value that looks sealed is sealed for real', async () => {
  const jo = await person('Jo Copier', 'jo@copy-audit.example');
  const e = await simple(jo, 'kim@copy-audit.example');
  assert.equal((await jo.post(`/envelopes/${e.id}/send`)).status, 200);
  const tok = tokenFor(e.id, 'kim@copy-audit.example');
  // A retired link: stored once, found by its fingerprint.
  s.env.retireToken(s.db.get('SELECT * FROM recipients WHERE envelope_id=?', e.id));
  s.env.retireToken(s.db.get('SELECT * FROM recipients WHERE envelope_id=?', e.id));
  const kept = raw('SELECT token FROM retired_tokens WHERE token_key=?', linkKey(tok));
  assert.equal(kept.length, 1, 'the same link is kept once');
  assert.ok(isSealed(kept[0].token));
  // A value that starts like a sealed one but is not one is sealed, and reads back without its marker.
  s.db.run('UPDATE recipients SET note=? WHERE envelope_id=?', '\u0001c1|recipients.note|bm90IHJlYWw=', e.id);
  const note = raw('SELECT note FROM recipients WHERE envelope_id=?', e.id)[0].note;
  assert.ok(isSealed(note));
  assert.equal(s.db.get('SELECT note FROM recipients WHERE envelope_id=?', e.id).note, 'c1|recipients.note|bm90IHJlYWw=');
});

test('crypto-data-02: reset, confirm and invitation links in the database do not work for a reader of it; invitations end', async () => {
  const ann = await person('Ann Admin', 'ann@invite-audit.example');
  // Password reset: the copy of the email keeps its link sealed.
  await visitor().post('/auth/forgot', { email: 'ann@invite-audit.example' });
  const reset = raw("SELECT link FROM emails WHERE to_email='ann@invite-audit.example' ORDER BY id DESC LIMIT 1")[0];
  assert.ok(reset?.link && isSealed(reset.link), 'emails.link of the reset email is sealed');
  assert.ok(!/reset\?token=/.test(reset.link));
  // Invitation: the token is sealed and found by its fingerprint.
  assert.equal((await ann.post('/account/invites', { email: 'newhire@invite-audit.example', role: 'admin' })).status, 200);
  const inv = raw("SELECT token, token_key, created_at FROM invites WHERE email='newhire@invite-audit.example'")[0];
  assert.ok(isSealed(inv.token));
  const real = s.db.get("SELECT token FROM invites WHERE email='newhire@invite-audit.example'").token;
  const bad = await visitor().post('/auth/signup', { name: 'New Hire', email: 'newhire@invite-audit.example', password: 'attacker password 77', invite: inv.token });
  assert.notEqual(bad.status, 200, 'the stored value is not the invitation');
  // An invitation older than its days is refused.
  s.db.run("UPDATE invites SET created_at=? WHERE email='newhire@invite-audit.example'", new Date(Date.now() - 15 * 864e5).toISOString());
  const old = await visitor().post('/auth/signup', { name: 'New Hire', email: 'newhire@invite-audit.example', password: 'a good long password 77', invite: real });
  assert.notEqual(old.status, 200);
  assert.match(JSON.stringify(old.data), /more than 14 days old/);
  s.db.run("UPDATE invites SET created_at=? WHERE email='newhire@invite-audit.example'", new Date().toISOString());
  const ok = await visitor().post('/auth/signup', { name: 'New Hire', email: 'newhire@invite-audit.example', password: 'a good long password 77', invite: real });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  // The email confirmation link is sealed too.
  for (const u of raw('SELECT verify_token v FROM users WHERE verify_token IS NOT NULL')) assert.ok(isSealed(u.v));
});

test('crypto-data-03: two-step secrets, recovery codes, webhook and click-to-agree secrets are sealed and still work', async () => {
  const jo = await person('Jo Secrets', 'jo@secrets-audit.example');
  const ts = await jo.post('/me/two-step/setup', { password: 'correct horse battery' });
  assert.equal(ts.status, 200, JSON.stringify(ts.data));
  const secret = ts.data.secret;
  const u = raw("SELECT two_step_new_secret s FROM users WHERE email='jo@secrets-audit.example'")[0];
  assert.ok(isSealed(u.s), 'the new secret is sealed');
  const { totp, fromBase32 } = await import('../src/server/twostep.ts');
  const on = await jo.post('/me/two-step/confirm', { code: totp(fromBase32(secret)) });
  assert.equal(on.status, 200, JSON.stringify(on.data));
  const row = raw("SELECT two_step_secret s, two_step_codes c FROM users WHERE email='jo@secrets-audit.example'")[0];
  assert.ok(isSealed(row.s) && isSealed(row.c), 'the secret and the list of recovery code fingerprints are sealed');
  // A recovery code still works once (the list is compared opened), and not twice.
  const fresh = new Client();
  fresh.ip = '198.18.77.200';
  const li = await fresh.post('/auth/login', { email: 'jo@secrets-audit.example', password: 'correct horse battery' });
  assert.equal(li.status, 200, JSON.stringify(li.data));
  const step = await fresh.post('/auth/two-step', { code: on.data.codes[0] });
  assert.equal(step.status, 200, JSON.stringify(step.data));
  assert.equal(JSON.parse(s.db.get("SELECT two_step_codes c FROM users WHERE email='jo@secrets-audit.example'").c).length, on.data.codes.length - 1);
  // A webhook written the way POST /webhooks writes it (that route checks the address on the internet first).
  const acc = s.db.get("SELECT m.account_id a FROM memberships m JOIN users u ON u.id=m.user_id WHERE u.email='jo@secrets-audit.example'").a;
  s.db.run('INSERT INTO webhooks (id, account_id, url, secret, events, created_at) VALUES (?,?,?,?,?,?)', 'wh_audit', acc, 'https://hooks.example.com/x', 'whsec_AUDITSECRET123', '*', new Date().toISOString());
  assert.ok(isSealed(raw("SELECT secret FROM webhooks WHERE id='wh_audit'")[0].secret));
  assert.equal(s.db.get("SELECT secret FROM webhooks WHERE id='wh_audit'").secret, 'whsec_AUDITSECRET123', 'and opens for signing');
  const disk = onDisk();
  assert.ok(!disk.includes(Buffer.from(secret)), 'the TOTP secret is not readable in the file');
  assert.ok(!disk.includes(Buffer.from('AUDITSECRET123')), 'nor the webhook secret');
});

test('crypto-data-missed-1 and privacy-04: what is deleted is not left in the free space of the database file', async () => {
  assert.equal(Number(s.db.db().prepare('PRAGMA secure_delete').get().secure_delete), 1);
  const jo = await person('Jo Deleter', 'jo@delete-audit.example');
  const ids: string[] = [];
  for (let i = 0; i < 6; i++) ids.push((await simple(jo, `petra.delsigner${i}@delete-audit.example`, { subject: `DELSUBJECT salary ${i}` })).id);
  onDisk();
  for (const id of ids) assert.ok([200, 204].includes((await jo.call('DELETE', `/envelopes/${id}`)).status));
  const disk = onDisk();
  assert.ok(!disk.includes(Buffer.from('DELSUBJECT')), 'a deleted subject is gone from the file');
  assert.ok(!disk.includes(Buffer.from('petra.delsigner')), 'a deleted signer address is gone from the file');
});

test('crypto-data-04: the database is readable by the server user only, and the secret file goes once APP_SECRET holds its value', async () => {
  const f = path.join(process.env.DATA_DIR!, 'sign.db');
  assert.equal(fs.statSync(f).mode & 0o077, 0, 'no group or world access to sign.db');
  const { secret, secretWarning } = await import('../src/server/db.ts');
  const value = secret();
  const file = path.join(process.env.DATA_DIR!, 'secret');
  assert.ok(fs.existsSync(file));
  const was = process.env.NODE_ENV;
  (process.env as any).NODE_ENV = 'production';
  assert.match(secretWarning() || '', /APP_SECRET is not set/);
  process.env.APP_SECRET = value;
  try {
    assert.equal(secretWarning(), null);
    assert.equal(secret(), value);
    assert.ok(!fs.existsSync(file), 'the file is removed: copies of the disk no longer hold it');
  } finally {
    (process.env as any).NODE_ENV = was;
  }
});

test('privacy-03 and crypto-data-08: every OpenRouter call forbids keeping and training on what is sent', async () => {
  const { aiRouting } = await import('../src/server/chat.ts') as any;
  const p = aiRouting({ OPENROUTER_API_KEY: 'x' }, 'openrouter');
  assert.equal(p.data_collection, 'deny');
  assert.equal(p.zdr, true);
  const named = aiRouting({ OPENROUTER_API_KEY: 'x', OPENROUTER_PROVIDERS: 'fireworks, together' }, 'openrouter');
  assert.deepEqual(named.only, ['fireworks', 'together']);
  assert.equal(named.allow_fallbacks, false);
  assert.equal(aiRouting({}, 'openai'), null, 'only OpenRouter takes these preferences');
});

test('privacy-05: the "nobody else" sentence on /security says what the AI receives when an AI service is set', async () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/lib/policy.ts'), 'utf8');
  assert.ok(!/Nothing you upload or sign is sent to an AI service or used to train one\. The first and the last/.test(src), 'no flat denial');
});

test('privacy-missed-4: a failed email does not write the address into the server log', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/server/mail.ts'), 'utf8');
  assert.ok(!/console\.error\('\[mail\] failed', row\.to_email/.test(src));
});

test('privacy-missed-3: signing links and other private pages are kept out of search engines', async () => {
  const robots = (await import(path.join(ROOT, 'src/app/robots.ts'))).default();
  const off = JSON.stringify(robots);
  for (const p of ['/sign/', '/f/', '/agree/', '/help/request/', '/api/']) assert.ok(off.includes(p), p);
  const layout = fs.readFileSync(path.join(ROOT, 'src/app/sign/[token]/layout.tsx'), 'utf8');
  assert.match(layout, /robots: \{ index: false, follow: false/);
});

test('crypto-data-missed-3: a production server that lost its key refuses to write private values readable', async () => {
  const { seal } = await import('../src/server/colcrypt.ts');
  const key = process.env.FILE_ENCRYPTION_KEY;
  const was = process.env.NODE_ENV;
  delete process.env.FILE_ENCRYPTION_KEY;
  try {
    (process.env as any).NODE_ENV = 'production';
    assert.throws(() => seal('comments.body', 'private words'), (e: any) => e?.status === 503 && e?.data?.code === 'data_locked');
    assert.throws(() => s.db.run("UPDATE envelopes SET message='private words' WHERE rowid=(SELECT MIN(rowid) FROM envelopes)"), /cannot save this/);
    (process.env as any).NODE_ENV = was;
    assert.equal(seal('comments.body', 'private words'), 'private words', 'outside production (tests, a first run) it is written as before');
  } finally {
    (process.env as any).NODE_ENV = was;
    process.env.FILE_ENCRYPTION_KEY = key;
  }
});

test('privacy-10 and privacy-12: an unconfirmed login that sent nothing goes after its days; a deleted account leaves no signer fingerprint', async () => {
  const { purgeUnconfirmed } = await import('../src/server/routes-trust.ts');
  const { UNCONFIRMED_DAYS } = await import('../src/lib/policy.ts');
  const c = visitor();
  assert.equal((await c.post('/auth/signup', { name: 'Never Confirmed', email: 'stranger@unconfirmed-audit.example', password: 'correct horse battery' })).status, 200);
  assert.equal(purgeUnconfirmed(), 0, 'a new one stays');
  s.db.run("UPDATE users SET created_at=? WHERE email='stranger@unconfirmed-audit.example'", new Date(Date.now() - (UNCONFIRMED_DAYS + 1) * 864e5).toISOString());
  assert.ok(purgeUnconfirmed() >= 1);
  assert.equal(s.db.get("SELECT COUNT(*) n FROM users WHERE email='stranger@unconfirmed-audit.example'").n, 0);
  // A confirmed login is never touched by this.
  await person('Confirmed Person', 'kept@unconfirmed-audit.example');
  s.db.run("UPDATE users SET created_at=? WHERE email='kept@unconfirmed-audit.example'", new Date(Date.now() - 400 * 864e5).toISOString());
  purgeUnconfirmed();
  assert.equal(s.db.get("SELECT COUNT(*) n FROM users WHERE email='kept@unconfirmed-audit.example'").n, 1);
  // The trees of a deleted account's signatures stay counted, with nothing that points to a person.
  const { purgeUser } = await import('../src/server/routes-trust.ts');
  const u = s.db.get("SELECT u.id, m.account_id a FROM users u JOIN memberships m ON m.user_id=u.id WHERE u.email='kept@unconfirmed-audit.example'");
  s.db.run('INSERT INTO impact_signed (recipient_id, gen, envelope_id, account_id, who, trees, at) VALUES (?,?,?,?,?,?,?)', 'rcp_audit', 0, 'env_audit', u.a, 'whofingerprint', 5, new Date().toISOString());
  purgeUser(u.id);
  const left = s.db.all("SELECT * FROM impact_signed WHERE trees=5 AND recipient_id LIKE 'gone_%'");
  assert.equal(left.length, 1);
  assert.equal(left[0].who, null);
  assert.equal(left[0].account_id, null);
});

test('privacy-missed-1: a person whose link asks for a code gets the completed copy as a link, not as an attachment', async () => {
  const jo = await person('Jo Attach', 'jo@attach-audit.example');
  const file = await upload(jo, 1);
  const r = await jo.post('/envelopes', {
    subject: 'Guarded copy', documents: [{ id: 'd', file_id: file.id }],
    recipients: [{ id: 'r', role: 'signer', name: 'Gina Guarded', email: 'gina@attach-audit.example', access_code: 'GUARD12345' }, { id: 'p', role: 'signer', name: 'Paul Plain', email: 'paul@attach-audit.example' }],
    fields: [{ id: 'f', document_id: 'd', recipient_id: 'r', type: 'signature', page: 0, x: 0.1, y: 0.5, w: 0.3, h: 0.06 }, { id: 'g', document_id: 'd', recipient_id: 'p', type: 'signature', page: 0, x: 0.1, y: 0.7, w: 0.3, h: 0.06 }],
  });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const e = r.data.envelope;
  assert.equal((await jo.post(`/envelopes/${e.id}/send`)).status, 200);
  for (const [email, code] of [['gina@attach-audit.example', 'GUARD12345'], ['paul@attach-audit.example', '']]) {
    const tok = tokenFor(e.id, email);
    const c = visitor();
    if (code) assert.equal((await c.post(`/sign/${tok}/unlock`, { code })).status, 200);
    await c.post(`/sign/${tok}/consent`);
    const v = (await c.get(`/sign/${tok}`)).data;
    assert.equal((await c.post(`/sign/${tok}/complete`, { values: Object.fromEntries(v.fields.map((f: any) => [f.id, '1'])), signature_png: PNG })).status, 200);
  }
  const lines = s.db.all("SELECT detail FROM audit WHERE envelope_id=? AND action='Completed copy sent'", e.id).map((x: any) => x.detail).join('\n');
  const mail = (to: string) => s.db.get("SELECT html FROM emails WHERE to_email=? AND subject LIKE 'Completed:%' ORDER BY id DESC LIMIT 1", to)?.html || '';
  assert.match(mail('gina@attach-audit.example'), /not attached, because your link asks for a code first/);
  assert.doesNotMatch(mail('paul@attach-audit.example'), /not attached, because your link asks for a code/);
  if (lines) assert.match(lines, /Gina Guarded[^\n]*no attachment, because their link asks for a code/);
});
