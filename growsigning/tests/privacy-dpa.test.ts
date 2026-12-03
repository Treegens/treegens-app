// The privacy notice (/privacy) and the data processing agreement (/dpa): what they say is read from the settings
// and the rules of the code, the contacts are never typed in, the clause choices are there, every measure of Annex II
// is held to the file that makes it true, and the footer, the sign-up form and the trust pages link to them.
//
// The rendered pages are checked too when a build is given: PRIVACY_DPA_BUILD=.next-<name> (made with
// NEXT_DIST_DIR=.next-<name> npx next build). The test then starts that build on a free port above 4900 with its own
// DATA_DIR under tests/out/, reads both pages for two sets of settings, and stops only the server it started.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { dataPlace } from '../src/lib/dataplace.ts';
import { legalPagesOn, legalContacts, legalParty, legalGaps, legalWarning, legalVersion, documentProcessors, plannedProcessors, cookieList, annexII, MEASURES, SCC, UK_ADDENDUM, SIGNER_RECORDED, MIN_AGE, BREACH_NOTICE_HOURS, LIABILITY_FLOOR_USD, serverLogDays } from '../src/lib/legal.ts';
import { aiRunnersNamed, openRouterLine } from '../src/lib/chatprovider.ts';
import { readPossible, assistAllowed } from '../src/lib/aiassist.ts';
import { NOT_BUILT } from '../src/lib/outside.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (f: string) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const DASH = String.fromCharCode(0x2014);
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;

const PRIVACY = 'src/app/privacy/page.tsx';
const DPA = 'src/app/dpa/page.tsx';
const LEGAL = 'src/lib/legal.ts';
const TERMS = 'src/app/terms/page.tsx';
const HUB = 'src/app/legal/page.tsx';

// The settings of growsigning.com today, with made-up keys (nothing here is a secret).
const LIVE: Record<string, string> = {
  LEGAL_PAGES: 'on',
  OPERATOR_NAME: 'Treegens Regeneration Inc., Delaware, USA',
  SUPPORT_EMAIL: 'help@example.org',
  OPERATOR_EMAILS: 'help@example.org',
  SECURITY_CONTACT: 'security@example.org',
  DATA_HOST: 'Render Services, Inc.',
  DATA_REGION: 'Frankfurt, Germany',
  DATA_BACKUPS: 'A snapshot of the whole disk every day, kept for 7 days by Render.',
  DATA_HOST_EDGE: 'Cloudflare, Inc.',
  SMTP_URL: 'smtp://user:pass@mail.example.org:587',
  MAIL_PROVIDER_NAME: 'Resend',
  MAIL_PROVIDER_COUNTRY: 'United States',
  OPENROUTER_API_KEY: 'test-key',
  SUPPORT_CHAT_PROVIDER_COUNTRY: 'United States',
  TSA_URLS: 'http://ts.ssl.com,http://timestamp.digicert.com',
  FILE_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
  BACKUP_PROVIDER_NAME: 'Backblaze, Inc.',
  // As src/lib/offsite.ts reads them: the country of the company's head office, and where it keeps the copies.
  BACKUP_PROVIDER_COUNTRY: 'United States',
  BACKUP_REGION_NAME: 'Amsterdam, Netherlands',
};

// ---- What the pages are made of -----------------------------------------------------------------------------------

test('both pages exist, read the settings when asked for, and print the one table of who else handles data', () => {
  for (const f of [PRIVACY, DPA]) {
    const src = read(f);
    assert.match(src, /export const dynamic = 'force-dynamic';/, f);
    assert.match(src, /const d = dataPlace\(\);/, f);
    assert.match(src, f === DPA ? /<ProcessorTable d=\{sub\} \/>/ : /<ProcessorTable d=\{d\} \/>/, f);
    assert.match(src, /outsideShown\(\)\.filter\(\(s\) => s\.on && !IN_TABLE\.has\(s\.id\)\)/, f);
    // The legal pages are the operator's own: published only with LEGAL_PAGES=on, and say so otherwise.
    assert.match(src, /const on = legalPagesOn\(\);/, f);
    assert.match(src, /The operator of this server has not published a/, f);
    // The contacts come from the settings, through legalContacts().
    assert.match(src, /legalContacts\(\)/, f);
    assert.match(src, /<Stated value=\{d\.operator\} what="who they are" \/>/, f);
  }
  assert.equal(legalPagesOn({}), false);
  assert.equal(legalPagesOn({ LEGAL_PAGES: 'on' }), true);
  assert.equal(legalPagesOn({ LEGAL_PAGES: '1' }), true);
  assert.equal(legalPagesOn({ LEGAL_PAGES: 'off' }), false);
});

test('settings drive the names and the contacts: no address, company or place is typed into the pages', () => {
  for (const f of [PRIVACY, DPA, LEGAL, TERMS, HUB]) {
    const src = read(f).replace(/^\s*\/\/.*$/gm, '');
    assert.doesNotMatch(src, EMAIL, `${f} has an email address typed in`);
    assert.doesNotMatch(src, /Treegens|Render|Resend|OpenRouter|Cloudflare|Backblaze|Frankfurt|Amsterdam/, `${f} names a company or place that is a setting`);
  }
  const c = legalContacts({ SUPPORT_EMAIL: 'help@example.org', SECURITY_CONTACT: 'mailto:security@example.org, https://example.org/report' });
  assert.deepEqual(c, { support: 'help@example.org', security: 'security@example.org' });
  assert.deepEqual(legalContacts({ SUPPORT_EMAIL: 'not an address' }), { support: null, security: null });
  const d = dataPlace(LIVE);
  assert.equal(d.operator, LIVE.OPERATOR_NAME);
  assert.equal(d.region, LIVE.DATA_REGION);
  assert.equal(d.backups, LIVE.DATA_BACKUPS);
});

test('the off-site backup provider is listed whenever a BACKUP_ setting is set, and named by its settings', () => {
  assert.ok(!dataPlace({}).processors.some((p) => p.id === 'backups'));
  const unnamed = dataPlace({ BACKUP_TARGET: 's3://somewhere' }).processors.find((p) => p.id === 'backups')!;
  assert.ok(unnamed, 'any BACKUP_ setting switches the row on');
  assert.equal(unnamed.name, null);
  assert.deepEqual(unnamed.missing, ['The operator of this server has not said which company keeps its off-site backups. Ask them.', 'The operator of this server has not said in which country its off-site backups are kept. Ask them.']);
  const named = dataPlace(LIVE).processors.find((p) => p.id === 'backups')!;
  assert.deepEqual([named.name, named.country, named.missing], ['Backblaze, Inc.', 'Amsterdam, Netherlands (head office: United States)', []]);
  assert.match(read('src/app/security/DataPlace.tsx'), /backups: 'The off-site backup provider'/);
});

test('no em dashes in anything this change wrote', () => {
  for (const f of [PRIVACY, DPA, LEGAL, TERMS, HUB, 'src/server/legalnotice.ts', 'tests/privacy-dpa.test.ts', 'tests/legal-notice.test.ts']) assert.ok(!read(f).includes(DASH), f);
  const texts = [SIGNER_RECORDED, ...Object.values(SCC), ...Object.values(UK_ADDENDUM), ...cookieList(LIVE).flatMap((c) => [c.name, c.what, c.lasts]), ...annexII(LIVE).flatMap((m) => [m.area, m.text])];
  for (const t of texts) assert.ok(!t.includes(DASH), t);
  const en = JSON.parse(read('src/locales/en.json'));
  for (const k of ['auth.adult', 'auth.privacy', 'auth.agree', 'auth.legal', 'auth.provider_login_agree']) assert.ok(!en[k].includes(DASH), k);
});

test('the words make no claim the honesty scan refuses', () => {
  for (const f of [PRIVACY, DPA, LEGAL, TERMS, HUB]) {
    const src = read(f).replace(/^\s*\/\/.*$/gm, '');
    assert.doesNotMatch(src, /\b(certified|compliant|complies with|accredited|legally binding|qualified)\b/i, f);
  }
});

// ---- The privacy notice --------------------------------------------------------------------------------------------

test('the privacy notice covers what the GDPR, the UK GDPR and the CCPA ask a notice to say', () => {
  const p = read(PRIVACY);
  for (const id of ['who', 'roles', 'signers', 'collect', 'why', 'recipients', 'transfers', 'how-long', 'rights', 'california', 'automated', 'security', 'children', 'cookies', 'changes'])
    assert.match(p, new RegExp(`<h[23] id="${id}">`), id);
  // Two roles, said plainly, and the signer pointed to the sender.
  assert.match(p, /For that data we are the controller\./);
  assert.match(p, /That account is the controller, and we process it for them/);
  assert.match(p, /Ask them for a copy, for a correction or for it to be deleted\./);
  assert.match(p, /What is recorded about you: \{SIGNER_RECORDED\}/);
  // Legal bases, consent only where it is consent (none today).
  for (const b of ['Basis: our contract with you;', 'if you use an account set up by your employer or another organisation, our legitimate interest, and theirs', 'Basis: our legitimate interest', 'our legal duty to keep accounting records', 'we ask for none, because we do nothing that needs it'])
    assert.ok(p.includes(b), b);
  // Rights, the authorities, California.
  for (const r of ['a copy of your data', 'corrected or deleted', 'take it elsewhere', '<b>You can object at any time to what we do on the basis of our legitimate interest.</b>', 'up to two more months, and we tell you within the first month', 'hold your data without using it', 'take it back at any time', 'edpb.europa.eu', 'ico.org.uk', 'We do not sell or share personal information', 'Global Privacy Control', 'someone you authorise'])
    assert.ok(p.includes(r), r);
  // Not sold or shared for advertising: true only while no tracker exists.
  assert.match(p, /We do not sell personal information, and we do not share it for advertising that follows people across sites\./);
  assert.ok(NOT_BUILT.some((n) => /analytics, advertising/.test(n)));
  const all = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? all(path.join(dir, e.name)) : [path.join(dir, e.name)]));
  for (const f of [...all(path.join(ROOT, 'src')), path.join(ROOT, 'next.config.mjs'), path.join(ROOT, 'public/sw.js')])
    if (/\.(tsx?|mjs|js)$/.test(f)) assert.doesNotMatch(fs.readFileSync(f, 'utf8'), /googletagmanager|google-analytics|gtag\(|connect\.facebook\.net|fbq\(|plausible\.io|posthog|mixpanel|hotjar|segment\.(?:io|com)|clarity\.ms/, f);
  // A representative is printed only from its setting, and its absence is said, never hidden or made up.
  assert.match(p, /We have not appointed a representative in the EU\./);
  assert.match(p, /\{repEu \? <>Our representative in the EU \(Article 27 GDPR\): \{repEu\}/);
  // What has to be given to make an account, and what happens without it (Article 13(2)(e)).
  assert.match(p, /Without them we cannot open an account\. Everything else is up to you\./);
  // California: a signature is a customer record.
  assert.match(p, /customer records \(name, signature, phone number\); commercial information \(plans and payments\)/);
  // The server log has a period from its setting, or says it is not stated.
  assert.match(p, /\{logDays \? <>kept by/);
  // The age rule, the same number as the sign-up form.
  assert.equal(MIN_AGE, 18);
  assert.match(p, /you must be \{MIN_AGE\} or over to make an account/);
  // Retention from the rules the deleting code is held to, not copies of them.
  for (const k of ['CLOSE_GRACE_DAYS', 'UNCONFIRMED_DAYS', 'MAIL_COPY_DAYS', 'SUPPORT_KEEP_DAYS', 'CHAT_KEPT_PAGE', 'securityLogDays()', 'd.backups'])
    assert.ok(p.includes(`{${k}}`) || p.includes(`value={${k}}`), k);
  assert.match(p, /href="\/security\/processing#deleted"/);
  assert.match(p, /href="\/security"/);
});

test('the cookies listed are the cookies the code sets', () => {
  // With payments on, Invite a friend is offered, so every cookie the code can set is on the list.
  const rows = cookieList({ ...LIVE, STRIPE_SECRET_KEY: 'sk_test_x' });
  assert.ok(!cookieList(LIVE).some((r) => r.name.startsWith('gs_ref')));
  const listed = rows.map((r) => r.name).join(' ');
  // Every cookie name the server code can write.
  const all = (dir: string): string[] => fs.readdirSync(dir).flatMap((n) => (fs.statSync(path.join(dir, n)).isDirectory() ? all(path.join(dir, n)) : [path.join(dir, n)]));
  const names = new Set<string>();
  for (const f of all(path.join(ROOT, 'src/server')).filter((f) => f.endsWith('.ts'))) {
    const src = fs.readFileSync(f, 'utf8');
    for (const m of src.matchAll(/COOKIE\w* = '([a-z_]+)'/g)) names.add(m[1]);
    for (const m of src.matchAll(/'__Host-' : ''\}(sg_[a-z]+)/g)) names.add(m[1]);
    for (const m of src.matchAll(/`(ts_[a-z]+_)\$\{/g)) names.add(m[1]);
  }
  for (const m of read('src/server/auth.ts').matchAll(/SESSION_COOKIE = '([a-z_]+)'/g)) names.add(m[1]);
  for (const m of read('src/lib/signin.ts').matchAll(/COOKIE = '([a-z_]+)'/g)) names.add(m[1]);
  assert.ok(names.size >= 15, `found ${[...names].join(', ')}`);
  for (const n of names) assert.ok(listed.includes(n), `the cookie ${n} is set by the code and not listed on /privacy`);
  // Each lifetime is read from the code's own constants.
  const src = read(LEGAL);
  for (const k of ['SESSION_DAYS', 'SESSION_MAX_DAYS', 'TWO_STEP_SIGNIN_MINUTES', 'TWO_STEP_REMEMBER_DAYS', 'SIGNER_PASS_HOURS', 'powerformIdleHours()', 'OFFLINE_DAYS']) assert.ok(src.includes(k), k);
  // The referral cookies only where Invite a friend is offered, as /security says.
  assert.match(src, /if \(referralOfferOn\(env\)\)/);
});

// ---- The DPA ----------------------------------------------------------------------------------------------------

test('the DPA has every part Article 28(3) asks for, and says how it is accepted without a made-up signature', () => {
  const p = read(DPA);
  for (const t of ['Your instructions.', 'Confidentiality.', 'Security.', 'Sub-processors.', 'Requests from people.', 'Other help.', 'Breaches.', 'At the end.', 'Information and audits.'])
    assert.ok(p.includes(`<b>${t}</b>`), t);
  for (const t of ['subject matter, the duration, the nature and purpose', 'Articles 32 to 36', 'You can object within that time', 'You can export everything at any time'])
    assert.ok(p.includes(t), t);
  assert.match(p, /without undue delay after we become aware of it, and where we can within \{BREACH_NOTICE_HOURS\} hours/);
  assert.match(p, /A first notice may be short/);
  assert.equal(BREACH_NOTICE_HOURS, 72);
  assert.match(p, /at least \{SUBPROCESSOR_NOTICE_DAYS\} days before it takes effect/);
  assert.match(p, /bound by written data protection terms that include the duties Article 28\(3\) requires/);
  assert.doesNotMatch(p, /protect your data as well as these/);
  // Agreed at sign-up, or applied after an email to the owners of an older account; part of the terms, with their cap.
  assert.match(p, /A new account agrees to both when its login is made/);
  assert.match(p, /we email its owners a copy, and it applies \{EXISTING_ACCOUNT_DAYS\} days after that email/);
  assert.match(p, /The limit on liability in the terms of service applies to this agreement too, except where the Clauses \(Clause 12\) or the law do not allow a limit\./);
  // The checks we run for ourselves are said to be ours, as controller.
  assert.match(p, /Your instructions include the safety checks described in our <Link href="\/privacy">privacy notice<\/Link>/);
  assert.match(p, /we act as a controller under our privacy notice/);
  // Confidentiality as a fact that is true with one person.
  assert.match(p, /Only the owner of the service, and anyone they let in who has agreed in writing to keep it confidential/);
  // US state laws: service provider terms.
  assert.match(p, /<h2 id="us">8\. For customers in the United States<\/h2>/);
  for (const t of ['we act as your service provider and processor', 'We do not sell or share it.', 'not outside our direct business relationship with you', 'We do not combine it', 'We tell you if we can no longer meet these duties', 'take reasonable steps to stop'])
    assert.ok(p.includes(t), t);
  // Ireland only for the Clauses; the agreement itself follows the terms.
  assert.match(p, /Like the terms of service, it is governed by \{TERMS_LAW\}/);
  // Annex I.C names an authority even when the customer has not.
  assert.match(p, /until you do, the Data Protection Commission of Ireland/);
  // Annex I.A: the address and the representatives from the settings.
  assert.match(p, /Address: \{address \|\| 'not given yet; ask us'\}/);
  assert.match(p, /Representative in the EU: \{repEu \|\| 'none appointed'\}/);
  assert.match(p, /email <Mail to=\{support\} \/> and we will send one countersigned by \{we\}/);
  assert.doesNotMatch(p, /\/s\/|Signed by:|Signatory|CEO|Director|Founder/);
  // Annex I with its three parts, Annex II from the measures, Annex III the same table as /security/subprocessors.
  for (const t of ['A. The parties', 'B. Description of the processing and the transfer', 'C. Competent supervisory authority']) assert.ok(p.includes(t), t);
  assert.match(p, /\{annexII\(\)\.map\(/);
  assert.match(p, /\{KEPT_AFTER_DELETION\.map\(/);
});

test('the Standard Contractual Clauses and the UK Addendum are incorporated with their choices filled in', () => {
  const p = read(DPA);
  assert.match(SCC.decision, /Commission Implementing Decision \(EU\) 2021\/914/);
  assert.match(p, /Module Two \(controller to processor\)/);
  assert.match(p, /Module Three \(processor to processor\)/);
  assert.match(SCC.clause7, /^Clause 7 \(docking clause\) applies/);
  assert.match(SCC.clause9, /^Clause 9, option 2 \(general written authorisation\) applies/);
  assert.match(SCC.clause9, /at least 30 days in advance/);
  assert.match(SCC.clause11, /^Clause 11\(a\): the optional wording .* is not used\./);
  assert.match(SCC.clause13, /^Clause 13: .* Annex I\.C\./);
  assert.match(SCC.clause17, /^Clause 17, option 1: .* the law of Ireland\./);
  assert.match(SCC.clause18, /^Clause 18: .* the courts of Ireland\./);
  assert.match(p, /\{\[SCC\.clause7, SCC\.clause9, SCC\.clause11, SCC\.clause13, SCC\.clause17, SCC\.clause18\]\.map/);
  assert.match(UK_ADDENDUM.name, /International Data Transfer Addendum .* version B1\.0, .* section 119A of the Data Protection Act 2018/);
  for (const t of ['table1', 'table2', 'table3', 'table4'] as const) assert.match(UK_ADDENDUM[t], new RegExp(`^Table ${t.slice(-1)} `));
  assert.match(p, /\{\[UK_ADDENDUM\.table1, UK_ADDENDUM\.table2, UK_ADDENDUM\.table3, UK_ADDENDUM\.table4\]\.map/);
});

test('each measure of Annex II maps to the code that makes it true', () => {
  for (const m of MEASURES) {
    assert.ok(fs.existsSync(path.join(ROOT, m.file)), `${m.area}: ${m.file} does not exist`);
    assert.match(read(m.file), m.proof, `${m.area}: ${m.file} no longer holds what makes it true`);
  }
  // Spot checks of the facts themselves, in the files that make them true.
  assert.match(read('next.config.mjs'), /'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains'/);
  assert.match(read('src/server/auth.ts'), /crypto\.scrypt|scrypt\(/);
  assert.match(read('src/server/filecrypt.ts'), /createCipheriv\('aes-256-gcm'/);
  assert.match(read('src/server/colcrypt.ts'), /createCipheriv\('aes-256-gcm'/);
  assert.match(read('src/server/db.ts'), /PRAGMA secure_delete=ON/);
  // A measure that depends on a setting is printed only when that setting is on.
  const live = annexII(LIVE).map((m) => m.area);
  for (const a of ['Encryption at rest', 'AI help', 'Time stamps', 'Backups', 'Reporting a weakness']) assert.ok(live.includes(a), a);
  const bare = annexII({ PWNED_CHECK: '0' }).map((m) => m.area);
  for (const a of ['Encryption at rest', 'AI help', 'Time stamps', 'Backups', 'Reporting a weakness', 'Leaked passwords']) assert.ok(!bare.includes(a), a);
  // The backups measure is the operator's own words, with the off-site provider when there is one.
  assert.equal(annexII(LIVE).find((m) => m.area === 'Backups')!.text, `${LIVE.DATA_BACKUPS} Off-site backups are kept by the provider in Annex III.`);
});

test('with the daily off-site copy set up, /privacy and Annex III of /dpa say its 30 days and its encryption from the same settings as the backup code', () => {
  const env = { ...LIVE, BACKUP_S3_ENDPOINT: 'https://s3.eu-central-003.backblazeb2.com', BACKUP_S3_BUCKET: 'growsigning-backups', BACKUP_S3_KEY_ID: 'id', BACKUP_S3_SECRET: 'secret' };
  const words = 'One copy a day of the database and of every stored file, kept for 30 days. It is encrypted on this server before it leaves, to a key that only the owner of this server holds, so the storage company cannot read it.';
  const privacyRow = dataPlace(env).processors.find((p) => p.id === 'backups')!;
  const annexRow = documentProcessors(env).find((p) => p.id === 'backups')!;
  for (const row of [privacyRow, annexRow]) assert.deepEqual([row.name, row.country, row.data], ['Backblaze, Inc.', 'Amsterdam, Netherlands (head office: United States)', words]);
  assert.match(annexII(env).find((m) => m.area === 'Backups')!.text, /Off-site backups are kept by the provider in Annex III\.$/);
  // BACKUP_RETAIN_DAYS is read by the backup code and by the pages alike.
  assert.ok(documentProcessors({ ...env, BACKUP_RETAIN_DAYS: '45' }).find((p) => p.id === 'backups')!.data.includes('kept for 45 days.'));
});

// ---- Links -----------------------------------------------------------------------------------------------------------

test('the footer, the sign-up form, the trust pages and the help answer link to them', () => {
  const pub = read('src/components/Public.tsx');
  const trust = pub.slice(pub.indexOf('<nav aria-label="Trust">'), pub.indexOf('</footer>'));
  // In place of "Data processing", so the footer has no more choices than before; that page is linked from both.
  assert.match(trust, /<Link href="\/privacy">Privacy<\/Link>/);
  assert.equal((trust.match(/<Link /g) || []).length, 7);
  // Sign-up: one link either way. With LEGAL_PAGES=on it names the terms and the agreement, and links /legal.
  const auth = read('src/components/AuthForm.tsx');
  assert.match(auth, /\{mode === 'signup' && <p className="muted small" style=\{\{ margin: '10px 0 0' \}\}>\{legal \? <>\{T\('auth\.agree', \{ age: String\(MIN_AGE\) \}\)\} <Link href="\/legal">\{T\('auth\.legal'\)\}<\/Link><\/> : <>\{T\('auth\.adult', \{ age: String\(MIN_AGE\) \}\)\} <Link href="\/privacy">\{T\('auth\.privacy'\)\}<\/Link><\/>\}<\/p>\}/);
  assert.match(auth, /\$\{legal \? ` \$\{T\('auth\.provider_login_agree'\)\}` : ''\}/);
  for (const f of ['src/app/signup/page.tsx', 'src/app/login/page.tsx']) {
    assert.match(read(f), /legal=\{legalPagesOn\(\)\}/, f);
    assert.match(read(f), /export const dynamic = 'force-dynamic';/, f);
  }
  const en = JSON.parse(read('src/locales/en.json'));
  assert.equal(en['auth.adult'], 'By creating an account, you confirm that you are {age} or older.');
  assert.equal(en['auth.privacy'], 'Read our privacy notice.');
  assert.equal(en['auth.agree'], 'By creating an account, you confirm you are {age} or older and agree to our terms and data processing agreement.');
  assert.equal(en['auth.legal'], 'Read them, and our privacy notice.');
  // /legal links the three documents.
  const hub = read(HUB);
  for (const h of ['/terms', '/dpa', '/privacy']) assert.match(hub, new RegExp(`<Link href="${h}">`), h);
  // /security (the block "Where your data is") and /security/processing, only where the pages are published.
  for (const f of ['src/app/security/DataPlace.tsx', 'src/app/security/processing/page.tsx']) {
    const src = read(f);
    assert.match(src, /\{legalPagesOn\(\) && <>[^]*?<Link href="\/dpa">data processing agreement<\/Link>[^]*?<Link href="\/privacy">privacy notice<\/Link>/, f);
  }
  // The processing summary prints the same sentence about signers as the notice and the DPA.
  assert.match(read('src/app/security/processing/page.tsx'), /What is recorded about you: \{SIGNER_RECORDED\}/);
  assert.match(read(DPA), /\{SIGNER_RECORDED\}/);
  assert.match(read('src/app/help/page.tsx'), /<Link href="\/privacy#signers">privacy notice<\/Link>/);
  // The privacy notice and the DPA link each other.
  assert.match(read(PRIVACY), /href="\/dpa"/);
  assert.match(read(DPA), /href="\/privacy"/);
});

// ---- The rendered pages ----------------------------------------------------------------------------------------------

const BUILD = process.env.PRIVACY_DPA_BUILD || '';

const freePort = (): Promise<number> => new Promise((ok) => {
  const s = net.createServer();
  s.listen(0, () => {
    const p = (s.address() as net.AddressInfo).port;
    s.close(() => ok(p > 4900 ? p : 4900 + (p % 1000) + 1));
  });
});

async function served(env: Record<string, string>, pages: string[]): Promise<Record<string, string>> {
  const port = await freePort();
  const dataDir = fs.mkdtempSync(path.join(ROOT, 'tests/out/privacy-dpa-'));
  const child = spawn(process.execPath, [path.join(ROOT, 'node_modules/next/dist/bin/next'), 'start', '-p', String(port)], {
    cwd: ROOT,
    env: { PATH: process.env.PATH!, HOME: process.env.HOME || '', NODE_ENV: 'production', NEXT_DIST_DIR: BUILD, DATA_DIR: dataDir, APP_URL: `http://localhost:${port}`, APP_SECRET: 'x'.repeat(48), PWNED_CHECK: '0', ...env },
    stdio: 'ignore',
  });
  try {
    const base = `http://localhost:${port}`;
    for (let i = 0; i < 120; i++) {
      const up = await fetch(`${base}/api/health`).then(() => true, () => false);
      if (up) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    const out: Record<string, string> = {};
    for (const p of pages) {
      const r = await fetch(base + p);
      assert.equal(r.status, 200, p);
      out[p] = await r.text();
    }
    return out;
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => (child.exitCode !== null ? r(null) : child.once('exit', r)));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

const text = (html: string) => html.replace(/<script[\s\S]*?<\/script>/g, '').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&#x27;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ');

test('rendered: both pages, every processor of the settings on both, the contacts from the settings', { skip: !BUILD && 'set PRIVACY_DPA_BUILD to a build folder to read the rendered pages' }, async () => {
  const got = await served(LIVE, ['/privacy', '/dpa', '/signup', '/security', '/security/processing', '/terms', '/legal']);
  const terms = text(got['/terms']);
  assert.ok(!got['/terms'].includes(DASH));
  for (const t of ['Terms of service', 'Limit on what we owe', 'the laws of the State of Delaware', 'Clause 12 of the Standard Contractual Clauses', LIVE.OPERATOR_NAME, LIVE.SUPPORT_EMAIL]) assert.ok(terms.includes(t), t);
  for (const h of ['/terms', '/dpa', '/privacy']) assert.match(got['/legal'], new RegExp(`href="${h}"`), h);
  // The AI service is not a sub-processor of documents while the companies that run its model are not named.
  assert.ok(!text(got['/dpa']).includes('moonshotai/kimi-k3'), 'the help chat is not in Annex III');
  const d = dataPlace({ ...LIVE, NODE_ENV: 'production' });
  for (const page of ['/privacy', '/dpa']) {
    const t = text(got[page]);
    assert.ok(!got[page].includes(DASH), `${page} has an em dash`);
    for (const p of page === '/dpa' ? documentProcessors({ ...LIVE, NODE_ENV: 'production' }) : d.processors) assert.ok(t.includes(p.name!), `${page} does not name ${p.name}`);
    assert.ok(t.includes(LIVE.OPERATOR_NAME), page);
    assert.ok(t.includes(LIVE.SUPPORT_EMAIL), page);
    assert.ok(t.includes(LIVE.DATA_REGION), page);
  }
  assert.ok(text(got['/privacy']).includes(LIVE.SECURITY_CONTACT));
  for (const c of ['Clause 7 (docking clause) applies', 'Clause 9, option 2', 'Clause 11(a)', 'Clause 13', 'the law of Ireland', 'the courts of Ireland', 'Module Two', 'Module Three', 'version B1.0', 'where we can within 72 hours', 'For customers in the United States'])
    assert.ok(text(got['/dpa']).includes(c), c);
  for (const a of annexII({ ...LIVE, PWNED_CHECK: '0' })) assert.ok(text(got['/dpa']).includes(a.area), a.area);
  assert.match(got['/privacy'], /href="\/privacy"[^>]*>Privacy</, 'the footer link');
  for (const page of ['/security', '/security/processing']) assert.match(got[page], /href="\/dpa"/, page);
  assert.match(got['/signup'], /href="\/legal"/);
  assert.ok(text(got['/signup']).includes('By creating an account, you confirm you are 18 or older and agree to our terms and data processing agreement.'));
});

test('rendered: another operator, with LEGAL_PAGES off, publishes no notice and no agreement in anybody\'s name', { skip: !BUILD && 'set PRIVACY_DPA_BUILD to a build folder to read the rendered pages' }, async () => {
  const other = { OPERATOR_NAME: 'Example Trees e.V., Hamburg, Germany', SUPPORT_EMAIL: 'help@example.net' };
  const got = await served(other, ['/privacy', '/dpa', '/security/processing', '/terms', '/legal', '/signup']);
  assert.ok(text(got['/signup']).includes('By creating an account, you confirm that you are 18 or older.'), 'no agreement is claimed on another server');
  assert.doesNotMatch(got['/signup'], /href="\/legal"/);
  for (const page of ['/privacy', '/dpa', '/terms', '/legal']) {
    const t = text(got[page]);
    assert.match(t, /The operator of this server has not published (a|terms)/, page);
    assert.ok(t.includes(other.OPERATOR_NAME), page);
    assert.ok(!t.includes('Ireland'), page);
  }
  assert.doesNotMatch(got['/security/processing'], /href="\/dpa"/);
});

// ---- The fixes after review ----------------------------------------------------------------------------------------

test('AI help with documents stays off while OpenRouter may choose who runs the model, and Annex III then leaves the AI out', () => {
  const unnamed = { ...LIVE };
  assert.equal(aiRunnersNamed(unnamed), false);
  assert.equal(assistAllowed(unnamed), false);
  assert.equal(readPossible(unnamed), false);
  assert.ok(!documentProcessors(unnamed).some((p) => p.id === 'chat'), 'not a sub-processor of documents');
  assert.ok(dataPlace(unnamed).processors.some((p) => p.id === 'chat'), 'still listed in the privacy notice, for the help chat');
  assert.match(openRouterLine(unnamed), /Until they are named, with the country where they run it, the AI is sent nothing from a document on this server\./);
  // Named without a country is not enough.
  assert.equal(aiRunnersNamed({ ...LIVE, OPENROUTER_PROVIDERS: 'fireworks' }), false);
  const named = { ...LIVE, OPENROUTER_PROVIDERS: 'fireworks, together', OPENROUTER_PROVIDERS_COUNTRY: 'United States' };
  assert.equal(aiRunnersNamed(named), true);
  assert.equal(readPossible(named), true);
  const chat = documentProcessors(named).find((p) => p.id === 'chat')!;
  assert.ok(chat, 'a sub-processor once named');
  assert.match(chat.purpose, /The model is run by fireworks or together, in United States\./);
  // Any other host runs the model itself.
  assert.equal(aiRunnersNamed({ SUPPORT_CHAT_API_KEY: 'k', SUPPORT_CHAT_BASE_URL: 'https://llm.example.org/v1' }), true);
  assert.equal(aiRunnersNamed({}), true);
  // The server asks the same question before every AI request about a document.
  assert.match(read('src/server/aiassist.ts'), /assistOn = \(accountId: string \| null \| undefined\): boolean => !!accountId && chatModelOn\(\) && aiAnswersFor\(accountId\) && assistAllowed\(\);/);
});

test('Annex III lists only who handles documents; payments and sign-in are our own data', () => {
  const env = { ...LIVE, STRIPE_SECRET_KEY: 'sk_test_x', GOOGLE_CLIENT_ID: 'x', GOOGLE_CLIENT_SECRET: 'y', TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 't', TWILIO_FROM: '+15005550006' };
  const ids = documentProcessors(env).map((p) => p.id);
  assert.ok(!ids.includes('payments'));
  assert.ok(!ids.includes('google'));
  for (const id of ['host', 'edge', 'backups', 'mail']) assert.ok(ids.includes(id as any), id);
  assert.match(read(DPA), /For our own data, not yours:/);
});

test('the representatives, the address and the gaps that must be filled before LEGAL_PAGES=on', () => {
  assert.deepEqual(legalParty({}), { address: null, repEu: null, repUk: null });
  const gaps = legalGaps(LIVE);
  for (const g of ['OPERATOR_ADDRESS', 'GDPR_REPRESENTATIVE_EU', 'GDPR_REPRESENTATIVE_UK', 'OPENROUTER_PROVIDERS']) assert.ok(gaps.some((x) => x.startsWith(g)), g);
  assert.match(legalWarning(LIVE) || '', /LEGAL_PAGES=on, but/);
  assert.equal(legalWarning({ ...LIVE, LEGAL_PAGES: '' }), null);
  const full = { ...LIVE, OPERATOR_ADDRESS: '1 Example Street, Dover, DE 19901, USA', GDPR_REPRESENTATIVE_EU: 'Rep EU Ltd, Dublin, Ireland, eu@example.org', GDPR_REPRESENTATIVE_UK: 'Rep UK Ltd, London, uk@example.org', OPENROUTER_PROVIDERS: 'fireworks', OPENROUTER_PROVIDERS_COUNTRY: 'United States' };
  assert.deepEqual(legalGaps(full), []);
  assert.equal(legalWarning(full), null);
  assert.equal(legalParty(full).repEu, full.GDPR_REPRESENTATIVE_EU);
  assert.match(read('src/instrumentation.ts'), /legalWarning\(\)/);
});

test('planned sub-processors and the version that tells customers of a change', () => {
  assert.deepEqual(plannedProcessors({ SUBPROCESSORS_PLANNED: '2027-02-01 Twilio Inc., United States: text messages; no date here; 2027-13-40 bad' }), [{ from: '2027-02-01', text: 'Twilio Inc., United States: text messages' }]);
  const v = legalVersion(LIVE);
  assert.match(v, /^terms .+; dpa .+; privacy .+; annex [0-9a-f]{16}$/);
  assert.notEqual(legalVersion({ ...LIVE, SUBPROCESSORS_PLANNED: '2027-02-01 Twilio Inc., United States: text messages' }), v, 'a planned one changes it');
  assert.notEqual(legalVersion({ ...LIVE, MAIL_PROVIDER_NAME: 'Another Mail Inc.' }), v, 'a new mail provider changes it');
  assert.equal(legalVersion({ ...LIVE, STRIPE_SECRET_KEY: 'sk_test_x' }), v, 'payments are not in Annex III, so they change nothing for customers');
});

test('the cookie of Invite a friend lasts as long as its fingerprint is kept, and the log period is a setting', () => {
  const row = cookieList({ ...LIVE, STRIPE_SECRET_KEY: 'sk_test_x' }).find((r) => r.name.startsWith('gs_ref'))!;
  assert.equal(row.lasts, '30 days; 90 days');
  assert.match(row.what, /only for people who take part in it/);
  assert.match(read('src/server/referrals.ts'), /cookie\(DEVICE_COOKIE, d, DEVICE_KEEP_DAYS \* 86400, c\.secure\)/);
  assert.equal(serverLogDays({ SERVER_LOG_DAYS: '7' }), 7);
  assert.equal(serverLogDays({ SERVER_LOG_DAYS: 'a week' }), null);
});

test('the terms of service: a cap with its carve-outs, Delaware for the terms and Ireland only for the Clauses', () => {
  const t = read(TERMS).replace(/^\s*\/\/.*$/gm, '');
  assert.match(t, /legalPagesOn\(\)/);
  assert.match(t, /The operator of this server has not published terms of service here\./);
  assert.match(t, /limited to what you paid us in the 12 months before the claim arose, or \{LIABILITY_FLOOR_USD\} US dollars, whichever is more/);
  assert.equal(LIABILITY_FLOOR_USD, 100);
  for (const c of ['fraud', 'wilful misconduct or gross negligence', 'death or personal injury', 'Clause 12 of the Standard Contractual Clauses', 'the laws of the country where you live that protect consumers still apply'])
    assert.ok(t.includes(c), c);
  assert.match(t, /governed by \{TERMS_LAW\}/);
  assert.match(read(LEGAL), /TERMS_LAW = 'the laws of the State of Delaware, United States/);
  assert.match(t, /Our <Link href="\/dpa">data processing agreement<\/Link> is part of these terms\./);
  assert.doesNotMatch(t, /Ireland/);
});
