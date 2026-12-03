// Off-site backups: the settings, read the same way by the server (src/server/offsite.ts), the list of outside
// services (src/lib/outside.ts), the health check and the pages that describe where data is (src/lib/dataplace.ts).
// Nothing here opens a connection or reads the database: whether a backup key is set and whether the storage took
// the lock are facts of the running server, and src/server/offsite.ts hands them to offsiteFacts() below.
//
// It reads the environment: server code and server components only.

type Env = Record<string, string | undefined>;

/** The settings, in the order .env.example and the README list them. */
export const OFFSITE_SETTINGS = [
  'BACKUP_S3_ENDPOINT', 'BACKUP_S3_REGION', 'BACKUP_S3_BUCKET', 'BACKUP_S3_KEY_ID', 'BACKUP_S3_SECRET',
  'BACKUP_PROVIDER_NAME', 'BACKUP_PROVIDER_COUNTRY', 'BACKUP_REGION_NAME', 'BACKUP_RETAIN_DAYS', 'BACKUP_HOUR', 'BACKUP_PUBLIC_KEY',
] as const;
/** The ones without which nothing is sent anywhere. */
export const OFFSITE_REQUIRED = ['BACKUP_S3_ENDPOINT', 'BACKUP_S3_BUCKET', 'BACKUP_S3_KEY_ID', 'BACKUP_S3_SECRET'] as const;

export const OFFSITE_RETAIN_DEFAULT = 30;
/** A backup older than this, with none newer, is late: the health check says so and the operators are emailed. */
export const OFFSITE_LATE_HOURS = 26;
/** The hour of the day (UTC) the daily backup starts at, unless BACKUP_HOUR says another. 02:00 UTC is 03:00 or 04:00 in Frankfurt. */
export const OFFSITE_HOUR_DEFAULT = 2;
/** After a failed run, the next try waits this long. Two failures in a row and the day is given up (and the operators told). */
export const OFFSITE_RETRY_MINUTES = 60;

export type OffsiteSettings = {
  /** Every required setting is there and makes sense. Whether a backup key is set is a separate fact (offsiteFacts). */
  on: boolean;
  /** Some BACKUP_S3_* setting is there at all: then the health check and the operator page talk about backups. */
  asked: boolean;
  endpoint: string;
  region: string;
  bucket: string;
  keyId: string;
  secret: string;
  provider: string | null;
  country: string | null;
  regionName: string | null;
  retainDays: number;
  hour: number;
  /** BACKUP_PUBLIC_KEY as written, or '' (then the key made on the operator page is used). */
  publicKey: string;
  /** What is wrong, in words, naming the setting. Never contains a value of a secret setting. */
  problems: string[];
};

const clean = (v: string | undefined) => (v || '').trim();
const words = (v: string | undefined) => clean(v).replace(/\s+/g, ' ').slice(0, 200) || null;

export function offsiteSettings(env: Env = process.env): OffsiteSettings {
  const endpoint = clean(env.BACKUP_S3_ENDPOINT).replace(/\/+$/, '');
  const bucket = clean(env.BACKUP_S3_BUCKET);
  const keyId = clean(env.BACKUP_S3_KEY_ID);
  const secret = clean(env.BACKUP_S3_SECRET);
  const asked = OFFSITE_REQUIRED.some((k) => clean(env[k]));
  const problems: string[] = [];
  if (asked) for (const k of OFFSITE_REQUIRED) if (!clean(env[k])) problems.push(`${k} is not set.`);
  let host = '';
  if (endpoint) {
    try {
      const u = new URL(endpoint);
      host = u.hostname;
      const local = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(u.hostname);
      if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) problems.push('BACKUP_S3_ENDPOINT must be an https address, for example https://s3.eu-central-003.backblazeb2.com.');
      if (u.pathname !== '/' && u.pathname !== '') problems.push('BACKUP_S3_ENDPOINT must be the address of the storage service only, without a path: the bucket goes in BACKUP_S3_BUCKET.');
    } catch {
      problems.push('BACKUP_S3_ENDPOINT is not an address. Example: https://s3.eu-central-003.backblazeb2.com');
    }
  }
  if (bucket && !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) problems.push('BACKUP_S3_BUCKET is not a bucket name (3 to 63 small letters, digits, dots and dashes).');
  // The region is part of every signature. Backblaze's (and AWS's regional addresses') is the part after "s3.", when it
  // looks like a region (eu-central-003, us-east-1). Anything else, like s3.amazonaws.com, signs as us-east-1.
  const region = clean(env.BACKUP_S3_REGION) || (host.match(/^s3[.-]([a-z]{2}(?:-[a-z]+)+-\d{1,3})\./)?.[1] ?? 'us-east-1');
  const rawDays = clean(env.BACKUP_RETAIN_DAYS);
  let retainDays = OFFSITE_RETAIN_DEFAULT;
  if (rawDays) {
    if (/^\d+$/.test(rawDays) && Number(rawDays) >= 1 && Number(rawDays) <= 3650) retainDays = Number(rawDays);
    else problems.push(`BACKUP_RETAIN_DAYS must be a whole number of days from 1 to 3650. It is not, so ${OFFSITE_RETAIN_DEFAULT} is used.`);
  }
  const rawHour = clean(env.BACKUP_HOUR);
  let hour = OFFSITE_HOUR_DEFAULT;
  if (rawHour) {
    if (/^\d{1,2}$/.test(rawHour) && Number(rawHour) <= 23) hour = Number(rawHour);
    else problems.push(`BACKUP_HOUR must be an hour from 0 to 23 (UTC). It is not, so ${OFFSITE_HOUR_DEFAULT} is used.`);
  }
  const fatal = problems.filter((p) => !/ is used\.$/.test(p));
  return {
    on: asked && fatal.length === 0, asked, endpoint, region, bucket, keyId, secret,
    provider: words(env.BACKUP_PROVIDER_NAME), country: words(env.BACKUP_PROVIDER_COUNTRY), regionName: words(env.BACKUP_REGION_NAME),
    retainDays, hour, publicKey: clean(env.BACKUP_PUBLIC_KEY), problems,
  };
}

/** The host the backups go to, for the list of outside services. '' when off. */
export function offsiteHost(env: Env = process.env): string {
  const s = offsiteSettings(env);
  if (!s.asked || !s.endpoint) return '';
  try {
    return new URL(s.endpoint).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/** What only the running server knows: whether a backup key is set (here or in BACKUP_PUBLIC_KEY), and whether the
 *  last copy the storage took was locked against change and deletion. */
export type OffsiteFacts = { keySet: boolean; writeOnce: boolean | null; lastOkAt: string | null };

/** The facts, from the server when it has registered them (src/server/offsite.ts), else from the settings alone. */
export function offsiteFacts(env: Env = process.env): OffsiteFacts {
  const f = (globalThis as any).__sgOffsiteFacts;
  if (typeof f === 'function') {
    try {
      return f();
    } catch {}
  }
  return { keySet: !!clean(env.BACKUP_PUBLIC_KEY), writeOnce: null, lastOkAt: null };
}

/**
 * How every copy is protected, in the one set of words every page uses: the backups line (offsiteSentence below), the
 * sub-processor row (src/lib/dataplace.ts, printed on /security, /security/processing, /privacy and Annex III of /dpa)
 * and the list of outside services (src/lib/outside.ts). True of the code: src/server/offsite.ts seals every byte to
 * the owner's public key before it is sent, and sends nothing while there is no key.
 */
export const offsiteProtection = (one = true): string =>
  `${one ? 'It is' : 'They are'} encrypted on this server before ${one ? 'it leaves' : 'they leave'}, to a key that only the owner of this server holds, so the storage company cannot read ${one ? 'it' : 'them'}.`;

/** What reaches the storage company, with how long each copy is kept and how it is protected. */
export const offsiteCopyWords = (days: number): string => `One copy a day of the database and of every stored file, kept for ${days} days. ${offsiteProtection()}`;

/**
 * One sentence for the pages ("Backups" on /security and /security/processing, and what stays after a deletion), or
 * null when off-site backups are not running here. Every part comes from the settings or from what the server saw:
 * a daily copy is only claimed while the last good one is less than OFFSITE_LATE_HOURS old (else the day of the last
 * one is said), and a copy is only called locked when the storage accepted the lock on the last copy.
 */
export function offsiteSentence(env: Env = process.env, facts: OffsiteFacts = offsiteFacts(env), now = Date.now()): string | null {
  const s = offsiteSettings(env);
  if (!s.on || !facts.keySet || !facts.lastOkAt) return null;
  const who = s.provider ? `${s.provider}${s.country ? ` (${s.country})` : ''}` : 'a storage company the operator has not named';
  const where = s.regionName ? ` in ${s.regionName}` : '';
  const fresh = now - Date.parse(facts.lastOkAt) <= OFFSITE_LATE_HOURS * 3600_000;
  const lock = facts.writeOnce === true
    ? ` The storage refuses to delete or change each copy before those ${s.retainDays} days are over, for as long as the storage account is kept.`
    : facts.writeOnce === false
      ? ' The storage does not lock the copies, so someone with access to it could delete one before then.'
      : '';
  const first = fresh
    ? `Also one copy of everything every day at ${who}${where}, kept for ${s.retainDays} days.`
    : `Also copies of everything at ${who}${where}, kept for ${s.retainDays} days. They are meant to be made every day, but the last one was made on ${facts.lastOkAt.slice(0, 10)}.`;
  return `${first} ${offsiteProtection(fresh)}${lock}`;
}

/** Logged once when the server starts with BACKUP_S3_ settings that are not complete or not right. Null when all is well. */
export function offsiteWarning(env: Env = process.env): string | null {
  const s = offsiteSettings(env);
  if (!s.asked || !s.problems.length) return null;
  return `\n[backup] ${s.on ? 'Off-site backups run, but a setting needs a look' : 'Off-site backups are NOT running: a setting is missing or wrong'}. ${s.problems.join(' ')} See .env.example and docs/runbooks.md, "Off-site backups".\n`;
}
