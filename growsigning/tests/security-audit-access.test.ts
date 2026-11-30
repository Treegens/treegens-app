// Fixes from the security audit for access, signing links and codes, input handling, abuse limits and signing
// integrity. Each test fails without its fix.
import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { PDFDocument, PDFName, StandardFonts } from 'pdf-lib';
import { boot, Client, signUp, upload, simple, tokenFor, signAll, PNG } from './helpers.ts';

const srv = await boot();
const { probePdf, probeLimits } = await import('../src/server/pdfprobe.ts');

// A one-page PDF whose page contents are a compressed stream that unpacks to `mb` MB of text.
async function bomb(mb: number, opts: { tag?: boolean; objStm?: boolean } = {}) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([600, 800]);
  const f = await doc.embedFont(StandardFonts.Helvetica);
  page.drawText('hello world', { x: 50, y: 700, size: 12, font: f });
  const line = 'BT /F1 12 Tf 50 700 Td (aaaaaaaaaaaaaaaaaaaa) Tj ET\n';
  const raw = Buffer.from(line.repeat(Math.ceil((mb * 1048576) / line.length)));
  const dict: any = { Filter: 'FlateDecode' };
  if (opts.tag) Object.assign(dict, { Subtype: 'Image', Width: 1, Height: 1 });
  if (opts.objStm) Object.assign(dict, { Type: 'ObjStm', N: 1, First: 4 });
  const ref = doc.context.register(doc.context.stream(zlib.deflateSync(raw, { level: 9 }), dict));
  if (!opts.objStm) page.node.set(PDFName.of('Contents'), ref);
  return doc.save({ useObjectStreams: false });
}
const asFile = (bytes: Uint8Array, name = 'x.pdf') => {
  const f = new FormData();
  f.append('file', new Blob([bytes], { type: 'application/pdf' }), name);
  return f;
};

test('appsec-01: a PDF that unpacks to far more than it weighs is refused, and the server stays free', async () => {
  const saved = { ...probeLimits };
  // The real limits are 8 MB a part and 64 MB a file. Smaller ones here keep the test fast; the code path is the same.
  probeLimits.part = 2 * 1048576;
  probeLimits.total = 6 * 1048576;
  try {
    const plain = await PDFDocument.create();
    plain.addPage().drawText('Plain words here', { x: 50, y: 700, font: await plain.embedFont(StandardFonts.Helvetica) });
    const ok = await probePdf(await plain.save(), { text: true });
    assert.equal(ok.refused, null);
    assert.match(ok.pages![0], /Plain words here/);

    const b = await bomb(5);
    assert.ok(b.length < 200_000);
    assert.match((await probePdf(b, { text: true })).refused || '', /unpacks/);
    // Calling the contents of a page a picture does not hide them.
    assert.match((await probePdf(await bomb(5, { tag: true }), { text: false })).refused || '', /unpacks/);
    // An object stream (what pdf-lib unpacks when it opens a file) is counted too.
    assert.match((await probePdf(await bomb(5, { objStm: true }), { text: false })).refused || '', /unpacks/);

    // Through the upload route as a sender: 422 in plain words, and the server answers others meanwhile.
    const alice = await signUp('Alice Bomb', 'alice-bomb@example.com');
    const t0 = Date.now();
    const [up, health] = await Promise.all([
      alice.call('POST', '/files', asFile(b)),
      (async () => { await new Promise((r) => setTimeout(r, 20)); const s = Date.now(); await new Client().get('/health'); return Date.now() - s; })(),
    ]);
    assert.equal(up.status, 422, JSON.stringify(up.data));
    assert.equal(up.data.code, 'pdf_too_heavy');
    assert.ok(health < 1500, `health waited ${health} ms`);
    assert.ok(Date.now() - t0 < 20_000);
    // An ordinary upload still works and is still searchable.
    const fine = await upload(alice, 2);
    assert.equal(fine.pages, 2);
  } finally {
    Object.assign(probeLimits, saved);
  }
});

test('appsec-missed-1 / missed-2: a signer upload needs an attachment field and is read with the same limits', async () => {
  const sender = await signUp('Sid Sender', 'sid-upl@example.com');
  // An envelope with a signature field only: no reason for this person to upload anything.
  const e = await simple(sender, 'nofile@example.com');
  assert.equal((await sender.post(`/envelopes/${e.id}/send`)).status, 200);
  const tok = tokenFor(e.id, 'nofile@example.com');
  const c = new Client();
  await c.post(`/sign/${tok}/consent`);
  const pdf = await PDFDocument.create();
  pdf.addPage();
  const r = await c.call('POST', `/sign/${tok}/upload`, asFile(await pdf.save()));
  assert.equal(r.status, 403, JSON.stringify(r.data));

  // With an attachment field for that person the upload is taken, and a bomb is still refused.
  const file = await upload(sender, 1);
  const made = await sender.post('/envelopes', {
    subject: 'Send me your ID', documents: [{ id: 'd', file_id: file.id }],
    recipients: [{ id: 'r', role: 'signer', name: 'Ann Attach', email: 'attach@example.com' }],
    fields: [
      { id: 'f', document_id: 'd', recipient_id: 'r', type: 'signature', page: 0, x: 0.1, y: 0.5, w: 0.3, h: 0.06 },
      { id: 'a', document_id: 'd', recipient_id: 'r', type: 'attachment', page: 0, x: 0.1, y: 0.7, w: 0.3, h: 0.06 },
    ],
  });
  assert.equal(made.status, 200, JSON.stringify(made.data));
  assert.equal((await sender.post(`/envelopes/${made.data.envelope.id}/send`)).status, 200);
  const t2 = tokenFor(made.data.envelope.id, 'attach@example.com');
  const ok = await c.call('POST', `/sign/${t2}/upload`, asFile(await pdf.save()));
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  const saved = { ...probeLimits };
  probeLimits.part = 2 * 1048576;
  try {
    const no = await c.call('POST', `/sign/${t2}/upload`, asFile(await bomb(5)));
    assert.equal(no.status, 422);
  } finally {
    Object.assign(probeLimits, saved);
  }
});

// ---- Requests --------------------------------------------------------------------------------------------------

test('appsec-02: a body is read only up to its limit, also with no length given', async () => {
  const { BODY_MAX } = await import('../src/server/router.ts');
  const { handle } = await import('../src/server/router.ts');
  let sent = 0;
  const chunk = new Uint8Array(1_000_000).fill(0x20);
  // A stream that would go on far past the limit, with no Content-Length: reading has to stop by itself.
  const stream = new ReadableStream({
    pull(ctl) {
      sent += chunk.length;
      if (sent > 200_000_000) ctl.close();
      else ctl.enqueue(chunk);
    },
  });
  const res = await handle(new Request('http://test.local/api/auth/login', { method: 'POST', body: stream, headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.77' }, duplex: 'half' } as any));
  assert.equal(res.status, 413);
  assert.ok(sent <= BODY_MAX.publicJson + 2_000_000, `read ${sent} bytes`);
  // A length said up front that is over the limit is refused before anything is read.
  const said = await handle(new Request('http://test.local/api/public/check', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json', 'content-length': String(BODY_MAX.publicAny + 1) } }));
  assert.equal(said.status, 413);
  // An ordinary body still works.
  assert.equal((await new Client().post('/auth/login', { email: 'nobody@example.com', password: 'x' })).status, 401);
});

// ---- Signing links ---------------------------------------------------------------------------------------------

test('esign-integrity-01 / missed-2: the sender never gets the security code, and the check page never hands out the link', async () => {
  const sender = await signUp('Sal Sender', 'sal-check@example.com');
  const e = await simple(sender, 'victim-check@example.com');
  assert.equal((await sender.post(`/envelopes/${e.id}/send`)).status, 200);
  const seen = (await sender.get(`/envelopes/${e.id}`)).data;
  const r = (seen.envelope || seen).recipients[0];
  assert.equal(r.check_code, undefined, 'no security code in what the sender is given');
  assert.equal(r.token, undefined);
  const code = srv.db.get('SELECT check_code c FROM recipients WHERE envelope_id=?', e.id).c;
  const check = await new Client().post('/public/check', { code });
  assert.equal(check.status, 200);
  assert.equal(check.data.genuine, true);
  assert.equal(check.data.url, undefined, 'no signing link from the check page');
  assert.ok(!JSON.stringify(check.data).includes('/sign/'));
});

test('esign-integrity-missed-1: a link handed out through recipient-view is said on the certificate line, and each asker is on the record', async () => {
  const sender = await signUp('Emb Sender', 'emb-sender@example.com');
  const e = await simple(sender, 'embedded@example.com');
  assert.equal((await sender.post(`/envelopes/${e.id}/send`)).status, 200);
  const rid = srv.db.get('SELECT id FROM recipients WHERE envelope_id=?', e.id).id;
  const before = (await sender.get(`/envelopes/${e.id}`)).data;
  assert.equal((before.envelope || before).recipients[0].check.line, 'Link sent by email only');
  assert.equal((await sender.post(`/envelopes/${e.id}/recipient-view`, { recipient_id: rid })).status, 200);
  const after = (await sender.get(`/envelopes/${e.id}`)).data;
  assert.match((after.envelope || after).recipients[0].check.line, /also given to the sender or their system \(embedded signing\)/);
  // A second person of the team who asks gets a line of their own the same day.
  srv.db.run("UPDATE audit SET actor='Someone Else <else@example.com>' WHERE envelope_id=? AND action='Signing link issued'", e.id);
  assert.equal((await sender.post(`/envelopes/${e.id}/recipient-view`, { recipient_id: rid })).status, 200);
  assert.equal(srv.db.get("SELECT COUNT(*) n FROM audit WHERE envelope_id=? AND action='Signing link issued'", e.id).n, 2);
});

test('esign-integrity-04 / 05: a form visitor is printed as typed and unchecked, and all forms share one daily budget', async () => {
  process.env.NEW_ACCOUNT_DAILY_RECIPIENTS = '2';
  try {
    const owner = await signUp('Form Owner', 'form-owner@example.com', '198.51.100.40');
    const tpl = await simple(owner, '', { kind: 'template', subject: 'Join', recipients: [{ id: 'r', role: 'signer', role_name: 'Member' }] });
    assert.equal((await owner.post('/powerforms', { template_id: tpl.id, name: 'Form one' })).status, 200);
    assert.equal((await owner.post('/powerforms', { template_id: tpl.id, name: 'Form two' })).status, 200);
    const slugs = (await owner.get('/powerforms')).data.powerforms.map((f: any) => f.slug);
    let n = 0;
    const start = (slug: string) => Object.assign(new Client(), { ip: `198.51.100.${100 + ++n}` }).post(`/public/powerforms/${slug}/start`, { name: `Walk In ${n}`, email: `walk${n}@example.com` });
    assert.equal((await start(slugs[0])).status, 200);
    assert.equal((await start(slugs[0])).status, 200);
    // The second form has a day of its own no longer: the account's forms together took 2 today.
    assert.equal((await start(slugs[1])).status, 503);
    const eid = srv.db.get('SELECT id FROM envelopes WHERE powerform_id IS NOT NULL ORDER BY created_at LIMIT 1').id;
    const env = (await owner.get(`/envelopes/${eid}`)).data;
    const line = (env.envelope || env).recipients.find((r: any) => r.role === 'signer').check.line;
    assert.match(line, /^Name and address typed by the visitor on a public form, who was given the link there\. The address was not checked/);
  } finally {
    delete process.env.NEW_ACCOUNT_DAILY_RECIPIENTS;
  }
});

test('esign-integrity-06: more brands that are copied in signing scams are read', async () => {
  const { lureIn, posesAs } = await import('../src/server/fakenotice.ts');
  assert.ok(lureIn(['Invoice 4471 payment overdue', 'Your DocuSign subscription renewal of $499.99 was charged. Call +1 888 555 0142 to cancel.']));
  assert.ok(lureIn(['Chase Bank: payment of $899 charged. Call 1-888-555-0142']));
  assert.equal(posesAs('DocuSign Billing'), 'DocuSign');
  // Everyday words stay everyday words.
  assert.equal(lureIn(['Metadata of the invoice', 'Call 0207 946 0000 about the payment for the metal groups']), null);
});

test('esign-integrity-09: the certificate no longer says the record cannot be edited', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../src/server/pdf.ts', import.meta.url), 'utf8');
  assert.ok(!src.includes('cannot be edited without breaking the chain'));
  const { CERT_CHAIN_SENTENCE } = await import('../src/server/pdf.ts');
  assert.match(CERT_CHAIN_SENTENCE, /no longer leads to the same head/);
});

test('esign-integrity-03: /verify shows the time stamp over the record, and says when one is missing', async () => {
  const sender = await signUp('Ver Sender', 'ver-sender@example.com');
  const e = await simple(sender, 'ver-signer@example.com');
  assert.equal((await sender.post(`/envelopes/${e.id}/send`)).status, 200);
  assert.equal((await signAll(e.id, 'ver-signer@example.com')).status, 200);
  const sha = srv.db.get('SELECT final_sha256 s FROM envelopes WHERE id=?', e.id).s;
  const { readBlob } = await import('../src/server/db.ts');
  const f = new FormData();
  f.append('file', new Blob([readBlob(sha)], { type: 'application/pdf' }), 'signed.pdf');
  const was = process.env.TSA_URL;
  process.env.TSA_URL = 'https://tsa.invalid/';
  try {
    const v = await new Client().call('POST', '/public/verify', f);
    assert.equal(v.status, 200);
    assert.equal(v.data.match, true);
    assert.ok(v.data.record_stamp, 'the stamp answer is there');
    assert.match(v.data.record_stamp.missing || '', /treat this as a warning|did not answer|service/);
  } finally {
    if (was === undefined) delete process.env.TSA_URL;
    else process.env.TSA_URL = was;
  }
});

// ---- Passwords and sign-in -------------------------------------------------------------------------------------

test('appsec-missed-3: passwords are kept with stronger settings, and an old hash is replaced at sign-in', async () => {
  const auth = await import('../src/server/auth.ts');
  const h = await auth.hashPassword('correct horse battery');
  assert.match(h, /^scrypt2\$32768\$8\$3\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
  assert.equal(await auth.checkPassword('correct horse battery', h), true);
  assert.equal(await auth.checkPassword('wrong', h), false);
  // A value made the old way (Node's default settings) still works, and is replaced at the next sign-in.
  const crypto = await import('node:crypto');
  const salt = crypto.randomBytes(16);
  const old = `scrypt$${salt.toString('hex')}$${crypto.scryptSync('correct horse battery', salt, 64).toString('hex')}`;
  assert.equal(await auth.checkPassword('correct horse battery', old), true);
  await signUp('Old Hash', 'old-hash@example.com');
  srv.db.run('UPDATE users SET password_hash=? WHERE email=?', old, 'old-hash@example.com');
  assert.equal((await new Client().post('/auth/login', { email: 'old-hash@example.com', password: 'correct horse battery' })).status, 200);
  assert.match(srv.db.get('SELECT password_hash h FROM users WHERE email=?', 'old-hash@example.com').h, /^scrypt2\$/);
});

test('appsec-07: the current password cannot be guessed without limit from a signed-in browser', async () => {
  const c = await signUp('Pat Guess', 'pat-guess@example.com');
  let last = 0;
  for (let i = 0; i < 12; i++) last = (await c.post('/me/password', { current: `wrong ${i}`, password: 'a brand new password' })).status;
  assert.equal(last, 429);
  const d = await signUp('Del Guess', 'del-guess@example.com');
  for (let i = 0; i < 12; i++) last = (await d.post('/me/delete', { password: `wrong ${i}` })).status;
  assert.equal(last, 429);
});

test('appsec-08 / 09: wrong passwords from elsewhere do not keep the owner out of a browser they signed in on before', async () => {
  const bob = await signUp('Bob Owner', 'bob-lock@example.com', '203.0.113.50');
  // Bob signs in once on his own browser, which then carries the "known browser" cookie.
  const own = new Client();
  own.ip = '203.0.113.51';
  assert.equal((await own.post('/auth/login', { email: 'bob-lock@example.com', password: 'correct horse battery' })).status, 200);
  assert.ok(own.cookies.ts_known);
  // Someone sends wrong passwords for his address from many places.
  for (let i = 0; i < 12; i++) {
    const x = new Client();
    x.ip = `192.0.2.${10 + i}`;
    await x.post('/auth/login', { email: 'bob-lock@example.com', password: `guess ${i}` });
  }
  // A new browser is held back for a while, Bob's own is not.
  const fresh = new Client();
  fresh.ip = '203.0.113.52';
  assert.equal((await fresh.post('/auth/login', { email: 'bob-lock@example.com', password: 'correct horse battery' })).status, 429);
  own.cookies = { ts_known: own.cookies.ts_known };
  assert.equal((await own.post('/auth/login', { email: 'bob-lock@example.com', password: 'correct horse battery' })).status, 200);
  void bob;
  // The right password after a few wrong ones from one place is not refused: only wrong ones count.
  const carl = await signUp('Carl Slip', 'carl-slip@example.com');
  void carl;
  const c = new Client();
  c.ip = '203.0.113.60';
  for (let i = 0; i < 9; i++) await c.post('/auth/login', { email: 'carl-slip@example.com', password: `typo ${i}` });
  assert.equal((await c.post('/auth/login', { email: 'carl-slip@example.com', password: 'correct horse battery' })).status, 200);
});

test('esign-integrity-07: wrong codes through a share link are counted for the life of the link', async () => {
  const sc = await import('../src/server/signercode.ts');
  assert.equal(sc.SHARE_WRONG_MAX, 20);
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../src/server/sharelinks.ts', import.meta.url), 'utf8');
  assert.match(src, /shareWrongTries\(viaLink\(r\)\) >= SHARE_WRONG_MAX/);
});

// ---- PDFs that pdf-lib unpacks where a guess at its parse would not -------------------------------------------------
//
// The recheck found that a gate which reads /Filter and /Length with regexes is not pdf-lib: pdf-lib resolves an
// indirect /Filter, decodes #-escapes in names and reads a dictionary of any length. Each file below unpacks to 40 MB
// in pdf-lib (more than any part may), weighs a few dozen KB, and is a page pdf-lib opens. The worker now opens every
// file with pdf-lib itself, so each must be refused before the main thread opens it.

const BOMB = zlib.deflateSync(Buffer.alloc(40 * 1048576, 0x20), { level: 9 });
function rawPdf(objs: (string | Buffer)[][]): Buffer {
  const parts: Buffer[] = [Buffer.from('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  for (const o of objs) parts.push(...o.map((x) => (typeof x === 'string' ? Buffer.from(x, 'latin1') : x)), Buffer.from('\n'));
  parts.push(Buffer.from('trailer\n<< /Root 1 0 R /Size 20 >>\n%%EOF\n'));
  return Buffer.concat(parts);
}
const CATALOG = ['1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj'];
const PAGES = ['2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj'];
const pageObj = (more = '') => [`3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800]${more} >>\nendobj`];
const streamObj = (n: number, dict: string, data: Buffer) => [`${n} 0 obj\n<< ${dict} /Length ${data.length} >>\nstream\n`, data, '\nendstream\nendobj'];
const FLATE_9 = ['9 0 obj\n/FlateDecode\nendobj'];
const PAD = `/Pad (${'x'.repeat(25_000)})`;

function bypassFiles(): Record<string, Buffer> {
  // An object stream inside an object stream: the outer one is small and ordinary, and holds object 4, the page's
  // contents, which is itself a stream that unpacks to 40 MB. pdf-lib keeps the inner one as a stream; pdf.js and
  // the page tools unpack it.
  const inner = Buffer.concat([Buffer.from(`<< /Filter /FlateDecode /Length ${BOMB.length} >>\nstream\n`, 'latin1'), BOMB, Buffer.from('\nendstream\n')]);
  const nested = Buffer.concat([Buffer.from('4 0 '), inner]);
  return {
    'object stream with an indirect /Filter': rawPdf([CATALOG, PAGES, pageObj(), FLATE_9, streamObj(10, '/Type /ObjStm /N 1 /First 5 /Filter 9 0 R', BOMB)]),
    'page contents with a #-escaped filter name': rawPdf([CATALOG, PAGES, pageObj(' /Contents 4 0 R'), streamObj(4, '/Filter /F#6CateDecode', BOMB)]),
    'object stream with a #-escaped filter name': rawPdf([CATALOG, PAGES, pageObj(), streamObj(10, '/Type /ObjStm /N 1 /First 5 /Filter /F#6CateDecode', BOMB)]),
    'page contents with a dictionary over 20 KB': rawPdf([CATALOG, PAGES, pageObj(' /Contents 4 0 R'), streamObj(4, `/Filter /FlateDecode ${PAD}`, BOMB)]),
    'object stream with a dictionary over 20 KB': rawPdf([CATALOG, PAGES, pageObj(), streamObj(10, `/Type /ObjStm /N 1 /First 5 ${PAD} /Filter /FlateDecode`, BOMB)]),
    'nested object stream bomb': rawPdf([CATALOG, PAGES, pageObj(' /Contents 4 0 R'), streamObj(10, '/Type /ObjStm /N 1 /First 4 /Filter /FlateDecode', zlib.deflateSync(nested))]),
    'a /Filter array with an indirect member': rawPdf([CATALOG, PAGES, pageObj(' /Contents 4 0 R'), FLATE_9, streamObj(4, '/Filter [9 0 R]', BOMB)]),
  };
}

// The time /health takes while `work` runs, asked shortly after it starts.
async function healthDuring<T>(work: Promise<T>): Promise<{ got: T; health: number }> {
  const [got, health] = await Promise.all([
    work,
    (async () => { await new Promise((r) => setTimeout(r, 20)); const s = Date.now(); const h = await new Client().get('/health'); assert.equal(h.status, 200); return Date.now() - s; })(),
  ]);
  return { got, health };
}

test('appsec-recheck-1: the worker opens a file with pdf-lib itself, so no way of writing a filter gets a bomb past it', async () => {
  const files = bypassFiles();
  for (const [what, b] of Object.entries(files)) {
    assert.ok(b.length < 120_000, `${what} weighs ${b.length}`);
    // pdf-lib really does open each of them as a document with a page: they reach the code that would unpack them.
    const doc = await PDFDocument.load(b, { updateMetadata: false, ignoreEncryption: true, throwOnInvalidObject: false }).catch(() => null);
    assert.ok(doc && doc.getPageCount() === 1, `${what}: pdf-lib opens it`);
    const p = await probePdf(b, { text: true });
    assert.match(p.refused || '', /unpacks to far more than it looks/, `${what}: ${p.refused}`);
    assert.equal(p.pages, null);
  }
  // The regex gate is gone: nothing in the probe looks for /Filter in the raw text any more.
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../src/server/pdfprobe.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /\\\/Filter\\s/);
  assert.match(src, /PDFDocument\.load\(b, \{ updateMetadata: false, ignoreEncryption: true, throwOnInvalidObject: false \}\)/);
  assert.match(src, /DS\.prototype\.ensureBuffer = function/);
});

test('appsec-recheck-2: every bypass file is refused by the upload and by /public/verify, and the server stays free', async () => {
  const files = bypassFiles();
  const sender = await signUp('Rita Recheck', 'rita-recheck@example.com', '198.51.100.31');
  let n = 0;
  for (const [what, b] of Object.entries(files)) {
    const t0 = Date.now();
    const { got: up, health } = await healthDuring(sender.call('POST', '/files', asFile(b)));
    assert.equal(up.status, 422, `${what}: ${JSON.stringify(up.data)}`);
    assert.equal(up.data.code, 'pdf_too_heavy', what);
    assert.match(up.data.error || up.data.message || JSON.stringify(up.data), /unpacks/, what);
    assert.ok(health < 1500, `${what}: health waited ${health} ms during the upload`);
    assert.ok(Date.now() - t0 < 10_000, `${what}: the upload took ${Date.now() - t0} ms`);

    // /public/verify needs no sign-in. Each file from its own connection, so the hourly limit is not what answers.
    const anon = new Client();
    anon.ip = `198.51.100.${40 + n++}`;
    const { got: v, health: h2 } = await healthDuring(anon.call('POST', '/public/verify', asFile(b)));
    assert.equal(v.status, 422, `${what}: ${JSON.stringify(v.data)}`);
    assert.equal(v.data.code, 'pdf_too_heavy', what);
    assert.ok(h2 < 1500, `${what}: health waited ${h2} ms during /public/verify`);
  }
  // A signer's attachment goes through the same gate.
  const e = await sender.post('/envelopes', {
    subject: 'Send me your file', documents: [{ id: 'd', file_id: (await upload(sender, 1)).id }],
    recipients: [{ id: 'r', role: 'signer', name: 'Abe Attach', email: 'abe-recheck@example.com' }],
    fields: [
      { id: 'f', document_id: 'd', recipient_id: 'r', type: 'signature', page: 0, x: 0.1, y: 0.5, w: 0.3, h: 0.06 },
      { id: 'a', document_id: 'd', recipient_id: 'r', type: 'attachment', page: 0, x: 0.1, y: 0.7, w: 0.3, h: 0.06 },
    ],
  });
  assert.equal(e.status, 200, JSON.stringify(e.data));
  assert.equal((await sender.post(`/envelopes/${e.data.envelope.id}/send`)).status, 200);
  const tok = tokenFor(e.data.envelope.id, 'abe-recheck@example.com');
  const signer = new Client();
  signer.ip = '198.51.100.60';
  await signer.post(`/sign/${tok}/consent`);
  const s = await signer.call('POST', `/sign/${tok}/upload`, asFile(files['a /Filter array with an indirect member']));
  assert.equal(s.status, 422, JSON.stringify(s.data));
  assert.equal(s.data.code, 'pdf_too_heavy');
});

test('appsec-recheck-3: ordinary PDFs, the samples in the repo and sealed PDFs still pass the upload and /public/verify', async () => {
  const fs = await import('node:fs');
  const root = new URL('../', import.meta.url);
  const kept = ['tests/a11y/sample.pdf', 'tests/fixtures/place-labels-leadin.pdf', 'tests/fixtures/place-labels-heading.pdf', 'tests/fixtures/place-labels-mou.pdf', 'tests/fixtures/place-labels-signin.pdf',
    'research/adobe-test/1-ssl-com.pdf', 'research/adobe-test/2-digicert.pdf', 'research/adobe-test/3-sectigo-qualified.pdf'];
  // Sealed by a real seal service (PAdES B-T): the file the seal work was checked with. Files sealed by this server,
  // with check data and a document time stamp after the seal, go through /public/verify in tests/ds-seal-ltv.test.ts.
  const sealed = ['research/sealed-sandbox-sample.pdf'];
  const sender = await signUp('Olga Ordinary', 'olga-ordinary@example.com', '198.51.100.70');
  const made = await PDFDocument.create();
  for (let i = 0; i < 3; i++) made.addPage().drawText(`Ordinary page ${i + 1}`, { x: 50, y: 700, font: await made.embedFont(StandardFonts.Helvetica) });
  const withStreams = await made.save({ useObjectStreams: true });
  const plain = await made.save({ useObjectStreams: false });
  const all: [string, Uint8Array][] = [['made with object streams', withStreams], ['made without object streams', plain],
    ...[...kept, ...sealed].map((p) => [p, new Uint8Array(fs.readFileSync(new URL(p, root)))] as [string, Uint8Array])];
  let n = 0;
  for (const [what, b] of all) {
    const p = await probePdf(b, { text: true });
    assert.equal(p.refused, null, `${what}: ${p.refused}`);
    assert.ok(p.pages && p.pages.length >= 1, what);
    const up = await sender.call('POST', '/files', asFile(b));
    assert.equal(up.status, 200, `${what}: ${JSON.stringify(up.data)}`);
    const anon = new Client();
    anon.ip = `198.51.100.${80 + n++}`;
    const v = await anon.call('POST', '/public/verify', asFile(b));
    assert.equal(v.status, 200, `${what}: ${JSON.stringify(v.data)}`);
    if (sealed.includes(what)) assert.equal(v.data.seal?.intact, true, `${what}: /verify still reads its seal`);
  }
  assert.match((await probePdf(withStreams, { text: true })).pages![1], /Ordinary page 2/);
});

test('appsec-recheck-4: a worker that fails, runs out of time or cannot finish refuses the file', async () => {
  const saved = { ...probeLimits };
  try {
    // Out of time: the hard limit stops the worker, and the file is refused (never let through).
    probeLimits.ms = 200;
    probeLimits.holdMs = 1000;
    const slow = await probePdf(await (await PDFDocument.create()).save(), { text: false });
    assert.match(slow.refused || '', /takes far too long/);
  } finally {
    Object.assign(probeLimits, saved);
  }
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../src/server/pdfprobe.ts', import.meta.url), 'utf8');
  // Every way a worker can end without an answer is a refusal, not a pass.
  assert.match(src, /w\.on\('exit', \(\) => end\(refuse\(/);
  assert.match(src, /w\.on\('error', \(e: any\) => end\(refuse\(/);
  assert.doesNotMatch(src, /refused: null, pages: null \}/);
});

test('appsec-recheck-5: one sender cannot fill the reading queue: 429 for them, everyone else goes on', async () => {
  const { probeState } = await import('../src/server/pdfprobe.ts');
  const { samplePdf } = await import('./helpers.ts');
  const saved = { ...probeLimits };
  const pdf = await samplePdf(1);
  probeLimits.holdMs = 1500;
  try {
    const greedy = await signUp('Gus Greedy', 'gus-greedy@example.com', '198.51.100.90');
    const other = await signUp('Opal Other', 'opal-other@example.com', '198.51.100.91');
    const timed = async (p: Promise<{ status: number; data: any }>) => { const s = Date.now(); const r = await p; return { ...r, ms: Date.now() - s }; };
    const theirs = [1, 2, 3, 4].map(() => timed(greedy.call('POST', '/files', asFile(pdf))));
    await new Promise((r) => setTimeout(r, 50));
    const mine = timed(other.call('POST', '/files', asFile(pdf)));
    const { got, health } = await healthDuring(Promise.all([Promise.all(theirs), mine]));
    const [g, o] = got;
    const busy = g.filter((r) => r.status === 429);
    assert.equal(busy.length, 2, JSON.stringify(g.map((r) => r.status)));
    assert.equal(g.filter((r) => r.status === 200).length, 2);
    for (const b of busy) {
      assert.equal(b.data.code, 'pdf_reading_busy');
      assert.equal(b.data.error || b.data.message, 'Your earlier documents are still being read. Wait until they are done, then send this one again.');
    }
    // The other account was not put behind the greedy one's second reading: it ran beside the first.
    assert.equal(o.status, 200, JSON.stringify(o.data));
    const slowest = Math.max(...g.filter((r) => r.status === 200).map((r) => r.ms));
    assert.ok(o.ms < slowest - 700, `the other account waited ${o.ms} ms, the greedy one's last ${slowest} ms`);
    assert.ok(health < 1500, `health waited ${health} ms`);

    // /public/verify, with no sign-in: counted per connection.
    const one = new Client();
    one.ip = '198.51.100.92';
    const two = new Client();
    two.ip = '198.51.100.93';
    const flood = [1, 2, 3].map(() => one.call('POST', '/public/verify', asFile(pdf)));
    await new Promise((r) => setTimeout(r, 50));
    const fair = two.call('POST', '/public/verify', asFile(pdf));
    const fl = await Promise.all(flood);
    assert.deepEqual(fl.map((r) => r.status).sort(), [200, 200, 429]);
    assert.equal((await fair).status, 200);
    // Nothing is left counted once the readings are done.
    assert.deepEqual(probeState(), { running: 0, waiting: 0, senders: 0 });
    // And afterwards the greedy sender is served again.
    probeLimits.holdMs = 0;
    assert.equal((await greedy.call('POST', '/files', asFile(pdf))).status, 200);
  } finally {
    Object.assign(probeLimits, saved);
  }
});

// ---- PDFs that are slow to parse without unpacking anything ----------------------------------------------------------
//
// The attack after the recheck: a page list (/Kids) of 1.6 or 2 million references, 17 to 22 MB, under the upload
// limit. Nothing in it unpacks, so the byte caps let it through, and inspectPdf then parsed it on the main thread for
// about 4 seconds, with /health waiting. The worker now counts objects and values while pdf-lib parses and stops at
// OBJECTS_MAX, ELEMENTS_MAX or LOAD_MS, so the main thread never parses such a file. A million empty objects (the
// same idea in another shape, 15 seconds of parsing) and a dictionary of 1.5 million entries are refused too.

function slowToParse(): Record<string, Buffer> {
  const refs = (n: number) => { const k = new Array(n); for (let i = 0; i < n; i++) k[i] = `${100 + i} 0 R`; return k.join(' '); };
  const wide = (n: number) => rawPdf([CATALOG, [`2 0 obj\n<< /Type /Pages /Kids [${refs(n)}] /Count ${n} >>\nendobj`], ['100 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] >>\nendobj']]);
  const empties: string[][] = [CATALOG, PAGES, pageObj()];
  for (let i = 0; i < 1_000_000; i++) empties.push([`${10 + i} 0 obj\nnull\nendobj`]);
  const entries: string[] = [];
  for (let i = 0; i < 1_500_000; i++) entries.push(`/K${i} ${i}`);
  return {
    'a page list of 1.6 million references': wide(1_600_000),
    'a page list of 2 million references': wide(2_000_000),
    'a million empty objects': rawPdf(empties),
    'a dictionary of 1.5 million entries': rawPdf([CATALOG, PAGES, pageObj(` /X << ${entries.join(' ')} >>`)]),
  };
}

// The longest the event loop was held up while `work` ran, measured by a timer that should fire every 10 ms, and the
// slowest /health asked over and over meanwhile.
async function stallDuring<T>(work: Promise<T>): Promise<{ got: T; loop: number; health: number }> {
  let loop = 0;
  let health = 0;
  let on = true;
  let last = Date.now();
  const tick = setInterval(() => { const t = Date.now(); loop = Math.max(loop, t - last - 10); last = t; }, 10);
  const asker = (async () => {
    while (on) {
      const s = Date.now();
      const h = await new Client().get('/health');
      assert.equal(h.status, 200);
      health = Math.max(health, Date.now() - s);
      await new Promise((r) => setTimeout(r, 50));
    }
  })();
  try {
    const got = await work;
    return { got, loop, health };
  } finally {
    on = false;
    clearInterval(tick);
    await asker;
  }
}

test('appsec-recheck-6: a file built to be slow to parse is refused in the worker; the main thread never parses it', async () => {
  const files = slowToParse();
  const { OBJECTS_MAX, ELEMENTS_MAX, LOAD_MS } = await import('../src/server/pdfprobe.ts');
  assert.ok(OBJECTS_MAX <= 75_000 && ELEMENTS_MAX <= 500_000 && LOAD_MS <= 1_500);
  const sender = await signUp('Kip Kids', 'kip-kids@example.com', '198.51.100.110');
  let n = 0;
  for (const [what, b] of Object.entries(files)) {
    assert.ok(b.length < 25_000_000, `${what} weighs ${b.length}, under the upload limit`);
    const p = await probePdf(b, { text: true });
    assert.match(p.refused || '', /built from far more parts|takes far too long to open/, `${what}: ${p.refused}`);
    const t0 = Date.now();
    const { got: up, loop, health } = await stallDuring(sender.call('POST', '/files', asFile(b)));
    assert.equal(up.status, 422, `${what}: ${JSON.stringify(up.data).slice(0, 300)}`);
    assert.equal(up.data.code, 'pdf_too_heavy', what);
    // Reading 20 MB of upload and handing it to the worker takes a little; parsing it for seconds does not happen.
    assert.ok(loop < 600, `${what}: the event loop was held up ${loop} ms during the upload`);
    assert.ok(health < 1000, `${what}: health waited ${health} ms during the upload`);
    assert.ok(Date.now() - t0 < 10_000, `${what}: the upload took ${Date.now() - t0} ms`);
    const anon = new Client();
    anon.ip = `198.51.100.${120 + n++}`;
    const v = await anon.call('POST', '/public/verify', asFile(b));
    assert.equal(v.status, 422, `${what}: ${JSON.stringify(v.data).slice(0, 300)}`);
    assert.equal(v.data.code, 'pdf_too_heavy', what);
  }
  // An ordinary document of 500 pages is far inside the limits.
  const doc = await PDFDocument.create();
  const f = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < 500; i++) doc.addPage([600, 800]).drawText(`Page ${i + 1} of an ordinary long document`, { x: 50, y: 700, size: 12, font: f });
  const long = await sender.call('POST', '/files', asFile(await doc.save()));
  assert.equal(long.status, 200, JSON.stringify(long.data).slice(0, 300));
  assert.equal(long.data.pages, 500);
});

test('appsec-recheck-7: the page tools refuse a stored file that is slow to parse, before pdf-lib opens it on the main thread', async () => {
  const { saveBlob, run, get } = await import('../src/server/db.ts');
  const { remakeFile } = await import('../src/server/pages.ts');
  const owner = await signUp('Pam Pagetools', 'pam-pagetools@example.com', '198.51.100.130');
  const file = await upload(owner, 2);
  const accountId = get('SELECT account_id FROM files WHERE id=?', file.id).account_id;
  // As a file kept from before the worker counted parsing: the stored bytes are the 2 million reference page list.
  run('UPDATE files SET sha256=? WHERE id=?', saveBlob(slowToParse()['a page list of 2 million references']), file.id);
  const { got, loop } = await stallDuring(remakeFile(accountId, file.id, [{ op: 'remove', page: 1 }]).then(() => null, (e: any) => e));
  assert.ok(got, 'the change is refused');
  assert.equal((got as any).status, 422, String(got));
  assert.equal((got as any).data?.code, 'pdf_too_heavy');
  assert.ok(loop < 600, `the event loop was held up ${loop} ms`);
});

test('appsec-recheck-8: what the source and the security page say about the limits is what the code does', async () => {
  const fs = await import('node:fs');
  const read = (p: string) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
  // The comment above the gate in storeUpload no longer says one file cannot stall the server.
  const routes = read('src/server/routes-envelopes.ts');
  assert.doesNotMatch(routes, /so one small file cannot stall or crash the server for everyone/);
  assert.match(routes, /they do not make that time zero/);
  const probe = read('src/server/pdfprobe.ts');
  assert.match(probe, /Ctx\.prototype\.assign = function/);
  assert.match(probe, /ObjParser\.prototype\.parseObject = function/);
  for (const p of ['docs/controls.md', 'docs/procurement/security-whitepaper.md']) {
    const s = read(p);
    assert.match(s, /75,000 objects or 500,000 values/, p);
    assert.match(s, /1\.5 seconds/, p);
    assert.doesNotMatch(s, /4 seconds to read/, p);
  }
});
