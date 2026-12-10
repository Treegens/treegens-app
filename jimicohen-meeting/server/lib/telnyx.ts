/**
 * Telnyx plumbing shared by texts and calls: credentials, the REST client, webhook signature checks and the
 * few things TeXML does differently from TwiML. Everything goes out through ctx.fetch, so tests and the dev
 * server never reach Telnyx. The API key never appears in a log line, an error message or a response.
 *
 * What this relies on (Telnyx developer documentation, December 2026):
 *   - REST base https://api.telnyx.com/v2, `Authorization: Bearer <API key>`, JSON in and out, errors as
 *     { errors: [{ code, title, detail }] }.
 *     https://developers.telnyx.com/docs/development/api-fundamentals/authentication
 *   - Texts: POST /v2/messages { from, to, text, messaging_profile_id?, webhook_url? } answers { data: { id } }.
 *     OpenAPI: paths["/messages"].post in https://raw.githubusercontent.com/team-telnyx/openapi/master/openapi/spec3.json
 *   - Calls: POST /v2/texml/Accounts/{account_sid}/Calls (JSON body with ApplicationSid, To, From, Url,
 *     StatusCallback, MachineDetection, AsyncAmd, AsyncAmdStatusCallback, Timeout, TimeLimit). Its account_sid is
 *     the Telnyx account's UUID, the same value TeXML webhooks send as AccountSid and the API calls user_id.
 *     https://developers.telnyx.com/api-reference/texml-rest-commands/initiate-an-outbound-call
 *     (The connection-scoped POST /v2/texml/calls/{connection_id} takes only From, To, Url, Method and Texml:
 *     no status callback, no machine detection, no time limits, so reminder calls cannot use it.)
 *   - A live call is changed with POST /v2/texml/Accounts/{account_sid}/Calls/{call_sid}, form encoded:
 *     Status=completed hangs up, Texml=<Response>...</Response> replaces what the call is doing.
 *     https://developers.telnyx.com/api-reference/texml-rest-commands/update-call
 *   - The account id from the API key: GET /v2/user_profile answers { data: { user_id } }.
 *     OpenAPI: paths["/user_profile"].get (same file); every TeXML webhook schema describes AccountSid as "(user_id)".
 *   - Webhooks (TeXML and messaging alike) carry telnyx-signature-ed25519 (base64) and telnyx-timestamp
 *     (Unix seconds), signed with the account's Ed25519 key over `${timestamp}|${raw body}`. The public key is
 *     in Mission Control under Keys and Credentials, Public Key (base64 of the 32 raw key bytes). Telnyx's own
 *     libraries allow 5 minutes either way.
 *     https://developers.telnyx.com/docs/development/api-fundamentals/webhooks/receiving-webhooks
 *     https://github.com/team-telnyx/telnyx-node/blob/master/src/lib/webhooks.ts
 */
import { createPublicKey, verify as verifySignature, type KeyObject } from 'node:crypto';
import { parsePhoneNumberFromString as parseWithNumberTypes } from 'libphonenumber-js/max';
import type { TelnyxSecrets } from '../../shared/types';
import { hmacHex, safeEqual } from './crypto';
import type { Ctx } from './ctx';
import { readText } from './http';
import { cacheGet, cacheSet, getSecrets } from './repo';
import { DeadlineError, isRestrictedNumber, withDeadline } from './twilio';

// ───────────────────────── where Telnyx may call and text ─────────────────────────

/** Area codes that bill the caller or carry no person (premium 900 and 976 information lines). */
const PAID_AREA_CODES = new Set(['900', '976']);

/**
 * Telnyx calls and texts go only to numbers in the United States and Canada: +1, a number libphonenumber
 * places in the US or Canada (so no other North American Numbering Plan country such as Jamaica), and not a
 * premium, shared cost or personal number. Null when the number may be used, else the skip reason.
 */
export function telnyxDestinationProblem(e164: string): 'outside_us_canada' | null {
  if (!/^\+1\d{10}$/.test(e164)) return 'outside_us_canada';
  try {
    const phone = parseWithNumberTypes(e164);
    if (!phone || !phone.isValid()) return 'outside_us_canada';
    if (phone.country !== 'US' && phone.country !== 'CA') return 'outside_us_canada';
  } catch {
    return 'outside_us_canada';
  }
  if (PAID_AREA_CODES.has(e164.slice(2, 5)) || isRestrictedNumber(e164)) return 'outside_us_canada';
  return null;
}

// ───────────────────────── account ─────────────────────────

export interface TelnyxAccount extends TelnyxSecrets {
  /** "mock" in local development and tests, where ctx.fetch is the in-process stand-in */
  provider: 'telnyx' | 'mock';
}

/** The credentials in force (environment values already laid over the saved ones), or null without an API key. */
export async function getTelnyxAccount(ctx: Ctx): Promise<TelnyxAccount | null> {
  const stored = (await getSecrets(ctx)).telnyx;
  const apiKey = stored?.apiKey?.trim() ?? '';
  if (!stored || !apiKey) return null;
  return {
    apiKey,
    applicationId: stored.applicationId?.trim() ?? '',
    fromNumber: stored.fromNumber?.trim() ?? '',
    publicKey: stored.publicKey?.trim() ?? '',
    ...(stored.messagingProfileId?.trim() ? { messagingProfileId: stored.messagingProfileId.trim() } : {}),
    ...(stored.accountSid?.trim() ? { accountSid: stored.accountSid.trim() } : {}),
    smsEnabled: stored.smsEnabled === true,
    provider: ctx.env.mockProviders ? 'mock' : 'telnyx',
  };
}

/**
 * Texts need a key and a number. Calls also need the TeXML Application and the public key: without the key no
 * webhook of the call could be trusted, so the call would only ever hear a refusal.
 */
export function telnyxFeaturesOf(account: TelnyxAccount | null): { sms: boolean; calls: boolean } {
  const sms = !!account && !!account.fromNumber;
  return { sms, calls: sms && !!account!.applicationId && !!publicKeyFrom(account!.publicKey) };
}

// ───────────────────────── REST client ─────────────────────────

export const TELNYX_API_ROOT = 'https://api.telnyx.com/v2';
export const TELNYX_TIMEOUT_MS = 8000;
const API_PATH = /^\/[A-Za-z0-9_\-./%]+$/;

export class TelnyxError extends Error {
  /** HTTP status, or 0 when Telnyx never answered (network failure, timeout) */
  readonly status: number;
  /** Telnyx's own error code, e.g. "40300" for a number that texted STOP */
  readonly code: string | null;
  /** The request was sent but no answer came back in time, so it may or may not have taken effect. */
  readonly timedOut: boolean;

  constructor(status: number, code: string | null, message: string, timedOut = false) {
    super(message);
    this.name = 'TelnyxError';
    this.status = status;
    this.code = code;
    this.timedOut = timedOut;
  }
}

function oneLine(text: unknown, max = 300): string {
  return String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/**
 * Calls the v2 API. `path` is relative to https://api.telnyx.com/v2 and every id in it must already be
 * encoded. `json` goes as a JSON body, `form` as a URL encoded one (the call update takes a form).
 * Returns the parsed JSON body; throws TelnyxError for anything else.
 */
export async function telnyxRequest(
  ctx: Ctx,
  account: Pick<TelnyxAccount, 'apiKey'>,
  method: 'GET' | 'POST',
  path: string,
  body: { json?: Record<string, unknown>; form?: Record<string, string> } = {},
): Promise<any> {
  if (typeof path !== 'string' || !API_PATH.test(path) || path.includes('..') || path.includes('//')) throw new TelnyxError(0, null, 'Invalid Telnyx API path');
  const headers: Record<string, string> = { Authorization: `Bearer ${account.apiKey}`, Accept: 'application/json' };
  const init: RequestInit = { method, headers };
  if (method === 'POST' && body.form) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    init.body = new URLSearchParams(body.form).toString();
  } else if (method === 'POST') {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body.json ?? {});
  }
  const controller = new AbortController();
  init.signal = controller.signal;
  let res: Response;
  let text: string;
  try {
    [res, text] = await withDeadline(
      (async (): Promise<[Response, string]> => {
        const answer = await ctx.fetch(`${TELNYX_API_ROOT}${path}`, init);
        return [answer, await answer.text()];
      })(),
      TELNYX_TIMEOUT_MS,
      () => controller.abort(),
    );
  } catch (err) {
    if (err instanceof DeadlineError) throw new TelnyxError(0, null, 'Telnyx did not answer in time', true);
    throw new TelnyxError(0, null, `Could not reach Telnyx: ${oneLine(err instanceof Error ? err.message : err, 160)}`);
  }
  let data: any = null;
  if (text.trim() !== '') {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!res.ok) {
    const first = Array.isArray(data?.errors) ? data.errors[0] : null;
    const code = first && (typeof first.code === 'string' || typeof first.code === 'number') ? oneLine(first.code, 20) : null;
    const words = oneLine(first?.detail || first?.title || '') || `Telnyx answered with status ${res.status}`;
    throw new TelnyxError(res.status, code, code ? `${words} (Telnyx error ${code})` : words);
  }
  if (data === null || typeof data !== 'object') {
    if (res.status === 204 || text.trim() === '') return {};
    throw new TelnyxError(res.status, null, 'Telnyx sent an answer that could not be read');
  }
  return data;
}

const ACCOUNT_SID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export function isTelnyxAccountSid(value: unknown): value is string {
  return typeof value === 'string' && ACCOUNT_SID.test(value);
}

/**
 * The Telnyx account id the TeXML call endpoints are addressed with: the one saved (or set in the environment),
 * else the user_id of the API key's own profile, remembered for a month per key.
 */
export async function telnyxAccountSid(ctx: Ctx, account: TelnyxAccount): Promise<string> {
  if (isTelnyxAccountSid(account.accountSid)) return account.accountSid;
  const name = `telnyx-account-${hmacHex(ctx, 'telnyx-api-key', account.apiKey).slice(0, 24)}`;
  const known = await cacheGet<{ sid?: string }>(ctx, name);
  if (isTelnyxAccountSid(known?.sid)) return known.sid;
  const profile = await telnyxRequest(ctx, account, 'GET', '/user_profile');
  const sid = profile?.data?.user_id;
  if (!isTelnyxAccountSid(sid)) throw new TelnyxError(0, null, 'Telnyx did not say which account this API key belongs to');
  await cacheSet(ctx, name, { sid }, 30 * 86_400);
  return sid;
}

// ───────────────────────── webhook signatures ─────────────────────────

const SPKI_ED25519 = Buffer.from('302a300506032b6570032100', 'hex');
export const SIGNATURE_TOLERANCE_SEC = 300;

/** The public key as Telnyx shows it (base64 of the 32 raw bytes), ready to verify with; null when it is not one. */
export function publicKeyFrom(base64: string | undefined): KeyObject | null {
  const text = (base64 ?? '').trim();
  if (!/^[A-Za-z0-9+/]{42,43}=?$/.test(text)) return null;
  const raw = Buffer.from(text, 'base64');
  if (raw.length !== 32) return null;
  try {
    return createPublicKey({ key: Buffer.concat([SPKI_ED25519, raw]), format: 'der', type: 'spki' });
  } catch {
    return null;
  }
}

export type SignatureVerdict = 'ok' | 'missing' | 'stale' | 'bad';

/** Checks one delivery: the signature over `${timestamp}|${body}`, and a timestamp no more than 5 minutes off. */
export function checkTelnyxSignature(p: { publicKey: string; timestamp: string | null; signature: string | null; body: string; nowMs: number }): SignatureVerdict {
  const timestamp = (p.timestamp ?? '').trim();
  const signature = (p.signature ?? '').trim();
  if (!timestamp || !signature || signature.length > 200) return 'missing';
  if (!/^\d{1,12}$/.test(timestamp)) return 'bad';
  if (Math.abs(Math.floor(p.nowMs / 1000) - Number(timestamp)) > SIGNATURE_TOLERANCE_SEC) return 'stale';
  const key = publicKeyFrom(p.publicKey);
  if (!key || !/^[A-Za-z0-9+/]+={0,2}$/.test(signature)) return 'bad';
  const bytes = Buffer.from(signature, 'base64');
  if (bytes.length !== 64) return 'bad';
  try {
    return verifySignature(null, Buffer.from(`${timestamp}|${p.body}`, 'utf8'), key, bytes) ? 'ok' : 'bad';
  } catch {
    return 'bad';
  }
}

/**
 * True when the delivery carries a valid signature from this account's Telnyx key. `body` is the raw body as
 * received. In mock mode (the dev server, never a deployment) the literal signature "mock" is accepted too,
 * as for Twilio.
 */
export async function verifyTelnyxRequest(ctx: Ctx, req: Request, body: string): Promise<boolean> {
  const signature = req.headers.get('telnyx-signature-ed25519');
  if (ctx.env.mockProviders && signature !== null && safeEqual(signature.trim(), 'mock')) return true;
  const account = await getTelnyxAccount(ctx);
  if (!account) return false;
  const verdict = checkTelnyxSignature({ publicKey: account.publicKey, timestamp: req.headers.get('telnyx-timestamp'), signature, body, nowMs: ctx.now().getTime() });
  if (verdict !== 'ok') ctx.log('warn', 'telnyx: a webhook was refused', { verdict });
  return verdict === 'ok';
}

/** Reads a webhook's raw body (for the signature) as text. */
export async function readWebhookBody(req: Request, maxBytes = 64 * 1024): Promise<string> {
  return readText(req, maxBytes);
}

// ───────────────────────── TeXML ─────────────────────────

/** Call ids are "v3:..." strings of letters, digits, dashes and underscores. */
export const TELNYX_CALL_SID = /^v\d+:[A-Za-z0-9_-]{4,200}$/;

/**
 * The voice the owner chose, in a form TeXML's <Say> takes. TeXML speaks Amazon Polly voices by the same names
 * as Twilio ("Polly.Joanna-Neural"), and the basic man, woman and alice. Twilio's Google voices have no Telnyx
 * counterpart, and TeXML documents Polly voices only as Polly.Name and Polly.Name-Neural, so a Google voice and
 * a Polly "-Generative" voice become the nearest documented one: Joanna, or the same Polly voice, Neural.
 * Telnyx's own voices (Telnyx.Model.Voice), Azure and AWS.Polly names are passed on as typed.
 */
export function telnyxVoice(voice: string): string {
  const v = (voice ?? '').trim();
  if (/^(man|woman|alice)$/i.test(v)) return v.toLowerCase();
  const generative = /^Polly\.([A-Za-z]+)-Generative$/.exec(v);
  if (generative) return `Polly.${generative[1]}-Neural`;
  if (/^Polly\.[A-Za-z]+(-Neural)?$/.test(v)) return v;
  if (/^(AWS\.Polly|Azure|Telnyx)\.[A-Za-z0-9._-]+$/.test(v)) return v;
  return 'Polly.Joanna-Neural';
}
