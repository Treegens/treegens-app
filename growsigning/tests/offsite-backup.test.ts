// Off-site backups (src/server/offsite.ts, src/server/offsitecrypt.ts, src/server/s3.ts, src/lib/backupkey.ts,
// scripts/restore-offsite.mjs). A fake S3 server runs in this test (node:http): it checks the AWS Signature V4 of every
// request with code of its own (itself checked against AWS's published example), takes multipart uploads by S3's rules
// (5 MB parts but the last, ETags, Content-MD5), records the Object Lock headers, can refuse them like a bucket
// without Object Lock, and refuses every DELETE. No network.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { boot, Client, signUp, simple, signAll, type Server } from './helpers.ts';
import { makeBackupKey, readKeyFile as readKeyFileBrowser, answerChallenge, openSealed } from '../src/lib/backupkey.ts';
import { offsiteSettings, offsiteSentence, offsiteHost } from '../src/lib/offsite.ts';
import { outsideServices } from '../src/lib/outside.ts';
import { dataPlace } from '../src/lib/dataplace.ts';
import { Sealer, Opener, KIND, HEADER_BYTES, ownerKeyFromPkcs8, readPublicKey, keyIdOf, entryHead, endEntry, signManifest, signerTextOf, unwrapKeyFile } from '../src/server/offsitecrypt.ts';
import { signRequest } from '../src/server/s3.ts';
import { totp, fromBase32 } from '../src/server/twostep.ts';
// @ts-ignore: plain JavaScript script, run by node
import { openArchive, readKeyFile as readKeyFileNode } from '../scripts/restore-offsite.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const OUT = path.join(ROOT, 'tests/out', `offsite-${process.pid}`);
const KEY = crypto.randomBytes(32).toString('base64');
const g = globalThis as any;
const sha = (b: crypto.BinaryLike) => crypto.createHash('sha256').update(b).digest('hex');
const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

// ---- An independent check of AWS Signature V4 -----------------------------------------------------------------------

type Raw = { method: string; path: string; query: string; headers: Record<string, string | string[] | undefined> };
function verifySigV4(r: Raw, keyId: string, secret: string, body: Buffer | null): string | null {
  const auth = String(r.headers.authorization || '');
  const m = auth.match(/^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([a-z0-9;-]+), Signature=([0-9a-f]{64})$/);
  if (!m) return 'no SigV4 authorization header';
  const [, id, day, region, signed, sig] = m;
  if (id !== keyId) return 'wrong key id';
  const names = signed.split(';');
  for (const need of ['host', 'x-amz-date', 'x-amz-content-sha256']) if (!names.includes(need)) return `${need} not signed`;
  for (const h of Object.keys(r.headers)) if ((h.startsWith('x-amz-') || h === 'content-md5') && !names.includes(h)) return `${h} sent but not signed`;
  const payload = String(r.headers['x-amz-content-sha256']);
  if (body && payload !== sha(body)) return 'the body is not the one signed';
  const q = r.query.split('&').filter(Boolean).map((p) => {
    const i = p.indexOf('=');
    const k = decodeURIComponent(i < 0 ? p : p.slice(0, i));
    const v = i < 0 ? '' : decodeURIComponent(p.slice(i + 1));
    return [enc(k), enc(v)];
  }).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('&');
  const ch = names.map((n) => `${n}:${String(r.headers[n] ?? '').trim().replace(/\s+/g, ' ')}\n`).join('');
  const canonical = [r.method, r.path, q, ch, signed, payload].join('\n');
  const toSign = ['AWS4-HMAC-SHA256', String(r.headers['x-amz-date']), `${day}/${region}/s3/aws4_request`, sha(canonical)].join('\n');
  const h = (k: crypto.BinaryLike, s: string) => crypto.createHmac('sha256', k).update(s).digest();
  const k = h(h(h(h(`AWS4${secret}`, day), region), 's3'), 'aws4_request');
  return crypto.createHmac('sha256', k).update(toSign).digest('hex') === sig ? null : 'signature does not match';
}

// ---- The fake S3 server -------------------------------------------------------------------------------------------

type Obj = { file: string; size: number; lock: { mode: string; until: string } | null; versionId: string; at: number };
class FakeS3 {
  keyId = 'GSTESTKEY0000000001';
  secret = 'fake/secret+for-the-tests-0123456789abcd';
  bucket = 'gs-backups';
  dir: string;
  objects = new Map<string, Obj>();
  // Every version of every name, as a bucket with Object Lock keeps them (writing a name again adds a version).
  versions = new Map<string, Obj[]>();
  // When set, the time the storage stamps on what it takes (LastModified).
  clock: (() => number) | null = null;
  // A key that may write files but not set their lock (Backblaze without writeFileRetentions): 403 on lock headers.
  keyMayNotLock = false;
  uploads = new Map<string, { key: string; lock: Obj['lock']; parts: Map<number, { file: string; size: number; etag: string }> }>();
  requests: { method: string; key: string; query: string; lock: Obj['lock']; md5: boolean; problem: string | null }[] = [];
  deletes = 0;
  noLock = false;
  refuse: { status: number; code: string; message: string } | null = null;
  failTimes = 0;
  received = 0;
  server!: http.Server;
  port = 0;
  constructor(tag: string) {
    this.dir = path.join(OUT, `s3-${tag}`);
    fs.mkdirSync(this.dir, { recursive: true });
  }
  get endpoint() {
    return `http://127.0.0.1:${this.port}`;
  }
  env() {
    return { BACKUP_S3_ENDPOINT: this.endpoint, BACKUP_S3_REGION: 'eu-central-003', BACKUP_S3_BUCKET: this.bucket, BACKUP_S3_KEY_ID: this.keyId, BACKUP_S3_SECRET: this.secret };
  }
  async start() {
    this.server = http.createServer((req, res) => {
      const parts: Buffer[] = [];
      req.on('data', (d) => parts.push(d));
      req.on('end', () => {
        try {
          this.handle(req, res, Buffer.concat(parts));
        } catch (e: any) {
          this.xml(res, 500, 'InternalError', e.message);
        }
      });
    });
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.port = (this.server.address() as any).port;
  }
  stop() {
    return new Promise<void>((r) => this.server.close(() => r()));
  }
  xml(res: http.ServerResponse, status: number, code: string, message: string, extra = '') {
    res.writeHead(status, { 'content-type': 'application/xml' });
    res.end(`<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${message}</Message>${extra}</Error>`);
  }
  handle(req: http.IncomingMessage, res: http.ServerResponse, body: Buffer) {
    this.received += body.length;
    const [rawPath, query = ''] = String(req.url).split(/\?(.*)/s);
    const problem = verifySigV4({ method: req.method!, path: rawPath, query, headers: req.headers as any }, this.keyId, this.secret, body.length ? body : null);
    const lockMode = req.headers['x-amz-object-lock-mode'] as string | undefined;
    const lock = lockMode ? { mode: lockMode, until: String(req.headers['x-amz-object-lock-retain-until-date']) } : null;
    const segs = rawPath.split('/').slice(1).map(decodeURIComponent);
    const key = segs.slice(1).join('/');
    this.requests.push({ method: req.method!, key, query, lock, md5: !!req.headers['content-md5'], problem });
    if (problem) return this.xml(res, 403, 'SignatureDoesNotMatch', problem);
    if (segs[0] !== this.bucket) return this.xml(res, 404, 'NoSuchBucket', 'The specified bucket does not exist');
    if (req.method === 'DELETE') {
      this.deletes++;
      return this.xml(res, 403, 'AccessDenied', 'This key may not delete.');
    }
    // An error the way some services send it: with the request echoed back (it must never reach a log or a page).
    if (this.refuse) return this.xml(res, this.refuse.status, this.refuse.code, this.refuse.message, `<AWSAccessKeyId>${this.keyId}</AWSAccessKeyId><StringToSign>AWS4-HMAC-SHA256 ${this.keyId}</StringToSign>`);
    if (this.failTimes > 0) {
      this.failTimes--;
      return this.xml(res, 500, 'InternalError', 'Try again.');
    }
    const q = new URLSearchParams(query);
    const md5ok = () => {
      const want = req.headers['content-md5'];
      return !want || want === crypto.createHash('md5').update(body).digest('base64');
    };
    if (lock && this.noLock) return this.xml(res, 400, 'InvalidRequest', 'Bucket is missing Object Lock Configuration');
    if (lock && this.keyMayNotLock) return this.xml(res, 403, 'AccessDenied', 'not entitled');
    if (lock && (lock.mode !== 'COMPLIANCE' || !Number.isFinite(Date.parse(lock.until)))) return this.xml(res, 400, 'InvalidArgument', 'Bad lock.');
    if (req.method === 'POST' && q.has('uploads')) {
      const id = crypto.randomBytes(8).toString('hex');
      this.uploads.set(id, { key, lock, parts: new Map() });
      res.writeHead(200, { 'content-type': 'application/xml' });
      return res.end(`<InitiateMultipartUploadResult><Bucket>${this.bucket}</Bucket><Key>${key}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
    }
    if (req.method === 'PUT' && q.has('uploadId')) {
      const u = this.uploads.get(q.get('uploadId')!);
      if (!u || u.key !== key) return this.xml(res, 404, 'NoSuchUpload', 'No such upload.');
      if (u.lock && !req.headers['content-md5']) return this.xml(res, 400, 'InvalidRequest', 'Content-MD5 is required for a part of a locked object.');
      if (!md5ok()) return this.xml(res, 400, 'BadDigest', 'The Content-MD5 you specified did not match.');
      const n = Number(q.get('partNumber'));
      const file = path.join(this.dir, `part-${q.get('uploadId')}-${n}`);
      fs.writeFileSync(file, body);
      const etag = `"${crypto.createHash('md5').update(body).digest('hex')}"`;
      u.parts.set(n, { file, size: body.length, etag });
      res.writeHead(200, { etag });
      return res.end();
    }
    if (req.method === 'POST' && q.has('uploadId')) {
      const u = this.uploads.get(q.get('uploadId')!);
      if (!u) return this.xml(res, 404, 'NoSuchUpload', 'No such upload.');
      const listed = [...body.toString().matchAll(/<Part><PartNumber>(\d+)<\/PartNumber><ETag>([^<]+)<\/ETag><\/Part>/g)].map((m) => ({ n: Number(m[1]), etag: m[2].replace(/&quot;/g, '"') }));
      if (!listed.length) return this.xml(res, 400, 'MalformedXML', 'No parts.');
      const file = path.join(this.dir, `obj-${crypto.randomBytes(6).toString('hex')}`);
      const fd = fs.openSync(file, 'w');
      let size = 0;
      for (const [i, p] of listed.entries()) {
        const have = u.parts.get(p.n);
        if (!have || have.etag !== p.etag) return this.xml(res, 400, 'InvalidPart', `Part ${p.n} is not there.`);
        if (i < listed.length - 1 && have.size < 5 * 1024 * 1024) return this.xml(res, 400, 'EntityTooSmall', 'Your proposed upload is smaller than the minimum allowed object size.');
        const b = fs.readFileSync(have.file);
        fs.writeSync(fd, b);
        size += b.length;
        fs.rmSync(have.file);
      }
      fs.closeSync(fd);
      this.store(key, file, size, u.lock);
      this.uploads.delete(q.get('uploadId')!);
      res.writeHead(200, { 'content-type': 'application/xml' });
      return res.end(`<CompleteMultipartUploadResult><Key>${key}</Key></CompleteMultipartUploadResult>`);
    }
    if (req.method === 'PUT') {
      if (lock && !req.headers['content-md5']) return this.xml(res, 400, 'InvalidRequest', 'Content-MD5 is required for a locked object.');
      if (!md5ok()) return this.xml(res, 400, 'BadDigest', 'The Content-MD5 you specified did not match.');
      const file = path.join(this.dir, `obj-${crypto.randomBytes(6).toString('hex')}`);
      fs.writeFileSync(file, body);
      this.store(key, file, body.length, lock);
      res.writeHead(200, { etag: `"${crypto.createHash('md5').update(body).digest('hex')}"` });
      return res.end();
    }
    if (req.method === 'GET' && q.get('list-type') === '2') {
      const prefix = q.get('prefix') || '';
      const items = [...this.objects.entries()].filter(([k]) => k.startsWith(prefix)).map(([k, o]) => `<Contents><Key>${k}</Key><Size>${o.size}</Size><LastModified>${new Date(o.at).toISOString()}</LastModified></Contents>`);
      res.writeHead(200, { 'content-type': 'application/xml' });
      return res.end(`<ListBucketResult><IsTruncated>false</IsTruncated>${items.join('')}</ListBucketResult>`);
    }
    if (req.method === 'GET' && !key && q.has('versions')) {
      const prefix = q.get('prefix') || '';
      const items = [...this.versions.entries()].filter(([k]) => k.startsWith(prefix)).flatMap(([k, vs]) => vs.map((o, i) =>
        `<Version><Key>${k}</Key><VersionId>${o.versionId}</VersionId><IsLatest>${i === vs.length - 1}</IsLatest><LastModified>${new Date(o.at).toISOString()}</LastModified><Size>${o.size}</Size></Version>`));
      res.writeHead(200, { 'content-type': 'application/xml' });
      return res.end(`<ListVersionsResult><IsTruncated>false</IsTruncated>${items.join('')}</ListVersionsResult>`);
    }
    if (req.method === 'GET' || req.method === 'HEAD') {
      const vid = q.get('versionId');
      const o = vid ? (this.versions.get(key) || []).find((v) => v.versionId === vid) : this.objects.get(key);
      if (o && q.has('retention')) {
        if (!o.lock) return this.xml(res, 404, 'NoSuchObjectLockConfiguration', 'The specified object does not have a ObjectLock configuration');
        res.writeHead(200, { 'content-type': 'application/xml' });
        return res.end(`<Retention><Mode>${o.lock.mode}</Mode><RetainUntilDate>${o.lock.until}</RetainUntilDate></Retention>`);
      }
      if (!o) return this.xml(res, 404, 'NoSuchKey', 'The specified key does not exist.');
      res.writeHead(200, { 'content-length': String(o.size), ...(o.lock ? { 'x-amz-object-lock-mode': o.lock.mode, 'x-amz-object-lock-retain-until-date': o.lock.until } : {}) });
      if (req.method === 'HEAD') return res.end();
      return void fs.createReadStream(o.file).pipe(res);
    }
    return this.xml(res, 405, 'MethodNotAllowed', 'No.');
  }
  read(key: string) {
    return fs.readFileSync(this.objects.get(key)!.file);
  }
  store(key: string, file: string, size: number, lock: Obj['lock'], at?: number) {
    const o: Obj = { file, size, lock, versionId: crypto.randomBytes(10).toString('hex'), at: at ?? (this.clock ? this.clock() : Date.now()) };
    this.objects.set(key, o);
    if (!this.versions.has(key)) this.versions.set(key, []);
    this.versions.get(key)!.push(o);
    return o;
  }
  /** What someone who holds a write key of the bucket can do: put any bytes under any name, with a lock or not. */
  plant(key: string, body: Buffer, o: { lock?: Obj['lock']; at?: number } = {}) {
    const file = path.join(this.dir, `obj-${crypto.randomBytes(6).toString('hex')}`);
    fs.writeFileSync(file, body);
    return this.store(key, file, body.length, o.lock ?? null, o.at);
  }
  /** Empties the bucket (between tests that count what is in it). */
  clear() {
    this.objects.clear();
    this.versions.clear();
  }
}

// ---- The server under test ------------------------------------------------------------------------------------------

let server: Server;
let s3: FakeS3;
let operator: Client;
let alice: Client;
let completed: any;
let ownerKey: { publicKey: string; keyId: string; fileText: string; fileName: string };
let keyFile = '';
const OFFSITE_KEYS = ['BACKUP_S3_ENDPOINT', 'BACKUP_S3_REGION', 'BACKUP_S3_BUCKET', 'BACKUP_S3_KEY_ID', 'BACKUP_S3_SECRET', 'BACKUP_PROVIDER_NAME', 'BACKUP_PROVIDER_COUNTRY', 'BACKUP_REGION_NAME', 'BACKUP_RETAIN_DAYS', 'BACKUP_PUBLIC_KEY', 'BACKUP_HOUR'];
const setEnv = (e: Record<string, string | undefined>) => {
  for (const [k, v] of Object.entries(e)) if (v === undefined) delete process.env[k];
  else process.env[k] = v;
};
let offsite: typeof import('../src/server/offsite.ts');
let logs: string[] = [];
const realLog = console.log, realErr = console.error;

before(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  process.env.FILE_ENCRYPTION_KEY = KEY;
  process.env.OPERATOR_EMAILS = 'olga@offsite.example';
  process.env.SUPPORT_EMAIL = 'help@offsite.example';
  // Everything the server logs while these tests run is kept, to look for secrets in it.
  console.log = (...a: any[]) => (logs.push(a.join(' ')), undefined);
  console.error = (...a: any[]) => (logs.push(a.join(' ')), undefined);
  server = await boot();
  await import('../src/server/routes-offsite.ts');
  offsite = await import('../src/server/offsite.ts');
  s3 = new FakeS3('main');
  await s3.start();
  setEnv({ ...s3.env(), BACKUP_PROVIDER_NAME: 'Backblaze, Inc.', BACKUP_PROVIDER_COUNTRY: 'United States', BACKUP_REGION_NAME: 'Amsterdam, Netherlands' });
  operator = await signUp('Olga Operator', 'olga@offsite.example', '198.51.100.31');
  alice = await signUp('Alice Sender', 'alice@offsite.example', '198.51.100.32');
  completed = await simple(alice, 'sam@offsite.example');
  assert.equal((await alice.post(`/envelopes/${completed.id}/send`)).status, 200);
  assert.equal((await signAll(completed.id, 'sam@offsite.example')).status, 200);
});
after(async () => {
  console.log = realLog;
  console.error = realErr;
  await s3?.stop();
  fs.rmSync(OUT, { recursive: true, force: true });
});

// ---- 1. The signature and the format -------------------------------------------------------------------------------

test('SigV4: the fake server checks signatures the way AWS does (its published example), and the client signs every request right', () => {
  // AWS's example "GET Object" (Signature Version 4, header based): this is the signature AWS documents for it.
  const aws = { method: 'GET', path: '/test.txt', query: '', headers: { host: 'examplebucket.s3.amazonaws.com', range: 'bytes=0-9', 'x-amz-content-sha256': sha(''), 'x-amz-date': '20130524T000000Z',
    authorization: 'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41' } };
  assert.equal(verifySigV4(aws, 'AKIAIOSFODNN7EXAMPLE', 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', null), null);
  assert.equal(verifySigV4({ ...aws, headers: { ...aws.headers, range: 'bytes=0-10' } }, 'AKIAIOSFODNN7EXAMPLE', 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', null), 'signature does not match');
  // The client's own signer, with a key that needs encoding and a query with an empty value.
  const cfg = { endpoint: 'https://s3.eu-central-003.backblazeb2.com', region: 'eu-central-003', bucket: 'b-1', keyId: 'KID', secret: 'S3cr3t/+=' };
  const s = signRequest(cfg, 'POST', 'backups/2026-11-30/a b(1).gsb', { uploads: '' }, { 'x-amz-object-lock-mode': 'COMPLIANCE' }, sha(''), new Date('2026-11-30T02:00:00Z'));
  assert.equal(s.url.pathname, '/b-1/backups/2026-11-30/a%20b%281%29.gsb');
  assert.equal(verifySigV4({ method: 'POST', path: s.url.pathname, query: s.url.search.slice(1), headers: s.headers }, 'KID', 'S3cr3t/+=', null), null);
});

test('format: a sealed stream opens only whole, in order, with its own key; chunks cannot be changed, dropped, swapped or cut', async () => {
  const k = await makeBackupKey(new Date('2026-11-30T00:00:00Z'), 'https://growsigning.com');
  const der = Buffer.from(k.fileText.match(/-----BEGIN GROWSIGNING BACKUP KEY-----([\s\S]*?)-----END/)![1].replace(/\s+/g, ''), 'base64');
  const owner = ownerKeyFromPkcs8(der);
  const raw = readPublicKey(k.publicKey)!;
  assert.equal(owner.keyId, keyIdOf(raw));
  assert.equal(owner.keyId, k.keyId, 'the browser and the server agree on the key id');
  const data = crypto.randomBytes(5000);
  const sealed = (() => {
    const s = new Sealer(raw, KIND.archive, 1024);
    return Buffer.concat([...s.push(data.subarray(0, 1500)), ...s.push(data.subarray(1500)), ...s.end()]);
  })();
  assert.ok(Opener.openAll(owner, sealed, KIND.archive).equals(data));
  // In pieces of any size.
  const o = new Opener(owner);
  const got: Buffer[] = [];
  for (let i = 0; i < sealed.length; i += 333) got.push(...o.push(sealed.subarray(i, i + 333)));
  o.end();
  assert.ok(Buffer.concat(got).equals(data));
  // The size of a sealed object exactly: header, 5 chunks of 1024 (last 904), 5 bytes and a tag each.
  assert.equal(sealed.length, HEADER_BYTES + 5 * 21 + 5000);
  // Exactly divisible: the last chunk is empty and still marked last.
  const even = Buffer.concat([...(() => { const s = new Sealer(raw, KIND.archive, 1000); return [...s.push(data), ...s.end()]; })()]);
  assert.ok(Opener.openAll(owner, even).equals(data));
  assert.throws(() => Opener.openAll(owner, even.subarray(0, even.length - 21)), /cut short/);
  // The kind is bound: a manifest is not taken as an archive.
  assert.throws(() => Opener.openAll(owner, Sealer.sealAll(raw, KIND.manifest, Buffer.from('{}')), KIND.archive), /not the kind/);
});

// ---- 2. The owner's key, made in the browser -----------------------------------------------------------------------

test('backup key: made with WebCrypto, the private half only in the file, the public half stored, checked by a challenge', async () => {
  // Under Node's webcrypto, the same code the browser runs, with the server's signing key the page shows.
  const signer = (await operator.get('/operator/backups')).data.signer;
  assert.match(signer, /^gsbs1\.[A-Za-z0-9_-]{43}$/);
  ownerKey = await makeBackupKey(new Date('2026-11-30T09:00:00Z'), 'https://growsigning.com', { signer });
  assert.ok(ownerKey.fileText.includes(`Server signing key: ${signer}\n`), 'the key file names the server that signs the backups');
  assert.match(ownerKey.fileText, /Move it out of your Downloads folder/);
  // The server's signing key is kept sealed in the database, like other private values.
  assert.equal(server.db.get("SELECT hex(substr(value, 1, 4)) h FROM offsite_state WHERE name='signer'").h, Buffer.from('\u0001c1|').toString('hex').toUpperCase());
  assert.equal(ownerKey.fileName, 'growsigning-backup-key-2026-11-30.txt');
  assert.match(ownerKey.fileText, /^GrowSigning backup key\n/);
  assert.match(ownerKey.fileText, /Keep it in two safe places/);
  assert.match(ownerKey.fileText, /Without this file no backup can be read\. Nobody at GrowSigning can recover it/);
  assert.match(ownerKey.fileText, /Key id: [0-9a-f]{4} [0-9a-f]{4} [0-9a-f]{4} [0-9a-f]{4}\n/);
  assert.ok(!/\u2014/.test(ownerKey.fileText));
  assert.match(ownerKey.publicKey, /^gsbk1\.[A-Za-z0-9_-]{87}$/);
  keyFile = path.join(OUT, ownerKey.fileName);
  fs.writeFileSync(keyFile, ownerKey.fileText);
  // Before a key: the page says so and backups do not run.
  let o = (await operator.get('/operator/backups')).data;
  assert.equal(o.asked, true);
  assert.equal(o.on, true);
  assert.equal(o.key, null);
  assert.equal((await operator.post('/operator/backups/run')).status, 409);
  // Only an operator.
  assert.equal((await alice.get('/operator/backups')).status, 404);
  assert.equal((await alice.post('/operator/backups/key', { public_key: ownerKey.publicKey })).status, 404);
  // Only the public half goes to the server.
  assert.equal((await operator.post('/operator/backups/key', { public_key: 'gsbk1.notakey' })).status, 400);
  const r = await operator.post('/operator/backups/key', { public_key: ownerKey.publicKey });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.key_id, ownerKey.keyId);
  o = (await operator.get('/operator/backups')).data;
  assert.equal(o.key.id, ownerKey.keyId);
  assert.equal(o.key.source, 'page');
  assert.equal(o.key.checked_at, null);
  // Every operator was emailed, and the operator's security record has a line.
  const mail = server.db.all("SELECT to_email, subject FROM emails WHERE subject='The backup key was made'");
  assert.deepEqual(mail.map((m) => m.to_email).sort(), ['help@offsite.example', 'olga@offsite.example']);
  const acct = server.db.get("SELECT m.account_id FROM memberships m JOIN users u ON u.id=m.user_id WHERE u.email='olga@offsite.example'").account_id;
  assert.ok(server.db.all("SELECT details FROM security_events WHERE account_id=? AND kind='settings.changed'", acct).some((e) => /backup key made/.test(e.details)));
  // Check my key: the browser opens the challenge with the file and sends what was in it.
  let ch = (await operator.post('/operator/backups/challenge')).data;
  const answer = await answerChallenge(ownerKey.fileText, ch.sealed);
  const ok = await operator.post('/operator/backups/check', { answer });
  assert.equal(ok.data.ok, true, JSON.stringify(ok.data));
  assert.ok((await operator.get('/operator/backups')).data.key.checked_at);
  // A challenge works once.
  assert.equal((await operator.post('/operator/backups/check', { answer })).data.ok, false);
  // Another key file is refused in the browser, in words that name both ids, and a made-up answer by the server.
  const other = await makeBackupKey();
  ch = (await operator.post('/operator/backups/challenge')).data;
  await assert.rejects(answerChallenge(other.fileText, ch.sealed), /This key file is the key with id .* and the backups are sealed to the key with id/);
  assert.equal((await operator.post('/operator/backups/check', { answer: crypto.randomBytes(32).toString('base64url') })).data.ok, false);
  await assert.rejects(readKeyFileBrowser('hello'), /not a GrowSigning backup key file/);
  // The browser and the server open the same bytes.
  ch = (await operator.post('/operator/backups/challenge')).data;
  const der = Buffer.from(ownerKey.fileText.match(/-----BEGIN GROWSIGNING BACKUP KEY-----([\s\S]*?)-----END/)![1].replace(/\s+/g, ''), 'base64');
  assert.ok(Buffer.from(await openSealed(ownerKey.fileText, ch.sealed)).equals(Opener.openAll(ownerKeyFromPkcs8(der), Buffer.from(ch.sealed, 'base64'), KIND.challenge)));
});

test('backup key: replacing it needs the old key file, or a plain "it is lost" that waits 48 hours and any operator can stop; the setting wins', async () => {
  const next = await makeBackupKey();
  // Neither proof nor "lost": refused.
  assert.equal((await operator.post('/operator/backups/key', { public_key: next.publicKey })).status, 409);
  // A wrong proof: refused, nothing changed.
  await operator.post('/operator/backups/challenge', { purpose: 'replace' });
  let r = await operator.post('/operator/backups/key', { public_key: next.publicKey, proof: crypto.randomBytes(32).toString('base64url') });
  assert.equal(r.status, 403);
  assert.match(r.data.error || r.data.message || JSON.stringify(r.data), /did not open the check/);
  assert.equal(offsite.backupKey()!.id, ownerKey.keyId);
  // The check ran out (or was never asked for): said as that, never as "the file is wrong".
  let ch = (await operator.post('/operator/backups/challenge', { purpose: 'replace' })).data;
  const late = await answerChallenge(ownerKey.fileText, ch.sealed);
  const row = server.db.get("SELECT name, value FROM offsite_state WHERE name LIKE 'challenge:replace:%'");
  server.db.run('UPDATE offsite_state SET value=? WHERE name=?', JSON.stringify({ ...JSON.parse(row.value), exp: Date.now() - 1000 }), row.name);
  r = await operator.post('/operator/backups/key', { public_key: next.publicKey, proof: late });
  assert.equal(r.status, 409);
  assert.match(JSON.stringify(r.data), /ran out/);
  assert.ok(!/did not open/.test(JSON.stringify(r.data)));
  // "Check my key" in another tab between the two steps does not use up the replacement's check.
  ch = (await operator.post('/operator/backups/challenge', { purpose: 'replace' })).data;
  const proof = await answerChallenge(ownerKey.fileText, ch.sealed);
  const other = (await operator.post('/operator/backups/challenge')).data;
  assert.equal((await operator.post('/operator/backups/check', { answer: await answerChallenge(ownerKey.fileText, other.sealed) })).data.ok, true);
  // With two-step login on, every change of the key needs a current code, not only the session.
  const uid = server.db.get("SELECT id FROM users WHERE email='olga@offsite.example'").id;
  const secret = 'KRUGS4ZANFZSA5DIMUQGC3DTO4QGC3DE';
  server.db.run('UPDATE users SET two_step_secret=?, two_step_on_at=?, two_step_codes=? WHERE id=?', secret, new Date().toISOString(), '[]', uid);
  try {
    assert.equal((await operator.get('/operator/backups')).data.code_needed, true);
    r = await operator.post('/operator/backups/key', { public_key: next.publicKey, proof });
    assert.equal(r.status, 403);
    assert.equal(r.data.code, 'code_needed');
    r = await operator.post('/operator/backups/key', { public_key: next.publicKey, proof, code: '000000' === totp(fromBase32(secret)) ? '111111' : '000000' });
    assert.equal(r.status, 401);
    assert.equal(offsite.backupKey()!.id, ownerKey.keyId, 'nothing changed without the code');
    // The check was not used up by the refusals: with the right code, the old key file's answer is taken.
    r = await operator.post('/operator/backups/key', { public_key: next.publicKey, proof, code: totp(fromBase32(secret)) });
    assert.equal(r.status, 200, JSON.stringify(r.data));
  } finally {
    server.db.run('UPDATE users SET two_step_secret=NULL, two_step_on_at=NULL, two_step_codes=NULL, two_step_last_step=NULL WHERE id=?', uid);
  }
  assert.equal(offsite.backupKey()!.id, next.keyId);
  assert.deepEqual((await operator.get('/operator/backups')).data.old_keys.map((k: any) => k.key_id), [ownerKey.keyId]);
  // Lost: the new key waits. Backups stay sealed to the key in use, every operator hears how to stop it.
  r = await operator.post('/operator/backups/key', { public_key: ownerKey.publicKey, lost_old_key: true });
  assert.equal(r.status, 200);
  assert.ok(Math.abs(Date.parse(r.data.held_until) - Date.now() - offsite.KEY_HOLD_HOURS * 3600_000) < 60_000);
  assert.equal(offsite.backupKey()!.id, next.keyId, 'not used yet');
  let o = (await operator.get('/operator/backups')).data;
  assert.equal(o.pending_key.key_id, ownerKey.keyId);
  let mail = server.db.get("SELECT html FROM emails WHERE subject='A new backup key was asked for without the old key file' ORDER BY id DESC LIMIT 1").html;
  assert.match(mail, /Backups keep using the key in use for 48 hours/);
  assert.match(mail, /Stop the new key/);
  // Any operator can stop it.
  assert.equal((await operator.post('/operator/backups/key/cancel')).data.stopped, true);
  assert.equal((await operator.get('/operator/backups')).data.pending_key, null);
  assert.ok(server.db.get("SELECT 1 x FROM emails WHERE subject='The new backup key was stopped'"));
  // Asked again and not stopped: in use once the 48 hours are over, and the operators hear it.
  await operator.post('/operator/backups/key', { public_key: ownerKey.publicKey, lost_old_key: true });
  assert.equal(offsite.promotePending(Date.now() + 47 * 3600_000), null);
  assert.equal(offsite.backupKey()!.id, next.keyId);
  assert.equal(offsite.promotePending(Date.now() + 49 * 3600_000)!.key_id, ownerKey.keyId);
  assert.equal(offsite.backupKey()!.id, ownerKey.keyId);
  assert.equal(offsite.pendingKey(), null);
  await new Promise((res) => setTimeout(res, 100));
  assert.ok(server.db.get("SELECT 1 x FROM emails WHERE subject='The new backup key is now in use'"));
  // The page says the key can be changed from it until BACKUP_PUBLIC_KEY pins it.
  o = (await operator.get('/operator/backups')).data;
  assert.equal(o.key_pinned, false);
  assert.equal(o.key.public_key, ownerKey.publicKey);
  // BACKUP_PUBLIC_KEY wins, and the page cannot change it.
  process.env.BACKUP_PUBLIC_KEY = next.publicKey;
  try {
    assert.equal(offsite.backupKey()!.source, 'setting');
    assert.equal((await operator.get('/operator/backups')).data.key_pinned, true);
    assert.equal((await operator.post('/operator/backups/key', { public_key: (await makeBackupKey()).publicKey, lost_old_key: true })).status, 409);
  } finally {
    delete process.env.BACKUP_PUBLIC_KEY;
  }
  assert.equal(offsite.backupKey()!.id, ownerKey.keyId);
});

// ---- 3. A backup and its restore -----------------------------------------------------------------------------------

const tablesOf = (file: string, skip: string[] = []) => {
  const { DatabaseSync } = (process as any).getBuiltinModule('node:sqlite');
  const d = new DatabaseSync(file, { readOnly: true });
  try {
    const out: Record<string, string[]> = {};
    for (const { name } of d.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as any[])
      if (!skip.includes(name)) out[name] = (d.prepare(`SELECT * FROM "${name}"`).all() as any[]).map((r) => JSON.stringify(r)).sort();
    return out;
  } finally {
    d.close();
  }
};
const restoreCli = (args: string[], env: Record<string, string | undefined> = {}) => {
  const e: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...process.env, ...s3.env(), ...env })) if (v !== undefined) e[k] = v;
  delete e.DATA_DIR;
  const cwd = path.join(OUT, `cwd-${crypto.randomBytes(3).toString('hex')}`);
  fs.mkdirSync(cwd, { recursive: true });
  return new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
    const p = spawn(process.execPath, [path.join(ROOT, 'scripts/restore-offsite.mjs'), ...args], { cwd, env: e });
    let stdout = '', stderr = '';
    p.stdout.on('data', (d) => (stdout += d));
    p.stderr.on('data', (d) => (stderr += d));
    p.on('close', (status) => resolve({ status, stdout, stderr }));
  });
};

let first: any;
let second: any;
test('backup: one consistent copy of the database and every stored file, sealed, in 5 MB parts, write-once, and never a delete', async () => {
  // A large stored file, so the archive goes up in several parts.
  const big = server.db.saveBlob(crypto.randomBytes(11 * 1024 * 1024));
  const secretFile = fs.readFileSync(path.join(process.env.DATA_DIR!, 'secret'), 'utf8').trim();
  let lateFile = '';
  const before = Date.now();
  first = await offsite.backupNow({
    trigger: 'test', partSize: 5 * 1024 * 1024, chunkSize: 256 * 1024,
    // A file stored after the stored files were linked and before the database is copied: the copy holds both.
    onStep: async (step) => {
      if (step === 'files') lateFile = server.db.saveBlob(crypto.randomBytes(1000));
    },
  });
  assert.equal(first.status, 'ok', JSON.stringify(first));
  assert.match(first.object, /^backups\/\d{4}-\d\d-\d\d\/[0-9a-f]{24}\.gsb$/);
  const run = server.db.get('SELECT * FROM offsite_runs WHERE id=?', first.id);
  assert.equal(run.status, 'ok');
  assert.equal(run.write_once, 1);
  assert.equal(run.key_id, ownerKey.keyId);
  assert.ok(Math.abs(Date.parse(run.retain_until) - before - 30 * 864e5) < 60_000, 'kept 30 days');
  // In the bucket: the archive in 3 parts, and its manifest next to it.
  assert.deepEqual([...s3.objects.keys()].sort(), [first.object, first.object.replace('.gsb', '.manifest.gsb')].sort());
  const uploads = s3.requests.filter((r) => r.method === 'PUT' && /uploadId=/.test(r.query));
  assert.equal(uploads.length, 3);
  // Every request signed right, every write with the lock in compliance mode until 30 days from now and Content-MD5.
  assert.deepEqual(s3.requests.filter((r) => r.problem), []);
  const writes = s3.requests.filter((r) => r.method === 'PUT' || (r.method === 'POST' && /uploads/.test(r.query)));
  for (const w of writes.filter((w) => !/uploadId=/.test(w.query))) {
    assert.equal(w.lock?.mode, 'COMPLIANCE', w.key);
    assert.ok(Math.abs(Date.parse(w.lock!.until) - Date.parse(run.retain_until)) < 2000);
  }
  for (const w of s3.requests.filter((r) => r.method === 'PUT')) assert.ok(w.md5, 'Content-MD5 on every PUT');
  for (const o of s3.objects.values()) assert.equal(o.lock?.mode, 'COMPLIANCE');
  assert.equal(s3.deletes, 0);
  assert.ok(!s3.requests.some((r) => r.method === 'DELETE'), 'no DELETE, also not to abort an upload');
  // Nothing readable in the bucket: not the secret, not the file key, not a name or an address, not the database.
  for (const k of s3.objects.keys()) {
    const b = s3.read(k);
    for (const s of [secretFile, KEY, 'alice@offsite.example', 'Sam Signer', 'SQLite format 3']) assert.equal(b.indexOf(Buffer.from(s)), -1, `${k} holds ${s.slice(0, 12)}`);
  }
  assert.ok(lateFile);
  (g as any).__bigBlob = big;
  (g as any).__lateBlob = lateFile;
});

test('restore: a round trip gives back the database, every stored file, sealed columns and the keys, and every chain checks', async () => {
  const target = path.join(OUT, 'restored');
  const r = await restoreCli(['--key', keyFile, 'latest', target]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /Restored into .*restored: the database and \d+ stored files, every part checked\./);
  assert.match(r.stdout, /Everything checks\./);
  // Every stored file, byte for byte, the late one and the big one too.
  const blobs = fs.readdirSync(path.join(process.env.DATA_DIR!, 'blobs')).filter((n) => /^[0-9a-f]{64}$/.test(n));
  assert.deepEqual(fs.readdirSync(path.join(target, 'blobs')).sort(), blobs.sort());
  for (const n of blobs) assert.ok(fs.readFileSync(path.join(target, 'blobs', n)).equals(fs.readFileSync(path.join(process.env.DATA_DIR!, 'blobs', n))), n);
  assert.ok(blobs.includes(g.__lateBlob) && blobs.includes(g.__bigBlob));
  // The database row for row (but the record of the run itself, which went on after the copy).
  const skip = ['offsite_runs', 'offsite_state', 'emails', 'support_requests'];
  assert.deepEqual(tablesOf(path.join(target, 'sign.db'), skip), tablesOf(path.join(process.env.DATA_DIR!, 'sign.db'), skip));
  // Sealed columns stay sealed in the copy, and open with the key that came out of it.
  const sig = new ((process as any).getBuiltinModule('node:sqlite').DatabaseSync)(path.join(target, 'sign.db'), { readOnly: true });
  try {
    const row = sig.prepare('SELECT signature_png FROM recipients WHERE envelope_id=?').get(completed.id) as any;
    assert.ok(String(row.signature_png).startsWith('\u0001c1|'), 'the signature is still sealed in the restored database');
  } finally {
    sig.close();
  }
  // The keys for the new server: next to the folder, not in it, for this user only.
  const settings = `${target}.settings.txt`;
  assert.equal(fs.statSync(settings).mode & 0o777, 0o600);
  const text = fs.readFileSync(settings, 'utf8');
  assert.ok(text.includes(`APP_SECRET=${fs.readFileSync(path.join(process.env.DATA_DIR!, 'secret'), 'utf8').trim()}`));
  assert.ok(text.includes(`FILE_ENCRYPTION_KEY=${KEY}`));
  assert.ok(!fs.readdirSync(target).includes('secret') && !fs.readdirSync(target).some((n) => /settings|keys/.test(n)));
  // It never writes into a folder that has anything in it.
  const again = await restoreCli(['--key', keyFile, 'latest', target]);
  assert.equal(again.status, 1);
  assert.match(again.stderr, /is not empty/);
  // --list shows it, with the manifest's facts when given the key; --check opens it and writes nothing.
  const list = await restoreCli(['--list', '--key', keyFile]);
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, new RegExp(`${first.object.replace(/\./g, '\\.')}  [\\d.]+ MB · made \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d · \\d+ stored files · locked until \\d{4}-\\d\\d-\\d\\d · signed by this server\n`));
  assert.match(r.stdout, /Signed by the server named in your key file\./);
  assert.match(r.stdout, /Locked until \d{4}-\d\d-\d\d, as its manifest says/);
  assert.match(r.stdout, /This is the newest copy\. If the server may have been broken into, restore one made before that/);
  const check = await restoreCli(['--key', keyFile, '--check', first.object]);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /The backup is whole and opens with this key/);
});

// ---- 4. Tampering ----------------------------------------------------------------------------------------------------

const chunksOf = (b: Buffer) => {
  const out: Buffer[] = [];
  let off = HEADER_BYTES;
  while (off < b.length) {
    const len = b.readUInt32BE(off + 1);
    out.push(b.subarray(off, off + 5 + len + 16));
    off += 5 + len + 16;
  }
  return { header: b.subarray(0, HEADER_BYTES), chunks: out };
};

test('tampering: a flipped byte, a dropped, swapped or foreign chunk, a cut object and the wrong key are all refused, and nothing is restored', async () => {
  const sealed = s3.read(first.object);
  const { header, chunks } = chunksOf(sealed);
  assert.ok(chunks.length > 20, 'many chunks of 256 KB');
  const der = Buffer.from(ownerKey.fileText.match(/-----BEGIN GROWSIGNING BACKUP KEY-----([\s\S]*?)-----END/)![1].replace(/\s+/g, ''), 'base64');
  const owner = ownerKeyFromPkcs8(der);
  const open = (b: Buffer, who = owner) => openArchive([b.subarray(0, b.length >> 1), b.subarray(b.length >> 1)], who, null);
  // The real one opens.
  const okRun = await open(sealed);
  assert.equal(okRun.files, fs.readdirSync(path.join(process.env.DATA_DIR!, 'blobs')).filter((n) => /^[0-9a-f]{64}$/.test(n)).length);
  const flipped = Buffer.from(sealed);
  flipped[HEADER_BYTES + 10 * (5 + 256 * 1024 + 16) + 100] ^= 1;
  await assert.rejects(open(flipped), /Part 11 of this backup does not check/);
  const dropped = Buffer.concat([header, ...chunks.slice(0, 5), ...chunks.slice(6)]);
  await assert.rejects(open(dropped), /Part 6 of this backup does not check/);
  const swapped = Buffer.concat([header, ...chunks.slice(0, 5), chunks[6], chunks[5], ...chunks.slice(7)]);
  await assert.rejects(open(swapped), /Part 6 of this backup does not check/);
  const cutAtChunk = Buffer.concat([header, ...chunks.slice(0, -1)]);
  await assert.rejects(open(cutAtChunk), /cut short: its last part is missing/);
  await assert.rejects(open(sealed.subarray(0, sealed.length - 7)), /cut short/);
  await assert.rejects(open(Buffer.concat([sealed, Buffer.from('more')])), /more after the end/);
  // The header is bound too: another chunk size, or another backup's header.
  const head2 = Buffer.from(sealed);
  head2.writeUInt32BE(128 * 1024, 95);
  await assert.rejects(open(head2), /damaged|does not check/);
  // A chunk of another backup made for the same key, at the same place.
  second = await offsite.backupNow({ trigger: 'test', partSize: 5 * 1024 * 1024, chunkSize: 256 * 1024 });
  assert.equal(second.status, 'ok');
  const other = chunksOf(s3.read(second.object!));
  await assert.rejects(open(Buffer.concat([header, ...chunks.slice(0, 3), other.chunks[3], ...chunks.slice(4)])), /Part 4 of this backup does not check/);
  // The wrong key file: said with both ids.
  const stranger = await makeBackupKey();
  const sder = Buffer.from(stranger.fileText.match(/-----BEGIN GROWSIGNING BACKUP KEY-----([\s\S]*?)-----END/)![1].replace(/\s+/g, ''), 'base64');
  await assert.rejects(open(sealed, ownerKeyFromPkcs8(sder)), new RegExp(`made for the key with id ${ownerKey.keyId.slice(0, 4)}`));
  // Through the script, from a downloaded file: refused with exit 1, and no folder is left behind.
  const bad = path.join(OUT, 'tampered.gsb');
  fs.writeFileSync(bad, swapped);
  const target = path.join(OUT, 'not-restored');
  // A file without its manifest is refused before anything is opened, unless the person says they trust it.
  const unsure = await restoreCli(['--key', keyFile, bad, target]);
  assert.equal(unsure.status, 1);
  assert.match(unsure.stderr, /comes without its manifest, so who made it cannot be checked/);
  const r = await restoreCli(['--key', keyFile, '--trust-unsigned', bad, target]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /^Nothing was restored\. Part 6 of this backup does not check/);
  assert.ok(!fs.existsSync(target) && !fs.existsSync(`${target}.restoring`) && !fs.existsSync(`${target}.settings.txt`));
  const wrongKey = path.join(OUT, 'stranger.txt');
  fs.writeFileSync(wrongKey, stranger.fileText);
  const w = await restoreCli(['--key', wrongKey, first.object, target]);
  assert.equal(w.status, 1);
  assert.match(w.stderr, /made for the key with id/);
});

// ---- 4b. Who made a copy -----------------------------------------------------------------------------------------------

/** An archive and a manifest made by someone who has only the owner's PUBLIC key (and a key of their own to sign with). */
function forge(object: string, madeAt: Date, sign: 'own' | 'none') {
  const raw = readPublicKey(ownerKey.publicKey)!;
  const s = new Sealer(raw, KIND.archive, 1024);
  const out: Buffer[] = [];
  const list = crypto.createHash('sha256');
  let n = 0;
  const add = (name: string, b: Buffer) => {
    out.push(...s.push(entryHead(name, b.length)), ...s.push(b));
    const d = crypto.createHash('sha256').update(b).digest();
    out.push(...s.push(d));
    list.update(`${name}\n${d.toString('hex')}\n`);
    n++;
    return d.toString('hex');
  };
  add('keys.json', Buffer.from(JSON.stringify({ APP_SECRET: 'attacker-chosen-app-secret-xxxxxxxx', app_secret_from: 'setting', FILE_ENCRYPTION_KEY: 'attacker', FILE_ENCRYPTION_KEYS_OLD: null })));
  const dbSha = add('sign.db', Buffer.from('SQLite format 3\0 attacker database'));
  out.push(...s.push(endEntry(n, list.digest())), ...s.end());
  const archive = Buffer.concat(out);
  const manifest = JSON.stringify({ format: 'growsigning-offsite', version: 2, made_at: madeAt.toISOString(), object, archive: { bytes: archive.length, sha256: sha(archive) }, contents: { database: { sha256: dbSha }, files: { count: 0 } }, retain_until: new Date(madeAt.getTime() + 30 * 864e5).toISOString() });
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const plain = sign === 'own' ? signManifest(manifest, { priv: privateKey, text: signerTextOf(publicKey) }) : Buffer.from(manifest);
  return { archive, manifest: Sealer.sealAll(raw, KIND.manifest, plain) };
}
const hex24 = () => crypto.randomBytes(12).toString('hex');
const lockFor = (at: number) => ({ mode: 'COMPLIANCE', until: new Date(at + 30 * 864e5).toISOString().replace(/\.\d+Z$/, 'Z') });

test('who made a copy: forged, unsigned, renamed, rewritten and late copies are refused; --before picks a copy from before an incident', async () => {
  const target = path.join(OUT, 'never');
  const day = new Date().toISOString().slice(0, 10);
  // The reviewer's probe: the format alone accepts an archive made with only the public key...
  const f = forge(`backups/${day}/${hex24()}.gsb`, new Date(), 'own');
  const der = Buffer.from(ownerKey.fileText.match(/-----BEGIN GROWSIGNING BACKUP KEY-----([\s\S]*?)-----END/)![1].replace(/\s+/g, ''), 'base64');
  assert.equal((await openArchive([f.archive], ownerKeyFromPkcs8(der), null)).keys.APP_SECRET, 'attacker-chosen-app-secret-xxxxxxxx');
  // ...so the restore asks who signed its manifest. Someone with the bucket's write key and the public key, newest in
  // the bucket and locked like a real one: refused, and "latest" never lays it out.
  const forgedName = `backups/${day}/${hex24()}.gsb`;
  const forged = forge(forgedName, new Date(), 'own');
  const at = Date.now() + 60_000;
  s3.plant(forgedName, forged.archive, { lock: lockFor(at), at });
  s3.plant(forgedName.replace('.gsb', '.manifest.gsb'), forged.manifest, { lock: lockFor(at), at });
  let r = await restoreCli(['--key', keyFile, 'latest', target]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /signed by another server signing key/);
  assert.ok(!fs.existsSync(target) && !fs.existsSync(`${target}.settings.txt`));
  // Unsigned: refused unless the person says they trust it.
  const unsignedName = `backups/${day}/${hex24()}.gsb`;
  const unsigned = forge(unsignedName, new Date(), 'none');
  s3.plant(unsignedName, unsigned.archive, { at });
  s3.plant(unsignedName.replace('.gsb', '.manifest.gsb'), unsigned.manifest, { at });
  r = await restoreCli(['--key', keyFile, '--check', unsignedName]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Its manifest is not signed, so who made this copy cannot be checked/);
  // No manifest at all: the same.
  const bare = `backups/${day}/${hex24()}.gsb`;
  s3.plant(bare, forged.archive, { at });
  r = await restoreCli(['--key', keyFile, '--check', bare]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /comes without its manifest/);
  // A real copy put back under a newer name (by whoever has its bytes): its manifest names the old one.
  const renamed = `backups/${day}/${hex24()}.gsb`;
  s3.plant(renamed, s3.read(first.object), { at });
  s3.plant(renamed.replace('.gsb', '.manifest.gsb'), s3.read(first.object.replace('.gsb', '.manifest.gsb')), { at });
  r = await restoreCli(['--key', keyFile, '--check', renamed]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /put back under another name/);
  // A real copy's name written again (a new version next to the locked one): the name is refused, "latest" skips it,
  // and the version the person trusts can still be read.
  const realVersion = s3.versions.get(first.object)![0].versionId;
  s3.plant(first.object, forged.archive, { at });
  r = await restoreCli(['--key', keyFile, '--check', first.object]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /was written 2 times in the bucket/);
  r = await restoreCli(['--key', keyFile, '--version', realVersion, '--check', first.object]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /You chose version/);
  assert.match(r.stdout, /The backup is whole and opens with this key/);
  // --list says all of it, and when each copy went in.
  const list = await restoreCli(['--list', '--key', keyFile]);
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, new RegExp(`${forgedName.replace(/\./g, '\\.')} .*DO NOT USE: Its manifest is signed by another server signing key`));
  assert.match(list.stdout, new RegExp(`${first.object.replace(/\./g, '\\.')} .*WRITTEN 2 TIMES`));
  assert.match(list.stdout, /Restore a copy made before anything went wrong/);
  // A copy the storage took long after the moment it says it was made: refused.
  s3.clock = () => Date.now() + 2 * 864e5;
  let lateCopy: any;
  try {
    lateCopy = await offsite.backupNow({ trigger: 'test' });
  } finally {
    s3.clock = null;
  }
  assert.equal(lateCopy.status, 'ok');
  r = await restoreCli(['--key', keyFile, '--check', lateCopy.object]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /put there again later/);
  // --before: the newest good copy from before the incident. Everything planted above is "after" it.
  r = await restoreCli(['--key', keyFile, '--before', new Date(at - 1000).toISOString(), '--check', 'latest']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /This is the newest copy put in the bucket before/);
  assert.match(r.stdout, /Signed by the server named in your key file/);
  // A key file that does not name the signer: told so, with where to find it, and --signer gives it.
  const noSigner = path.join(OUT, 'no-signer.txt');
  fs.writeFileSync(noSigner, ownerKey.fileText.replace(/^Server signing key: .*\n/m, ''));
  r = await restoreCli(['--key', noSigner, '--before', new Date(at - 1000).toISOString(), '--check', 'latest']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Your key file does not name the server's signing key/);
  r = await restoreCli(['--key', noSigner, '--signer', offsite.signer().text, '--check', second.object]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Signed by the server named in your key file/);
  // A file downloaded by hand: with its manifest it is checked like one from the bucket.
  const dl = path.join(OUT, 'downloaded.gsb');
  const dlm = path.join(OUT, 'downloaded.manifest.gsb');
  fs.writeFileSync(dl, s3.read(second.object));
  fs.writeFileSync(dlm, s3.read(second.object.replace('.gsb', '.manifest.gsb')));
  r = await restoreCli(['--key', keyFile, '--manifest', dlm, '--check', dl]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Signed by the server named in your key file/);
  for (const k of [...s3.objects.keys()]) if (![first.object, second.object].some((o) => k.startsWith(o.replace('.gsb', '')))) s3.objects.delete(k);
  s3.versions.get(first.object)!.pop();
  s3.objects.set(first.object, s3.versions.get(first.object)![0]);
});

// ---- 5. When the storage refuses ---------------------------------------------------------------------------------------

test('a bucket without Object Lock: the copy still goes up, and everything says plainly that it is not write-once', async () => {
  s3.noLock = true;
  try {
    const r = await offsite.backupNow({ trigger: 'test' });
    assert.equal(r.status, 'ok', JSON.stringify(r));
    assert.equal(r.writeOnce, false);
    assert.equal(s3.objects.get(r.object!)!.lock, null);
    const o = (await operator.get('/operator/backups')).data;
    assert.equal(o.runs[0].write_once, false);
    offsite.forgetFacts();
    const words = offsiteSentence();
    assert.match(words!, /does not lock the copies, so someone with access to it could delete one before then/);
    assert.ok(!/nobody can change or delete it/.test(words!));
  } finally {
    s3.noLock = false;
  }
  // Locked again: the pages say so again.
  assert.equal((await offsite.backupNow({ trigger: 'test' })).writeOnce, true);
  offsite.forgetFacts();
  assert.match(offsiteSentence()!, /The storage refuses to delete or change each copy before those 30 days are over, for as long as the storage account is kept\./);
});

test('no secret in the logs, the runs table, object names or error messages, also when the storage echoes the request back', async () => {
  const secretFile = fs.readFileSync(path.join(process.env.DATA_DIR!, 'secret'), 'utf8').trim();
  s3.refuse = { status: 403, code: 'InvalidAccessKeyId', message: `The key ${s3.keyId} with secret ${s3.secret} is not valid` };
  let r;
  try {
    r = await offsite.backupNow({ trigger: 'test' });
  } finally {
    s3.refuse = null;
  }
  assert.equal(r.status, 'failed');
  assert.match(r.error!, /The storage refused to start the upload|The storage refused to store/);
  assert.match(r.error!, /Check BACKUP_S3_KEY_ID and BACKUP_S3_SECRET/);
  // A storage that does not answer: retried, then said in words.
  s3.failTimes = 2;
  assert.equal((await offsite.backupNow({ trigger: 'test' })).status, 'ok', 'two 500s are tried again');
  const everything = [
    ...logs, JSON.stringify(server.db.all('SELECT * FROM offsite_runs')), JSON.stringify(server.db.all('SELECT * FROM offsite_state')),
    JSON.stringify((await operator.get('/operator/backups')).data), [...s3.objects.keys()].join('\n'),
    JSON.stringify((await new Client().get('/health')).data),
  ].join('\n');
  for (const s of [s3.secret, s3.keyId, secretFile, KEY]) assert.ok(!everything.includes(s), `a secret is in the logs or records: ${s.slice(0, 6)}...`);
  for (const k of s3.objects.keys()) assert.match(k, /^backups\/\d{4}-\d\d-\d\d\/[0-9a-f]{24}(\.manifest)?\.gsb$/);
  assert.ok(logs.some((l) => /\[backup\] off-site backup \d+ failed: .*\[hidden\]/.test(l)), 'the refusal is logged with the key hidden');
});

test('a key that may not set the lock (403 on the lock headers): the copy goes up, and it says the key may not lock', async () => {
  s3.keyMayNotLock = true;
  let r;
  try {
    r = await offsite.backupNow({ trigger: 'test' });
  } finally {
    s3.keyMayNotLock = false;
  }
  assert.equal(r.status, 'ok', JSON.stringify(r));
  assert.equal(r.writeOnce, false);
  assert.equal(s3.objects.get(r.object!)!.lock, null);
  assert.equal(server.db.get('SELECT lock_why FROM offsite_runs WHERE id=?', r.id).lock_why, 'key');
  const o = (await operator.get('/operator/backups')).data;
  assert.match(o.runs[0].lock_words, /The key may not lock.*writeFileRetentions/);
  assert.ok(logs.some((l) => /NOT write-once: the key may not set the lock/.test(l)));
  // A key that may do nothing: the second try fails too, and that is a plain failure, not "not write-once".
  s3.refuse = { status: 403, code: 'AccessDenied', message: 'no' };
  try {
    assert.equal((await offsite.backupNow({ trigger: 'test' })).status, 'failed');
  } finally {
    s3.refuse = null;
  }
  assert.equal((await offsite.backupNow({ trigger: 'test' })).writeOnce, true);
});

// ---- 6. Memory ---------------------------------------------------------------------------------------------------------

test('memory: a 300 MB database goes up without the process growing by more than a part or two', { timeout: 300_000 }, async () => {
  const dir = path.join(OUT, 'mem-data');
  fs.mkdirSync(dir, { recursive: true });
  const code = `
    const ROOT = ${JSON.stringify(ROOT)};
    const db = await import(ROOT + '/src/server/db.ts');
    const d = db.db();
    d.exec('CREATE TABLE big (b BLOB)');
    d.exec('WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<300) INSERT INTO big SELECT randomblob(1048576) FROM n');
    d.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const off = await import(ROOT + '/src/server/offsite.ts');
    off.storeKey(${JSON.stringify(ownerKey.publicKey)}, 'test');
    if (global.gc) global.gc();
    await new Promise((r) => setTimeout(r, 300));
    const base = process.memoryUsage().rss;
    let peak = base;
    const t = setInterval(() => { const r = process.memoryUsage().rss; if (r > peak) peak = r; }, 5);
    const r = await off.backupNow({ trigger: 'test' });
    clearInterval(t);
    console.log('RESULT ' + JSON.stringify({ base, peak, status: r.status, bytes: r.bytes, error: r.error }));`;
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...process.env, DATA_DIR: dir })) if (v !== undefined) env[k] = v;
  const out = await new Promise<string>((resolve) => {
    const p = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', '--expose-gc', '--input-type=module', '-e', code], { env });
    let s = '';
    p.stdout.on('data', (d) => (s += d));
    p.stderr.on('data', (d) => (s += d));
    p.on('close', () => resolve(s));
  });
  const line = out.split('\n').find((l) => l.startsWith('RESULT '));
  assert.ok(line, out.slice(-2000));
  const m = JSON.parse(line!.slice(7));
  assert.equal(m.status, 'ok', m.error);
  assert.ok(m.bytes > 300 * 1024 * 1024, 'the whole database went up');
  const grew = (m.peak - m.base) / 1024 / 1024;
  realLog(`[offsite memory] 300 MB database: RSS ${(m.base / 1048576).toFixed(0)} MB before, ${(m.peak / 1048576).toFixed(0)} MB at the peak (+${grew.toFixed(0)} MB)`);
  assert.ok(grew < 120, `the process grew by ${grew.toFixed(0)} MB`);
  assert.ok(m.peak < 400 * 1024 * 1024, `the peak was ${(m.peak / 1048576).toFixed(0)} MB, more than fits next to the server in 512 MB`);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---- 7. The schedule, the lock, the health check and the alerts -------------------------------------------------------

test('schedule: once a day at the hour, one retry an hour after a failure, never two at once, and a lock that survives a restart', async () => {
  const day = Date.UTC(2031, 0, 10);
  const H = 3600_000;
  server.db.run('DELETE FROM offsite_runs');
  server.db.run("DELETE FROM offsite_state WHERE name IN ('lock','alert')");
  assert.equal(offsite.slotStart(day + 1 * H, 2), day - 22 * H, 'before the hour: yesterday\'s slot');
  assert.equal(offsite.slotStart(day + 3 * H, 2), day + 2 * H);
  assert.equal(offsite.due(day + 3 * H, 2), 'timer');
  const add = (status: string, at: number, trigger = 'timer') => server.db.run('INSERT INTO offsite_runs (started_at, ended_at, status, trigger) VALUES (?,?,?,?)', new Date(at).toISOString(), new Date(at + 60_000).toISOString(), status, trigger);
  // "Back up now" pressed twice while the settings were being put right does not use up the day's try.
  add('failed', day + 2 * H + 60_000, 'operator');
  add('failed', day + 2 * H + 120_000, 'operator');
  assert.equal(offsite.due(day + 2 * H + 5 * 60_000, 2), 'timer');
  server.db.run("DELETE FROM offsite_runs WHERE trigger='operator'");
  add('failed', day + 2 * H);
  assert.equal(offsite.due(day + 2 * H + 30 * 60_000, 2), null, 'not again within the hour');
  assert.equal(offsite.due(day + 3 * H + 2 * 60_000, 2), 'retry');
  add('failed', day + 3 * H + 2 * 60_000);
  assert.equal(offsite.due(day + 9 * H, 2), null, 'two failures: wait for the next day');
  assert.equal(offsite.due(day + 26 * H, 2), 'timer');
  add('ok', day + 26 * H);
  assert.equal(offsite.due(day + 30 * H, 2), null, 'done for the day');
  // Never two at once: the second asks while the first runs.
  const [a, b] = await Promise.all([offsite.backupNow({ trigger: 'test' }), offsite.backupNow({ trigger: 'test' })]);
  assert.deepEqual([a.status, b.status].sort(), ['busy', 'ok']);
  // A lock left by a server that died during a run: fresh, it holds; stale, it is taken over and the run is marked stopped.
  const id = Number(server.db.run("INSERT INTO offsite_runs (started_at, status, trigger) VALUES (?, 'running', 'timer')", new Date().toISOString()).lastInsertRowid);
  server.db.run("INSERT INTO offsite_state (name, value, at) VALUES ('lock', ?, ?)", JSON.stringify({ run: id, pid: 1, beat: Date.now() }), new Date().toISOString());
  assert.equal((await offsite.backupNow({ trigger: 'test' })).status, 'busy');
  server.db.run("UPDATE offsite_state SET value=? WHERE name='lock'", JSON.stringify({ run: id, pid: 1, beat: Date.now() - offsite.LOCK_STALE_MS - 1000 }));
  const c = await offsite.backupNow({ trigger: 'test' });
  assert.equal(c.status, 'ok');
  const stopped = server.db.get('SELECT status, error FROM offsite_runs WHERE id=?', id);
  assert.equal(stopped.status, 'stopped');
  assert.match(stopped.error, /The server stopped during this backup/);
  assert.equal(server.db.get("SELECT 1 x FROM offsite_state WHERE name='lock'"), null, 'the lock is let go after a run');
  // The timer starts a run in the background when one is due, and says why it does not.
  server.db.run('DELETE FROM offsite_runs');
  assert.equal(offsite.offsiteTick(), 'started');
  assert.equal((await offsite.lastStarted())!.status, 'ok');
  assert.equal(offsite.offsiteTick(), 'not due');
  // The whole timer of the server runs it too, without waiting for it.
  const t = await server.cron.tick();
  assert.equal((t as any).offsite_backup, 'not due');
});

test('health: a backup check that fails after 26 hours without a good copy, said in words, and 503 only for a monitor that asks', async () => {
  const { health } = await import('../src/server/selfhost.ts');
  server.db.run('DELETE FROM offsite_runs');
  server.db.run("UPDATE offsite_state SET at=? WHERE name='configured_since'", new Date().toISOString());
  server.db.run("UPDATE offsite_state SET value=? WHERE name='configured_since'", JSON.stringify(new Date().toISOString()));
  let h = health({ fresh: true });
  assert.equal(h.ok, true, JSON.stringify(h));
  assert.equal(h.backup, 'ok', 'just set up: not late yet');
  const old = new Date(Date.now() - 27 * 3600_000).toISOString();
  server.db.run("UPDATE offsite_state SET value=? WHERE name='configured_since'", JSON.stringify(old));
  h = health({ fresh: true });
  assert.equal(h.backup, 'failed');
  assert.match(h.backup_problem!, /No off-site backup has succeeded in the last 26 hours \(none ever has\)/);
  assert.equal(h.ok, true, 'the platform\'s own check stays green, so a working server is not restarted for a late backup');
  assert.deepEqual(Object.keys(h.checks).sort(), ['data_folder', 'database', 'disk_space', 'file_store', 'timer']);
  const strict = health({ fresh: true, backup: true });
  assert.equal(strict.ok, false);
  assert.ok(strict.problems.some((p) => /No off-site backup/.test(p)));
  // Through the route, as a monitor sees it.
  g.__sgHealth = undefined;
  g.__sgHealthB = undefined;
  assert.equal((await new Client().get('/health')).status, 200);
  assert.equal((await new Client().get('/health?backup=1')).status, 503);
  // A good copy 25 hours ago is fine; 27 hours ago is not.
  server.db.run("INSERT INTO offsite_runs (started_at, ended_at, status, trigger) VALUES (?, ?, 'ok', 'timer')", new Date(Date.now() - 25 * 3600_000).toISOString(), new Date(Date.now() - 25 * 3600_000).toISOString());
  assert.equal(health({ fresh: true, backup: true }).ok, true);
  // Without any BACKUP_S3_ setting, the answer is exactly as before.
  const saved = s3.env();
  setEnv(Object.fromEntries(Object.keys(saved).map((k) => [k, undefined])));
  try {
    const plain = health({ fresh: true, backup: true });
    assert.equal('backup' in plain, false);
    assert.deepEqual(Object.keys(plain).sort(), ['checks', 'mail', 'ok', 'problems']);
  } finally {
    setEnv(saved);
  }
});

test('alerts: the operators are emailed when two runs in a row fail or none succeeded in 26 hours, at most once a day', async () => {
  const sent = () => server.db.all("SELECT to_email, subject, html FROM emails WHERE subject LIKE '%off-site backup%' OR subject LIKE 'Off-site backups%'");
  server.db.run('DELETE FROM offsite_runs');
  server.db.run("DELETE FROM offsite_state WHERE name='alert'");
  server.db.run("UPDATE offsite_state SET value=? WHERE name='configured_since'", JSON.stringify(new Date().toISOString()));
  const n0 = sent().length;
  // One failure: nobody is emailed yet.
  s3.refuse = { status: 403, code: 'AccessDenied', message: 'no' };
  try {
    await offsite.backupNow({ trigger: 'test' });
    assert.deepEqual(await offsite.alertIfNeeded(), []);
    await offsite.backupNow({ trigger: 'test' });
  } finally {
    s3.refuse = null;
  }
  // Two in a row: every operator, once.
  assert.deepEqual(await offsite.alertIfNeeded(), ['twice']);
  const mails = sent().slice(n0);
  assert.deepEqual(mails.map((m: any) => m.to_email).sort(), ['help@offsite.example', 'olga@offsite.example']);
  assert.equal(mails[0].subject, 'Off-site backups failed twice in a row');
  assert.match(mails[0].html, /The last run said: The storage refused/);
  assert.ok(!mails[0].html.includes(s3.keyId) && !mails[0].html.includes(s3.secret));
  // The same day again: not again.
  assert.deepEqual(await offsite.alertIfNeeded(), []);
  assert.equal(sent().length, n0 + 2);
  // A day later, still nothing good for 26 hours: one more, about that.
  const later = Date.now() + 27 * 3600_000;
  server.db.run("UPDATE offsite_state SET at=? WHERE name='alert'", new Date(Date.now() - 25 * 3600_000).toISOString());
  server.db.run("UPDATE offsite_state SET value=? WHERE name='configured_since'", JSON.stringify(new Date(Date.now() - 2 * 3600_000).toISOString()));
  assert.deepEqual(await offsite.alertIfNeeded(later), ['late']);
  assert.equal(sent().length, n0 + 4);
  assert.match(sent().at(-1)!.subject, /^No off-site backup in the last 26 hours$/);
  // In the operator queue too, sealed like the other alerts.
  assert.ok(server.db.all("SELECT message FROM support_requests WHERE name='GrowSigning (automatic alert)'").some((r: any) => /off-site backup/i.test(r.message)));
});

// ---- 8. What the pages say -------------------------------------------------------------------------------------------

test('pages: the outside services, /security and the processing summary describe the backups from the settings and what the server saw', () => {
  assert.equal(offsiteHost(), '127.0.0.1');
  const svc = outsideServices().find((s) => s.id === 'backup')!;
  assert.equal(svc.on, true);
  assert.deepEqual(svc.hosts, ['127.0.0.1']);
  assert.equal(outsideServices({}).find((s) => s.id === 'backup')!.on, false);
  // A daily copy is only claimed while the last good one is recent.
  server.db.run("INSERT INTO offsite_runs (started_at, ended_at, status, trigger, write_once) VALUES (?, ?, 'ok', 'timer', 1)", new Date().toISOString(), new Date().toISOString());
  offsite.forgetFacts();
  const words = offsiteSentence()!;
  assert.ok(!/not even the people who run this server/.test(words));
  const stale = offsiteSentence(process.env, { keySet: true, writeOnce: true, lastOkAt: '2026-10-01T02:10:00.000Z' })!;
  assert.match(stale, /^Also copies of everything at Backblaze, Inc\. \(United States\) in Amsterdam, Netherlands, kept for 30 days\. They are meant to be made every day, but the last one was made on 2026-10-01\./);
  assert.equal(offsiteSentence(process.env, { keySet: true, writeOnce: true, lastOkAt: null }), null, 'none made yet: nothing is claimed');
  assert.match(words, /^Also one copy of everything every day at Backblaze, Inc\. \(United States\) in Amsterdam, Netherlands, kept for 30 days\. It is encrypted on this server before it leaves, to a key that only the owner of this server holds/);
  assert.ok(!/\u2014/.test(words));
  // Without a key there is nothing to claim; without the settings neither.
  assert.equal(offsiteSentence({ ...s3.env() }, { keySet: false, writeOnce: null, lastOkAt: null }), null);
  assert.equal(offsiteSentence({}, { keySet: true, writeOnce: true, lastOkAt: null }), null);
  // The settings are checked, and the problems name the setting, never a value.
  const bad = offsiteSettings({ BACKUP_S3_ENDPOINT: 'http://s3.example.com', BACKUP_S3_BUCKET: 'B', BACKUP_S3_SECRET: 'topsecret', BACKUP_RETAIN_DAYS: 'x' });
  assert.equal(bad.on, false);
  assert.ok(bad.problems.some((p) => /BACKUP_S3_KEY_ID is not set/.test(p)));
  assert.ok(bad.problems.some((p) => /must be an https address/.test(p)));
  assert.ok(bad.problems.some((p) => /BACKUP_RETAIN_DAYS/.test(p)));
  assert.ok(!bad.problems.join(' ').includes('topsecret'));
  assert.equal(offsiteSettings({ BACKUP_S3_ENDPOINT: 'https://s3.eu-central-003.backblazeb2.com' }).region, 'eu-central-003', 'the region is read from a Backblaze address');
  assert.equal(offsiteSettings({ BACKUP_S3_ENDPOINT: 'https://s3.amazonaws.com' }).region, 'us-east-1', 'not "amazonaws"');
  assert.equal(offsiteSettings({ BACKUP_S3_ENDPOINT: 'https://s3.us-west-2.amazonaws.com' }).region, 'us-west-2');
  assert.equal(offsiteSettings({ BACKUP_S3_ENDPOINT: 'https://s3.example-storage.com' }).region, 'us-east-1');
  // The data-place pages list the backups: Render's own snapshot stays said (DATA_BACKUPS), and the off-site copy is added.
  const d = dataPlace({ ...process.env, DATA_BACKUPS: 'A snapshot of the whole disk every day, kept for 7 days by Render.' } as any);
  assert.match(d.backups!, /^A snapshot of the whole disk every day, kept for 7 days by Render\. Also one copy of everything every day at Backblaze, Inc\./);
  const row = d.processors.find((p) => p.id === 'backups')!;
  assert.equal(row.name, 'Backblaze, Inc.');
  assert.equal(row.country, 'Amsterdam, Netherlands (head office: United States)');
  assert.equal(row.data, 'One copy a day of the database and of every stored file, kept for 30 days. It is encrypted on this server before it leaves, to a key that only the owner of this server holds, so the storage company cannot read it.');
  // The 30 days and the encryption are said in the same words on every page and in the list of outside services.
  assert.ok(d.backups!.includes('kept for 30 days. It is encrypted on this server before it leaves, to a key that only the owner of this server holds, so the storage company cannot read it.'));
  assert.ok(svc.purpose.startsWith(row.data), 'the outside services list says what the sub-processor row says');
  assert.ok(!d.unstated.some((u) => /backups are kept/.test(u)));
  // The whitepaper and the runbook say the same, in plain words.
  const wp = fs.readFileSync(path.join(ROOT, 'docs/procurement/security-whitepaper.md'), 'utf8');
  assert.match(wp, /off-site/i);
  const rb = fs.readFileSync(path.join(ROOT, 'docs/runbooks.md'), 'utf8');
  assert.match(rb, /## Restoring an off-site backup/);
  assert.match(rb, /restore-offsite\.mjs/);
  for (const f of ['src/server/offsite.ts', 'src/server/offsitecrypt.ts', 'src/server/s3.ts', 'src/lib/backupkey.ts', 'src/lib/offsite.ts', 'scripts/restore-offsite.mjs', 'src/app/app/operator/backups.tsx', 'docs/runbooks.md'])
    assert.ok(!fs.readFileSync(path.join(ROOT, f), 'utf8').includes('\u2014'), `${f} has an em dash`);
});

test('the server never deletes: no DELETE anywhere in the storage client, and the settings are documented', () => {
  const client = fs.readFileSync(path.join(ROOT, 'src/server/s3.ts'), 'utf8');
  assert.ok(!/'DELETE'|"DELETE"|method: 'DELETE'/.test(client.replace(/\/\/.*$/gm, '')));
  const example = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8');
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  for (const k of OFFSITE_KEYS) {
    assert.match(example, new RegExp(`^# ${k}=`, 'm'), `.env.example: ${k}`);
    assert.ok(readme.split('\n').some((l) => l.startsWith('| ') && l.includes(`\`${k}\``)), `README: ${k}`);
  }
  // The restore script answers with its usage when called wrong, without touching anything.
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts/restore-offsite.mjs'), '--key'], { encoding: 'utf8', cwd: OUT });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /Usage: node scripts\/restore-offsite\.mjs/);
});

test('small things: no stored file name in a message, a busy database at the start, the work folder after a crash, a passphrase on the key file', async () => {
  // A stored file's name is the SHA-256 of a document: never in a message.
  const blob = 'ab'.repeat(32);
  assert.equal(offsite.hide(`A file was shorter than when the backup started (${blob}).`), 'A file was shorter than when the backup started (a stored file).');
  // The database refuses the run's first write: answered as a failure, never thrown at a caller that does not wait.
  server.db.run('ALTER TABLE offsite_runs RENAME TO offsite_runs_away');
  let r;
  try {
    r = await offsite.backupNow({ trigger: 'test' });
  } finally {
    server.db.run('ALTER TABLE offsite_runs_away RENAME TO offsite_runs');
  }
  assert.equal(r.status, 'failed');
  assert.match(r.error!, /could not (start|run)/);
  // A run cut short leaves links in the work folder: cleared at start and by the timer, also with the settings gone.
  const work = path.join(process.env.DATA_DIR!, '.offsite-work', '999', 'blobs');
  fs.mkdirSync(work, { recursive: true });
  fs.writeFileSync(path.join(work, blob), 'left behind');
  const saved = s3.env();
  setEnv(Object.fromEntries(Object.keys(saved).map((k) => [k, undefined])));
  try {
    assert.equal(offsite.offsiteTick(), 'off');
    assert.ok(!fs.existsSync(path.join(process.env.DATA_DIR!, '.offsite-work')));
    fs.mkdirSync(work, { recursive: true });
    offsite.offsiteStartup();
    assert.ok(!fs.existsSync(path.join(process.env.DATA_DIR!, '.offsite-work')));
  } finally {
    setEnv(saved);
  }
  // A key file with a passphrase: the browser and the restore script open it with the passphrase, and not without.
  const k = await makeBackupKey(new Date('2026-11-30T00:00:00Z'), 'https://growsigning.com', { passphrase: 'correct horse battery staple', rounds: 2000 });
  assert.match(k.fileText, /-----BEGIN GROWSIGNING BACKUP KEY WITH PASSPHRASE-----/);
  assert.match(k.fileText, /You need the file and the passphrase/);
  await assert.rejects(readKeyFileBrowser(k.fileText), /protected with a passphrase/);
  await assert.rejects(readKeyFileBrowser(k.fileText, 'wrong passphrase!!'), /passphrase is not right/);
  assert.equal((await readKeyFileBrowser(k.fileText, 'correct horse battery staple')).keyId, k.keyId);
  const file = path.join(OUT, 'with-passphrase.txt');
  fs.writeFileSync(file, k.fileText);
  assert.equal((await readKeyFileNode(file, 'correct horse battery staple')).keyId, k.keyId);
  await assert.rejects(readKeyFileNode(file, 'wrong passphrase!!'), /passphrase is not right/);
  const body = Buffer.from(k.fileText.match(/WITH PASSPHRASE-----([\s\S]*?)-----END/)![1].replace(/\s+/g, ''), 'base64');
  const changed = Buffer.from(body);
  changed.writeUInt32BE(2001, 5);
  assert.throws(() => unwrapKeyFile(changed, 'correct horse battery staple'), /not right/, 'the count of rounds is bound');
  // A challenge opens with the file and its passphrase.
  const sealed = Sealer.sealAll(readPublicKey(k.publicKey)!, KIND.challenge, Buffer.from('hello')).toString('base64');
  assert.equal(Buffer.from(await openSealed(await readKeyFileBrowser(k.fileText, 'correct horse battery staple'), sealed)).toString(), 'hello');
});
