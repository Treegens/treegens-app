// The owner's decisions of 29 November 2026, "super easy to use":
//   1. Every person's own link reads growsigning.com/<document-name>/<key>: made from the document's name, unique,
//      and the sender can rename it. It opens their signing page with nothing to pick or type first.
//   2. No consent screen and no box to tick for a person who simply signs: "By signing, you agree ..." stands above
//      the document and by Finish, and the agreement is recorded when they act (wording NOTICE_CONSENT_VERSION).
//   3. No phone number before the first document: a new login is asked for it after its first document has gone out.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { boot, Client, signUp, simple, tokenFor, tokenOfLink, mailTo, PNG } from './helpers.ts';
import { personalKey, isPersonalKey, tokenOfPersonalLink, PERSONAL_KEY_LENGTH } from '../src/server/personallink.ts';
import { NOTICE_CONSENT_VERSION, CONSENT_VERSION, consentWording, consentRecordLines, isConsentVersion } from '../src/lib/policy.ts';

const s = await boot();
const db = s.db;
let n = 0;
const ip = () => `198.51.100.${++n}`;
const visitor = () => Object.assign(new Client(), { ip: ip() });
const ROOT = path.resolve(import.meta.dirname, '..');

// ---- 1. Readable links ----------------------------------------------------------------------------------------------

test('the key: eight letters and digits nobody misreads, the same for the same token, different for another', () => {
  const k = personalKey('token-one');
  assert.equal(k.length, PERSONAL_KEY_LENGTH);
  assert.match(k, /^[a-hjkmnp-z2-9]{8}$/);
  assert.equal(personalKey('token-one'), k);
  assert.notEqual(personalKey('token-two'), k);
  assert.ok(isPersonalKey(k));
  for (const bad of ['', 'abc', 'ABCDEFGH', 'abcdefg0', 'abcdefgl', k + 'x']) assert.equal(isPersonalKey(bad), false, bad);
});

test('the email link is growsigning.com/<document name>/<key>, and it opens that person\'s own page', async () => {
  const c = await signUp('Rosa Readable', 'rosa@easy.example', ip());
  const e = await simple(c, 'sam@easy.example', { subject: 'Garden Lease' });
  assert.equal((await c.post(`/envelopes/${e.id}/send`)).status, 200);
  const mail = mailTo('sam@easy.example').at(-1);
  const url = new URL(mail.link);
  assert.match(url.pathname, /^\/garden-lease\/[a-hjkmnp-z2-9]{8}$/);
  const tok = tokenFor(e.id, 'sam@easy.example');
  assert.equal(await tokenOfLink(mail.link), tok);
  assert.ok(!mail.html.includes(`/sign/${tok}`), 'the long link is not in the email');
  // The link the sender copies for them is the same one.
  const rid = db.get('SELECT id FROM recipients WHERE envelope_id=?', e.id).id;
  assert.equal((await c.post(`/envelopes/${e.id}/recipient-view`, { recipient_id: rid })).data.url, mail.link);
  // The name alone opens nothing and says nothing: a name is easy to guess.
  assert.equal((await visitor().get('/public/share/garden-lease')).status, 404);
  // A wrong key opens nothing either.
  assert.equal(tokenOfPersonalLink('garden-lease', 'abcdefgh'), null);
});

test('the name is free: the same title gets -2 up to -9, then a short random tail, never a stranger\'s name', async () => {
  const c = await signUp('Nadia Many', 'nadia@easy.example', ip());
  const names: string[] = [];
  for (let i = 0; i < 11; i++) {
    const e = await simple(c, `p${i}@easy.example`, { subject: 'NDA' });
    assert.equal((await c.post(`/envelopes/${e.id}/send`)).status, 200);
    names.push(new URL(mailTo(`p${i}@easy.example`).at(-1).link).pathname.split('/')[1]);
  }
  assert.deepEqual(names.slice(0, 9), ['nda', ...[2, 3, 4, 5, 6, 7, 8, 9].map((x) => `nda-${x}`)]);
  for (const nm of names.slice(9)) assert.match(nm, /^nda-[a-hjkmnp-z2-9]{4}$/);
  assert.equal(new Set(names).size, names.length);
});

test('the sender renames it: new emails use the new name, and the old email\'s link keeps working', async () => {
  const c = await signUp('Remy Rename', 'remy@easy.example', ip());
  const e = await simple(c, 'tess@easy.example', { subject: 'Boat Hire' });
  await c.post(`/envelopes/${e.id}/send`);
  const before = mailTo('tess@easy.example').at(-1).link;
  // "No share link" until the sender asks: the reserved name is offered, and asking switches that same name on.
  const look = await c.get(`/envelopes/${e.id}/share-link`);
  assert.deepEqual(look.data, { share_link: null, suggestion: 'boat-hire', can_share: true });
  const renamed = await c.put(`/envelopes/${e.id}/share-link`, { name: 'Summer Boat Hire' });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.data));
  assert.equal(renamed.data.share_link.name, 'summer-boat-hire');
  assert.equal(await tokenOfLink(before), tokenFor(e.id, 'tess@easy.example'), 'the link in the first email still opens the page');
  const rid = db.get('SELECT id FROM recipients WHERE envelope_id=?', e.id).id;
  const now = (await c.post(`/envelopes/${e.id}/recipient-view`, { recipient_id: rid })).data.url;
  assert.match(new URL(now).pathname, /^\/summer-boat-hire\/[a-hjkmnp-z2-9]{8}$/);
  assert.equal(new URL(now).pathname.split('/')[2], new URL(before).pathname.split('/')[2], 'the key stays: it is the person\'s, not the name\'s');
});

test('a corrected address replaces the link: the old key leads to "this link was replaced", like the old /sign/ link', async () => {
  const c = await signUp('Cora Correct', 'cora@easy.example', ip());
  const e = await simple(c, 'typo@easy.example', { subject: 'Fence Repair' });
  await c.post(`/envelopes/${e.id}/send`);
  const old = mailTo('typo@easy.example').at(-1).link;
  const oldToken = tokenFor(e.id, 'typo@easy.example');
  const rid = db.get('SELECT id FROM recipients WHERE envelope_id=?', e.id).id;
  assert.equal((await c.post(`/envelopes/${e.id}/correct`, { recipient_id: rid, name: 'Sam Signer', email: 'right@easy.example' })).status, 200);
  assert.equal(await tokenOfLink(old), oldToken);
  assert.equal((await visitor().get(`/sign/${oldToken}`)).status, 410);
  const fresh = mailTo('right@easy.example').at(-1).link;
  assert.equal(await tokenOfLink(fresh), tokenFor(e.id, 'right@easy.example'));
});

test('bulk sends and public forms keep their /sign/ links, so they do not use up the names of their title', async () => {
  const { reserveEnvelopeName } = await import('../src/server/sharelinks.ts');
  assert.equal(reserveEnvelopeName({ id: 'env_x1', account_id: 'acc_x', subject: 'Membership', powerform_id: 'pf_1' }), null);
  assert.equal(reserveEnvelopeName({ id: 'env_x2', account_id: 'acc_x', subject: 'Membership', bulk_id: 'bulk_1' }), null);
});

test('the page at /<name>/<key> sends the browser on to the signing page, and answers like a missing page otherwise', () => {
  const page = fs.readFileSync(path.join(ROOT, 'src/app/[name]/[key]/page.tsx'), 'utf8');
  assert.match(page, /tokenOfPersonalLink/);
  assert.match(page, /redirect\(`\/sign\/\$\{token\}/);
  assert.match(page, /notFound\(\)/);
  assert.match(page, /rateLimit\(`share-look:/, 'tries are counted like the share page\'s');
});

// ---- 2. No box to tick --------------------------------------------------------------------------------------------

test('the notice wording: "By signing, you agree", kept as a version, and the record says no box was ticked', () => {
  assert.notEqual(NOTICE_CONSENT_VERSION, CONSENT_VERSION, 'the consent screen keeps its own wording where it is still shown');
  assert.ok(isConsentVersion(NOTICE_CONSENT_VERSION));
  const w = consentWording('Rosa Gardener', 'signer', NOTICE_CONSENT_VERSION);
  assert.equal(w.agree, 'By signing, you agree to sign this document electronically.');
  assert.equal(consentWording('Rosa Gardener', 'approver', NOTICE_CONSENT_VERSION).agree, 'By approving, you agree to do this electronically.');
  assert.equal(w.more, 'How electronic signing works');
  assert.ok(w.details.length >= 4, 'everything the consent screen said is one tap away');
  const record = consentRecordLines(w).join('\n');
  assert.match(record, /with no box to tick/);
  assert.match(record, /agreed by signing/);
  assert.doesNotMatch(record, /box they ticked/);
});

test('signing with no consent screen: the agreement sent by the page is recorded with its wording, then Finish signs', async () => {
  const c = await signUp('Nell Notice', 'nell@easy.example', ip());
  const e = await simple(c, 'quick@easy.example', { subject: 'Quick yes' });
  await c.post(`/envelopes/${e.id}/send`);
  const tok = await tokenOfLink(mailTo('quick@easy.example').at(-1).link);
  const p = visitor();
  const v = (await p.get(`/sign/${tok}`)).data;
  assert.equal(v.recipient.consented, false);
  // What agreeBySigning in the signing page sends, at the first mark or at Finish.
  const agreed = await p.post(`/sign/${tok}/consent`, { version: v.envelope.content_version, wording: NOTICE_CONSENT_VERSION, language: 'en', page_language: 'en', tz: 'Europe/London' });
  assert.equal(agreed.status, 200, JSON.stringify(agreed.data));
  const line = db.get("SELECT detail FROM audit WHERE envelope_id=? AND action='Agreed to electronic records and signatures'", e.id).detail;
  assert.match(line, new RegExp(`Wording ${NOTICE_CONSENT_VERSION}`));
  const values = Object.fromEntries(v.fields.filter((f: any) => f.type !== 'signature').map((f: any) => [f.id, f.type === 'date' ? '2026-11-29' : 'x']));
  for (const f of v.fields.filter((f: any) => f.type === 'signature')) values[f.id] = '1';
  const done = await p.post(`/sign/${tok}/complete`, { values, signature_png: PNG, version: v.envelope.content_version });
  assert.equal(done.status, 200, JSON.stringify(done.data));
});

test('the signing page shows the sentence and skips the screen only where agreeing does no other job', () => {
  const page = fs.readFileSync(path.join(ROOT, 'src/app/sign/[token]/page.tsx'), 'utf8');
  assert.match(page, /const noticeOnly = /);
  // Where the screen stays: a group nobody took on, a delegate, the account's own terms, files to open, stamps.
  for (const why of ['own_terms', 'groupNoteId(data)', 'delegateNoteId(data)', 'supplements', "'stamp'", 'NEXT_PUBLIC_SIGN_CONSENT_SCREEN'])
    assert.ok(page.slice(page.indexOf('const noticeOnly = '), page.indexOf('const stage = ')).includes(why), why);
  assert.match(page, /await agreeBySigning\(\);\n\s*landed\(await api\(`\$\{base\}\/complete`/, 'agreed before Finish is sent');
  assert.match(page, /<SignNotice /);
  assert.match(page, /sg-notice-finish/);
});

// ---- 3. The phone number after the first document --------------------------------------------------------------------

test('a new login sends its first document with no phone number, then gives it before the next one', async () => {
  const c = Object.assign(new Client(), { ip: ip(), autoPhone: false });
  assert.equal((await c.post('/auth/signup', { name: 'Fay First', email: 'fay@easy.example', password: 'correct horse battery' })).status, 200);
  const t = db.get('SELECT verify_token t FROM users WHERE email=?', 'fay@easy.example').t;
  assert.equal((await c.post('/auth/verify', { token: t })).status, 200);
  assert.deepEqual((await c.get('/me')).data.phone, { number: null, verified: false, needed: false, ask: null, can_verify: false });
  const first = await simple(c, 'one@easy.example');
  assert.equal((await c.post(`/envelopes/${first.id}/send`)).status, 200, 'the first document goes out');
  assert.equal((await c.get('/me')).data.phone.ask, 'may_wait', 'then One more thing asks once, with Not now');
  assert.equal((await c.post('/me/phone/later')).status, 200);
  const second = await simple(c, 'two@easy.example');
  const held = await c.post(`/envelopes/${second.id}/send`);
  assert.deepEqual([held.status, held.data.code], [403, 'phone_needed'], 'the next new document needs it');
  assert.equal((await c.post('/me/phone', { phone: '+447700900123' })).status, 200);
  assert.equal((await c.post(`/envelopes/${second.id}/send`)).status, 200);
});
