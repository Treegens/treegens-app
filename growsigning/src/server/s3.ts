// A small client for S3-compatible object storage (Backblaze B2, AWS S3, Wasabi, MinIO and others), for the off-site
// backups (src/server/offsite.ts) and their restore (scripts/restore-offsite.mjs). Requests are signed with AWS
// Signature Version 4, written here with node:crypto, so no new dependency is needed. Addresses are path-style:
// <endpoint>/<bucket>/<key>.
//
// What it can do: put an object, upload one in parts (multipart), list, read and look at an object. What it cannot
// do: delete anything. There is no function for it and no request here uses the method DELETE, also not to abort an
// unfinished multipart upload; the bucket's own rule clears those (docs/runbooks.md). The server's key is meant to
// have the rights to write and to list, and no right to delete.
//
// Errors carry the status, S3's code and S3's message, and never the request, the signature or a key: everything
// thrown passes through scrub(), which takes the key id and the secret out of the words.
import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';

export type S3Config = { endpoint: string; region: string; bucket: string; keyId: string; secret: string };

export class S3Error extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const sha256hex = (b: Uint8Array | string) => crypto.createHash('sha256').update(b).digest('hex');
const hmac = (k: crypto.BinaryLike, s: string) => crypto.createHmac('sha256', k).update(s, 'utf8').digest();

/** RFC 3986 encoding as SigV4 wants it: everything but letters, digits and -._~ (and "/" in a path). */
export function uriEncode(s: string, keepSlash = false): string {
  const e = encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return keepSlash ? e.replace(/%2F/g, '/') : e;
}

/** Takes every secret value of the configuration out of a text, so it can be logged, stored or shown. */
export function scrub(text: string, cfg?: Partial<S3Config> | null, extra: string[] = []): string {
  let t = String(text ?? '');
  for (const v of [cfg?.secret, cfg?.keyId, ...extra]) if (v && v.length >= 4) t = t.split(v).join('[hidden]');
  return t;
}

export type Signed = { url: URL; headers: Record<string, string> };

/**
 * Signs one request. `headers` are the extra headers to send (and sign); host, x-amz-date and x-amz-content-sha256
 * are added. `payloadHash` is the SHA-256 of the body in hex.
 */
export function signRequest(cfg: S3Config, method: string, key: string, query: Record<string, string>, headers: Record<string, string>, payloadHash: string, now = new Date()): Signed {
  const base = new URL(cfg.endpoint);
  const path = `/${uriEncode(cfg.bucket)}${key ? `/${uriEncode(key, true)}` : ''}`;
  const url = new URL(base.origin + path);
  const q = Object.entries(query).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  url.search = q.map(([k, v]) => `${uriEncode(k)}=${uriEncode(v)}`).join('&');
  const amzDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const day = amzDate.slice(0, 8);
  const all: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) all[k.toLowerCase()] = String(v).trim().replace(/\s+/g, ' ');
  all.host = url.host;
  all['x-amz-date'] = amzDate;
  all['x-amz-content-sha256'] = payloadHash;
  const names = Object.keys(all).sort();
  const canonical = [method, path, url.search.slice(1), names.map((n) => `${n}:${all[n]}\n`).join(''), names.join(';'), payloadHash].join('\n');
  const scope = `${day}/${cfg.region}/s3/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256hex(canonical)].join('\n');
  const kSigning = hmac(hmac(hmac(hmac(`AWS4${cfg.secret}`, day), cfg.region), 's3'), 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(toSign, 'utf8').digest('hex');
  all.authorization = `AWS4-HMAC-SHA256 Credential=${cfg.keyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`;
  return { url, headers: all };
}

type Answer = { status: number; headers: http.IncomingHttpHeaders; body: Buffer };

function send(cfg: S3Config, s: Signed, method: string, body: Buffer | null, timeoutMs: number, stream: boolean): Promise<Answer | http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    const headers = { ...s.headers, ...(body ? { 'content-length': String(body.length) } : method === 'PUT' || method === 'POST' ? { 'content-length': '0' } : {}) };
    const onAnswer = (res: http.IncomingMessage) => {
      if (stream && (res.statusCode || 0) < 300) return resolve(res);
      const parts: Buffer[] = [];
      let size = 0;
      res.on('data', (d: Buffer) => {
        // An answer is small (XML); anything past 1 MB is not kept.
        if (size < 1 << 20) parts.push(d);
        size += d.length;
      });
      res.on('end', () => resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(parts) }));
      res.on('error', reject);
    };
    // The storage named by BACKUP_S3_ENDPOINT, on the list of outside services (src/lib/outside.ts, "backup"). http only
    // for a storage on this machine (src/lib/offsite.ts refuses it for any other host).
    const req = s.url.protocol === 'https:' ? https.request(s.url, { method, headers, timeout: timeoutMs }, onAnswer) : http.request(s.url, { method, headers, timeout: timeoutMs }, onAnswer);
    req.on('timeout', () => req.destroy(new Error(`The storage did not answer within ${Math.round(timeoutMs / 1000)} seconds.`)));
    req.on('error', (e) => reject(new Error(scrub(`Could not reach the storage at ${s.url.host}: ${e.message}`, cfg))));
    if (body) req.end(body);
    else req.end();
  });
}

const tag = (xml: string, name: string) => xml.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1] ?? '';
const unxml = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

function failure(cfg: S3Config, a: Answer, what: string): S3Error {
  const xml = a.body.toString('utf8');
  const code = unxml(tag(xml, 'Code')) || `HTTP ${a.status}`;
  // Only S3's own short message: never the StringToSign or CanonicalRequest some services send back.
  const msg = unxml(tag(xml, 'Message')).slice(0, 300);
  const hint = a.status === 403 ? ' Check BACKUP_S3_KEY_ID and BACKUP_S3_SECRET, and that the key may write to this bucket.' : a.status === 404 && code === 'NoSuchBucket' ? ' Check BACKUP_S3_BUCKET and BACKUP_S3_ENDPOINT.' : '';
  return new S3Error(a.status, code, scrub(`The storage refused to ${what}: ${code}${msg ? ` (${msg})` : ''}, status ${a.status}.${hint}`, cfg));
}

export type CallOpts = { query?: Record<string, string>; headers?: Record<string, string>; body?: Buffer | null; timeoutMs?: number; tries?: number; now?: () => Date };

/** One request, tried again (up to 3 times in all) when the network fails or the storage answers 5xx or 429. */
export async function call(cfg: S3Config, method: 'GET' | 'PUT' | 'POST' | 'HEAD', key: string, what: string, o: CallOpts = {}): Promise<Answer> {
  const body = o.body ?? null;
  const hash = sha256hex(body ?? Buffer.alloc(0));
  const tries = o.tries ?? 3;
  let last: any;
  for (let i = 0; i < tries; i++) {
    if (i) await new Promise((r) => setTimeout(r, [0, 1000, 4000, 10000][i] ?? 10000));
    const s = signRequest(cfg, method, key, o.query || {}, o.headers || {}, hash, o.now ? o.now() : new Date());
    try {
      const a = (await send(cfg, s, method, body, o.timeoutMs ?? 10 * 60_000, false)) as Answer;
      if (a.status >= 200 && a.status < 300) return a;
      last = failure(cfg, a, what);
      if (a.status < 500 && a.status !== 429) throw last;
    } catch (e: any) {
      if (e instanceof S3Error && e.status < 500 && e.status !== 429) throw e;
      last = e instanceof S3Error ? e : new Error(scrub(e?.message || String(e), cfg));
    }
  }
  throw last;
}

/** GET of an object as a stream (for a restore). `range` is "bytes=a-b"; `versionId` reads that version, not the newest. */
export async function getObjectStream(cfg: S3Config, key: string, o: { range?: string; versionId?: string | null } = {}): Promise<http.IncomingMessage> {
  const s = signRequest(cfg, 'GET', key, o.versionId ? { versionId: o.versionId } : {}, o.range ? { range: o.range } : {}, sha256hex(''), new Date());
  const r = await send(cfg, s, 'GET', null, 10 * 60_000, true);
  if (r instanceof http.IncomingMessage) return r;
  throw failure(cfg, r as Answer, `give ${key}`);
}

/** The headers that ask for write-once storage of an object until `until`. */
export const lockHeaders = (until: Date): Record<string, string> => ({ 'x-amz-object-lock-mode': 'COMPLIANCE', 'x-amz-object-lock-retain-until-date': until.toISOString().replace(/\.\d+Z$/, 'Z') });

/** Whether a refusal is about the lock (a bucket without Object Lock): then the object is sent again without it. */
export const lockRefused = (e: any) => e instanceof S3Error && e.status === 400 && /lock|retention|worm/i.test(`${e.code} ${e.message}`);
/**
 * Whether a refusal may be the key's: a key that may write files but not set their lock (on Backblaze it needs the
 * right writeFileRetentions) is answered 401 or 403. The caller sends the object once more without the lock headers:
 * if that is taken, it was the lock, and the run says "the key may not lock"; if not, the key is plainly wrong and the
 * second refusal is the one reported. The words of the refusal are not trusted for this: stores word it differently.
 */
export const lockForbidden = (e: any) => e instanceof S3Error && (e.status === 401 || e.status === 403);

const md5 = (b: Buffer) => crypto.createHash('md5').update(b).digest('base64');

export async function putObject(cfg: S3Config, key: string, body: Buffer, lockUntil: Date | null, contentType = 'application/octet-stream') {
  return call(cfg, 'PUT', key, `store ${key}`, { body, headers: { 'content-type': contentType, 'content-md5': md5(body), ...(lockUntil ? lockHeaders(lockUntil) : {}) } });
}

export async function createMultipart(cfg: S3Config, key: string, lockUntil: Date | null): Promise<string> {
  const a = await call(cfg, 'POST', key, `start the upload of ${key}`, { query: { uploads: '' }, headers: { 'content-type': 'application/octet-stream', ...(lockUntil ? lockHeaders(lockUntil) : {}) } });
  const id = unxml(tag(a.body.toString('utf8'), 'UploadId'));
  if (!id) throw new S3Error(a.status, 'NoUploadId', 'The storage started an upload without giving it an id.');
  return id;
}

export async function uploadPart(cfg: S3Config, key: string, uploadId: string, n: number, body: Buffer): Promise<string> {
  const a = await call(cfg, 'PUT', key, `take part ${n} of ${key}`, { query: { partNumber: String(n), uploadId }, body, headers: { 'content-md5': md5(body) } });
  const etag = String(a.headers.etag || '');
  if (!etag) throw new S3Error(a.status, 'NoETag', `The storage took part ${n} without an ETag.`);
  return etag;
}

export async function completeMultipart(cfg: S3Config, key: string, uploadId: string, parts: { n: number; etag: string }[]) {
  const xml = `<CompleteMultipartUpload>${parts.map((p) => `<Part><PartNumber>${p.n}</PartNumber><ETag>${p.etag.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</ETag></Part>`).join('')}</CompleteMultipartUpload>`;
  const body = Buffer.from(xml, 'utf8');
  const a = await call(cfg, 'POST', key, `finish the upload of ${key}`, { query: { uploadId }, body, headers: { 'content-type': 'application/xml', 'content-md5': md5(body) } });
  // S3 can answer 200 with an error inside, when it fails late.
  const text = a.body.toString('utf8');
  if (/<Error>/.test(text)) throw failure(cfg, { ...a, status: 500 }, `finish the upload of ${key}`);
  return a;
}

export type Listed = { key: string; size: number; lastModified: string };
export async function listObjects(cfg: S3Config, prefix: string): Promise<Listed[]> {
  const out: Listed[] = [];
  let token = '';
  for (let page = 0; page < 1000; page++) {
    const a = await call(cfg, 'GET', '', 'list the backups', { query: { 'list-type': '2', prefix, ...(token ? { 'continuation-token': token } : {}) } });
    const xml = a.body.toString('utf8');
    for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) out.push({ key: unxml(tag(m[1], 'Key')), size: Number(tag(m[1], 'Size')) || 0, lastModified: tag(m[1], 'LastModified') });
    token = tag(xml, 'IsTruncated') === 'true' ? unxml(tag(xml, 'NextContinuationToken')) : '';
    if (!token) break;
  }
  return out;
}

/** A small object in one piece (a manifest). Anything past 1 MB of an answer is not kept: use getObjectStream. */
export async function getObject(cfg: S3Config, key: string, versionId?: string | null): Promise<Buffer> {
  return (await call(cfg, 'GET', key, `give ${key}`, versionId ? { query: { versionId } } : {})).body;
}

/**
 * Every version of every object under `prefix`, and the hide markers (delete markers) too. A bucket with Object Lock
 * keeps versions: writing a name again adds a version next to the first, it does not replace it. The server writes
 * each name once, so a name with two versions was written by someone else (scripts/restore-offsite.mjs refuses it).
 */
export type Version = { key: string; versionId: string; size: number; lastModified: string; latest: boolean; marker: boolean };
export async function listObjectVersions(cfg: S3Config, prefix: string): Promise<Version[]> {
  const out: Version[] = [];
  let keyMarker = '';
  let versionMarker = '';
  for (let page = 0; page < 1000; page++) {
    const q: Record<string, string> = { versions: '', prefix };
    if (keyMarker) q['key-marker'] = keyMarker;
    if (versionMarker) q['version-id-marker'] = versionMarker;
    const a = await call(cfg, 'GET', '', 'list the versions of the backups', { query: q });
    const xml = a.body.toString('utf8');
    for (const m of xml.matchAll(/<(Version|DeleteMarker)>([\s\S]*?)<\/\1>/g))
      out.push({ key: unxml(tag(m[2], 'Key')), versionId: unxml(tag(m[2], 'VersionId')), size: Number(tag(m[2], 'Size')) || 0, lastModified: tag(m[2], 'LastModified'), latest: tag(m[2], 'IsLatest') === 'true', marker: m[1] === 'DeleteMarker' });
    if (tag(xml, 'IsTruncated') !== 'true') break;
    keyMarker = unxml(tag(xml, 'NextKeyMarker'));
    versionMarker = unxml(tag(xml, 'NextVersionIdMarker'));
    if (!keyMarker) break;
  }
  return out;
}

/** The Object Lock of one version: its mode and until when, or null when it has none. */
export async function getRetention(cfg: S3Config, key: string, versionId?: string | null): Promise<{ mode: string; until: string } | null> {
  try {
    const a = await call(cfg, 'GET', key, `say how ${key} is locked`, { query: { retention: '', ...(versionId ? { versionId } : {}) } });
    const xml = a.body.toString('utf8');
    const mode = unxml(tag(xml, 'Mode'));
    const until = unxml(tag(xml, 'RetainUntilDate'));
    return mode && until ? { mode, until } : null;
  } catch (e) {
    if (e instanceof S3Error && (e.status === 404 || /NoSuchObjectLockConfiguration|ObjectLockConfigurationNotFound/i.test(e.code))) return null;
    throw e;
  }
}
