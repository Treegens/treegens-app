// The sealed format of an off-site backup (src/server/offsite.ts writes it, scripts/restore-offsite.mjs reads it, and
// src/lib/backupkey.ts reads the small challenge of "Check my key" in the owner's browser). Only node:crypto here, and
// nothing that touches the database, so the restore script can load it on any machine.
//
// The owner's key is an ECDH key pair on the curve P-256. It is made in the owner's browser with WebCrypto; the server
// is only given the public half (BACKUP_PUBLIC_KEY, or the one stored from the operator page). Every sealed object
// gets a fresh key pair of its own (ephemeral), so the server can seal but never open, and no two objects share a key:
//
//   shared   = ECDH(ephemeral private key, owner public key)                       32 bytes (the x coordinate)
//   data key = HKDF-SHA-256(shared, salt, "growsigning offsite v1" | kind | ephemeral public | owner public)   32 bytes
//
// An object is a header followed by chunks:
//
//   header   "GSBK" (4) | version 1 (1) | kind (1) | owner key id (8) | ephemeral public key, uncompressed (65)
//            | salt (16) | chunk size, u32 big-endian (4)                                                       99 bytes
//   chunk    flag (1: 0 more follow, 1 last) | length of the contents, u32 (4) | AES-256-GCM of the contents | tag (16)
//
// kind: 1 the archive, 2 its manifest, 3 the challenge of "Check my key". owner key id: the first 8 bytes of SHA-256
// of the owner's public key, so a restore can say "this backup was made for another key". Chunk i (from 0) is sealed
// with the nonce 0x00000000 | i as u64 and the associated data SHA-256(header) | i as u64 | flag | length. So a chunk
// cannot be changed, moved to another place, swapped with one of another backup (other key), or taken away (the next
// index would not match); and an object cut short has no chunk marked last, which the reader refuses. Every chunk but
// the last holds exactly the chunk size (1 MB by default). Nothing may follow the last chunk.
//
// The constant strings are part of the format. Changing one makes every backup unreadable.
import crypto from 'node:crypto';

export const MAGIC = Buffer.from('GSBK', 'latin1');
export const VERSION = 1;
export const HEADER_BYTES = 99;
export const KIND = { archive: 1, manifest: 2, challenge: 3 } as const;
export const CHUNK_DEFAULT = 1024 * 1024;
const INFO = 'growsigning offsite v1';
const TAG = 16;

/** The public key as text: "gsbk1." and the 65 bytes of the uncompressed point in base64url. */
export const PUBLIC_PREFIX = 'gsbk1.';

export class SealedProblem extends Error {
  why: 'not-ours' | 'newer' | 'other-key' | 'damaged' | 'cut-short' | 'trailing' | 'bad-key';
  constructor(why: SealedProblem['why'], message: string) {
    super(message);
    this.why = why;
  }
}

/** The 65 raw bytes of a public key written as text, or null when it is not one. Checks that the point is on the curve. */
export function readPublicKey(text: string): Buffer | null {
  const t = String(text || '').trim();
  if (!t.startsWith(PUBLIC_PREFIX)) return null;
  const raw = Buffer.from(t.slice(PUBLIC_PREFIX.length), 'base64url');
  if (raw.length !== 65 || raw[0] !== 4) return null;
  try {
    crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33).toString('base64url') }, format: 'jwk' });
    return raw;
  } catch {
    return null;
  }
}
export const publicKeyText = (raw: Uint8Array) => PUBLIC_PREFIX + Buffer.from(raw).toString('base64url');
/** The key id: 8 bytes of SHA-256 of the raw public key, as 16 hex digits. */
export const keyIdOf = (raw: Uint8Array) => crypto.createHash('sha256').update(raw).digest().subarray(0, 8).toString('hex');
/** The key id as people read it: four groups of four. */
export const keyIdWords = (id: string) => id.replace(/(.{4})(?=.)/g, '$1 ');

function dataKey(shared: Buffer, salt: Buffer, kind: number, ephPub: Buffer, ownerPub: Buffer): Buffer {
  return Buffer.from(crypto.hkdfSync('sha256', shared, salt, Buffer.concat([Buffer.from(INFO, 'latin1'), Buffer.from([kind]), ephPub, ownerPub]), 32));
}
const nonceOf = (i: number) => {
  const n = Buffer.alloc(12);
  n.writeBigUInt64BE(BigInt(i), 4);
  return n;
};
const aadOf = (headerHash: Buffer, i: number, flag: number, len: number) => {
  const a = Buffer.alloc(32 + 8 + 1 + 4);
  headerHash.copy(a, 0);
  a.writeBigUInt64BE(BigInt(i), 32);
  a[40] = flag;
  a.writeUInt32BE(len, 41);
  return a;
};

/** Seals a stream for the owner's public key. push() answers the sealed bytes that are ready; end() the rest. */
export class Sealer {
  readonly header: Buffer;
  private key: Buffer;
  private hash: Buffer;
  private index = 0;
  private pending: Buffer;
  private fill = 0;
  private done = false;
  private headerOut = false;
  readonly chunkSize: number;
  constructor(ownerPub: Buffer, kind: number, chunkSize = CHUNK_DEFAULT) {
    this.chunkSize = chunkSize;
    if (!(chunkSize >= 16 && chunkSize <= 64 * 1024 * 1024)) throw new Error('chunk size out of range');
    const eph = crypto.createECDH('prime256v1');
    const ephPub = eph.generateKeys();
    const shared = eph.computeSecret(ownerPub);
    const salt = crypto.randomBytes(16);
    const size = Buffer.alloc(4);
    size.writeUInt32BE(chunkSize);
    this.header = Buffer.concat([MAGIC, Buffer.from([VERSION, kind]), Buffer.from(keyIdOf(ownerPub), 'hex'), ephPub, salt, size]);
    this.key = dataKey(shared, salt, kind, ephPub, ownerPub);
    this.hash = crypto.createHash('sha256').update(this.header).digest();
    this.pending = Buffer.alloc(chunkSize);
  }
  private seal(plain: Buffer, last: boolean): Buffer {
    const flag = last ? 1 : 0;
    const c = crypto.createCipheriv('aes-256-gcm', this.key, nonceOf(this.index));
    c.setAAD(aadOf(this.hash, this.index, flag, plain.length));
    const head = Buffer.alloc(5);
    head[0] = flag;
    head.writeUInt32BE(plain.length, 1);
    const out = Buffer.concat([head, c.update(plain), c.final(), c.getAuthTag()]);
    this.index++;
    return out;
  }
  private start(out: Buffer[]) {
    if (!this.headerOut) {
      out.push(this.header);
      this.headerOut = true;
    }
  }
  push(data: Uint8Array): Buffer[] {
    if (this.done) throw new Error('sealed stream already ended');
    const out: Buffer[] = [];
    this.start(out);
    let off = 0;
    const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    while (off < buf.length) {
      // A full chunk is sealed only once more data is known to follow, so the last one is always marked last.
      if (this.fill === this.chunkSize) {
        out.push(this.seal(this.pending, false));
        this.fill = 0;
      }
      const n = Math.min(this.chunkSize - this.fill, buf.length - off);
      buf.copy(this.pending, this.fill, off, off + n);
      this.fill += n;
      off += n;
    }
    return out;
  }
  end(): Buffer[] {
    if (this.done) return [];
    const out: Buffer[] = [];
    this.start(out);
    out.push(this.seal(Buffer.from(this.pending.subarray(0, this.fill)), true));
    this.done = true;
    this.pending = Buffer.alloc(0);
    return out;
  }
  /** A small object in one go: the challenge and the manifest. */
  static sealAll(ownerPub: Buffer, kind: number, plain: Uint8Array): Buffer {
    const s = new Sealer(ownerPub, kind, Math.max(16, Math.min(CHUNK_DEFAULT, plain.length || 16)));
    return Buffer.concat([...s.push(plain), ...s.end()]);
  }
}

export type Header = { kind: number; keyId: string; ephPub: Buffer; salt: Buffer; chunkSize: number; raw: Buffer };

export function readHeader(b: Buffer): Header {
  if (b.length < HEADER_BYTES || !b.subarray(0, 4).equals(MAGIC)) throw new SealedProblem('not-ours', 'This is not a GrowSigning backup: it does not start the way one does.');
  if (b[4] !== VERSION) throw new SealedProblem('newer', `This backup was made by a newer version of the software (format ${b[4]}). Use that version to restore it.`);
  const chunkSize = b.readUInt32BE(95);
  if (!(chunkSize >= 16 && chunkSize <= 64 * 1024 * 1024)) throw new SealedProblem('damaged', 'The start of this backup is damaged.');
  return { kind: b[5], keyId: b.subarray(6, 14).toString('hex'), ephPub: Buffer.from(b.subarray(14, 79)), salt: Buffer.from(b.subarray(79, 95)), chunkSize, raw: Buffer.from(b.subarray(0, HEADER_BYTES)) };
}

/** The owner's private key, as node:crypto reads it from the PKCS#8 bytes in the key file. */
export type OwnerKey = { ecdh: crypto.ECDH; publicRaw: Buffer; keyId: string };
export function ownerKeyFromPkcs8(der: Buffer): OwnerKey {
  let jwk: any;
  try {
    jwk = crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' }).export({ format: 'jwk' });
  } catch {
    throw new SealedProblem('bad-key', 'The key file does not hold a key. Check that it is the file GrowSigning gave you, not changed.');
  }
  if (jwk.crv !== 'P-256' || !jwk.d) throw new SealedProblem('bad-key', 'The key file holds a key of another kind. Check that it is the GrowSigning backup key file.');
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.setPrivateKey(Buffer.from(jwk.d, 'base64url'));
  const publicRaw = ecdh.getPublicKey();
  return { ecdh, publicRaw, keyId: keyIdOf(publicRaw) };
}

/**
 * Opens a sealed stream, fed in pieces of any size. push() answers the contents that checked; end() throws unless the
 * last chunk was seen. A chunk is only answered after its tag checked, so nothing unchecked is ever written anywhere.
 */
export class Opener {
  header: Header | null = null;
  private key: Buffer | null = null;
  private hash: Buffer | null = null;
  private buf: Buffer = Buffer.alloc(0);
  private index = 0;
  private finished = false;
  private owner: OwnerKey;
  private wantKind?: number;
  constructor(owner: OwnerKey, wantKind?: number) {
    this.owner = owner;
    this.wantKind = wantKind;
  }
  push(data: Uint8Array): Buffer[] {
    if (data.length === 0) return [];
    if (this.finished) throw new SealedProblem('trailing', 'There is more after the end of this backup. It was changed after it was made. Do not rely on it.');
    this.buf = this.buf.length ? Buffer.concat([this.buf, data]) : Buffer.from(data);
    const out: Buffer[] = [];
    if (!this.header) {
      if (this.buf.length < HEADER_BYTES) return out;
      const h = readHeader(this.buf);
      if (this.wantKind !== undefined && h.kind !== this.wantKind) throw new SealedProblem('damaged', `This is not the kind of file expected here (kind ${h.kind}).`);
      if (h.keyId !== this.owner.keyId) throw new SealedProblem('other-key', `This backup was made for the key with id ${keyIdWords(h.keyId)}, and the key file you gave is the key with id ${keyIdWords(this.owner.keyId)}. Use the key file whose id matches.`);
      const shared = this.owner.ecdh.computeSecret(h.ephPub);
      this.key = dataKey(shared, h.salt, h.kind, h.ephPub, this.owner.publicRaw);
      this.hash = crypto.createHash('sha256').update(h.raw).digest();
      this.header = h;
      this.buf = this.buf.subarray(HEADER_BYTES);
    }
    const cs = this.header.chunkSize;
    while (this.buf.length >= 5) {
      const flag = this.buf[0];
      const len = this.buf.readUInt32BE(1);
      if (flag > 1 || len > cs || (flag === 0 && len !== cs)) throw new SealedProblem('damaged', `Part ${this.index + 1} of this backup is damaged. Do not rely on it.`);
      const total = 5 + len + TAG;
      if (this.buf.length < total) break;
      const d = crypto.createDecipheriv('aes-256-gcm', this.key!, nonceOf(this.index));
      d.setAAD(aadOf(this.hash!, this.index, flag, len));
      d.setAuthTag(this.buf.subarray(5 + len, total));
      let plain: Buffer;
      try {
        plain = Buffer.concat([d.update(this.buf.subarray(5, 5 + len)), d.final()]);
      } catch {
        throw new SealedProblem('damaged', `Part ${this.index + 1} of this backup does not check: it was changed, moved or swapped after it was made. Nothing of it was used.`);
      }
      out.push(plain);
      this.index++;
      this.buf = this.buf.subarray(total);
      if (flag === 1) {
        this.finished = true;
        if (this.buf.length) throw new SealedProblem('trailing', 'There is more after the end of this backup. It was changed after it was made. Do not rely on it.');
        break;
      }
    }
    // Keep only what is left, not the whole buffer it was cut from.
    if (this.buf.length && this.buf.byteOffset) this.buf = Buffer.from(this.buf);
    return out;
  }
  end() {
    if (!this.header) throw new SealedProblem('cut-short', 'This backup is empty or cut short before its first part.');
    if (!this.finished) throw new SealedProblem('cut-short', 'This backup was cut short: its last part is missing. It is not whole. Do not rely on it.');
  }
  static openAll(owner: OwnerKey, sealed: Buffer, kind?: number): Buffer {
    const o = new Opener(owner, kind);
    const out = o.push(sealed);
    o.end();
    return Buffer.concat(out);
  }
}

// ---- What is inside the archive ----------------------------------------------------------------------------------
//
// The contents of the archive are entries, one after another:
//   type 1 (1) | name length, u16 (2) | name, UTF-8 | size, u64 (8) | the bytes | SHA-256 of the bytes (32)
// and then one end entry:
//   type 255 (1) | number of entries, u32 (4) | SHA-256 over the names and the SHA-256 of every entry (32)
// Names are "keys.json", "sign.db" and "blobs/<64 hex digits>". A restore refuses any other name, so nothing can be
// written outside the folder it restores into.

export const ENTRY_FILE = 1;
export const ENTRY_END = 255;
export const entryNameOk = (n: string) => n === 'keys.json' || n === 'sign.db' || /^blobs\/[0-9a-f]{64}$/.test(n);

export function entryHead(name: string, size: number): Buffer {
  const nb = Buffer.from(name, 'utf8');
  const h = Buffer.alloc(1 + 2 + nb.length + 8);
  h[0] = ENTRY_FILE;
  h.writeUInt16BE(nb.length, 1);
  nb.copy(h, 3);
  h.writeBigUInt64BE(BigInt(size), 3 + nb.length);
  return h;
}
export function endEntry(count: number, listHash: Buffer): Buffer {
  const b = Buffer.alloc(1 + 4 + 32);
  b[0] = ENTRY_END;
  b.writeUInt32BE(count, 1);
  listHash.copy(b, 5);
  return b;
}

// ---- Who made a copy: the signed manifest ----------------------------------------------------------------------------
//
// Sealing only needs the owner's public key, so a sealed archive alone does not say who made it: anyone with the
// public key and a way to write to the bucket could make one that opens. So the manifest is signed by the server's own
// Ed25519 signing key (src/server/offsite.ts signer()), whose public half the owner's key file carries:
//
//   manifest object (sealed, kind 2) = JSON { "signed": "<the manifest as JSON text>", "signer": "gsbs1.<32 bytes>",
//                                             "sig": "<Ed25519 signature of the UTF-8 bytes of signed, base64url>" }
//
// This stops someone who has only the bucket's write key and the public key. It does not stop someone who has taken
// over the server itself: they hold the signing key too. docs/runbooks.md says what a restore can and cannot tell.

/** The public half of a signing key as text: "gsbs1." and its 32 bytes in base64url. */
export const SIGNER_PREFIX = 'gsbs1.';
export function signerTextOf(pub: crypto.KeyObject): string {
  const x = (pub.export({ format: 'jwk' }) as any).x as string;
  return SIGNER_PREFIX + x;
}
/** The public signing key written as text, or null when it is not one. */
export function readSigner(text: string): crypto.KeyObject | null {
  const t = String(text || '').trim();
  if (!t.startsWith(SIGNER_PREFIX)) return null;
  const x = t.slice(SIGNER_PREFIX.length);
  if (Buffer.from(x, 'base64url').length !== 32) return null;
  try {
    return crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x }, format: 'jwk' });
  } catch {
    return null;
  }
}
export const signerIdWords = (text: string) => keyIdWords(crypto.createHash('sha256').update(String(text).trim()).digest().subarray(0, 8).toString('hex'));

export function signManifest(json: string, s: { priv: crypto.KeyObject; text: string }): Buffer {
  const sig = crypto.sign(null, Buffer.from(json, 'utf8'), s.priv).toString('base64url');
  return Buffer.from(JSON.stringify({ signed: json, signer: s.text, sig }), 'utf8');
}

/**
 * The manifest out of the opened bytes, and whether its signature is right for `trusted` (the signer text from the
 * key file). signed: 'ok' right and by that key; 'other' right but by another key; 'bad' the signature is wrong;
 * 'none' not signed (an old manifest); 'unknown' signed, and no trusted key was given to check it with.
 */
export function readSignedManifest(plain: Buffer, trusted: string | null): { manifest: any; signed: 'ok' | 'other' | 'bad' | 'none' | 'unknown'; signer: string | null } {
  let outer: any;
  try {
    outer = JSON.parse(plain.toString('utf8'));
  } catch {
    throw new SealedProblem('damaged', 'The manifest is not readable.');
  }
  if (typeof outer?.signed !== 'string') return { manifest: outer, signed: 'none', signer: null };
  const manifest = JSON.parse(outer.signed);
  const pub = readSigner(outer.signer);
  const sigOk = !!pub && crypto.verify(null, Buffer.from(outer.signed, 'utf8'), pub, Buffer.from(String(outer.sig || ''), 'base64url'));
  if (!sigOk) return { manifest, signed: 'bad', signer: outer.signer || null };
  if (!trusted) return { manifest, signed: 'unknown', signer: outer.signer };
  return { manifest, signed: String(trusted).trim() === outer.signer ? 'ok' : 'other', signer: outer.signer };
}

// ---- A key file with a passphrase ------------------------------------------------------------------------------------
//
// The owner may protect the key file with a passphrase when it is made (src/lib/backupkey.ts wraps it in the browser
// with WebCrypto). Between "-----BEGIN GROWSIGNING BACKUP KEY WITH PASSPHRASE-----" and its END line, in base64:
//
//   "GSKP" (4) | version 1 (1) | PBKDF2 iterations, u32 (4) | salt (16) | nonce (12) | AES-256-GCM of the PKCS#8 | tag (16)
//
// The key is PBKDF2-SHA-256 of the passphrase (UTF-8, NFC) with that salt and count; the first 37 bytes are the
// associated data, so the count and the salt cannot be changed.

export const WRAP_MAGIC = 'GSKP';
export const WRAP_HEAD = 37;
export function unwrapKeyFile(b: Buffer, passphrase: string): Buffer {
  if (b.length < WRAP_HEAD + 16 || b.subarray(0, 4).toString('latin1') !== WRAP_MAGIC || b[4] !== 1) throw new SealedProblem('bad-key', 'The key in this file is damaged. Try the other copy.');
  const iterations = b.readUInt32BE(5);
  if (iterations < 1000 || iterations > 10_000_000) throw new SealedProblem('bad-key', 'The key in this file is damaged. Try the other copy.');
  const key = crypto.pbkdf2Sync(Buffer.from(String(passphrase).normalize('NFC'), 'utf8'), b.subarray(9, 25), iterations, 32, 'sha256');
  const d = crypto.createDecipheriv('aes-256-gcm', key, b.subarray(25, 37));
  d.setAAD(b.subarray(0, WRAP_HEAD));
  d.setAuthTag(b.subarray(b.length - 16));
  try {
    return Buffer.concat([d.update(b.subarray(WRAP_HEAD, b.length - 16)), d.final()]);
  } catch {
    throw new SealedProblem('bad-key', 'The passphrase is not right for this key file (or the file was changed). Nothing was opened.');
  }
}
