// The legal documents reach every account, also the ones opened before them (src/lib/legal.ts, /legal).
//
// A new login agrees to the terms of service, the data processing agreement and the privacy notice at sign-up, and
// the version is kept with the login and its workspace (createLogin in routes-account.ts). An account opened earlier,
// or before a change, never saw that line. So, from the server's timer and only where LEGAL_PAGES=on:
//
//   1. The owners of every account whose version is not the current one are emailed the documents, with the day
//      they apply from (EXISTING_ACCOUNT_DAYS later) and the companies that handle the data of its documents. The
//      account then records 'emailed', the version and the day. A few accounts a run, so a first run on a server with
//      many accounts never floods the mail provider.
//   2. A planned sub-processor (SUBPROCESSORS_PLANNED) changes the version, so customers hear of it from the day it is
//      announced; the day it was first announced is kept (legal_state 'planned:...').
//   3. A sub-processor that appears in Annex III without having been announced SUBPROCESSOR_NOTICE_DAYS before is a
//      broken promise of the agreement (section 4). The operators are told at once, by email and in the server log,
//      so it can be switched off again or put right. Customers are emailed by step 1 in any case.
import { all, get, run } from './db.ts';
import { now, isEmail, baseUrl } from './util.ts';
import { sendMail } from './mail.ts';
import { legalPagesOn, legalVersion, documentProcessors, plannedProcessors, processorLine, EXISTING_ACCOUNT_DAYS, SUBPROCESSOR_NOTICE_DAYS } from '../lib/legal.ts';

const DAY = 86400_000;
/** Accounts emailed in one run of the timer. */
export const NOTICES_PER_RUN = 25;

const operatorAddresses = () => [...new Set([process.env.SUPPORT_EMAIL || '', ...(process.env.OPERATOR_EMAILS || '').split(',')].map((s) => s.trim().toLowerCase()).filter(isEmail))];
const day = (ms: number) => new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const state = (key: string): { value: string; at: string } | undefined => get('SELECT value, at FROM legal_state WHERE key=?', key);
const keep = (key: string, value: string, at: string) => run('INSERT INTO legal_state (key, value, at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, at=excluded.at', key, value, at);

/** The email to the owners of one account. `changed`: the account had an earlier version; otherwise it had none. */
export function noticeMail(to: string, o: { changed: boolean; from: string }) {
  const list = documentProcessors().map(processorLine);
  const planned = plannedProcessors().map((p) => `${p.text}, from ${day(Date.parse(p.from))}`);
  return {
    to, brief: true,
    subject: o.changed ? 'Changes to our terms and data processing agreement' : 'Our terms and data processing agreement',
    heading: o.changed ? 'Our terms have changed' : 'Our terms and data processing agreement',
    lines: [
      o.changed
        ? 'We changed our terms of service, our data processing agreement or our privacy notice, or the list of companies that handle the data in your documents for us.'
        : 'We have published terms of service, a data processing agreement and a privacy notice for GrowSigning. Together they are the contract between your account and us, and they say how we handle the personal data in your documents for you.',
      `They apply to your account from ${o.from}. If you keep using GrowSigning after that day, you agree to them.`,
      'If you do not agree, reply to this email before then. You can export everything and close your account at any time, in Settings.',
      `The companies that handle the data in your documents for us: ${list.join('; ') || 'none besides us'}.`,
      ...(planned.length ? [`Planned: ${planned.join('; ')}. You can object to a new one by replying to this email.`] : []),
    ],
    cta: { label: 'Read them', url: `${baseUrl()}/legal` },
  };
}

export async function legalTick(): Promise<{ emailed: number; unannounced: string[] }> {
  if (!legalPagesOn()) return { emailed: 0, unannounced: [] };
  const t = now();
  const nowMs = Date.parse(t);

  // 2. When each planned sub-processor was first announced.
  for (const p of plannedProcessors()) if (!state(`planned:${p.from} ${p.text}`)) keep(`planned:${p.from} ${p.text}`, p.text, t);

  // 3. Sub-processors in Annex III now, against the last list seen. The first list seen is the one published.
  const current = documentProcessors();
  const lines = current.map(processorLine);
  const seen = state('subprocessors');
  let unannounced: string[] = [];
  if (seen) {
    const before = new Set(seen.value.split('\n'));
    const announced = all("SELECT value, at FROM legal_state WHERE key LIKE 'planned:%'")
      .filter((r: any) => Date.parse(r.at) <= nowMs - SUBPROCESSOR_NOTICE_DAYS * DAY).map((r: any) => String(r.value).toLowerCase());
    unannounced = current.filter((p, i) => !before.has(lines[i]) && !(p.name && announced.some((a: string) => a.includes(p.name!.toLowerCase())))).map(processorLine);
  }
  if (!seen || seen.value !== lines.join('\n')) keep('subprocessors', lines.join('\n'), t);
  if (unannounced.length) {
    const subject = 'A sub-processor was switched on without notice to customers';
    const body = [
      `Annex III of the data processing agreement now lists: ${unannounced.join('; ')}.`,
      `The agreement promises customers ${SUBPROCESSOR_NOTICE_DAYS} days' notice before a new sub-processor, and this one was not announced in SUBPROCESSORS_PLANNED that long ago. Switch it off again until the notice has run, or ask a lawyer how to put it right. Account owners are being emailed about the change now.`,
    ];
    console.error(`\n[legal] ${subject}\n[legal] ${body.join('\n[legal] ')}\n`);
    for (const to of operatorAddresses()) await sendMail({ to, subject, heading: subject, lines: body, brief: true }).catch((e: any) => console.error('[legal] could not email the operators', e?.message));
  }

  // 1. The owners of accounts that have not had this version.
  const v = legalVersion();
  const from = day(nowMs + EXISTING_ACCOUNT_DAYS * DAY);
  const accounts = all('SELECT id, legal_version FROM accounts WHERE (legal_version IS NULL OR legal_version != ?) AND closing_at IS NULL ORDER BY created_at LIMIT ?', v, NOTICES_PER_RUN);
  let emailed = 0;
  for (const a of accounts) {
    const owners = all("SELECT u.email FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.account_id=? AND m.role='owner' AND u.closing_at IS NULL", a.id);
    for (const o of owners) await sendMail(noticeMail(o.email, { changed: !!a.legal_version, from })).catch((e: any) => console.error('[legal] notice', `account ${a.id}`, e?.message));
    run("UPDATE accounts SET legal_version=?, legal_at=?, legal_how='emailed', legal_by=NULL WHERE id=?", v, t, a.id);
    emailed++;
  }
  return { emailed, unannounced };
}
