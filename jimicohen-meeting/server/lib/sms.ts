/**
 * Text messages: sending through the phone service in use (Twilio or Telnyx) and answering texts people
 * send back. sendSms never throws: every outcome is a SendResult, and `skipped` (instead of `error`)
 * means that trying again cannot help.
 *
 * The two services differ in how a reply goes out: Twilio takes it in the webhook's answer (TwiML
 * <Message>), Telnyx's messaging webhooks are events only, so the reply is sent as a new message. What is
 * answered, and every opt-out and consent rule, is the same code for both (replyToText).
 */
import type { Booking, SendResult } from '../../shared/types';
import { isRateLimitBusy, rateLimit } from './auth';
import { confirmAttendance, manageToken } from './booking';
import { apiBaseUrl, type Ctx } from './ctx';
import { HttpError, readForm } from './http';
import { enqueueJob } from './jobs';
import { claim, getBooking, getBookingIndex, getSite, isStorageId, releaseClaim, updateBooking } from './repo';
import { phoneProvider } from './phone';
import { getTelnyxAccount, readWebhookBody, telnyxDestinationProblem, TelnyxError, telnyxRequest, verifyTelnyxRequest, type TelnyxAccount } from './telnyx';
import { formatInZone } from './time';
import {
  blockNumber,
  getTwilioAccount,
  isNumberBlocked,
  isRestrictedNumber,
  normalizePhone,
  TwilioError,
  twilioRequestAs,
  twimlResponse,
  unblockNumber,
  verifyTwilioRequest,
  webhookRefusal,
  xmlEscape,
  type TwilioAccount,
} from './twilio';

/** Twilio refuses longer bodies outright. */
export const SMS_BODY_LIMIT = 1600;

// Twilio error codes that describe the recipient, not a passing problem. Retrying cannot fix them.
const PERMANENT_SMS_ERRORS: Record<number, string> = {
  21211: 'invalid_phone',
  21408: 'region_not_enabled',
  21608: 'number_not_verified',
  21610: 'recipient_opted_out',
  21612: 'unreachable_number',
  21614: 'not_a_mobile_number',
};

function cleanBody(body: unknown): string {
  return String(body ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, ' ')
    .replace(/[ ]{2,}/g, ' ')
    .trim()
    .slice(0, SMS_BODY_LIMIT);
}

const MESSAGE_KIND = /^[a-z_]{1,32}$/;

/**
 * Where Twilio reports what became of a text (POST /twilio/sms/status). A 201 from Twilio only means
 * "queued": the carrier's verdict comes later. Twilio has to reach the address, so outside local
 * development it needs a public https one. `b` and `k` say which booking and which kind of message it was.
 */
function statusCallbackUrl(ctx: Ctx, account: TwilioAccount, p: { bookingId?: string; kind?: string }): string | null {
  const base = apiBaseUrl(ctx);
  if (account.provider !== 'mock' && !/^https:\/\//i.test(base)) return null;
  const query = new URLSearchParams();
  if (p.bookingId && isStorageId(p.bookingId)) query.set('b', p.bookingId);
  if (p.kind && MESSAGE_KIND.test(p.kind)) query.set('k', p.kind);
  const q = query.toString();
  return `${base}/twilio/sms/status${q ? `?${q}` : ''}`;
}

/**
 * `bookingId` and `kind` (for example "reminder") tie Twilio's later delivery report to the booking's
 * timeline. A text Twilio took but did not answer for in time comes back with `uncertain`: it may have
 * gone out, so the caller decides whether a second copy is worse than none.
 */
export async function sendSms(ctx: Ctx, p: { to: string; body: string; bookingId?: string; kind?: string }): Promise<SendResult> {
  let line: 'twilio' | 'telnyx';
  try {
    line = await phoneProvider(ctx);
  } catch (err) {
    return { ok: false, provider: 'none', error: (err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').slice(0, 300) };
  }
  return line === 'telnyx' ? sendTelnyxSms(ctx, p) : sendTwilioSms(ctx, p);
}

async function sendTwilioSms(ctx: Ctx, p: { to: string; body: string; bookingId?: string; kind?: string }): Promise<SendResult> {
  let provider = 'none';
  try {
    const account = await getTwilioAccount(ctx);
    if (!account || (!account.fromNumber && !account.messagingServiceSid)) return { ok: false, provider: 'none', skipped: 'sms_not_configured' };
    provider = account.provider;
    const to = normalizePhone(p.to);
    if (!to) return { ok: false, provider: 'none', skipped: 'invalid_phone' };
    if (isRestrictedNumber(to)) return { ok: false, provider: 'none', skipped: 'unsupported_number' };
    const body = cleanBody(p.body);
    if (!body) return { ok: false, provider: 'none', skipped: 'empty_message' };
    if (await isNumberBlocked(ctx, to, 'sms')) return { ok: false, provider: 'none', skipped: 'recipient_opted_out' };

    const params: Record<string, string> = { To: to, Body: body };
    if (account.messagingServiceSid) params.MessagingServiceSid = account.messagingServiceSid;
    else params.From = account.fromNumber;
    const callback = statusCallbackUrl(ctx, account, p);
    if (callback) params.StatusCallback = callback;

    const sent = await twilioRequestAs(ctx, account, 'POST', '/Messages.json', params);
    return { ok: true, provider, ...(typeof sent?.sid === 'string' ? { id: sent.sid } : {}) };
  } catch (err) {
    if (err instanceof TwilioError) {
      // Sent, but no answer came back in time: Twilio may well have taken it.
      if (err.timedOut) return { ok: false, provider, error: err.message, uncertain: true };
      const permanent = err.code !== null ? PERMANENT_SMS_ERRORS[err.code] : undefined;
      if (permanent) return { ok: false, provider, skipped: permanent, error: err.message };
      return { ok: false, provider, error: err.message };
    }
    return { ok: false, provider, error: (err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').slice(0, 300) };
  }
}

// Telnyx error codes that describe the recipient, not a passing problem (Telnyx's API error list). Retrying cannot fix them.
const PERMANENT_TELNYX_SMS_ERRORS: Record<string, string> = {
  '10002': 'invalid_phone',
  '10016': 'invalid_phone',
  '40310': 'invalid_phone',
  '40012': 'invalid_phone',
  '40300': 'recipient_opted_out',
  '40001': 'not_a_mobile_number',
  '40309': 'region_not_enabled',
};

/** Where Telnyx reports what became of a text (POST /telnyx/sms/status), like statusCallbackUrl for Twilio. */
function telnyxStatusUrl(ctx: Ctx, account: TelnyxAccount, p: { bookingId?: string; kind?: string }): string | null {
  const base = apiBaseUrl(ctx);
  if (account.provider !== 'mock' && !/^https:\/\//i.test(base)) return null;
  const query = new URLSearchParams();
  if (p.bookingId && isStorageId(p.bookingId)) query.set('b', p.bookingId);
  if (p.kind && MESSAGE_KIND.test(p.kind)) query.set('k', p.kind);
  const q = query.toString();
  return `${base}/telnyx/sms/status${q ? `?${q}` : ''}`;
}

/** Telnyx Messaging API v2: POST /v2/messages with from, to, text and, when one is saved, the Messaging Profile. */
async function sendTelnyxSms(ctx: Ctx, p: { to: string; body: string; bookingId?: string; kind?: string }): Promise<SendResult> {
  let provider = 'none';
  try {
    const account = await getTelnyxAccount(ctx);
    if (!account || !account.fromNumber) return { ok: false, provider: 'none', skipped: 'sms_not_configured' };
    provider = account.provider;
    const to = normalizePhone(p.to);
    if (!to) return { ok: false, provider: 'none', skipped: 'invalid_phone' };
    if (isRestrictedNumber(to)) return { ok: false, provider: 'none', skipped: 'unsupported_number' };
    if (telnyxDestinationProblem(to)) return { ok: false, provider: 'none', skipped: 'outside_us_canada' };
    const body = cleanBody(p.body);
    if (!body) return { ok: false, provider: 'none', skipped: 'empty_message' };
    if (await isNumberBlocked(ctx, to, 'sms')) return { ok: false, provider: 'none', skipped: 'recipient_opted_out' };
    // Off until the number's 10DLC registration is approved: the text ends quietly, as a skip.
    if (!account.smsEnabled) return { ok: false, provider: 'none', skipped: 'sms_switched_off' };

    const message: Record<string, unknown> = { from: account.fromNumber, to, text: body };
    if (account.messagingProfileId) message.messaging_profile_id = account.messagingProfileId;
    const webhook = telnyxStatusUrl(ctx, account, p);
    if (webhook) message.webhook_url = webhook;

    const sent = await telnyxRequest(ctx, account, 'POST', '/messages', { json: message });
    const id = sent?.data?.id;
    return { ok: true, provider, ...(typeof id === 'string' && id ? { id } : {}) };
  } catch (err) {
    if (err instanceof TelnyxError) {
      if (err.timedOut) return { ok: false, provider, error: err.message, uncertain: true };
      const permanent = err.code !== null ? PERMANENT_TELNYX_SMS_ERRORS[err.code] : undefined;
      if (permanent) return { ok: false, provider, skipped: permanent, error: err.message };
      return { ok: false, provider, error: err.message };
    }
    return { ok: false, provider, error: (err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').slice(0, 300) };
  }
}

// ───────────────────────── inbound texts ─────────────────────────

// Carriers and Twilio act on these words themselves (they stop or resume delivery and send their
// own notice), so we must not add a reply of our own.
const OPT_OUT_WORDS = new Set(['stop', 'stopall', 'stop all', 'unsubscribe', 'cancel', 'end', 'quit', 'revoke', 'optout', 'opt out']);
const OPT_IN_WORDS = new Set(['start', 'unstop']);
const CARRIER_HANDLED_WORDS = new Set(['start', 'unstop', 'help', 'info']);
const CONFIRM_WORDS = new Set(['c', 'y', 'yes', 'confirm', 'confirmed']);

/** How many of the sender's upcoming bookings are looked at. */
const MAX_BOOKINGS_SCANNED = 200;
// Every reply is a text we pay for. Nobody needs more than a few an hour, and numbers we do not
// know share one small allowance so that a flood of texts cannot run up a bill.
const REPLIES_PER_SENDER_PER_HOUR = 10;
const REPLIES_TO_STRANGERS_PER_HOUR = 60;

/** Counts one reply against the allowance. False means: stay silent. */
async function mayReply(ctx: Ctx, from: string, known: boolean): Promise<boolean> {
  try {
    await rateLimit(ctx, 'sms-in', from, REPLIES_PER_SENDER_PER_HOUR, 3600);
    if (!known) await rateLimit(ctx, 'sms-in-unknown', 'all', REPLIES_TO_STRANGERS_PER_HOUR, 3600);
    return true;
  } catch (err) {
    // A counter too busy to count this reply errs on the side of silence, like a reached limit.
    if ((err instanceof HttpError && err.status === 429) || isRateLimitBusy(err)) return false;
    throw err;
  }
}

function keyword(body: string): string {
  return body
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function firstName(name: string): string {
  return name.trim().split(/\s+/)[0] ?? '';
}

/** One line of plain text: no line breaks, no control characters, clipped. */
function plain(text: unknown, max: number): string {
  const line = String(text ?? '')
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // Three plain dots: a real ellipsis character would push the whole text into the costlier UCS-2 encoding.
  return line.length > max ? `${line.slice(0, max - 3).trimEnd()}...` : line;
}

/** Confirmed bookings of this phone number that have not ended yet, soonest first. */
async function upcomingBookingsFor(ctx: Ctx, phone: string): Promise<Booking[]> {
  const now = ctx.now().getTime();
  const entries = (await getBookingIndex(ctx))
    .filter((e) => e.status === 'confirmed' && Date.parse(e.end) > now)
    .sort((a, b) => Date.parse(a.start) - Date.parse(b.start))
    .slice(0, MAX_BOOKINGS_SCANNED);
  const found: Booking[] = [];
  for (let i = 0; i < entries.length; i += 10) {
    const batch = await Promise.all(entries.slice(i, i + 10).map((e) => getBooking(ctx, e.id)));
    for (const booking of batch) {
      if (!booking || booking.status !== 'confirmed' || !booking.invitee.phone) continue;
      if (normalizePhone(booking.invitee.phone) === phone) found.push(booking);
    }
  }
  return found;
}

function manageUrl(ctx: Ctx, bookingId: string): string {
  const base = ctx.env.publicBaseUrl.replace(/\/+$/, '');
  return `${base}/booking/${encodeURIComponent(bookingId)}?t=${encodeURIComponent(manageToken(ctx, bookingId))}`;
}

function whenFor(booking: Booking): string {
  return formatInZone(Date.parse(booking.start), booking.invitee.timezone, 'short', booking.invitee.locale);
}

function manageReply(ctx: Ctx, booking: Booking, confirmHint: boolean): string {
  const name = plain(firstName(booking.invitee.name), 40);
  const hello = name ? `Hi ${name}, here` : 'Here';
  const hint = confirmHint ? ' Reply C to confirm you are coming.' : '';
  return `${hello} is your link to view, reschedule or cancel ${plain(booking.eventTitle, 60)} on ${whenFor(booking)}: ${manageUrl(ctx, booking.id)}${hint}`;
}

/**
 * The sender asked for no more messages. A stop word ends every kind of automated reminder to
 * that number, calls included. "CANCEL" is the exception: carriers treat it as a stop word for
 * texts, but the sender most likely meant the meeting, so only texts are switched off.
 */
async function recordOptOut(ctx: Ctx, phone: string, bookings: Booking[], everything: boolean): Promise<void> {
  await blockNumber(ctx, phone, everything ? ['sms', 'call'] : ['sms']);
  const at = ctx.now().toISOString();
  const detail = everything ? 'Replied with a stop word. Reminder texts and calls are switched off.' : 'Replied CANCEL, which carriers treat as a stop word. Reminder texts are switched off.';
  for (const booking of bookings) {
    if (!booking.consent?.sms && !(everything && booking.consent?.call)) continue;
    await updateBooking(ctx, booking.id, (b) => ({
      ...b,
      consent: { ...b.consent, sms: false, call: everything ? false : b.consent.call },
      timeline: [...(b.timeline ?? []), { at, type: 'sms_opt_out', detail }],
    }));
  }
}

function message(text: string): Response {
  return twimlResponse(`<Message>${xmlEscape(text)}</Message>`);
}

// ───────────────────────── delivery reports ─────────────────────────

/** What Twilio's delivery error codes mean, in words the owner can act on. */
const DELIVERY_ERRORS: Record<number, string> = {
  30002: 'the Twilio account is suspended',
  30003: 'the phone was switched off or out of reach',
  30004: 'the recipient or their carrier blocked it',
  30005: 'the number does not exist or is no longer in use',
  30006: 'the number is a landline or cannot receive texts',
  30007: "the recipient's carrier filtered it as spam",
  30008: 'the carrier did not say why',
  30032: 'the toll-free number it was sent from is not verified yet',
  30034: 'the number it was sent from is not registered for texting US numbers (A2P 10DLC)',
};

/** Codes about the sending account or number, not one recipient: every text fails the same way until the owner acts. */
const OWNER_FIXES: Record<number, string> = {
  30002: 'Sign in to the Twilio console and check your account.',
  30007: 'Carriers are filtering your texts. Check the wording of your text reminders, and register your number for A2P 10DLC if you text US numbers.',
  30032: 'Verify your toll-free number in the Twilio console. Until then, carriers do not deliver its texts.',
  30034: 'US carriers block texts from numbers that are not registered for A2P 10DLC. Register your number in the Twilio console, or send through a messaging service that is registered. Until then, texts to US numbers are not delivered.',
};

/** The same for Telnyx's delivery error codes (Telnyx's messaging error list). */
const TELNYX_DELIVERY_ERRORS: Record<number, string> = {
  40001: 'the number is a landline or cannot receive texts',
  40002: "the recipient's carrier filtered it as spam",
  40003: 'carriers filtered it as spam and blocked the number it was sent from',
  40004: "the recipient's carrier refused it",
  40005: 'it expired before it could be delivered',
  40006: "the recipient's carrier could not be reached",
  40008: 'the carrier did not accept it',
  40010: 'the number it was sent from is not registered for texting US numbers (A2P 10DLC)',
  40012: 'the number does not exist or is no longer in use',
  40014: 'it expired before it could be sent',
  40015: 'Telnyx filtered it as spam',
  40300: 'the recipient has opted out of texts from this number',
  40314: 'texting is switched off on the Telnyx account',
  40329: 'the toll-free number it was sent from is not verified yet',
};

const TELNYX_OWNER_FIXES: Record<number, string> = {
  40003: 'Carriers have blocked the number your texts come from. Check the wording of your text reminders and contact Telnyx support.',
  40010: 'US carriers block texts from numbers that are not registered for A2P 10DLC. Register your number in the Telnyx portal. Until then, texts to US numbers are not delivered.',
  40015: 'Telnyx is filtering your texts. Check the wording of your text reminders, and contact Telnyx support if it goes on.',
  40314: 'Texting is switched off on your Telnyx account. Contact Telnyx support.',
  40329: 'Verify your toll-free number in the Telnyx portal. Until then, carriers do not deliver its texts.',
};

const TWILIO_MESSAGE_SID = /^(SM|MM)[0-9A-Za-z]{4,64}$/;
const TELNYX_MESSAGE_ID = /^[0-9A-Za-z-]{8,80}$/;

function noContent(): Response {
  return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
}

/** At most one alert a day about texts not getting through, however many fail. */
async function alertOwnerAboutDelivery(ctx: Ctx, service: 'Twilio' | 'Telnyx', code: number, reason: string, fix: string): Promise<void> {
  const name = `alert-sms-undelivered-${ctx.now().toISOString().slice(0, 10)}`;
  if (!(await claim(ctx, name))) return;
  try {
    await enqueueJob(ctx, {
      type: 'message',
      kind: 'host_alert',
      bookingId: '',
      channel: 'email',
      audience: 'host',
      subject: 'Texts from your booking page are not being delivered',
      body: [
        'Hi {{host_first_name}},',
        `A text from your booking page was not delivered: ${reason}. ${service} error ${code}.`,
        fix,
        'You get this message at most once a day.',
      ]
        .filter(Boolean)
        .join('\n\n'),
      dueAt: ctx.now().toISOString(),
    });
  } catch (err) {
    // Nothing was queued: give the claim back so the next report tries again.
    await releaseClaim(ctx, name).catch(() => undefined);
    throw err;
  }
}

/**
 * Notes a text that was not delivered on its booking (once per message) and alerts the owner when the cause is
 * on their side. Shared by both services. Answers 204, or 500 when the note could not be written.
 */
async function recordUndelivered(
  ctx: Ctx,
  p: { service: 'Twilio' | 'Telnyx'; status: string; code: number | null; reason: string; fix?: string; bookingId: string; kind: string; to: string; once: string | null },
): Promise<Response> {
  const { bookingId, kind, code, reason, once } = p;
  ctx.log('warn', 'sms: a text was not delivered', { status: p.status, code, bookingId: isStorageId(bookingId) ? bookingId : undefined });
  try {
    if (once && !(await claim(ctx, once))) return noContent();
    if (isStorageId(bookingId)) {
      const to = normalizePhone(p.to);
      const label = MESSAGE_KIND.test(kind) ? `${kind}_sms_undelivered` : 'sms_undelivered';
      const detail = `${to ? `Not delivered to ${to}` : 'Not delivered'}: ${reason}.${code !== null ? ` ${p.service} error ${code}.` : ''}`;
      const at = ctx.now().toISOString();
      await updateBooking(ctx, bookingId, (b) => ({ ...b, timeline: [...(b.timeline ?? []), { at, type: label, detail }] }));
    }
  } catch (err) {
    ctx.log('error', 'sms: could not record a delivery report', { error: err instanceof Error ? err.message : String(err) });
    // Nothing was noted: a repeat of this report may try again.
    if (once) await releaseClaim(ctx, once).catch(() => undefined);
    return new Response(null, { status: 500, headers: { 'Cache-Control': 'no-store' } });
  }
  if (code !== null && p.fix) {
    try {
      await alertOwnerAboutDelivery(ctx, p.service, code, reason, p.fix);
    } catch (err) {
      ctx.log('error', 'sms: could not queue the alert about texts not being delivered', { error: err instanceof Error ? err.message : String(err) });
    }
  }
  return noContent();
}

function bookingAndKind(req: Request): { bookingId: string; kind: string } {
  try {
    const query = new URL(req.url).searchParams;
    return { bookingId: query.get('b') ?? '', kind: query.get('k') ?? '' };
  } catch {
    // no query: a text that belongs to no booking
    return { bookingId: '', kind: '' };
  }
}

/**
 * Twilio's report on a text it took earlier (the StatusCallback set by sendSms). It reports every step
 * (queued, sent, delivered, ...); only `undelivered` and `failed` need anything from us: a timeline note
 * on the booking, and an alert to the owner when the cause is on their side. A dashboard test text has
 * no booking, so it only alerts. Answers 204, or 403 without a valid signature.
 */
export async function handleSmsStatus(ctx: Ctx, req: Request): Promise<Response> {
  let form: URLSearchParams;
  try {
    form = await readForm(req);
  } catch (err) {
    return webhookRefusal(err instanceof HttpError && err.status === 413 ? 413 : 400);
  }
  if (!(await verifyTwilioRequest(ctx, req, form))) return webhookRefusal(403);

  const status = (form.get('MessageStatus') ?? form.get('SmsStatus') ?? '').trim().toLowerCase();
  if (status !== 'undelivered' && status !== 'failed') return noContent();

  const { bookingId, kind } = bookingAndKind(req);
  const rawCode = Number(form.get('ErrorCode'));
  const code = Number.isInteger(rawCode) && rawCode > 0 && rawCode < 1_000_000 ? rawCode : null;
  const reason = (code !== null ? DELIVERY_ERRORS[code] : undefined) ?? 'the carrier did not deliver it';
  const sid = form.get('MessageSid') ?? form.get('SmsSid') ?? '';
  // Twilio can send the same report more than once: one note per message.
  const once = TWILIO_MESSAGE_SID.test(sid) ? `sms-undelivered-${sid}` : null;
  return recordUndelivered(ctx, {
    service: 'Twilio',
    status,
    code,
    reason,
    ...(code !== null && OWNER_FIXES[code] ? { fix: OWNER_FIXES[code] } : {}),
    bookingId,
    kind,
    to: form.get('To') ?? '',
    once,
  });
}

// ───────────────────────── answering a text ─────────────────────────

/**
 * What to answer a text from `from` (E.164) that says `text`, with every opt-out and consent rule applied.
 * "C", "YES" or "CONFIRM" confirms the sender's next meeting, anything else gets the link to manage it. Null
 * means: stay silent (a stop word, a word the carrier answers itself, or the reply allowance is used up).
 */
export async function replyToText(ctx: Ctx, from: string, text: string, opts: { answerKeywords?: boolean } = {}): Promise<string | null> {
  const word = keyword(text);
  const bookingPage = ctx.env.publicBaseUrl.replace(/\/+$/, '');
  try {
    const bookings = await upcomingBookingsFor(ctx, from);

    if (OPT_OUT_WORDS.has(word)) {
      await recordOptOut(ctx, from, bookings, word !== 'cancel');
      const next = bookings[0];
      // "CANCEL" may have been about the meeting. Texts to this number are now blocked, so the link goes by email.
      if (word === 'cancel' && next) {
        await enqueueJob(ctx, {
          type: 'message',
          bookingId: next.id,
          dueAt: ctx.now().toISOString(),
          channel: 'email',
          audience: 'invitee',
          kind: 'manage_link',
        });
      }
      return null;
    }
    // START comes from the number itself, so it lifts an earlier stop, calls included (the call flow
    // promises exactly that). YES is also what people answer a reminder with ("I am coming"). Carriers
    // read it as "resume texts", so it lifts the text block only: someone who told the assistant on a
    // call never to ring again is not phoned again because they confirmed a meeting by text.
    if (OPT_IN_WORDS.has(word)) await unblockNumber(ctx, from, ['sms', 'call']);
    else if (word === 'yes') await unblockNumber(ctx, from, ['sms']);
    if (CARRIER_HANDLED_WORDS.has(word)) {
      // Twilio's carriers answer these themselves. On Telnyx the app answers, unless Telnyx already did.
      if (!opts.answerKeywords || !(await mayReply(ctx, from, true))) return null;
      return word === 'help' || word === 'info' ? helpReply(ctx) : TELNYX_START_REPLY;
    }

    const next = bookings[0];
    if (!(await mayReply(ctx, from, !!next))) return null;
    if (!next) return `We could not find an upcoming meeting for this number. You can book a time here: ${bookingPage}`;

    if (CONFIRM_WORDS.has(word)) {
      if (Date.parse(next.start) <= ctx.now().getTime()) return manageReply(ctx, next, false);
      try {
        await confirmAttendance(ctx, next.id, 'sms');
      } catch (err) {
        ctx.log('warn', 'sms: could not record a confirmation', { bookingId: next.id, error: err instanceof Error ? err.message : String(err) });
        return manageReply(ctx, next, false);
      }
      const name = plain(firstName(next.invitee.name), 40);
      return `Thanks${name ? ` ${name}` : ''}, you are confirmed for ${plain(next.eventTitle, 60)} on ${whenFor(next)}. See you then.`;
    }

    return manageReply(ctx, next, !next.attendance?.confirmedAt && Date.parse(next.start) > ctx.now().getTime());
  } catch (err) {
    ctx.log('error', 'sms: inbound message failed', { error: err instanceof Error ? err.message : String(err) });
    return `Sorry, something went wrong on our side. You can manage your booking from the link in your confirmation email, or book here: ${bookingPage}`;
  }
}

/** HELP: who texts, why, and how to stop. */
async function helpReply(ctx: Ctx): Promise<string> {
  const site = await getSite(ctx);
  const name = plain(site.profile?.name, 60);
  return `Treely: appointment reminder texts for meetings booked${name ? ` with ${name}` : ''}. Msg & data rates may apply. Reply STOP to opt out.`;
}

const TELNYX_START_REPLY = 'Treely: you will get appointment reminder texts again. Msg & data rates may apply. Reply HELP for help, STOP to opt out.';

/**
 * Twilio's webhook for a text sent to our number. Always answers with TwiML: the reply in a <Message>, or
 * an empty document for silence.
 */
export async function handleInboundSms(ctx: Ctx, req: Request): Promise<Response> {
  let form: URLSearchParams;
  try {
    form = await readForm(req);
  } catch (err) {
    return webhookRefusal(err instanceof HttpError && err.status === 413 ? 413 : 400);
  }
  if (!(await verifyTwilioRequest(ctx, req, form))) return webhookRefusal(403);

  const from = normalizePhone(form.get('From') ?? '');
  // No usable sender (a short code, an alphanumeric id): there is nobody to answer.
  if (!from) return twimlResponse('');
  const reply = await replyToText(ctx, from, form.get('Body') ?? '');
  return reply === null ? twimlResponse('') : message(reply);
}

// ───────────────────────── Telnyx messaging webhooks ─────────────────────────

/**
 * The JSON event Telnyx posts, once its signature is proven. Null for anything that is not an event of the
 * kind we read. https://developers.telnyx.com/docs/messaging/messages/receiving-webhooks
 */
function telnyxEvent(body: string): { id: string; type: string; payload: any } | null {
  let parsed: any;
  try {
    parsed = JSON.parse(body, (key, value) => (key === '__proto__' ? undefined : value));
  } catch {
    return null;
  }
  const data = parsed?.data;
  if (!data || typeof data !== 'object' || typeof data.event_type !== 'string' || !data.payload || typeof data.payload !== 'object') return null;
  return { id: typeof data.id === 'string' ? data.id : '', type: data.event_type, payload: data.payload };
}

/** A message.finalized event about one of our texts: only a failure needs anything (see handleSmsStatus). */
async function telnyxDeliveryReport(ctx: Ctx, req: Request, payload: any): Promise<Response> {
  const recipient = Array.isArray(payload?.to) ? payload.to[0] : null;
  const status = String(recipient?.status ?? '').toLowerCase();
  if (status !== 'delivery_failed' && status !== 'sending_failed') return noContent();
  const { bookingId, kind } = bookingAndKind(req);
  const first = Array.isArray(payload?.errors) ? payload.errors[0] : null;
  const rawCode = Number(first?.code);
  const code = Number.isInteger(rawCode) && rawCode > 0 && rawCode < 1_000_000 ? rawCode : null;
  const reason = (code !== null ? TELNYX_DELIVERY_ERRORS[code] : undefined) ?? 'the carrier did not deliver it';
  const id = typeof payload?.id === 'string' ? payload.id : '';
  return recordUndelivered(ctx, {
    service: 'Telnyx',
    status,
    code,
    reason,
    ...(code !== null && TELNYX_OWNER_FIXES[code] ? { fix: TELNYX_OWNER_FIXES[code] } : {}),
    bookingId,
    kind,
    to: String(recipient?.phone_number ?? ''),
    once: TELNYX_MESSAGE_ID.test(id) ? `sms-undelivered-${id}` : null,
  });
}

/**
 * A text someone sent to our Telnyx number (message.received). Telnyx takes no reply in the answer, so the
 * reply is sent as a new text after answering. Telnyx answers STOP, HELP and START itself on a messaging
 * profile with its default opt-out handling; our own block list is kept as for Twilio. Only texts to this
 * account's own number are read: one Telnyx account (one signing key) may serve several of our accounts, and
 * the signature does not cover the address it was posted to.
 */
async function telnyxInboundText(ctx: Ctx, event: { id: string; payload: any }): Promise<Response> {
  const account = await getTelnyxAccount(ctx);
  const payload = event.payload;
  const to = normalizePhone(String((Array.isArray(payload?.to) ? payload.to[0]?.phone_number : '') ?? ''));
  if (!account || !to || to !== normalizePhone(account.fromNumber)) {
    ctx.log('warn', 'telnyx: a text for another number was ignored');
    return noContent();
  }
  if (payload?.direction && payload.direction !== 'inbound') return noContent();
  const from = normalizePhone(String(payload?.from?.phone_number ?? ''));
  if (!from) return noContent();
  // Telnyx delivers again when an answer is lost: each message is answered once.
  const id = typeof payload?.id === 'string' && TELNYX_MESSAGE_ID.test(payload.id) ? payload.id : TELNYX_MESSAGE_ID.test(event.id) ? event.id : '';
  if (id && !(await claim(ctx, `telnyx-sms-in-${id}`))) return noContent();
  // Telnyx marks a text it answered itself (its opt-in, opt-out and help keywords on the Messaging Profile):
  // the app then records what it means but does not answer a second time.
  const answeredByTelnyx = typeof payload?.autoresponse_type === 'string' && payload.autoresponse_type !== '';
  const reply = await replyToText(ctx, from, typeof payload?.text === 'string' ? payload.text : '', { answerKeywords: !answeredByTelnyx });
  if (reply !== null) {
    ctx.waitUntil(
      sendSms(ctx, { to: from, body: reply, kind: 'reply' }).then((result) => {
        if (!result.ok) ctx.log('warn', 'telnyx: the reply to a text was not sent', { skipped: result.skipped, error: result.error });
      }),
    );
  }
  return noContent();
}

/** Reads and proves a Telnyx messaging webhook. Null and a refusal when it is not one we can trust. */
async function provenTelnyxEvent(ctx: Ctx, req: Request): Promise<{ event: ReturnType<typeof telnyxEvent> } | { refusal: Response }> {
  let body: string;
  try {
    body = await readWebhookBody(req);
  } catch (err) {
    return { refusal: webhookRefusal(err instanceof HttpError && err.status === 413 ? 413 : 400) };
  }
  if (!(await verifyTelnyxRequest(ctx, req, body))) return { refusal: webhookRefusal(403) };
  return { event: telnyxEvent(body) };
}

/**
 * POST /telnyx/sms: the Messaging Profile's webhook. Texts people send (message.received), and delivery
 * reports for texts sent without an address of their own. Answers 204, or 403 without a valid signature.
 */
export async function handleTelnyxSms(ctx: Ctx, req: Request): Promise<Response> {
  const proven = await provenTelnyxEvent(ctx, req);
  if ('refusal' in proven) return proven.refusal;
  const event = proven.event;
  if (!event) return webhookRefusal(400);
  if (event.type === 'message.received') return telnyxInboundText(ctx, event);
  if (event.type === 'message.finalized') return telnyxDeliveryReport(ctx, req, event.payload);
  return noContent();
}

/** POST /telnyx/sms/status: delivery reports for the texts sendSms sent (their webhook_url). */
export async function handleTelnyxSmsStatus(ctx: Ctx, req: Request): Promise<Response> {
  const proven = await provenTelnyxEvent(ctx, req);
  if ('refusal' in proven) return proven.refusal;
  const event = proven.event;
  if (!event) return webhookRefusal(400);
  if (event.type === 'message.finalized') return telnyxDeliveryReport(ctx, req, event.payload);
  return noContent();
}
