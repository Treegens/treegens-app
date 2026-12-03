// The privacy notice (/privacy) and the data processing agreement (/dpa): the facts and choices both pages print, in
// one place, so they and /security/processing cannot drift apart.
//
// Where a fact is a setting the server runs on (who runs it, the contacts, where the data is, who else handles it),
// it is read from that setting here or in src/lib/dataplace.ts, never typed into a page. Where it is a rule of the
// code (how long a cookie lasts, how long a session lives), it is read from the constant the code itself uses. What
// is left here as a plain constant is a legal choice of the operator (the governing law, the notice periods), which
// no setting can know.
//
// LEGAL_PAGES: the two pages are the operator's own legal documents, written for the service at growsigning.com
// (Treegens Regeneration Inc.). The software can be run by anyone, and a copy run by someone else must not publish an
// agreement in their name that they never chose. So the pages say what they are only where LEGAL_PAGES=on; anywhere
// else they say that the operator of the server has not published one, and point to the data processing summary.
//
// Pure data and text functions (no files, no requests): pages, route handlers and tests can import it.
import { createHash } from 'node:crypto';
import { dataPlace, type Processor } from './dataplace.ts';
import { securityContacts, contactWords } from './selfhost.ts';
import { SESSION_DAYS, SESSION_MAX_DAYS, SIGNER_PASS_HOURS, TWO_STEP_REMEMBER_DAYS, TWO_STEP_SIGNIN_MINUTES, powerformIdleHours } from './policy.ts';
import { SIGNIN_MINUTES } from './signin.ts';
import { SAML_REQUEST_MINUTES } from './samlscim.ts';
import { OFFLINE_DAYS } from './offlinesign.ts';
import { referralOfferOn } from './referral.ts';
import { fileEncryptionOn, PROCESSING_ENCRYPTED } from './storedfiles.ts';
import { outsideServices } from './outside.ts';
import { chatProvider, chatModelOn, aiRunnersNamed } from './chatprovider.ts';
import { readPossible } from './aiassist.ts';

type Env = Record<string, string | undefined>;

/** Whether this server publishes the operator's privacy notice and data processing agreement (LEGAL_PAGES=on). */
export const legalPagesOn = (env: Env = process.env): boolean => /^(1|on|yes|true)$/i.test(String(env.LEGAL_PAGES || '').trim());

/** The day each document takes effect, as the pages print it. A change to any of them gets a new date here. */
export const PRIVACY_EFFECTIVE = '30 November 2026';
export const DPA_EFFECTIVE = '30 November 2026';
export const TERMS_EFFECTIVE = '30 November 2026';

/**
 * How many days after we email the owners of an account that was opened before these documents (or before a change
 * to them) the documents apply to it (src/server/legalnotice.ts sends that email). A new account agrees at sign-up.
 */
export const EXISTING_ACCOUNT_DAYS = 30;

/** The law and the courts of the terms of service. Ireland stays only for the Standard Contractual Clauses. */
export const TERMS_LAW = 'the laws of the State of Delaware, United States, without regard to its rules on conflict of laws';
export const TERMS_COURTS = 'the state and federal courts located in Delaware';
/** The cap of the terms of service: what was paid in the 12 months before the claim, and at least this many US dollars. */
export const LIABILITY_FLOOR_USD = 100;

/** Where the company that runs the service is, for the transfers sections. A legal fact of the operator, not a setting. */
export const OPERATOR_COUNTRY = 'the United States';

/** Accounts are for adults (src/lib/signup.ts, where the sign-up form reads it too). */
export { MIN_AGE } from './signup.ts';

/**
 * The promises of the DPA that the software does not keep by itself: people keep them. A breach is told without undue
 * delay and, where we can, within BREACH_NOTICE_HOURS of becoming aware of it (Article 33(2) asks for the first; the
 * hours are a target, so a delay at a provider or an owner who is ill is not by itself a broken promise).
 */
export const BREACH_NOTICE_HOURS = 72;
export const SUBPROCESSOR_NOTICE_DAYS = 30;
export const AUDIT_NOTICE_DAYS = 30;

/** The EU Standard Contractual Clauses and the choices made in them (the DPA prints these words). */
export const SCC = {
  decision: 'Commission Implementing Decision (EU) 2021/914 of 4 June 2021',
  clause7: 'Clause 7 (docking clause) applies: another party may join these clauses later, with the agreement of the parties.',
  clause9: `Clause 9, option 2 (general written authorisation) applies: we may engage the sub-processors in Annex III, and we tell you of any intended addition or replacement at least ${SUBPROCESSOR_NOTICE_DAYS} days in advance, so that you can object.`,
  clause11: 'Clause 11(a): the optional wording that lets a data subject take a complaint to an independent dispute resolution body is not used.',
  clause13: 'Clause 13: the competent supervisory authority is the one named in Annex I.C.',
  clause17: 'Clause 17, option 1: the clauses are governed by the law of Ireland.',
  clause18: 'Clause 18: disputes are resolved by the courts of Ireland.',
} as const;

/** The UK International Data Transfer Addendum, version B1.0, and its tables as the DPA fills them in. */
export const UK_ADDENDUM = {
  name: 'International Data Transfer Addendum to the EU Commission Standard Contractual Clauses, version B1.0, issued by the UK Information Commissioner under section 119A of the Data Protection Act 2018, in force from 21 March 2022',
  table1: 'Table 1 (parties): the parties, their details and their contacts are those in Annex I.A.',
  table2: 'Table 2 (selected clauses): the approved EU clauses as incorporated in this agreement, with the modules and the choices said above.',
  table3: 'Table 3 (appendix information): Annex I.A, Annex I.B, Annex II and Annex III of this agreement.',
  table4: 'Table 4 (ending the Addendum when the Approved Addendum changes): neither party may end it under Section 19.',
} as const;

/**
 * The postal address of the company and its representatives in the EU and the UK (GDPR and UK GDPR Article 27), as
 * the operator states them, printed as written. Null where nothing is set: the pages then say none is given.
 *   OPERATOR_ADDRESS          the registered postal address of the company that runs the server
 *   GDPR_REPRESENTATIVE_EU    name, postal address and email of the representative in the EU
 *   GDPR_REPRESENTATIVE_UK    the same for the UK
 */
export function legalParty(env: Env = process.env): { address: string | null; repEu: string | null; repUk: string | null } {
  const v = (x: string | undefined) => String(x || '').replace(/\s+/g, ' ').trim().slice(0, 300) || null;
  return { address: v(env.OPERATOR_ADDRESS), repEu: v(env.GDPR_REPRESENTATIVE_EU), repUk: v(env.GDPR_REPRESENTATIVE_UK) };
}

/**
 * What must be set before LEGAL_PAGES=on can be true of the pages, in plain words. The server says it once at start
 * (legalWarning) while LEGAL_PAGES=on and something is missing. Empty means nothing is missing.
 */
export function legalGaps(env: Env = process.env): string[] {
  const p = legalParty(env);
  const out: string[] = [];
  if (!dataPlace(env).operator) out.push('OPERATOR_NAME (who runs the server)');
  if (!p.address) out.push('OPERATOR_ADDRESS (the registered postal address)');
  if (!p.repEu) out.push('GDPR_REPRESENTATIVE_EU (the representative in the EU, Article 27)');
  if (!p.repUk) out.push('GDPR_REPRESENTATIVE_UK (the representative in the UK, Article 27)');
  if (!legalContacts(env).support) out.push('SUPPORT_EMAIL (where people use their rights)');
  const chat = chatProvider(env);
  if (chat && chatModelOn(env) && !aiRunnersNamed(env)) out.push('OPENROUTER_PROVIDERS and OPENROUTER_PROVIDERS_COUNTRY (the companies that run the AI model; AI help with documents stays off until both are set)');
  return out;
}

/** Logged once when a server starts with LEGAL_PAGES=on and something the pages need is missing. */
export function legalWarning(env: Env = process.env): string | null {
  if (!legalPagesOn(env)) return null;
  const gaps = legalGaps(env);
  return gaps.length ? `\n[config] LEGAL_PAGES=on, but the privacy notice and the agreements need: ${gaps.join('; ')}. Until then the pages say these are not given.\n` : null;
}

// ---- Sub-processors of customer data (Annex III of /dpa) -------------------------------------------------------

/**
 * The rows of dataPlace() that handle the data of customers' documents, so are sub-processors under the DPA: the host,
 * the network in front of it, the off-site backups, email and text messages, and the AI service only where it may be
 * sent something from a document (readPossible). Payments and sign-in with Google or Microsoft handle only our own
 * data as controller, so they are in the privacy notice and not here.
 */
export const DOCUMENT_PROCESSORS = ['host', 'edge', 'backups', 'mail', 'sms', 'chat'] as const;
export function documentProcessors(env: Env = process.env): Processor[] {
  return dataPlace(env).processors.filter((p) => (DOCUMENT_PROCESSORS as readonly string[]).includes(p.id) && (p.id !== 'chat' || readPossible(env)));
}

export type PlannedProcessor = { from: string; text: string };
/**
 * SUBPROCESSORS_PLANNED: a sub-processor the operator means to add, announced before it is switched on, so customers
 * hear of it SUBPROCESSOR_NOTICE_DAYS ahead (the DPA, section 4). Entries are separated by ";", each "YYYY-MM-DD what",
 * for example "2027-02-01 Twilio Inc., United States: text messages". Annex III prints them under "Planned", and the
 * server emails account owners when the list changes (src/server/legalnotice.ts). Entries without a date are ignored.
 */
export function plannedProcessors(env: Env = process.env): PlannedProcessor[] {
  return String(env.SUBPROCESSORS_PLANNED || '').split(';').map((x) => x.replace(/\s+/g, ' ').trim()).flatMap((x) => {
    const m = /^(\d{4}-\d{2}-\d{2})\s+(.{3,200})$/.exec(x);
    return m && Number.isFinite(Date.parse(m[1])) ? [{ from: m[1], text: m[2] }] : [];
  }).slice(0, 10);
}

/** One line per sub-processor of Annex III, the same words the notice email lists. */
export const processorLine = (p: Processor): string => `${p.name || 'Not named'} (${p.country || 'country not stated'}): ${p.purpose.split('. ')[0].replace(/\.$/, '')}`;

/**
 * What a customer has agreed to, or been told of, in one string: the dates of the three documents, and the
 * sub-processors of Annex III with those planned. When it changes, the owners of every account are emailed
 * (src/server/legalnotice.ts). Kept on the account (accounts.legal_version) and the login (users.legal_accepted).
 */
export function legalVersion(env: Env = process.env): string {
  const list = [...documentProcessors(env).map(processorLine), ...plannedProcessors(env).map((p) => `planned ${p.from} ${p.text}`)];
  return `terms ${TERMS_EFFECTIVE}; dpa ${DPA_EFFECTIVE}; privacy ${PRIVACY_EFFECTIVE}; annex ${createHash('sha256').update(list.join('\n')).digest('hex').slice(0, 16)}`;
}

/** The server log the hosting company keeps, from SERVER_LOG_DAYS: a whole number of days, or null when not stated. */
export function serverLogDays(env: Env = process.env): number | null {
  const n = Number(String(env.SERVER_LOG_DAYS || '').trim());
  return Number.isInteger(n) && n > 0 && n <= 3650 ? n : null;
}

/** The contacts the pages print, from the settings. Null where nothing usable is set. */
export function legalContacts(env: Env = process.env): { support: string | null; security: string | null } {
  const s = String(env.SUPPORT_EMAIL || '').trim();
  const support = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? s : null;
  const security = securityContacts(env).map(contactWords)[0] || null;
  return { support, security };
}

/**
 * What is recorded about a person who is asked to sign. The data processing summary, the privacy notice and the DPA
 * print this one sentence, after "What is recorded about you:". True of the signing routes (src/server/routes-sign.ts): change both together.
 */
export const SIGNER_RECORDED = 'your name and email address as the sender typed them (and a phone number, if the sender asked for a text message code), the time of each step, the internet address of your connection, the type of browser you used, the time zone of your device, and what you filled in and signed.';

// ---- Cookies ---------------------------------------------------------------------------------------------------

export type CookieRow = { name: string; what: string; lasts: string };

const hours = (n: number) => `${n} hour${n === 1 ? '' : 's'}`;

/**
 * Every cookie the code sets (grep cookie( in src/server), what it is for and how long it lasts, from the constants
 * the code uses. All of them are needed for the service to do what a person asked of it. None is for analytics or
 * advertising, and none is read by another site.
 */
export function cookieList(env: Env = process.env): CookieRow[] {
  const rows: CookieRow[] = [
    { name: '__Host-ts_session (ts_session without https)', what: 'Keeps you signed in. It holds a random token; we keep only its fingerprint.', lasts: `${SESSION_DAYS} days after you last used it, and ${SESSION_MAX_DAYS} days after you signed in at the latest, or until you sign out` },
    { name: 'ts_known', what: 'Remembers that this browser signed in to a login before, so wrong passwords typed elsewhere do not lock you out. It holds keyed fingerprints, not your login.', lasts: '1 year' },
    { name: 'sg_twostep, sg_device_…', what: 'The first while you type a two-step code; the second when you choose to have this device remembered for two-step login.', lasts: `${TWO_STEP_SIGNIN_MINUTES} minutes; ${TWO_STEP_REMEMBER_DAYS} days` },
    { name: 'sg_signin, sg_sso, sg_saml, sg_signin_note', what: 'Only while you sign in with Google, Microsoft or your organisation\'s own sign-in: they check that the answer belongs to the sign-in you started.', lasts: `${Math.max(SIGNIN_MINUTES, SAML_REQUEST_MINUTES)} minutes or less` },
    { name: 'ts_vc_…, ts_ac_…', what: 'After a signer typed the code we emailed or the access code the sender set, so they are not asked again on that device.', lasts: `${hours(SIGNER_PASS_HOURS)}` },
    { name: 'ts_pf_…, ts_wf_…', what: 'An unfinished start of a public form, so you can come back to it.', lasts: `up to ${hours(powerformIdleHours())}` },
    { name: 'ts_hand, ts_counter', what: 'When people sign in person on one device, or on their own screen at a service counter: which person the device was handed to.', lasts: '1 day; 4 hours' },
    { name: 'ts_dev', what: 'Only where a signature has a witness: lets us say "same device: yes" or "no" to the sender. We keep a fingerprint made for that one document.', lasts: 'up to 400 days' },
  ];
  if (referralOfferOn(env))
    rows.push({ name: 'gs_ref, gs_dev', what: 'Invite a friend, only for people who take part in it: the code of an invite you opened, and, once you sign up through an invite or use an account that has an invite link, a random number that tells a friend from a second account of the same person.', lasts: '30 days; 90 days' });
  return rows;
}

/** What the browser keeps without a cookie, in one sentence. */
export const BROWSER_STORAGE = `Your browser also keeps a few things on your device that are never sent to us by themselves: short notes between two pages (for example that you just signed up), the view you chose for a list, the receipt of terms you accepted on a page that asks you to, and, when someone signs in person without a connection, the document and their part, locked with a PIN, for up to ${OFFLINE_DAYS} days.`;

// ---- Annex II: the technical and organisational measures -----------------------------------------------------

export type Measure = {
  /** The heading of the measure in Annex II. */
  area: string;
  /** What is done, true of the code and the settings today. */
  text: string;
  /** The file that makes it true, for the test that holds this list to the code. */
  file: string;
  /** Something that must be in that file. */
  proof: RegExp;
  /** Printed only when this is true of the settings the server runs on. */
  on?: (env: Env) => boolean;
};

const outsideOn = (id: string) => (env: Env) => outsideServices(env).some((s) => s.id === id && s.on);

export const MEASURES: Measure[] = [
  { area: 'Encryption on the way', text: 'Every page tells the browser to use only https for this site and its subdomains, for two years (Strict-Transport-Security). The encrypted connection of the browser ends at the machine of the network company in front of the host, or at the host, as Annex III says.', file: 'next.config.mjs', proof: /Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains'/ },
  { area: 'Encryption at rest', text: PROCESSING_ENCRYPTED, file: 'src/server/filecrypt.ts', proof: /aes-256-gcm/, on: (env) => fileEncryptionOn(env) },
  { area: 'Passwords', text: 'Passwords are kept only as salted scrypt hashes (N=2^15, r=8, p=3), never as typed.', file: 'src/server/auth.ts', proof: /N=2\^15, r=8, p=3/ },
  { area: 'Leaked passwords', text: 'A new password is looked up in a list of passwords from data leaks and refused when it is on it. Only the first 5 characters of its SHA-1 fingerprint are sent, never the password.', file: 'src/server/pwned.ts', proof: /sha1\.slice\(0, 5\)/, on: outsideOn('pwned') },
  { area: 'Sessions and keys', text: `A login session and an API key are kept only as SHA-256 fingerprints. The session cookie is HttpOnly and SameSite=Lax, and over https it is Secure and bound to this one host (__Host-). A session ends ${SESSION_DAYS} days after its last use and ${SESSION_MAX_DAYS} days after sign-in at the latest. A person can see and end their other sessions.`, file: 'src/server/auth.ts', proof: /HttpOnly; SameSite=Lax/ },
  { area: 'Two-step login', text: 'Two-step login with an authenticator app and recovery codes, for each person; the owner of an account can require it for everyone in it.', file: 'src/server/twostep.ts', proof: /TOTP|totp/ },
  { area: 'Limits on guessing', text: 'Sign-in, one-time codes, access codes, public forms and the other public routes are limited per caller and per target.', file: 'src/server/util.ts', proof: /export function rateLimit/ },
  { area: 'Access within an account', text: 'Three roles in an account (owner, admin, member), checked on every route. Every row belongs to an account, and each request is handled for the caller\'s own account. Only the people a document was sent to, its sender and the admins of the sender\'s account can open it.', file: 'src/server/router.ts', proof: /auth\?\.role === 'owner' \|\| auth\?\.role === 'admin'/ },
  { area: 'Access by our own staff', text: 'The people who run the service reach their own pages only signed in to the app with two-step login on; a password alone or an API key opens none of them. There is no hidden administrator and no remote access for the authors of the software.', file: 'src/server/routes-trust.ts', proof: /export const isOperator/ },
  { area: 'Records that show a change', text: 'Every document has an audit trail whose lines are chained by SHA-256, so a changed or missing line shows when the chain is checked. Every account has a security record of sign-ins and changes that the application cannot edit or delete early, chained with a keyed hash.', file: 'src/server/db.ts', proof: /CREATE TRIGGER IF NOT EXISTS security_events_fixed BEFORE UPDATE ON security_events/ },
  { area: 'Alerts', text: 'Unless an admin switches them off, the admins of an account are emailed when there are many failed sign-ins, a new API key, a new owner, an export of everything, or many documents deleted.', file: 'src/lib/seclog.ts', proof: /alert/i },
  { area: 'Deleting', text: 'What is deleted is overwritten in the database file (secure_delete), so it cannot be read back from its free space. An account can set a deletion schedule and legal holds; a hold makes the software refuse to delete what it covers.', file: 'src/server/db.ts', proof: /PRAGMA secure_delete=ON/ },
  { area: 'Taking data out', text: 'The owner and admins of an account can export everything, at any time and after cancelling: every signed PDF with its full record, every document with its history, templates, contacts and settings, in an open format.', file: 'src/server/exportfull.ts', proof: /export/ },
  { area: 'Files from outside', text: 'Every PDF from outside is first opened in a separate worker with a memory limit and a time limit, and refused when it is built to exhaust the server. A request is read only up to a size limit, whatever it says its size is. Uploaded files are never run.', file: 'src/server/pdfprobe.ts', proof: /resourceLimits/ },
  { area: 'What a page may load', text: 'Every page is sent with a Content Security Policy (object-src \'none\', base-uri \'self\', scripts and connections only to this site), a Permissions-Policy and Cross-Origin-Opener-Policy same-origin.', file: 'next.config.mjs', proof: /object-src 'none'; base-uri 'self'/ },
  { area: 'Outside services', text: 'Every outside service is off until its setting is set, and /security lists each one that is on, with its hosts, from the same settings. There is no analytics, advertising or error-reporting service, and nothing that reports to the makers of the software.', file: 'src/lib/outside.ts', proof: /export function outsideServices/ },
  { area: 'AI help', text: 'Before what someone types into the help chat goes to the AI provider, what looks like a card number, a private link, a code, a password or an email address is taken out. Every request asks the provider to keep nothing and not to train on it (zero data retention).', file: 'src/lib/chatprovider.ts', proof: /zdr: true/, on: (env) => !!chatProvider(env) && chatModelOn(env) },
  { area: 'Time stamps', text: 'The time-stamp services are sent a fingerprint of what is stamped, never the document.', file: 'src/server/tsa.ts', proof: /imprint/, on: outsideOn('tsa') },
  { area: 'Backups', text: '', file: 'src/lib/dataplace.ts', proof: /env\.DATA_BACKUPS/, on: (env) => !!dataPlace(env).backups },
  { area: 'Watching the service', text: 'A health check answers 503 and says why when the database does not open, the disk is nearly full, storing files has stopped or the internal timer has not run. A stored file that fails its integrity check is refused, and the people who run the service are alerted.', file: 'src/server/routes-selfhost.ts', proof: /route\('GET', '\/health'/ },
  { area: 'Reporting a weakness', text: 'A security contact is published at /.well-known/security.txt and on /security/disclosure.', file: 'src/lib/selfhost.ts', proof: /Contact: /, on: (env) => securityContacts(env).length > 0 },
];

/** The measures that are true of the settings the server runs on, with the operator's own words for backups. */
export function annexII(env: Env = process.env): { area: string; text: string }[] {
  const d = dataPlace(env);
  return MEASURES.filter((m) => !m.on || m.on(env)).map((m) => ({ area: m.area, text: m.area === 'Backups' ? `${d.backups}${/[.!?]$/.test(d.backups || '') ? '' : '.'}${d.processors.some((p) => p.id === 'backups') ? ' Off-site backups are kept by the provider in Annex III.' : ''}` : m.text }));
}

/** What Annex II does not include, said plainly so nobody reads more into it. */
export const NOT_IN_ANNEX_II = 'There is no security certification, no outside audit and no penetration test yet. Uploads are not scanned for malware. There is one server and one database, with no second site and no failover.';
