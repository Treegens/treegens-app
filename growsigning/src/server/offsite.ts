// Daily off-site backups: one consistent, whole copy of the server a day (the database by SQLite's online backup, as
// scripts/backup.mjs makes it, and every stored file), sealed on this server to the owner's public key and streamed
// to S3-compatible storage with Object Lock (Backblaze B2 on growsigning.com). The settings are read in
// src/lib/offsite.ts, the sealed format is in src/server/offsitecrypt.ts, the storage client in src/server/s3.ts, and
// the restore is scripts/restore-offsite.mjs (docs/runbooks.md, "Restoring an off-site backup").
//
// Why the archive holds APP_SECRET and FILE_ENCRYPTION_KEY although scripts/backup.mjs never copies them: backup.mjs
// leaves them out because a backup that holds the key to its own lock protects nothing. Here the lock is the owner's
// private key, which is made in the owner's browser and never reaches this server or the storage company. The keys in
// the archive are behind that lock, like everything else, so whoever can open the archive could already read every
// document in it. Without them a restore after losing the server would fail exactly when it is needed: the server's
// settings are gone with it. With them, the key file and the storage are enough.
//
// The rules it keeps:
//   - Once a day, from the server's own timer (src/server/cron.ts), at BACKUP_HOUR (02:00 UTC by default). A failed
//     run is tried once more an hour later; after two failures it waits for the next day.
//   - Never two at once: a lock row in the database with a heartbeat every minute. A run whose heartbeat stopped for
//     10 minutes (the server restarted during it) is marked "stopped" and the lock is taken over.
//   - Memory stays small: the database is copied to disk first, then read 1 MB at a time, sealed and sent in parts of
//     16 MB. Nothing holds the whole copy in memory. (Render's starter instance has 512 MB.)
//   - Write-once: every object is sent with Object Lock in compliance mode until BACKUP_RETAIN_DAYS from now. If the
//     bucket refuses the lock (no Object Lock) or the key may not set it (on Backblaze it needs writeFileRetentions),
//     the object is sent without it and the run says plainly which, and that the copy is not write-once.
//   - Nothing is ever deleted. The storage removes nothing either before the lock ends; old copies go by the bucket's
//     own lifecycle rule (hide after BACKUP_RETAIN_DAYS + 1 days, delete a day later: docs/runbooks.md). Unfinished
//     uploads of a run that failed are cleared by that rule too.
//   - Each manifest is signed with this server's own signing key (Ed25519, made once, kept sealed in the database).
//     Its public half is written into the owner's key file when the key is made, so a restore can tell a copy this
//     server made from one made by someone who only has the bucket's write key and the public backup key. It does
//     not help against someone who has taken over this server: that is said in docs/runbooks.md.
//   - The runs table and every message hold no key, no secret and nothing about a person.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { get, all, run, tx, dataDir } from './db.ts';
import { offsiteSettings, OFFSITE_LATE_HOURS, OFFSITE_RETRY_MINUTES, type OffsiteFacts, type OffsiteSettings } from '../lib/offsite.ts';
import { Sealer, KIND, readPublicKey, keyIdOf, keyIdWords, entryHead, endEntry, CHUNK_DEFAULT, signManifest, signerTextOf } from './offsitecrypt.ts';
import { seal } from './colcrypt.ts';
import { fileKeys } from './filecrypt.ts';
import { minFreeFor } from '../lib/selfhost.ts';
import * as s3 from './s3.ts';

const g = globalThis as any;
const HOUR = 3600_000;
export const LOCK_STALE_MS = 10 * 60_000;
export const PART_DEFAULT = 16 * 1024 * 1024;
const BLOB = /^[0-9a-f]{64}$/;
const iso = (t: number | Date) => new Date(t).toISOString();

// ---- Small named values ------------------------------------------------------------------------------------------

function state(name: string): { value: any; at: string } | null {
  const r = get('SELECT value, at FROM offsite_state WHERE name=?', name);
  if (!r) return null;
  try {
    return { value: JSON.parse(r.value), at: r.at };
  } catch {
    return null;
  }
}
function setState(name: string, value: any, at = iso(Date.now())) {
  run('INSERT INTO offsite_state (name, value, at) VALUES (?,?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value, at=excluded.at', name, JSON.stringify(value), at);
}
const dropState = (name: string) => run('DELETE FROM offsite_state WHERE name=?', name);

// ---- The owner's public key ----------------------------------------------------------------------------------------

export type BackupKey = { text: string; raw: Buffer; id: string; source: 'setting' | 'page'; setAt: string | null };

/** The key backups are sealed to: BACKUP_PUBLIC_KEY when it is set (it wins), else the one made on the operator page. */
export function backupKey(env: Record<string, string | undefined> = process.env): BackupKey | null {
  const set = (env.BACKUP_PUBLIC_KEY || '').trim();
  if (set) {
    const raw = readPublicKey(set);
    return raw ? { text: set, raw, id: keyIdOf(raw), source: 'setting', setAt: null } : null;
  }
  const s = state('public_key');
  const raw = s ? readPublicKey(s.value?.key) : null;
  return raw ? { text: s!.value.key, raw, id: keyIdOf(raw), source: 'page', setAt: s!.at } : null;
}
export const publicKeySettingBad = (env: Record<string, string | undefined> = process.env) => !!(env.BACKUP_PUBLIC_KEY || '').trim() && !readPublicKey(env.BACKUP_PUBLIC_KEY!);

/** Every secret value this server holds, so that no message can carry one by accident. */
function secretsToHide(): string[] {
  const vals = [process.env.APP_SECRET, process.env.APP_SECRET_RETIRED, process.env.FILE_ENCRYPTION_KEY, ...(process.env.FILE_ENCRYPTION_KEYS_OLD || '').split(/[\s,]+/)];
  try {
    vals.push(fs.readFileSync(path.join(dataDir(), 'secret'), 'utf8').trim());
  } catch {}
  return vals.map((v) => (v || '').trim()).filter((v) => v.length >= 8);
}
export function hide(text: string, s: OffsiteSettings = offsiteSettings()): string {
  // A stored file is named by the SHA-256 of its readable contents: whoever holds a document could tell from that name
  // whether it is stored here. So no message carries one.
  return s3.scrub(text, { keyId: s.keyId, secret: s.secret }, secretsToHide()).replace(/[0-9a-f]{64}/gi, 'a stored file');
}

// ---- Runs and the lock -------------------------------------------------------------------------------------------

export type LockWhy = 'bucket' | 'key';
export type RunRow = { id: number; started_at: string; ended_at: string | null; status: 'running' | 'ok' | 'failed' | 'stopped'; trigger: string; object: string | null; bytes: number | null; files: number | null; write_once: number | null; lock_why: LockWhy | null; retain_until: string | null; key_id: string | null; error: string | null };

/** Why a copy is not write-once, in words for the operator page and the log. */
export const LOCK_WHY_WORDS: Record<LockWhy, string> = {
  bucket: 'The bucket refused the lock, so this copy is not write-once. Switch on Object Lock for the bucket, or make a new bucket with it switched on.',
  key: 'The key may not lock, so this copy is not write-once unless the bucket locks every new file by itself. Give the server\'s key the right writeFileRetentions (at Backblaze), or set a default retention on the bucket.',
};

const STOPPED_WORDS = 'The server stopped during this backup (a restart or a crash), so it was not finished. Nothing half made is used: a restore only takes a copy whose last part is there.';

/** Takes the lock and opens a run, or answers null when another run holds a fresh lock. */
function acquire(trigger: string, now: number): number | null {
  return tx(() => {
    const l = state('lock');
    if (l && now - Number(l.value?.beat || 0) < LOCK_STALE_MS) return null;
    if (l?.value?.run) run("UPDATE offsite_runs SET status='stopped', ended_at=?, error=? WHERE id=? AND status='running'", iso(now), STOPPED_WORDS, l.value.run);
    const id = Number(run("INSERT INTO offsite_runs (started_at, status, trigger) VALUES (?, 'running', ?)", iso(now), trigger).lastInsertRowid);
    setState('lock', { run: id, pid: process.pid, beat: now }, iso(now));
    return id;
  });
}
function release(id: number) {
  try {
    const l = state('lock');
    if (l?.value?.run === id) dropState('lock');
  } catch {}
}
/** Runs whose process is gone (the lock went stale) are marked stopped. Called by the timer. */
export function sweepStale(now: number) {
  const l = state('lock');
  if (l && now - Number(l.value?.beat || 0) >= LOCK_STALE_MS && !g.__offsiteBusy) {
    tx(() => {
      run("UPDATE offsite_runs SET status='stopped', ended_at=?, error=? WHERE id=? AND status='running'", iso(now), STOPPED_WORDS, l.value?.run ?? -1);
      dropState('lock');
    });
  }
  if (!state('lock') && !g.__offsiteBusy) {
    run("UPDATE offsite_runs SET status='stopped', ended_at=?, error=? WHERE status='running'", iso(now), STOPPED_WORDS);
    cleanWork();
  }
}

const workRoot = () => path.join(dataDir(), '.offsite-work');
const tmpRoot = () => path.join(os.tmpdir(), `growsigning-offsite-${crypto.createHash('sha256').update(dataDir()).digest('hex').slice(0, 12)}`);
function cleanWork() {
  for (const d of [workRoot(), tmpRoot()]) fs.rmSync(d, { recursive: true, force: true });
}

/**
 * At start, whatever the settings: a run cut short by a crash leaves hard links to stored files in the work folder,
 * and a file deleted since (a person's erasure) would stay on the disk through them. They go unless a run holds a
 * fresh lock. (The timer does the same on every tick.)
 */
export function offsiteStartup(now = Date.now()) {
  try {
    sweepStale(now);
  } catch (e: any) {
    console.error('[backup] could not clear the work folder of an earlier run:', hide(String(e?.message || e)));
  }
}

// ---- Sending in parts ----------------------------------------------------------------------------------------------

type Part = { n: number; bytes: number; sha256: string };

/**
 * Sends with the lock. When the bucket refuses the lock (400), or the key may not set it (401/403), sends once more
 * without it and answers why. If that second try is refused too, the key is plainly wrong: that refusal is thrown.
 */
async function withLock<T>(send: (lock: boolean) => Promise<T>): Promise<{ value: T; why: LockWhy | null }> {
  try {
    return { value: await send(true), why: null };
  } catch (e) {
    if (s3.lockRefused(e)) return { value: await send(false), why: 'bucket' };
    if (!s3.lockForbidden(e)) throw e;
    let value: T;
    try {
      value = await send(false);
    } catch {
      throw e;
    }
    return { value, why: 'key' };
  }
}

/** Collects sealed bytes into parts of `partSize` and sends each as soon as it is full. Only one part is in memory. */
class PartUploader {
  private buf: Buffer;
  private fill = 0;
  private uploadId: string | null = null;
  private etags: { n: number; etag: string }[] = [];
  parts: Part[] = [];
  total = 0;
  private hash = crypto.createHash('sha256');
  writeOnce: boolean | null = null;
  lockWhy: LockWhy | null = null;
  private cfg: s3.S3Config;
  private key: string;
  private lockUntil: Date;
  private partSize: number;
  constructor(cfg: s3.S3Config, key: string, lockUntil: Date, partSize: number) {
    this.cfg = cfg;
    this.key = key;
    this.lockUntil = lockUntil;
    this.partSize = partSize;
    this.buf = Buffer.alloc(partSize);
  }
  async write(b: Buffer) {
    this.hash.update(b);
    this.total += b.length;
    let off = 0;
    while (off < b.length) {
      if (this.fill === this.partSize) await this.send();
      const n = Math.min(this.partSize - this.fill, b.length - off);
      b.copy(this.buf, this.fill, off, off + n);
      this.fill += n;
      off += n;
    }
  }
  private async start() {
    const r = await withLock((lock) => s3.createMultipart(this.cfg, this.key, lock ? this.lockUntil : null));
    this.uploadId = r.value;
    this.writeOnce = !r.why;
    this.lockWhy = r.why;
  }
  private async send() {
    if (!this.uploadId) await this.start();
    const n = this.parts.length + 1;
    const body = this.buf.subarray(0, this.fill);
    const sha256 = crypto.createHash('sha256').update(body).digest('hex');
    this.etags.push({ n, etag: await s3.uploadPart(this.cfg, this.key, this.uploadId!, n, body) });
    this.parts.push({ n, bytes: this.fill, sha256 });
    this.fill = 0;
  }
  async finish(): Promise<{ bytes: number; sha256: string; parts: Part[]; writeOnce: boolean; lockWhy: LockWhy | null }> {
    if (!this.uploadId) {
      // All of it fits in one part: one PUT (some stores refuse a multipart upload of a single part).
      const body = this.buf.subarray(0, this.fill);
      const r = await withLock((lock) => s3.putObject(this.cfg, this.key, body, lock ? this.lockUntil : null));
      this.writeOnce = !r.why;
      this.lockWhy = r.why;
      this.parts.push({ n: 1, bytes: this.fill, sha256: crypto.createHash('sha256').update(body).digest('hex') });
    } else {
      if (this.fill) await this.send();
      await s3.completeMultipart(this.cfg, this.key, this.uploadId, this.etags);
    }
    this.buf = Buffer.alloc(0);
    return { bytes: this.total, sha256: this.hash.digest('hex'), parts: this.parts, writeOnce: !!this.writeOnce, lockWhy: this.lockWhy };
  }
}

// ---- Reading what is backed up -------------------------------------------------------------------------------------

async function* readFileStream(file: string, size?: number): AsyncGenerator<Buffer> {
  const fh = await fsp.open(file, 'r');
  try {
    const total = size ?? (await fh.stat()).size;
    const b = Buffer.alloc(1024 * 1024);
    let pos = 0;
    while (pos < total) {
      const { bytesRead } = await fh.read(b, 0, Math.min(b.length, total - pos), pos);
      if (!bytesRead) throw new Error(`A file was shorter than when the backup started (${path.basename(file)}).`);
      yield b.subarray(0, bytesRead);
      pos += bytesRead;
    }
  } finally {
    await fh.close();
  }
}

const freeBytes = (dir: string) => {
  const s = fs.statfsSync(dir);
  return { free: Number(s.bavail) * Number(s.bsize), total: Number(s.blocks) * Number(s.bsize) };
};

/** Where the copy of the database can go without filling the data disk past what the health check asks to keep free. */
function copyDirFor(size: number): string {
  const need = size + 64 * 1024 * 1024;
  const own = freeBytes(dataDir());
  if (own.free - need > minFreeFor(own.total)) return path.join(workRoot(), 'db');
  fs.mkdirSync(tmpRoot(), { recursive: true, mode: 0o700 });
  const t = freeBytes(tmpRoot());
  if (t.free > need) return path.join(tmpRoot(), 'db');
  throw new Error(`There is not enough free disk space for the copy of the database (${Math.ceil(size / 1e6)} MB): neither on the data disk, without going below what the health check asks to keep free, nor in the temporary folder. Make room or a bigger disk, then it runs again.`);
}

/**
 * Every stored file, linked (not copied) into the work folder, so a file deleted while the backup runs stays readable
 * for it. Answers false when the disk cannot make links: the files are then read from where they are, and one deleted
 * in the meantime is left out (nothing points at it any more by then, unless the database copy was older).
 */
function linkBlobs(into: string): boolean {
  const src = path.join(dataDir(), 'blobs');
  let names: string[] = [];
  try {
    names = fs.readdirSync(src);
  } catch {}
  for (const name of names) {
    if (!BLOB.test(name) || fs.existsSync(path.join(into, name))) continue;
    try {
      fs.linkSync(path.join(src, name), path.join(into, name));
    } catch (e: any) {
      if (e?.code === 'ENOENT') continue; // deleted meanwhile: nothing points at it any more
      if (['EXDEV', 'EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EMLINK'].includes(e?.code)) return false;
      throw e;
    }
  }
  return true;
}

export const secretCheck = (secret: string) => crypto.createHmac('sha256', String(secret)).update('growsigning backup: is this the same APP_SECRET').digest('hex').slice(0, 24);

// ---- One run -------------------------------------------------------------------------------------------------------

export type RunOutcome = { id: number | null; status: 'ok' | 'failed' | 'busy' | 'off'; object?: string; bytes?: number; files?: number; writeOnce?: boolean; error?: string };

export type RunOptions = { trigger?: 'timer' | 'retry' | 'operator' | 'test'; partSize?: number; chunkSize?: number; now?: () => number; onStep?: (step: string) => any };

/** One run. Never throws: whatever goes wrong comes back as a failed outcome, in words, so a caller that does not wait
 *  for the answer (the timer, "Back up now") never leaves a rejected promise behind. */
export async function backupNow(o: RunOptions = {}): Promise<RunOutcome> {
  try {
    return await runBackup(o);
  } catch (e: any) {
    const words = hide(String(e?.message || e)).slice(0, 500);
    console.error(`[backup] an off-site backup could not run: ${words}`);
    return { id: null, status: 'failed', error: `The backup could not run: ${words}` };
  }
}

async function runBackup(o: RunOptions): Promise<RunOutcome> {
  const set = offsiteSettings();
  const now = o.now || Date.now;
  if (!set.on) return { id: null, status: 'off', error: `Off-site backups are not set up: ${set.problems.join(' ') || 'set the BACKUP_S3_ settings.'}` };
  try {
    promotePending(now());
  } catch {}
  const key = backupKey();
  if (!key) return { id: null, status: 'off', error: publicKeySettingBad() ? 'BACKUP_PUBLIC_KEY is set but is not a backup key. Copy it again from the operator page.' : 'There is no backup key yet. Make one on the operator page, under Backups.' };
  if (g.__offsiteBusy) return { id: null, status: 'busy' };
  let opened: number | null;
  try {
    opened = acquire(o.trigger || 'timer', now());
  } catch (e: any) {
    // The database was busy or locked: no run was opened, so nothing to mark. Said, never thrown at a caller that
    // does not wait for the answer (the timer and "Back up now").
    const words = hide(String(e?.message || e), set).slice(0, 500);
    console.error(`[backup] could not start an off-site backup: ${words}`);
    return { id: null, status: 'failed', error: `The backup could not start: ${words}` };
  }
  if (opened === null) return { id: null, status: 'busy' };
  const id = opened;
  g.__offsiteBusy = true;
  const beat = setInterval(() => {
    try {
      setState('lock', { run: id, pid: process.pid, beat: Date.now() });
    } catch {}
  }, 60_000);
  beat.unref?.();
  const work = path.join(workRoot(), String(id));
  let copyDir = '';
  try {
    fs.mkdirSync(path.join(work, 'blobs'), { recursive: true, mode: 0o700 });
    let blobsDir = path.join(work, 'blobs');
    // 1. Every stored file, before the database (stored files never change; each is named by its contents).
    const linked = linkBlobs(blobsDir);
    if (!linked) blobsDir = path.join(dataDir(), 'blobs');
    await o.onStep?.('files');
    // 2. The database at one moment, with SQLite's own online backup.
    const dbFile = path.join(dataDir(), 'sign.db');
    const dbSize = fs.statSync(dbFile).size + (fs.existsSync(`${dbFile}-wal`) ? fs.statSync(`${dbFile}-wal`).size : 0);
    copyDir = copyDirFor(dbSize);
    fs.mkdirSync(copyDir, { recursive: true, mode: 0o700 });
    const copy = path.join(copyDir, 'sign.db');
    const { DatabaseSync, backup: sqliteBackup } = (process as any).getBuiltinModule('node:sqlite');
    const source = new DatabaseSync(dbFile);
    try {
      source.exec('PRAGMA busy_timeout=10000');
      if (typeof sqliteBackup === 'function') await sqliteBackup(source, copy, { rate: 2147483647 });
      else source.exec(`VACUUM INTO '${copy.replace(/'/g, "''")}'`);
    } finally {
      source.close();
    }
    let schema: { user_version: number; fingerprint: string };
    const c = new DatabaseSync(copy);
    try {
      c.exec('PRAGMA journal_mode=DELETE');
      const check = c.prepare('PRAGMA quick_check').get();
      if (!check || Object.values(check)[0] !== 'ok') throw new Error("The copy of the database failed SQLite's own check, so it was not sent.");
      const sqls = (c.prepare("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type, name").all() as any[]).map((r) => `${r.type} ${r.name} ${r.sql}`).join('\n');
      schema = { user_version: Number((c.prepare('PRAGMA user_version').get() as any)?.user_version || 0), fingerprint: crypto.createHash('sha256').update(sqls).digest('hex').slice(0, 16) };
    } finally {
      c.close();
    }
    fs.chmodSync(copy, 0o600);
    await o.onStep?.('database');
    // 3. Files stored while that happened: so every file the copied database points at is there.
    if (linked) linkBlobs(blobsDir);
    await o.onStep?.('late-files');

    // 4. Sealed and sent, entry by entry.
    const cfg: s3.S3Config = { endpoint: set.endpoint, region: set.region, bucket: set.bucket, keyId: set.keyId, secret: set.secret };
    const at = now();
    const object = `backups/${iso(at).slice(0, 10)}/${crypto.randomBytes(12).toString('hex')}.gsb`;
    const retainUntil = new Date(at + set.retainDays * 24 * HOUR);
    run('UPDATE offsite_runs SET object=?, key_id=?, retain_until=? WHERE id=?', object, key.id, iso(retainUntil), id);
    const up = new PartUploader(cfg, object, retainUntil, o.partSize || PART_DEFAULT);
    const sealer = new Sealer(key.raw, KIND.archive, o.chunkSize || CHUNK_DEFAULT);
    const write = async (b: Buffer) => {
      for (const piece of sealer.push(b)) await up.write(piece);
    };
    const list = crypto.createHash('sha256');
    let count = 0;
    const entry = async (name: string, size: number, chunks: AsyncIterable<Buffer> | Buffer[]) => {
      await write(entryHead(name, size));
      const h = crypto.createHash('sha256');
      let n = 0;
      for await (const piece of chunks) {
        h.update(piece);
        n += piece.length;
        await write(piece);
      }
      if (n !== size) throw new Error(`A file changed size while it was being backed up (${name.startsWith('blobs/') ? 'a stored file' : name}).`);
      const d = h.digest();
      await write(d);
      list.update(`${name}\n${d.toString('hex')}\n`);
      count++;
      return d.toString('hex');
    };
    // The keys a new server needs to read this copy (see the top of this file for why they are in it).
    const fromSetting = (process.env.APP_SECRET || '').trim();
    let fileSecret = '';
    try {
      fileSecret = fs.readFileSync(path.join(dataDir(), 'secret'), 'utf8').trim();
    } catch {}
    const appSecret = fromSetting ? process.env.APP_SECRET! : fileSecret || null;
    const keysJson = Buffer.from(JSON.stringify({
      made_at: iso(at), APP_SECRET: appSecret, app_secret_from: fromSetting ? 'setting' : fileSecret ? 'file' : 'none',
      APP_SECRET_RETIRED: (process.env.APP_SECRET_RETIRED || '').trim() || null,
      FILE_ENCRYPTION_KEY: (process.env.FILE_ENCRYPTION_KEY || '').trim() || null,
      FILE_ENCRYPTION_KEYS_OLD: (process.env.FILE_ENCRYPTION_KEYS_OLD || '').trim() || null,
    }));
    await entry('keys.json', keysJson.length, [keysJson]);
    keysJson.fill(0);
    const dbBytes = fs.statSync(copy).size;
    const dbSha = await entry('sign.db', dbBytes, readFileStream(copy, dbBytes));
    let files = 0;
    let fileBytes = 0;
    let names: string[] = [];
    try {
      names = fs.readdirSync(blobsDir).filter((n) => BLOB.test(n)).sort();
    } catch {}
    for (const name of names) {
      const f = path.join(blobsDir, name);
      let size: number;
      try {
        size = fs.statSync(f).size;
      } catch (e: any) {
        if (e?.code === 'ENOENT') continue;
        throw e;
      }
      await entry(`blobs/${name}`, size, readFileStream(f, size));
      files++;
      fileBytes += size;
    }
    await write(endEntry(count, list.digest()));
    for (const piece of sealer.end()) await up.write(piece);
    const done = await up.finish();
    await o.onStep?.('sent');

    // 5. The manifest: a small sealed object next to it, to see what a copy holds without fetching all of it.
    const manifest = {
      format: 'growsigning-offsite', version: 2, made_at: iso(at), object,
      app: { version: process.env.npm_package_version || null, commit: process.env.RENDER_GIT_COMMIT || process.env.GIT_COMMIT || null, node: process.version },
      schema,
      archive: { bytes: done.bytes, sha256: done.sha256, parts: done.parts },
      contents: { entries: count, database: { bytes: dbBytes, sha256: dbSha }, files: { count: files, bytes: fileBytes } },
      keys: { app_secret: fromSetting ? 'setting' : fileSecret ? 'file' : 'none', app_secret_check: appSecret ? secretCheck(appSecret) : null, file_key_ids: [...fileKeys().byId.keys()].sort() },
      owner_key_id: key.id, write_once: done.writeOnce, lock_why: done.lockWhy, retain_until: iso(retainUntil), retain_days: set.retainDays,
    };
    // Signed by this server's signing key, then sealed: the restore checks the signature against the key file.
    const sealedManifest = Sealer.sealAll(key.raw, KIND.manifest, signManifest(JSON.stringify(manifest), signer()));
    const mName = object.replace(/\.gsb$/, '.manifest.gsb');
    if (done.writeOnce) await withLock((lock) => s3.putObject(cfg, mName, sealedManifest, lock ? retainUntil : null));
    else await s3.putObject(cfg, mName, sealedManifest, null);
    run("UPDATE offsite_runs SET status='ok', ended_at=?, bytes=?, files=?, write_once=?, lock_why=? WHERE id=?", iso(now()), done.bytes, files, done.writeOnce ? 1 : 0, done.lockWhy, id);
    g.__offsiteFactsAt = 0;
    console.log(`[backup] off-site backup ${id} made: ${object}, ${(done.bytes / 1e6).toFixed(1)} MB, ${files} stored files${done.writeOnce ? ', locked until ' + iso(retainUntil).slice(0, 10) : `, NOT write-once: ${done.lockWhy === 'key' ? 'the key may not set the lock' : 'the bucket refused the lock'}`}.`);
    return { id, status: 'ok', object, bytes: done.bytes, files, writeOnce: done.writeOnce };
  } catch (e: any) {
    const words = hide(String(e?.message || e), set).slice(0, 1000) || 'It failed without saying why.';
    try {
      run("UPDATE offsite_runs SET status='failed', ended_at=?, error=? WHERE id=?", iso(now()), words, id);
    } catch {}
    console.error(`[backup] off-site backup ${id} failed: ${words}`);
    return { id, status: 'failed', error: words };
  } finally {
    clearInterval(beat);
    release(id);
    g.__offsiteBusy = false;
    fs.rmSync(work, { recursive: true, force: true });
    if (copyDir) fs.rmSync(copyDir, { recursive: true, force: true });
  }
}

// ---- When to run ---------------------------------------------------------------------------------------------------

/** The start of the daily slot that `now` falls in: today at `hour` (UTC), or yesterday's when that is still ahead. */
export function slotStart(now: number, hour: number): number {
  const d = new Date(now);
  const today = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hour);
  return now >= today ? today : today - 24 * HOUR;
}

/** Whether a run is due now, and why: 'timer' for the first of the day, 'retry' an hour after one failure. */
export function due(now: number, hour: number): 'timer' | 'retry' | null {
  const since = iso(slotStart(now, hour));
  const runs = all('SELECT status, ended_at, trigger FROM offsite_runs WHERE started_at >= ? ORDER BY id', since) as RunRow[];
  if (runs.some((r) => r.status === 'ok' || r.status === 'running')) return null;
  // Only the timer's own tries count: "Back up now" pressed while the settings are being put right must not use up
  // the day's try and its retry.
  const failed = runs.filter((r) => (r.status === 'failed' || r.status === 'stopped') && (r.trigger === 'timer' || r.trigger === 'retry'));
  if (failed.length === 0) return 'timer';
  if (failed.length === 1) return now - Date.parse(failed[0].ended_at || since) >= OFFSITE_RETRY_MINUTES * 60_000 ? 'retry' : null;
  return null;
}

// ---- Watching ------------------------------------------------------------------------------------------------------

const lastOkAt = (): string | null => get("SELECT max(ended_at) at FROM offsite_runs WHERE status='ok'")?.at || null;

/** Null when off-site backups are not asked for. Otherwise whether the last good one is recent enough, and if not, why. */
export function offsiteHealth(now = Date.now()): { ok: boolean; problem: string | null } | null {
  const s = offsiteSettings();
  if (!s.asked) return null;
  const ok = lastOkAt();
  const since = ok || state('configured_since')?.value || null;
  if (!since || now - Date.parse(since) <= OFFSITE_LATE_HOURS * HOUR) return { ok: true, problem: null };
  return { ok: false, problem: `No off-site backup has succeeded in the last ${OFFSITE_LATE_HOURS} hours${ok ? '' : ' (none ever has)'}. The operator page, under Backups, says why.` };
}

function operatorAddresses(): string[] {
  const isEmail = (s: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
  return [...new Set([process.env.SUPPORT_EMAIL || '', ...(process.env.OPERATOR_EMAILS || '').split(',')].map((s) => s.trim().toLowerCase()).filter(isEmail))];
}

/** Emails the operators (and files the alert in their queue), from the support address list. */
export async function tellOperators(subject: string, lines: string[]) {
  const to = operatorAddresses();
  const text = hide(`${subject}\n\n${lines.join('\n')}`).slice(0, 5000);
  lines = lines.map((l) => hide(l));
  console.error(`\n[backup] ${subject}\n[backup] ${lines.join('\n[backup] ')}\n`);
  try {
    const { seal } = await import('./colcrypt.ts');
    const { id, now } = await import('./util.ts');
    run("INSERT INTO support_requests (id, email, name, topic, message, status, at) VALUES (?,?,?,'other',?,'open',?)", id('sup'), to[0] || 'backup-alert@localhost', 'GrowSigning (automatic alert)', seal('support_requests.message', text), now());
  } catch (e: any) {
    console.error('[backup] could not file the alert', e?.message);
  }
  if (!to.length) return void console.error('[backup] NOBODY WAS TOLD BY EMAIL (set SUPPORT_EMAIL or OPERATOR_EMAILS). The alert is in the operator queue.');
  try {
    const { sendMail } = await import('./mail.ts');
    const { baseUrl } = await import('./util.ts');
    for (const t of to) await sendMail({ to: t, subject, heading: subject, lines, cta: { label: 'Open the operator page', url: `${baseUrl()}/app/operator#backups` } });
  } catch (e: any) {
    console.error('[backup] could not email the operators', e?.message);
  }
}

/**
 * The operators are emailed when the last two runs both failed, or when no backup succeeded in 26 hours. At most
 * once a day, and not twice about the same two failures. Answers the reasons it emailed about (empty when none).
 */
export async function alertIfNeeded(now = Date.now()): Promise<string[]> {
  const s = offsiteSettings();
  if (!s.asked) return [];
  const sent = state('alert');
  if (sent && now - Date.parse(sent.at) < 24 * HOUR) return [];
  const recent = all("SELECT id, status, error, ended_at FROM offsite_runs WHERE status != 'running' ORDER BY id DESC LIMIT 2") as RunRow[];
  const reasons: string[] = [];
  if (recent.length === 2 && recent.every((r) => r.status !== 'ok') && recent[0].id > Number(sent?.value?.run || 0)) reasons.push('twice');
  const h = offsiteHealth(now);
  if (h && !h.ok) reasons.push('late');
  if (!reasons.length) return [];
  setState('alert', { run: recent[0]?.id || 0, reasons }, iso(now));
  const why = !s.on ? `The settings are not complete: ${s.problems.join(' ')}` : !backupKey() ? 'There is no backup key yet, so nothing can be sealed and sent. Make one on the operator page, under Backups.' : recent[0]?.error ? `The last run said: ${recent[0].error}` : 'No run has finished yet.';
  const subject = reasons.includes('twice') ? 'Off-site backups failed twice in a row' : `No off-site backup in the last ${OFFSITE_LATE_HOURS} hours`;
  await tellOperators(subject, [
    reasons.includes('twice') ? 'The daily off-site backup failed, and so did the try an hour later.' : `No off-site backup has succeeded in the last ${OFFSITE_LATE_HOURS} hours.`,
    why,
    'The server itself keeps working. Until a backup succeeds again, the newest copy you could restore from is older than a day.',
    'The operator page, under Backups, shows every run. The next try is at the usual hour, or press "Back up now" there once the cause is fixed.',
  ]);
  return reasons;
}

// ---- The timer -----------------------------------------------------------------------------------------------------

/** Called by the timer every 15 minutes. Starts a run when one is due and never waits for it. Answers what it did. */
export function offsiteTick(now = Date.now()): string {
  try {
    const s = offsiteSettings();
    // Also with the settings taken out: the work folder of a run cut short is cleared (offsiteStartup).
    sweepStale(now);
    if (!s.asked) return 'off';
    if (!state('configured_since')) setState('configured_since', iso(now), iso(now));
    promotePending(now);
    let out = 'not due';
    if (!s.on) out = 'settings incomplete';
    else if (!backupKey()) out = 'no backup key';
    else if (g.__offsiteBusy) out = 'running';
    else {
      const d = due(now, s.hour);
      if (d) {
        g.__offsiteLast = backupNow({ trigger: d })
          .catch((e): RunOutcome => ({ id: null, status: 'failed', error: hide(String(e?.message || e)) }))
          .then((r) => (alertIfNeeded().catch(() => {}), r));
        out = 'started';
      }
    }
    if (out !== 'started') alertIfNeeded(now).catch((e) => console.error('[backup] alert', hide(String(e?.message || e))));
    return out;
  } catch (e: any) {
    console.error('[backup] the timer could not look at off-site backups:', hide(String(e?.message || e)));
    return 'error';
  }
}

/** For the tests: the run the timer started last, to wait for. */
export const lastStarted = (): Promise<RunOutcome> | null => g.__offsiteLast || null;

// ---- What the pages are told ---------------------------------------------------------------------------------------

export function facts(): OffsiteFacts {
  if (g.__offsiteFacts && Date.now() - (g.__offsiteFactsAt || 0) < 30_000) return g.__offsiteFacts;
  let f: OffsiteFacts = { keySet: !!(process.env.BACKUP_PUBLIC_KEY || '').trim(), writeOnce: null, lastOkAt: null };
  try {
    const last = get("SELECT write_once, ended_at FROM offsite_runs WHERE status='ok' ORDER BY id DESC LIMIT 1");
    f = { keySet: !!backupKey(), writeOnce: last ? last.write_once === 1 : null, lastOkAt: last?.ended_at || null };
  } catch {}
  g.__offsiteFacts = f;
  g.__offsiteFactsAt = Date.now();
  return f;
}
g.__sgOffsiteFacts = facts;
export const forgetFacts = () => void (g.__offsiteFactsAt = 0);

// ---- The server's signing key ----------------------------------------------------------------------------------------

/**
 * This server's Ed25519 signing key for the manifests, made the first time it is needed and kept in the database,
 * sealed with FILE_ENCRYPTION_KEY like other private values (src/server/colcrypt.ts). Its public half is not a secret:
 * the operator page shows it, and the owner's key file carries it.
 */
export function signer(now = Date.now()): { priv: crypto.KeyObject; text: string } {
  const have = state('signer');
  if (have?.value?.pkcs8) {
    const priv = crypto.createPrivateKey({ key: Buffer.from(have.value.pkcs8, 'base64'), format: 'der', type: 'pkcs8' });
    return { priv, text: signerTextOf(crypto.createPublicKey(priv)) };
  }
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const pkcs8 = privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');
  // Sealed when the server has a key for its records (seal() keeps it as it is otherwise).
  run('INSERT INTO offsite_state (name, value, at) VALUES (?,?,?) ON CONFLICT(name) DO NOTHING', 'signer', seal('offsite_state.value', JSON.stringify({ pkcs8 })), iso(now));
  const again = state('signer');
  if (again?.value?.pkcs8 && again.value.pkcs8 !== pkcs8) return signer(now);
  return { priv: privateKey, text: signerTextOf(publicKey) };
}

// ---- The owner's key, from the operator page -------------------------------------------------------------------------

export const CHALLENGE_MINUTES = 10;
/** How long a key replaced without the old key file waits before backups use it. Any operator can stop it meanwhile. */
export const KEY_HOLD_HOURS = 48;
export type ChallengeFor = 'check' | 'replace';
const challengeName = (purpose: ChallengeFor, userId: string) => `challenge:${purpose}:${userId}`;

/**
 * A small random value sealed to the current key, for the owner's browser to open. One for each purpose and each
 * operator: "Check my key" in one tab does not use up the one "Replace the key" asked for in another.
 */
export function makeChallenge(purpose: ChallengeFor = 'check', userId = '', now = Date.now()): { sealed: string; key_id: string; expires_at: string } | null {
  const key = backupKey();
  if (!key) return null;
  const secret = crypto.randomBytes(32);
  setState(challengeName(purpose, userId), { hash: crypto.createHash('sha256').update(secret).digest('hex'), key_id: key.id, exp: now + CHALLENGE_MINUTES * 60_000 }, iso(now));
  return { sealed: Sealer.sealAll(key.raw, KIND.challenge, secret).toString('base64'), key_id: key.id, expires_at: iso(now + CHALLENGE_MINUTES * 60_000) };
}

/**
 * Whether `answer` (base64url of the opened challenge) is right for the current key. A challenge is used once.
 * 'none': no challenge was asked for. 'expired': it was, too long ago (or the key changed since). 'wrong': not the value.
 */
export function takeAnswer(answer: unknown, purpose: ChallengeFor = 'check', userId = '', now = Date.now()): 'ok' | 'none' | 'expired' | 'wrong' {
  const name = challengeName(purpose, userId);
  const c = state(name);
  dropState(name);
  const key = backupKey();
  if (!c || !key) return 'none';
  if (c.value?.key_id !== key.id || now > Number(c.value?.exp || 0)) return 'expired';
  if (typeof answer !== 'string') return 'wrong';
  const got = crypto.createHash('sha256').update(Buffer.from(answer, 'base64url')).digest();
  const want = Buffer.from(String(c.value.hash), 'hex');
  return want.length === got.length && crypto.timingSafeEqual(got, want) ? 'ok' : 'wrong';
}

export function noteChecked(now = Date.now()) {
  const key = backupKey();
  if (key) setState('checked', { key_id: key.id }, iso(now));
}

/** Stores a new public key made on the operator page. The old one is remembered by id, with the day it was replaced. */
export function storeKey(text: string, by: string, now = Date.now()): BackupKey {
  const raw = readPublicKey(text);
  if (!raw) throw new Error('not a key');
  const old = backupKey();
  if (old && old.source === 'page' && old.id !== keyIdOf(raw)) {
    const list = (state('old_keys')?.value as any[]) || [];
    list.unshift({ key_id: old.id, from: old.setAt, until: iso(now) });
    setState('old_keys', list.slice(0, 20), iso(now));
  }
  setState('public_key', { key: text.trim(), by }, iso(now));
  dropState('checked');
  dropState('pending_key');
  run("DELETE FROM offsite_state WHERE name LIKE 'challenge%'");
  forgetFacts();
  return backupKey()!;
}

export type PendingKey = { key: string; key_id: string; by: string; from: string; until: string };

/**
 * A key replaced without the old key file waits KEY_HOLD_HOURS before backups use it. Meanwhile the backups stay
 * sealed to the key in use, every operator has been emailed, and any of them can stop it on the operator page.
 */
export function holdKey(text: string, by: string, now = Date.now()): PendingKey {
  const raw = readPublicKey(text);
  if (!raw) throw new Error('not a key');
  const p: PendingKey = { key: text.trim(), key_id: keyIdOf(raw), by, from: iso(now), until: iso(now + KEY_HOLD_HOURS * HOUR) };
  setState('pending_key', p, iso(now));
  return p;
}
export const pendingKey = (): PendingKey | null => (state('pending_key')?.value as PendingKey) || null;
export function cancelPending(): PendingKey | null {
  const p = pendingKey();
  dropState('pending_key');
  return p;
}

/** Puts a held key in use once its time is up (the timer, a run and the operator page call this). */
export function promotePending(now = Date.now()): PendingKey | null {
  const p = pendingKey();
  if (!p || now < Date.parse(p.until)) return null;
  if ((process.env.BACKUP_PUBLIC_KEY || '').trim()) {
    // The setting wins: the held key is dropped, said in the log.
    dropState('pending_key');
    console.error(`[backup] A backup key waiting since ${p.from} was dropped: BACKUP_PUBLIC_KEY is set, and that key is used.`);
    return null;
  }
  storeKey(p.key, p.by, now);
  console.error(`[backup] The backup key ${keyIdWords(p.key_id)}, replaced without the old key file on ${p.from}, is now used for new backups.`);
  tellOperators('The new backup key is now in use', [
    `The backup key with id ${keyIdWords(p.key_id)} waited ${KEY_HOLD_HOURS} hours and nobody stopped it. From the next backup on, only its file opens new backups.`,
    'If you did not expect this, set BACKUP_PUBLIC_KEY in the server\'s settings to the key you trust: that setting wins over the operator page.',
  ]).catch(() => {});
  return p;
}

/** What the operator page shows. No secret is in it: the bucket name and the address are not secrets. */
export function overview(now = Date.now()) {
  const s = offsiteSettings();
  try {
    promotePending(now);
  } catch {}
  const key = backupKey();
  const runs = (all('SELECT * FROM offsite_runs ORDER BY id DESC LIMIT 14') as RunRow[]).map((r) => ({
    ...r, error: r.error ? hide(r.error, s) : null, write_once: r.write_once === null ? null : r.write_once === 1,
    lock_words: r.status === 'ok' && r.write_once === 0 ? LOCK_WHY_WORDS[r.lock_why || 'bucket'] : null,
  }));
  const checked = state('checked');
  const h = offsiteHealth(now);
  const pending = pendingKey();
  let signerText: string | null = null;
  try {
    signerText = signer(now).text;
  } catch {}
  return {
    asked: s.asked, on: s.on, problems: s.problems,
    destination: s.asked ? { provider: s.provider, country: s.country, region: s.regionName, endpoint: s.endpoint, bucket: s.bucket, retain_days: s.retainDays, hour_utc: s.hour } : null,
    key: key ? { id: key.id, id_words: keyIdWords(key.id), source: key.source, set_at: key.setAt, checked_at: checked?.value?.key_id === key.id ? checked.at : null, public_key: key.text } : null,
    key_setting_bad: publicKeySettingBad(),
    // Until BACKUP_PUBLIC_KEY is set, an operator login can change the key: the page says so.
    key_pinned: !!(process.env.BACKUP_PUBLIC_KEY || '').trim(),
    pending_key: pending ? { key_id: pending.key_id, id_words: keyIdWords(pending.key_id), from: pending.from, until: pending.until } : null,
    signer: signerText,
    old_keys: ((state('old_keys')?.value as any[]) || []).map((k) => ({ ...k, id_words: keyIdWords(k.key_id) })),
    runs, last_ok_at: lastOkAt(), late: h ? !h.ok : false, running: !!g.__offsiteBusy,
  };
}
