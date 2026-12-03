// Restores an off-site backup (made by src/server/offsite.ts) into a new, empty folder, with the owner's key file.
// The steps for a person are in docs/runbooks.md, "Restoring an off-site backup".
//
//   node scripts/restore-offsite.mjs --list [--key <key file>]                  the backups in the bucket, newest first
//   node scripts/restore-offsite.mjs --key <key file> --check <backup>          download and check it, write nothing
//   node scripts/restore-offsite.mjs --key <key file> <backup> <new DATA_DIR>   restore it, then check the result
//   options: --before <date>      with "latest": the newest copy put in the bucket before that day (or moment), UTC
//            --version <id>       read that version of the name (when a name was written more than once)
//            --manifest <file>    the .manifest.gsb next to a .gsb file downloaded by hand
//            --signer <gsbs1...>  the server's signing key, when it is not the one in the key file
//            --trust-unsigned     go on with a copy whose maker cannot be checked (no manifest, or not signed)
//            --no-check           leave out the check of the restored folder at the end
//
// <backup> is one of: "latest" (the newest in the bucket), an object name as --list prints it
// (backups/2026-11-30/....gsb), or a .gsb file downloaded by hand (from the storage company's website, for example).
// For the bucket it reads BACKUP_S3_ENDPOINT, BACKUP_S3_REGION, BACKUP_S3_BUCKET, BACKUP_S3_KEY_ID and
// BACKUP_S3_SECRET from the environment (and .env.local and .env in the folder it is started in). Use the restore key
// (readFiles, listFiles, readFileRetentions): the server's own key can write and list, and cannot read.
//
// What it checks, and what that proves:
//   - Every part of the archive is checked before it is used (src/server/offsitecrypt.ts says how). A changed byte,
//     a part taken away, swapped or moved, a file cut short, or the wrong key file is refused, and nothing is
//     restored. This holds against changes on the way and at the storage company.
//   - The manifest is signed by the server's own signing key, whose public half is in the key file. A copy made by
//     someone who only has the bucket's write key and the public backup key does not carry that signature: refused.
//   - The bucket keeps every version of a name. The server writes each name once, so a name written twice is
//     refused (read one version with --version after looking at --list), and every read names its version.
//   - The manifest names the object and the moment it was made; a copy put back under another name, or put in the
//     bucket long after the moment it says it was made, is refused. The storage's own upload time is printed.
//   - The lock (Object Lock) of the copy is read and printed; a copy is only called locked when its lock ends when
//     its manifest says it should.
//   What it cannot tell: someone who has taken over the server holds its signing key too, and can add copies that
//   pass every check. They cannot change or remove the copies made before (the lock), so when the server may have
//   been broken into, restore a copy made before that: "--list" prints when each was made, and "--before" picks one.
//
// The files go into "<new DATA_DIR>.restoring" and the folder only takes its name once the last part has checked. It
// never writes into a folder that has anything in it. The keys the server used (APP_SECRET, FILE_ENCRYPTION_KEY,
// FILE_ENCRYPTION_KEYS_OLD) come out of the backup into "<new DATA_DIR>.settings.txt", next to the folder and not in
// it, for the new server's settings. Then it checks the restored folder the way scripts/restore.mjs does: every audit
// chain, every security record chain and every stored file, with those keys.
//
// Exit codes: 0 restored (or checked) and every check passed; 1 refused, nothing restored; 3 restored, but a check
// found something to put right before the server is started on it (it says what).
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadSettings } from './backup.mjs';

const SELF = fileURLToPath(import.meta.url);
const isMain = !!process.argv[1] && path.resolve(process.argv[1]) === SELF;
const ROOT = path.resolve(path.dirname(SELF), '..');

// The format and the storage client are the server's own (TypeScript): Node before 22.18 needs a flag to read it.
// Newer Node reads it by itself and says that this is experimental, and that the folder does not say which kind of
// module its files are: noise for the person restoring, so those two are not printed.
if (isMain) {
  process.removeAllListeners('warning');
  process.on('warning', (w) => w.name !== 'ExperimentalWarning' && w.code !== 'MODULE_TYPELESS_PACKAGE_JSON' && console.error(`${w.name}: ${w.message}`));
}
if (isMain && !process.features?.typescript && !process.env.__GS_RESTORE_CHILD) {
  const r = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', SELF, ...process.argv.slice(2)], { stdio: 'inherit', env: { ...process.env, __GS_RESTORE_CHILD: '1' } });
  process.exit(r.status ?? 1);
}

const lib = async () => ({
  crypt: await import(path.join(ROOT, 'src/server/offsitecrypt.ts')),
  s3: await import(path.join(ROOT, 'src/server/s3.ts')),
  offsite: await import(path.join(ROOT, 'src/lib/offsite.ts')),
});

/** The private key in a key file, as node:crypto reads it, with the server's signing key the file names (or null). */
export async function readKeyFile(file, passphrase = process.env.BACKUP_KEY_PASSPHRASE) {
  const { crypt } = await lib();
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    throw new Error(`There is no key file at ${file}.`);
  }
  const plain = text.match(/-----BEGIN GROWSIGNING BACKUP KEY-----([\s\S]*?)-----END GROWSIGNING BACKUP KEY-----/);
  const locked = text.match(/-----BEGIN GROWSIGNING BACKUP KEY WITH PASSPHRASE-----([\s\S]*?)-----END GROWSIGNING BACKUP KEY WITH PASSPHRASE-----/);
  if (!plain && !locked) throw new Error(`${file} is not a GrowSigning backup key file. It is the file named growsigning-backup-key-(a date).txt.`);
  let der;
  if (plain) der = Buffer.from(plain[1].replace(/\s+/g, ''), 'base64');
  else {
    if (passphrase === undefined || passphrase === null || passphrase === '') passphrase = await askPassphrase();
    der = crypt.unwrapKeyFile(Buffer.from(locked[1].replace(/\s+/g, ''), 'base64'), passphrase);
  }
  const owner = crypt.ownerKeyFromPkcs8(der);
  der.fill(0);
  const sm = text.match(/^Server signing key: (gsbs1\.[A-Za-z0-9_-]+)\s*$/m);
  owner.signer = sm && crypt.readSigner(sm[1]) ? sm[1] : null;
  return owner;
}

/** The passphrase of a key file, typed at the terminal without showing it. */
async function askPassphrase() {
  if (!process.stdin.isTTY) throw new Error('The key file is protected with a passphrase. Type it when asked (run this in a terminal), or set BACKUP_KEY_PASSPHRASE.');
  process.stderr.write('The key file is protected with a passphrase. Type it (it is not shown) and press Enter: ');
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    let typed = '';
    stdin.setRawMode(true);
    stdin.resume();
    const done = (err) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off('data', onData);
      process.stderr.write('\n');
      err ? reject(err) : resolve(typed);
    };
    const onData = (d) => {
      for (const ch of d.toString('utf8')) {
        if (ch === '\r' || ch === '\n') return done();
        if (ch === '\u0003') return done(new Error('Stopped.'));
        if (ch === '\u007f' || ch === '\b') typed = typed.slice(0, -1);
        else typed += ch;
      }
    };
    stdin.on('data', onData);
  });
}

async function storage() {
  const { offsite } = await lib();
  const s = offsite.offsiteSettings();
  if (!s.endpoint || !s.bucket || !s.keyId || !s.secret) throw new Error('To reach the bucket, set BACKUP_S3_ENDPOINT, BACKUP_S3_BUCKET, BACKUP_S3_KEY_ID and BACKUP_S3_SECRET (a key that may read and list). Or download the .gsb file and its .manifest.gsb by hand and give their paths instead.');
  return { endpoint: s.endpoint, region: s.region, bucket: s.bucket, keyId: s.keyId, secret: s.secret };
}

const ARCHIVE = /^backups\/(\d{4}-\d\d-\d\d)\/[0-9a-f]+\.gsb$/;
const manifestName = (key) => key.replace(/\.gsb$/, '.manifest.gsb');

/**
 * The backups in the bucket, newest first by the storage's own upload time. Every version of every name is listed:
 * one entry per version of an archive, with how many versions its name has (the server writes each name once), and
 * the manifest's version when its name has exactly one.
 */
export async function listBackups(cfg) {
  const { s3 } = await lib();
  const all = await s3.listObjectVersions(cfg, 'backups/');
  const byKey = new Map();
  for (const v of all) {
    if (!byKey.has(v.key)) byKey.set(v.key, []);
    byKey.get(v.key).push(v);
  }
  const out = [];
  for (const [key, vs] of byKey) {
    if (!ARCHIVE.test(key)) continue;
    const real = vs.filter((v) => !v.marker);
    const ms = (byKey.get(manifestName(key)) || []).filter((v) => !v.marker);
    for (const v of real)
      out.push({ key, versionId: v.versionId, size: v.size, uploadedAt: v.lastModified, lastModified: v.lastModified, versions: real.length,
        hidden: vs.some((x) => x.marker && x.latest), manifest: ms.length ? { key: manifestName(key), versionId: ms.length === 1 ? ms[0].versionId : null, versions: ms.length, uploadedAt: ms[0].lastModified } : null });
  }
  return out.sort((a, b) => (a.uploadedAt < b.uploadedAt ? 1 : a.uploadedAt > b.uploadedAt ? -1 : a.key < b.key ? 1 : -1));
}

/** Reads exact numbers of bytes from a stream of pieces. */
class ByteReader {
  constructor(iterable) {
    this.it = iterable[Symbol.asyncIterator]();
    this.buf = Buffer.alloc(0);
  }
  async more() {
    const { value, done } = await this.it.next();
    if (done) return false;
    this.buf = this.buf.length ? Buffer.concat([this.buf, value]) : value;
    return true;
  }
  async exact(n) {
    while (this.buf.length < n) if (!(await this.more())) throw new Error('The backup ends in the middle of a file. It is not whole.');
    const out = Buffer.from(this.buf.subarray(0, n));
    this.buf = this.buf.subarray(n);
    return out;
  }
  async *stream(n) {
    let left = n;
    while (left > 0) {
      if (!this.buf.length && !(await this.more())) throw new Error('The backup ends in the middle of a file. It is not whole.');
      const k = Math.min(left, this.buf.length);
      yield this.buf.subarray(0, k);
      this.buf = this.buf.subarray(k);
      left -= k;
    }
  }
  async atEnd() {
    return this.buf.length === 0 && !(await this.more());
  }
}

/**
 * Opens one backup from `source` (an async iterable of the sealed bytes) and lays it out in `dir`, or only checks it
 * when `dir` is null. Answers what it found, with the keys from inside it. Throws, in words, at the first thing wrong.
 */
export async function openArchive(source, owner, dir) {
  const { crypt } = await lib();
  const opener = new crypt.Opener(owner, crypt.KIND.archive);
  const sealedHash = crypto.createHash('sha256');
  let sealedBytes = 0;
  async function* plain() {
    for await (const c of source) {
      sealedHash.update(c);
      sealedBytes += c.length;
      for (const p of opener.push(c)) yield p;
    }
    opener.end();
  }
  const r = new ByteReader(plain());
  const list = crypto.createHash('sha256');
  let count = 0;
  let keys = null;
  let database = null;
  let files = 0;
  if (dir) fs.mkdirSync(path.join(dir, 'blobs'), { recursive: true, mode: 0o700 });
  for (;;) {
    const type = (await r.exact(1))[0];
    if (type === crypt.ENTRY_END) {
      const tail = await r.exact(36);
      if (tail.readUInt32BE(0) !== count || !tail.subarray(4).equals(list.digest())) throw new Error('The list of files at the end of the backup does not match what came before it. It is not whole.');
      if (!(await r.atEnd())) throw new Error('There is more after the end of the backup. Do not rely on it.');
      break;
    }
    if (type !== crypt.ENTRY_FILE) throw new Error('The backup holds something this script does not know. Use the version of the software that made it.');
    const nlen = (await r.exact(2)).readUInt16BE(0);
    const name = (await r.exact(nlen)).toString('utf8');
    const size = Number((await r.exact(8)).readBigUInt64BE(0));
    if (!crypt.entryNameOk(name)) throw new Error(`The backup names a file this software never writes (${JSON.stringify(name.slice(0, 80))}). Nothing outside the new folder was written.`);
    const h = crypto.createHash('sha256');
    if (name === 'keys.json') {
      if (size > 65536) throw new Error('The keys in the backup are too large to be real.');
      const b = await r.exact(size);
      h.update(b);
      keys = JSON.parse(b.toString('utf8'));
    } else {
      const fh = dir ? await fsp.open(path.join(dir, name), 'wx', 0o600) : null;
      try {
        for await (const piece of r.stream(size)) {
          h.update(piece);
          if (fh) await fh.write(piece);
        }
        if (fh) await fh.sync();
      } finally {
        await fh?.close();
      }
    }
    const d = h.digest();
    if (!d.equals(await r.exact(32))) throw new Error(`${name === 'sign.db' ? 'The database' : name === 'keys.json' ? 'The keys' : 'A stored file'} in the backup does not match its fingerprint.`);
    // A stored file is named by the SHA-256 of its readable contents, and is kept encrypted with FILE_ENCRYPTION_KEY:
    // the check after the restore opens each one with the keys and compares (checkWithKeys).
    list.update(`${name}\n${d.toString('hex')}\n`);
    count++;
    if (name === 'sign.db') database = { bytes: size, sha256: d.toString('hex') };
    if (name.startsWith('blobs/')) files++;
  }
  if (!keys) throw new Error('The backup holds no keys. It was not made by this software.');
  if (!database) throw new Error('The backup holds no database.');
  return { keys, database, files, entries: count, sealed: { bytes: sealedBytes, sha256: sealedHash.digest('hex') }, header: opener.header };
}

/** The manifest of an object in the bucket (by its version), opened and its signature read, or null when there is none. */
export async function readManifest(cfg, owner, entry, signer = owner.signer) {
  const { s3, crypt } = await lib();
  if (!entry.manifest) return null;
  if (entry.manifest.versions > 1) throw new Error(`Its manifest was written ${entry.manifest.versions} times. The server writes it once, so someone else wrote to the bucket. Do not rely on this copy.`);
  const b = await s3.getObject(cfg, entry.manifest.key, entry.manifest.versionId);
  return { ...crypt.readSignedManifest(crypt.Opener.openAll(owner, b, crypt.KIND.manifest), signer || null), uploadedAt: entry.manifest.uploadedAt };
}

const HOURS = 3600_000;
/** The upload may start a while after the moment the copy is made (the stored files are linked, the database copied). */
const UPLOAD_SLACK_HOURS = 12;

/**
 * What can be said about who made a copy and whether it is the one its name says. Answers `refuse` (reasons it must
 * not be used), `warn` (what the person should know) and `facts` (lines to print). Nothing here is a secret.
 */
export async function assess({ cfg, owner, entry, read, signer, trustUnsigned, pickedVersion }) {
  const refuse = [];
  const warn = [];
  const facts = [];
  const name = entry?.key || null;
  if (entry && entry.versions > 1 && !pickedVersion)
    refuse.push(`The name ${name} was written ${entry.versions} times in the bucket. The server writes each name once, so someone else wrote to the bucket. "--list" shows every version with when it was put there; read the one you trust with --version <id>.`);
  if (entry && entry.versions > 1 && pickedVersion) warn.push(`The name ${name} was written ${entry.versions} times. You chose version ${pickedVersion}.`);
  const m = read;
  if (!m) {
    if (!trustUnsigned) refuse.push('This copy comes without its manifest, so who made it cannot be checked. Give the .manifest.gsb next to it (--manifest), or add --trust-unsigned if you are sure where the copy comes from.');
    else warn.push('There is no manifest: who made this copy was not checked.');
    return { refuse, warn, facts, manifest: null };
  }
  const mf = m.manifest;
  facts.push(`Made on ${String(mf.made_at).replace('T', ' ').slice(0, 19)} UTC${entry?.uploadedAt ? `, put in the bucket on ${String(entry.uploadedAt).replace('T', ' ').slice(0, 19)} UTC` : ''}.`);
  if (m.signed === 'ok') facts.push('Signed by the server named in your key file.');
  else if (m.signed === 'bad') refuse.push('The signature of its manifest is wrong: the manifest was changed or made by someone else. Do not rely on this copy.');
  else if (m.signed === 'other')
    refuse.push(`Its manifest is signed by another server signing key (${m.signer}), not the one in your key file (${signer}). If the server was set up again since your key file was made, the operator page shows the server's signing key under Backups: give it with --signer. Otherwise someone else made this copy.`);
  else if (m.signed === 'unknown') warn.push('Your key file does not name the server\'s signing key, so who made this copy was not checked. The operator page shows it under Backups; give it with --signer.');
  else if (!trustUnsigned) refuse.push('Its manifest is not signed, so who made this copy cannot be checked. Add --trust-unsigned if you are sure where the copy comes from.');
  else warn.push('Its manifest is not signed: who made this copy was not checked.');
  if (name) {
    if (mf.object !== name) refuse.push(`The manifest says this copy is ${mf.object}, but it was read as ${name}: it was put back under another name. Do not rely on it.`);
    const day = name.match(ARCHIVE)?.[1];
    if (day && String(mf.made_at).slice(0, 10) !== day) refuse.push(`The manifest says it was made on ${String(mf.made_at).slice(0, 10)}, but its name says ${day}. Do not rely on it.`);
    if (entry?.uploadedAt) {
      const gap = Date.parse(entry.uploadedAt) - Date.parse(mf.made_at);
      if (!(gap > -HOURS && gap < UPLOAD_SLACK_HOURS * HOURS)) refuse.push(`It was put in the bucket on ${entry.uploadedAt}, but says it was made on ${mf.made_at}: it was put there again later. Do not rely on it.`);
    }
  }
  if (cfg && entry) {
    const { s3 } = await lib();
    try {
      const lock = await s3.getRetention(cfg, entry.key, entry.versionId);
      const want = Date.parse(mf.retain_until);
      if (lock && /^compliance$/i.test(lock.mode) && Math.abs(Date.parse(lock.until) - want) <= 24 * HOURS) facts.push(`Locked until ${lock.until.slice(0, 10)}, as its manifest says: nobody could change or delete it before then.`);
      else if (lock) warn.push(`Its lock is ${lock.mode} until ${lock.until.slice(0, 10)}, not what its manifest says (compliance until ${String(mf.retain_until).slice(0, 10)}).`);
      else warn.push('It is not locked: it could have been replaced or deleted.');
    } catch (e) {
      warn.push(`Its lock could not be read (${e.message}). The restore key needs the right readFileRetentions for that.`);
    }
  }
  return { refuse, warn, facts, manifest: mf };
}

/** Where the backup comes from: a downloaded file, or a version of a name in the bucket. */
async function sourceOf(what, o = {}) {
  if (fs.existsSync(what) && fs.statSync(what).isFile()) return { name: path.basename(what), stream: fs.createReadStream(what, { highWaterMark: 1 << 20 }), cfg: null, entry: null };
  const { s3 } = await lib();
  const cfg = await storage();
  const list = await listBackups(cfg);
  let entry;
  if (what === 'latest') {
    const before = o.before ? Date.parse(o.before.length === 10 ? `${o.before}T00:00:00Z` : o.before) : null;
    if (o.before && !Number.isFinite(before)) throw new Error(`--before ${o.before} is not a date. Write it like 2026-11-30, or 2026-11-30T12:00:00Z.`);
    // Only names written once count for "latest": a name written twice is never picked by itself.
    entry = list.find((e) => e.versions === 1 && (before === null || Date.parse(e.uploadedAt) < before));
    if (!entry) throw new Error(before !== null ? `There is no backup in the bucket from before ${o.before}.` : 'There is no backup in the bucket.');
  } else {
    if (!ARCHIVE.test(what)) throw new Error(`${what} is neither a file here nor a backup's name in the bucket (like backups/2026-11-30/0123abcd.gsb). "--list" shows them.`);
    const versions = list.filter((e) => e.key === what);
    if (!versions.length) throw new Error(`There is no backup named ${what} in the bucket. "--list" shows them.`);
    entry = o.version ? versions.find((e) => e.versionId === o.version) : versions[0];
    if (!entry) throw new Error(`${what} has no version ${o.version}. "--list" shows its versions.`);
  }
  return { name: entry.key, stream: await s3.getObjectStream(cfg, entry.key, { versionId: entry.versionId }), cfg, entry };
}

const settingsText = (k) => [
  '# The keys of the server this backup was made on. Put them in the new server\'s settings (on Render: Environment),',
  '# then delete this file. Anyone who has it can read every document of the server.',
  `APP_SECRET=${k.APP_SECRET ?? ''}`,
  `FILE_ENCRYPTION_KEY=${k.FILE_ENCRYPTION_KEY ?? ''}`,
  `FILE_ENCRYPTION_KEYS_OLD=${k.FILE_ENCRYPTION_KEYS_OLD ?? ''}`,
  ...(k.APP_SECRET_RETIRED ? [`APP_SECRET_RETIRED=${k.APP_SECRET_RETIRED}`] : []),
  '',
].join('\n');

export async function restoreOffsite({ keyFile, what, target, check = true, before = null, version = null, manifestFile = null, signer = null, trustUnsigned = false, say = () => {} }) {
  const owner = await readKeyFile(keyFile);
  const { crypt } = await lib();
  if (signer && !crypt.readSigner(signer)) throw new Error(`--signer ${String(signer).slice(0, 20)}... is not a server signing key. It starts with gsbs1. and is shown on the operator page, under Backups.`);
  const trusted = signer || owner.signer;
  const src = await sourceOf(what, { before, version });
  let read = null;
  try {
    if (src.entry) read = await readManifest(src.cfg, owner, src.entry, trusted).catch((e) => { throw new Error(`The manifest of ${src.entry.key} could not be read: ${e.message}`); });
    else if (manifestFile) read = crypt.readSignedManifest(crypt.Opener.openAll(owner, fs.readFileSync(manifestFile), crypt.KIND.manifest), trusted || null);
  } catch (e) {
    src.stream.destroy?.();
    throw e;
  }
  const a = await assess({ cfg: src.cfg, owner, entry: src.entry || (read ? { key: read.manifest.object && path.basename(read.manifest.object) === src.name ? read.manifest.object : null } : null), read, signer: trusted, trustUnsigned, pickedVersion: version });
  if (src.entry) say(`Copy: ${src.entry.key} (version ${src.entry.versionId}).`);
  for (const f of a.facts) say(f);
  for (const w of a.warn) say(`Note: ${w}`);
  if (what === 'latest') say(before ? `This is the newest copy put in the bucket before ${before}.` : 'This is the newest copy. If the server may have been broken into, restore one made before that instead: "--list" shows them, and "--before <date>" picks one.');
  if (a.refuse.length) {
    src.stream.destroy?.();
    throw new Error(a.refuse.join(' '));
  }
  const manifest = a.manifest;
  const dest = target ? path.resolve(target) : null;
  if (dest && fs.existsSync(dest) && fs.readdirSync(dest).length) {
    src.stream.destroy?.();
    throw new Error(`${dest} is not empty. Restore into a new, empty folder, then point DATA_DIR at it. Nothing was copied.`);
  }
  const work = dest ? `${dest}.restoring` : null;
  if (work) fs.rmSync(work, { recursive: true, force: true });
  let got;
  try {
    got = await openArchive(src.stream, owner, work);
    if (manifest && (manifest.archive?.sha256 !== got.sealed.sha256 || manifest.archive?.bytes !== got.sealed.bytes)) throw new Error('The backup is not the one its manifest describes. Do not rely on it.');
    if (manifest && manifest.contents?.database?.sha256 !== got.database.sha256) throw new Error('The database in the backup is not the one its manifest describes.');
  } catch (e) {
    if (work) fs.rmSync(work, { recursive: true, force: true });
    throw e;
  } finally {
    src.stream.destroy?.();
  }
  if (!dest) return { checked: true, manifest, assessed: a, ...got, keys: undefined, keySources: { app_secret: got.keys.app_secret_from } };
  const settings = `${dest}.settings.txt`;
  fs.writeFileSync(settings, settingsText(got.keys), { mode: 0o600 });
  if (fs.existsSync(dest)) fs.rmdirSync(dest);
  fs.renameSync(work, dest);
  return { dir: dest, settings, manifest, assessed: a, ...got };
}

/** The same check as scripts/restore.mjs, in a process of its own, with the keys that came out of the backup. */
export function checkWithKeys(dir, keys) {
  const env = { ...process.env };
  for (const k of ['APP_SECRET', 'FILE_ENCRYPTION_KEY', 'FILE_ENCRYPTION_KEYS_OLD', 'APP_SECRET_RETIRED']) {
    if (keys[k]) env[k] = keys[k];
    else delete env[k];
  }
  delete env.DATA_DIR;
  const fake = { keys: { app_secret: keys.app_secret_from, app_secret_check: keys.APP_SECRET ? crypto.createHmac('sha256', String(keys.APP_SECRET)).update('growsigning backup: is this the same APP_SECRET').digest('hex').slice(0, 24) : null, file_key_ids: [] } };
  const flags = process.features?.typescript ? [] : ['--experimental-strip-types'];
  const child = spawnSync(process.execPath, [...flags, '--no-warnings', '--input-type=module', '-e',
    `const m = await import(${JSON.stringify(path.join(ROOT, 'scripts/restore.mjs'))}); const r = await m.checkRestored(${JSON.stringify(dir)}, ${JSON.stringify(fake)}); console.log(JSON.stringify(r));`], { encoding: 'utf8', env, cwd: ROOT });
  const line = (child.stdout || '').trim().split('\n').pop();
  try {
    return JSON.parse(line);
  } catch {
    return { problems: [`The check could not run: ${(child.stderr || child.stdout || '').trim().slice(-800)}`] };
  }
}

const usage = () => {
  console.error('Usage: node scripts/restore-offsite.mjs --list [--key <key file>]\n       node scripts/restore-offsite.mjs --key <key file> --check <backup>\n       node scripts/restore-offsite.mjs --key <key file> <backup> <new DATA_DIR> [--no-check]\n<backup>: latest, a name from --list, or a downloaded .gsb file (with --manifest <its .manifest.gsb>).\nOptions: --before <date>, --version <id>, --signer <gsbs1...>, --trust-unsigned. The top of this script says what each does.');
  process.exit(2);
};

if (isMain) {
  loadSettings();
  const args = process.argv.slice(2);
  const take = (flag) => {
    const i = args.indexOf(flag);
    if (i < 0) return null;
    const v = args[i + 1];
    args.splice(i, 2);
    return v ?? usage();
  };
  const flag = (f) => {
    const i = args.indexOf(f);
    if (i < 0) return false;
    args.splice(i, 1);
    return true;
  };
  const keyFile = take('--key');
  const before = take('--before');
  const version = take('--version');
  const manifestFile = take('--manifest');
  const signer = take('--signer');
  const noCheck = flag('--no-check');
  const trustUnsigned = flag('--trust-unsigned');
  const rest = args;
  const { crypt } = await lib();
  const say = (l) => console.log(l);
  try {
    if (rest[0] === '--list') {
      const cfg = await storage();
      const list = await listBackups(cfg);
      const owner = keyFile ? await readKeyFile(keyFile) : null;
      if (!list.length) console.log('There is no backup in the bucket.');
      for (const o of list) {
        let more = o.manifest ? '' : ' · no manifest (the run may have stopped before the end; who made it cannot be checked)';
        if (owner && o.manifest) {
          try {
            const read = await readManifest(cfg, owner, o, signer || owner.signer);
            const a = await assess({ cfg, owner, entry: o, read, signer: signer || owner.signer, trustUnsigned, pickedVersion: o.versions > 1 ? o.versionId : null });
            const m = read.manifest;
            more = ` · made ${String(m.made_at).replace('T', ' ').slice(0, 16)} · ${m.contents.files.count} stored files · ${a.facts.some((f) => f.startsWith('Locked until')) ? `locked until ${m.retain_until.slice(0, 10)}` : m.write_once ? 'lock not confirmed' : 'not locked'}${read.signed === 'ok' ? ' · signed by this server' : ''}${a.refuse.length ? ` · DO NOT USE: ${a.refuse.join(' ')}` : ''}`;
          } catch (e) {
            more = ` · ${e.message}`;
          }
        }
        const flags = `${o.versions > 1 ? ` · WRITTEN ${o.versions} TIMES (version ${o.versionId})` : ''}${o.hidden ? ' · hidden by the lifecycle rule, removed soon' : ''}`;
        console.log(`${o.uploadedAt}  ${o.key}  ${(o.size / 1e6).toFixed(1)} MB${flags}${more}`);
      }
      if (list.length) console.log('The first column is when the storage took each copy. Restore a copy made before anything went wrong: "--before <date>" with "latest", or its name.');
      process.exit(0);
    }
    if (!keyFile) usage();
    const opts = { keyFile, before, version, manifestFile, signer, trustUnsigned, say };
    if (rest[0] === '--check' && rest.length === 2) {
      const r = await restoreOffsite({ ...opts, what: rest[1], target: null });
      console.log(`The backup is whole and opens with this key: the database (${(r.database.bytes / 1e6).toFixed(1)} MB) and ${r.files} stored file${r.files === 1 ? '' : 's'}, every part checked.`);
      process.exit(0);
    }
    if (rest.length !== 2 || rest.some((a) => a.startsWith('--'))) usage();
    const r = await restoreOffsite({ ...opts, what: rest[0], target: rest[1] });
    console.log(`Restored into ${r.dir}: the database and ${r.files} stored file${r.files === 1 ? '' : 's'}, every part checked.`);
    console.log(`The server's keys are in ${r.settings}. Put them in the new server's settings, then delete that file.`);
    if (r.keys.app_secret_from === 'none') console.log('The server that made it had no APP_SECRET at all. The new one makes its own.');
    if (noCheck) process.exit(0);
    const c = checkWithKeys(r.dir, r.keys);
    if (c.envelopes !== undefined) console.log(`Checked: ${c.envelopes} audit trail${c.envelopes === 1 ? '' : 's'}, the security records of ${c.accounts} account${c.accounts === 1 ? '' : 's'}, ${c.files_ok} of ${c.files} stored files opened to their SHA-256.`);
    for (const p of c.problems) console.error(p);
    if (!c.problems.length) console.log(`Everything checks. Point DATA_DIR at ${r.dir} and start the server with the keys from ${path.basename(r.settings)}.`);
    process.exit(c.problems.length ? 3 : 0);
  } catch (e) {
    const words = e instanceof crypt.SealedProblem || e?.code === undefined ? e.message : `${e.message}`;
    console.error(`Nothing was restored. ${words}`);
    process.exit(1);
  }
}
