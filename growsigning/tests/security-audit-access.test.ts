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
