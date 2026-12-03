// The owner's backup key, in the browser (the Backups card of /app/operator). Only WebCrypto, so the same code runs in
// every browser and under Node's webcrypto in tests/offsite-backup.test.ts. The private key is made here, offered as a
// text file to save, and never sent anywhere: the server is given the public half only. "Check my key" opens a small
// value the server sealed to the public key (the format is in src/server/offsitecrypt.ts) and sends back what it
// held, which shows the file is the right one without the file leaving the computer.

const subtle = () => {
  const s = (globalThis as any).crypto?.subtle as SubtleCrypto | undefined;
  if (!s) throw new Error('This browser cannot make or use keys here (no WebCrypto). Use a current Chrome, Edge, Firefox or Safari, on a page opened with https.');
  return s;
};
const ALG = { name: 'ECDH', namedCurve: 'P-256' } as const;
const INFO = 'growsigning offsite v1';
const HEADER = 99;
const BEGIN = '-----BEGIN GROWSIGNING BACKUP KEY-----';
const END = '-----END GROWSIGNING BACKUP KEY-----';
const BEGIN_PP = '-----BEGIN GROWSIGNING BACKUP KEY WITH PASSPHRASE-----';
const END_PP = '-----END GROWSIGNING BACKUP KEY WITH PASSPHRASE-----';
/** PBKDF2-SHA-256 rounds for a passphrase (the format is in src/server/offsitecrypt.ts, "A key file with a passphrase"). */
export const PASSPHRASE_ROUNDS = 600_000;
/** The shortest passphrase the page takes. */
export const PASSPHRASE_MIN = 12;

const toB64 = (b: Uint8Array) => {
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
};
const fromB64 = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/').replace(/\s+/g, '') + '='.repeat((4 - (s.replace(/\s+/g, '').length % 4)) % 4)), (c) => c.charCodeAt(0));
export const toB64url = (b: Uint8Array) => toB64(b).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const cat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) (out.set(p, o), (o += p.length));
  return out;
};

export const keyIdWords = (id: string) => id.replace(/(.{4})(?=.)/g, '$1 ');
async function keyIdOf(raw: Uint8Array): Promise<string> {
  return hex(new Uint8Array(await subtle().digest('SHA-256', raw as BufferSource)).subarray(0, 8));
}

/** The name of the file the private key is saved as. */
export const keyFileName = (day: Date) => `growsigning-backup-key-${day.toISOString().slice(0, 10)}.txt`;

/** The words at the top of the key file. Plain, for the person who finds it in a drawer in three years. */
export function keyFileText(keyBlock: Uint8Array, keyId: string, day: Date, site: string, o: { signer?: string | null; passphrase?: boolean } = {}): string {
  const b64 = toB64(keyBlock).replace(/(.{64})/g, '$1\n').trim();
  return [
    'GrowSigning backup key',
    '',
    `Made on ${day.toISOString().slice(0, 10)} for ${site}`,
    `Key id: ${keyIdWords(keyId)}`,
    // The server's signing key, so a restore can tell its copies from copies made by someone else (offsitecrypt.ts).
    ...(o.signer ? [`Server signing key: ${o.signer}`] : []),
    '',
    'This file opens the daily backups of the server. Keep it in two safe places,',
    'for example in a password manager and on a USB stick kept in a drawer.',
    'Move it out of your Downloads folder: that folder is often copied to a cloud',
    'service by itself.',
    '',
    'Without this file no backup can be read. Nobody at GrowSigning can recover it,',
    'and nobody can make another one that opens the same backups.',
    '',
    ...(o.passphrase
      ? ['It is protected with a passphrase. You need the file and the passphrase.', 'Without the passphrase the file opens nothing.', '']
      : ['Anyone who has this file and the backups can read everything in them.', 'Do not email it, and do not put it in a shared folder.', '']),
    'To restore a backup, follow "Restoring an off-site backup" in docs/runbooks.md.',
    '',
    o.passphrase ? BEGIN_PP : BEGIN,
    b64,
    o.passphrase ? END_PP : END,
    '',
  ].join('\n');
}

export type MadeKey = { publicKey: string; keyId: string; fileText: string; fileName: string };

async function wrapKey(pkcs8: Uint8Array, passphrase: string, rounds = PASSPHRASE_ROUNDS): Promise<Uint8Array> {
  const s = subtle();
  const salt = (globalThis as any).crypto.getRandomValues(new Uint8Array(16)) as Uint8Array;
  const iv = (globalThis as any).crypto.getRandomValues(new Uint8Array(12)) as Uint8Array;
  const head = new Uint8Array(37);
  head.set(new TextEncoder().encode('GSKP'), 0);
  head[4] = 1;
  new DataView(head.buffer).setUint32(5, rounds);
  head.set(salt, 9);
  head.set(iv, 25);
  const base = await s.importKey('raw', new TextEncoder().encode(passphrase.normalize('NFC')) as BufferSource, 'PBKDF2', false, ['deriveKey']);
  const key = await s.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt: salt as BufferSource, iterations: rounds }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const sealed = new Uint8Array(await s.encrypt({ name: 'AES-GCM', iv: iv as BufferSource, additionalData: head as BufferSource, tagLength: 128 }, key, pkcs8 as BufferSource));
  return cat(head, sealed);
}
async function unwrapKey(b: Uint8Array, passphrase: string): Promise<Uint8Array> {
  const s = subtle();
  if (b.length < 53 || String.fromCharCode(...b.subarray(0, 4)) !== 'GSKP' || b[4] !== 1) throw new Error('The key in this file is damaged. Try the other copy.');
  const rounds = new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(5);
  if (rounds < 1000 || rounds > 10_000_000) throw new Error('The key in this file is damaged. Try the other copy.');
  const base = await s.importKey('raw', new TextEncoder().encode(passphrase.normalize('NFC')) as BufferSource, 'PBKDF2', false, ['deriveKey']);
  const key = await s.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt: b.subarray(9, 25) as BufferSource, iterations: rounds }, base, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  try {
    return new Uint8Array(await s.decrypt({ name: 'AES-GCM', iv: b.subarray(25, 37) as BufferSource, additionalData: b.subarray(0, 37) as BufferSource, tagLength: 128 }, key, b.subarray(37) as BufferSource));
  } catch {
    throw new Error('The passphrase is not right for this key file.');
  }
}

/**
 * A new key pair. The private half only comes back as the text of the file to save, protected with `passphrase` when
 * one is given. `signer` is the server's signing key (the operator page has it), written into the file.
 */
export async function makeBackupKey(day = new Date(), site = '', o: { signer?: string | null; passphrase?: string | null; rounds?: number } = {}): Promise<MadeKey> {
  const pair = (await subtle().generateKey(ALG, true, ['deriveBits'])) as CryptoKeyPair;
  const raw = new Uint8Array(await subtle().exportKey('raw', pair.publicKey));
  const pkcs8 = new Uint8Array(await subtle().exportKey('pkcs8', pair.privateKey));
  const keyId = await keyIdOf(raw);
  const block = o.passphrase ? await wrapKey(pkcs8, o.passphrase, o.rounds) : pkcs8;
  const fileText = keyFileText(block, keyId, day, site, { signer: o.signer, passphrase: !!o.passphrase });
  pkcs8.fill(0);
  return { publicKey: `gsbk1.${toB64url(raw)}`, keyId, fileText, fileName: keyFileName(day) };
}

/** Whether a key file is protected with a passphrase (then readKeyFile needs it). */
export const needsPassphrase = (text: string) => String(text || '').includes(BEGIN_PP);

export type OpenedKey = { privateKey: CryptoKey; publicRaw: Uint8Array; keyId: string };

/** The private key in a key file, and its public half. Throws in words when the text is not one. */
export async function readKeyFile(text: string, passphrase?: string | null): Promise<OpenedKey> {
  const t = String(text || '');
  const m = t.match(/-----BEGIN GROWSIGNING BACKUP KEY-----([\s\S]*?)-----END GROWSIGNING BACKUP KEY-----/);
  const p = t.match(/-----BEGIN GROWSIGNING BACKUP KEY WITH PASSPHRASE-----([\s\S]*?)-----END GROWSIGNING BACKUP KEY WITH PASSPHRASE-----/);
  if (!m && !p) throw new Error('This is not a GrowSigning backup key file. Pick the file named growsigning-backup-key-(a date).txt.');
  let der: Uint8Array;
  try {
    der = fromB64((m || p)![1]);
  } catch {
    throw new Error('The key in this file is damaged. Try the other copy.');
  }
  if (p) {
    if (!passphrase) throw Object.assign(new Error('This key file is protected with a passphrase. Type it first.'), { needsPassphrase: true });
    der = await unwrapKey(der, passphrase);
  }
  let jwk: JsonWebKey;
  try {
    // Imported once to read the public half out of it, then again as a key that cannot be exported.
    jwk = await subtle().exportKey('jwk', await subtle().importKey('pkcs8', der as BufferSource, ALG, true, ['deriveBits']));
  } catch {
    throw new Error('The key in this file is damaged. Try the other copy.');
  }
  const privateKey = await subtle().importKey('pkcs8', der as BufferSource, ALG, false, ['deriveBits']);
  der.fill(0);
  const publicRaw = cat(new Uint8Array([4]), fromB64(jwk.x!), fromB64(jwk.y!));
  return { privateKey, publicRaw, keyId: await keyIdOf(publicRaw) };
}

/** Opens a small sealed object (the challenge) with a key file. Every chunk is checked, and the last must be there. */
export async function openSealed(keyFile: string | OpenedKey, sealedB64: string, wantKind = 3): Promise<Uint8Array> {
  const k = typeof keyFile === 'string' ? await readKeyFile(keyFile) : keyFile;
  const b = fromB64(sealedB64);
  if (b.length < HEADER || String.fromCharCode(...b.subarray(0, 4)) !== 'GSBK' || b[4] !== 1) throw new Error('What the server sent is not a sealed value this page can read. Reload the page and try again.');
  const kind = b[5];
  if (kind !== wantKind) throw new Error('What the server sent is not a key check.');
  const id = hex(b.subarray(6, 14));
  if (id !== k.keyId) throw new Error(`This key file is the key with id ${keyIdWords(k.keyId)}, and the backups are sealed to the key with id ${keyIdWords(id)}. Pick the file whose id matches (it is written at the top of the file).`);
  const ephPub = b.subarray(14, 79);
  const salt = b.subarray(79, 95);
  const header = b.subarray(0, HEADER);
  const s = subtle();
  const eph = await s.importKey('raw', ephPub as BufferSource, ALG, false, []);
  const shared = new Uint8Array(await s.deriveBits({ name: 'ECDH', public: eph } as any, k.privateKey, 256));
  const ikm = await s.importKey('raw', shared as BufferSource, 'HKDF', false, ['deriveKey']);
  const info = cat(new TextEncoder().encode(INFO), new Uint8Array([kind]), ephPub, k.publicRaw);
  const key = await s.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: salt as BufferSource, info: info as BufferSource }, ikm, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  const headerHash = new Uint8Array(await s.digest('SHA-256', header as BufferSource));
  const out: Uint8Array[] = [];
  let off = HEADER;
  let i = 0;
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  for (;;) {
    if (off + 5 > b.length) throw new Error('The sealed value was cut short.');
    const flag = b[off];
    const len = view.getUint32(off + 1);
    const end = off + 5 + len + 16;
    if (flag > 1 || end > b.length) throw new Error('The sealed value is damaged.');
    const nonce = new Uint8Array(12);
    new DataView(nonce.buffer).setBigUint64(4, BigInt(i));
    const aad = new Uint8Array(45);
    aad.set(headerHash, 0);
    const av = new DataView(aad.buffer);
    av.setBigUint64(32, BigInt(i));
    aad[40] = flag;
    av.setUint32(41, len);
    try {
      out.push(new Uint8Array(await s.decrypt({ name: 'AES-GCM', iv: nonce, additionalData: aad, tagLength: 128 }, key, b.subarray(off + 5, end) as BufferSource)));
    } catch {
      throw new Error('This key file does not open it: the key is not the one the server uses, or the file was changed.');
    }
    off = end;
    i++;
    if (flag === 1) break;
  }
  if (off !== b.length) throw new Error('The sealed value is damaged.');
  return cat(...out);
}

/** The answer to a challenge: the opened value in base64url, as the server expects it. */
export async function answerChallenge(keyFile: string | OpenedKey, sealedB64: string): Promise<string> {
  return toB64url(await openSealed(keyFile, sealedB64, 3));
}
