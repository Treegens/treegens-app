/**
 * Telnyx as the second phone service: the call request, Ed25519 webhook signatures, a whole reminder call
 * through the real handlers and the Telnyx stand-in, texts out and in, calls to our number, switching between
 * the two services, and Twilio left as it was.
 */
import { describe, expect, it } from 'vitest';
import type { Booking, CreateBookingRequest, Secrets } from '../../shared/types';
import { handle } from '../../server/api';
import { integrationsStatus, runIntegrationTest, updateIntegrations } from '../../server/lib/admin/integrations';
import { createBooking } from '../../server/lib/booking';
import type { Env } from '../../server/lib/ctx';
import { getBooking, getCall, getEventTypeBySlug, getSecrets, getSite, getStoredSecrets, listJobs, saveEventType, saveSecrets, updateHost, updateSite } from '../../server/lib/repo';
import { runDueJobs } from '../../server/lib/jobs';
import { sendSms } from '../../server/lib/sms';
import { checkTelnyxSignature, telnyxDestinationProblem, telnyxVoice } from '../../server/lib/telnyx';
import { blockNumber, computeTwilioSignature, isNumberBlocked } from '../../server/lib/twilio';
import { startReminderCall } from '../../server/lib/voice';
import { makeTestCtx, markSetUp, type TestCtx } from '../helpers/ctx';
import { failedText, inboundText, mockTelnyxAccountSid, telnyxEvent, telnyxForm, telnyxKeyPair, telnyxNetwork, telnyxSignature, type TelnyxKey } from '../helpers/telnyx';

// ───────────────────────── fixtures ─────────────────────────

/** Monday 09:00 UTC, inside calling hours for an invitee in London. */
const NOW = '2026-11-16T09:00:00.000Z';
const PHONE = '+14155552671';
const TELNYX_NUMBER = '+13125550199';
const CALLBACK = '+12125550100';
const API_KEY = 'KEY0190TESTtelnyxApiKeyForUnitTests_abcdef';
const APP_ID = '1293384261075731499';
const PROFILE = '0f512bda-ae1e-4597-8e11-e5f5686b97d3';
const PUBLIC_API = 'https://jimicohen.com/meeting/api';
const TWILIO_SID = 'AC' + '0123456789abcdef'.repeat(2);
const TWILIO_TOKEN = 'test-auth-token';

const KEY = telnyxKeyPair();
const ACCOUNT_SID = mockTelnyxAccountSid(API_KEY);

function telnyxSecrets(over: Partial<NonNullable<Secrets['telnyx']>> = {}): NonNullable<Secrets['telnyx']> {
  return { apiKey: API_KEY, applicationId: APP_ID, fromNumber: TELNYX_NUMBER, publicKey: KEY.publicKey, messagingProfileId: PROFILE, smsEnabled: true, ...over };
}

interface World {
  ctx: TestCtx;
  net: ReturnType<typeof telnyxNetwork>;
}

async function world(opts: { secrets?: Secrets; env?: Partial<Env>; callback?: boolean } = {}): Promise<World> {
  const holder: { ctx?: TestCtx } = {};
  const net = telnyxNetwork(() => holder.ctx!.now());
  const ctx = makeTestCtx({ now: NOW, fetch: net.fetch, env: opts.env });
  holder.ctx = ctx;
  await getSite(ctx);
  await updateHost(ctx, 'host_owner', (h) => ({ ...h, email: 'jimi@example.com' }));
  await markSetUp(ctx);
  await saveSecrets(ctx, opts.secrets ?? { telnyx: telnyxSecrets(), phone: { provider: 'telnyx' } });
  if (opts.callback !== false) await updateSite(ctx, (site) => ({ ...site, assistant: { ...site.assistant, callbackNumber: CALLBACK } }));
  return { ctx, net };
}

async function book(ctx: TestCtx, over: Partial<CreateBookingRequest> = {}): Promise<Booking> {
  const { booking } = await createBooking(ctx, {
    slug: 'intro',
    start: '2026-11-18T14:00:00.000Z',
    durationMin: 15,
    name: 'Ada Lovelace',
    email: 'ada@example.com',
    phone: PHONE,
    consent: { sms: true, call: true },
    timezone: 'Europe/London',
    elapsedMs: 5200,
    ...over,
  });
  await ctx.settle();
  return booking;
}

function unescapeXml(text: string): string {
  return text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}
const spoken = (xml: string): string => [...xml.matchAll(/<Say[^>]*>([\s\S]*?)<\/Say>/g)].map((m) => unescapeXml(m[1])).join(' ');

/** A ringing reminder call placed through Telnyx, and Telnyx's id for it (it reaches us in the webhooks). */
async function ringing(w: World): Promise<{ booking: Booking; callId: string; sid: string; base: Record<string, string> }> {
  const booking = await book(w.ctx);
  const placed = await startReminderCall(w.ctx, { booking, purpose: 'reminder' });
  expect(placed).toMatchObject({ ok: true, provider: 'telnyx' });
  const request = w.net.telnyx().find((r) => r.url.endsWith('/Calls'))!;
  const callId = new URL(request.json!.Url).searchParams.get('c')!;
  const sid = (await w.net.placed()).find((c) => c.callId === callId)!.sid;
  return { booking, callId, sid, base: { CallSid: sid, AccountSid: ACCOUNT_SID, From: TELNYX_NUMBER, To: PHONE } };
}

async function post(w: World, req: Request): Promise<{ status: number; xml: string }> {
  const res = await handle(req, w.ctx);
  return { status: res.status, xml: await res.text() };
}

const voice = (w: World, step: string, callId: string, form: Record<string, string>, key: TelnyxKey | null = KEY) => post(w, telnyxForm(`/telnyx/voice/${step}?c=${callId}`, form, key, w.ctx.now()));

// ───────────────────────── signatures ─────────────────────────

describe('Telnyx webhook signatures (Ed25519 over "timestamp|body")', () => {
  const body = 'CallSid=v3%3Aabc&Digits=1';
  const nowMs = Date.parse(NOW);
  const check = (headers: Record<string, string>, over: { body?: string; publicKey?: string; nowMs?: number } = {}) =>
    checkTelnyxSignature({ publicKey: over.publicKey ?? KEY.publicKey, timestamp: headers['telnyx-timestamp'] ?? null, signature: headers['telnyx-signature-ed25519'] ?? null, body: over.body ?? body, nowMs: over.nowMs ?? nowMs });

  it('accepts a good signature, also a few minutes old', () => {
    expect(check(telnyxSignature(KEY, body, nowMs))).toBe('ok');
    expect(check(telnyxSignature(KEY, body, nowMs - 299_000))).toBe('ok');
  });

  it('refuses a signature over another body, from another key, or garbled', () => {
    const good = telnyxSignature(KEY, body, nowMs);
    expect(check(good, { body: 'CallSid=v3%3Aabc&Digits=3' })).toBe('bad');
    expect(check(telnyxSignature(telnyxKeyPair(), body, nowMs))).toBe('bad');
    expect(check({ ...good, 'telnyx-signature-ed25519': good['telnyx-signature-ed25519'].replace(/^./, (c) => (c === 'A' ? 'B' : 'A')) })).toBe('bad');
    expect(check({ ...good, 'telnyx-signature-ed25519': 'not base64 at all!' })).toBe('bad');
    // The timestamp is part of what is signed.
    expect(check({ ...good, 'telnyx-timestamp': String(Number(good['telnyx-timestamp']) - 1) })).toBe('bad');
  });

  it('refuses a timestamp more than 5 minutes off, either way', () => {
    expect(check(telnyxSignature(KEY, body, nowMs - 301_000))).toBe('stale');
    expect(check(telnyxSignature(KEY, body, nowMs + 301_000))).toBe('stale');
  });

  it('refuses a missing header, and every check fails without a usable public key', () => {
    const good = telnyxSignature(KEY, body, nowMs);
    expect(check({ 'telnyx-timestamp': good['telnyx-timestamp'] })).toBe('missing');
    expect(check({ 'telnyx-signature-ed25519': good['telnyx-signature-ed25519'] })).toBe('missing');
    expect(check(good, { publicKey: '' })).toBe('bad');
    expect(check(good, { publicKey: 'c2hvcnQ=' })).toBe('bad');
  });
});

// ───────────────────────── placing a call ─────────────────────────

describe('placing a reminder call through Telnyx', () => {
  it('sends the documented TeXML request: JSON, Bearer key, the account id from the key, our public webhooks', async () => {
    const w = await world();
    const booking = await book(w.ctx);
    const before = w.net.telnyx().length;
    expect(await startReminderCall(w.ctx, { booking, purpose: 'reminder' })).toMatchObject({ ok: true, provider: 'telnyx' });

    const [profile, call] = w.net.telnyx().slice(before);
    // The account id is not typed by anyone: it is the API key's own (GET /v2/user_profile, user_id).
    expect(profile).toMatchObject({ method: 'GET', url: 'https://api.telnyx.com/v2/user_profile' });
    expect(call.method).toBe('POST');
    expect(call.url).toBe(`https://api.telnyx.com/v2/texml/Accounts/${ACCOUNT_SID}/Calls`);
    expect(call.headers.get('authorization')).toBe(`Bearer ${API_KEY}`);
    expect(call.headers.get('content-type')).toBe('application/json');
    const callId = new URL(call.json!.Url).searchParams.get('c')!;
    expect(call.json).toEqual({
      ApplicationSid: APP_ID,
      To: PHONE,
      From: TELNYX_NUMBER,
      Url: `${PUBLIC_API}/telnyx/voice/start?c=${callId}`,
      UrlMethod: 'POST',
      StatusCallback: `${PUBLIC_API}/telnyx/voice/status?c=${callId}`,
      StatusCallbackMethod: 'POST',
      StatusCallbackEvent: 'completed',
      Timeout: 25,
      TimeLimit: 300,
      MachineDetection: 'DetectMessageEnd',
      AsyncAmd: true,
      AsyncAmdStatusCallback: `${PUBLIC_API}/telnyx/voice/amd?c=${callId}`,
      AsyncAmdStatusCallbackMethod: 'POST',
    });
    expect(await getCall(w.ctx, callId)).toMatchObject({ line: 'telnyx', status: 'queued', to: PHONE });
    expect(w.net.sent.some((r) => r.url.includes('twilio'))).toBe(false);
  });

  it('looks the account id up once per key, and not at all when it is saved', async () => {
    const w = await world();
    await startReminderCall(w.ctx, { booking: await book(w.ctx), purpose: 'test', to: '+14155550123' });
    await startReminderCall(w.ctx, { booking: await book(w.ctx, { email: 'b@example.com', start: '2026-11-18T15:00:00.000Z' }), purpose: 'test', to: '+14155550124' });
    expect(w.net.telnyx().filter((r) => r.url.endsWith('/user_profile'))).toHaveLength(1);

    const saved = await world({ secrets: { telnyx: telnyxSecrets({ accountSid: ACCOUNT_SID }), phone: { provider: 'telnyx' } } });
    const booking = await book(saved.ctx);
    const before = saved.net.telnyx().length;
    await startReminderCall(saved.ctx, { booking, purpose: 'reminder' });
    expect(saved.net.telnyx().slice(before).map((r) => r.url)).toEqual([`https://api.telnyx.com/v2/texml/Accounts/${ACCOUNT_SID}/Calls`]);
  });

  it('places no call without the TeXML Application or the public key, while texts still work', async () => {
    for (const missing of [{ applicationId: '' }, { publicKey: '' }]) {
      const w = await world({ secrets: { telnyx: telnyxSecrets(missing), phone: { provider: 'telnyx' } } });
      const booking = await book(w.ctx, { consent: { sms: true, call: false } });
      expect(await startReminderCall(w.ctx, { booking, purpose: 'test', to: PHONE })).toMatchObject({ ok: false, skipped: 'calls_not_configured' });
      expect(await sendSms(w.ctx, { to: PHONE, body: 'hello' })).toMatchObject({ ok: true, provider: 'telnyx' });
    }
  });

  it('reports a TeXML Application without an Outbound Voice Profile as a problem retrying cannot fix', async () => {
    const holder: { ctx?: TestCtx } = {};
    const { memoryKV } = await import('../../server/lib/store');
    const kv = memoryKV();
    const net = telnyxNetwork(() => holder.ctx!.now(), { kv });
    const w = await world();
    w.ctx.fetch = net.fetch;
    holder.ctx = w.ctx;
    await kv.setJSON('dev/fail/telnyx-calls', { status: 403, code: 'D38', message: 'No outbound voice profile assigned to connection' });
    const result = await startReminderCall(w.ctx, { booking: await book(w.ctx), purpose: 'reminder' });
    expect(result).toMatchObject({ ok: false, provider: 'telnyx', skipped: 'no_voice_profile' });
    expect(result.error).toContain('Telnyx error D38');
  });
});

// ───────────────────────── the conversation ─────────────────────────

describe('a reminder call through Telnyx, through the real handlers', () => {
  it('greets in TeXML: a Gather without the TwiML-only attributes, posting to the Telnyx turn address', async () => {
    const w = await world();
    const { callId, base } = await ringing(w);
    const start = await voice(w, 'start', callId, { ...base, CallStatus: 'in-progress' });
    expect(start.status).toBe(200);
    expect(start.xml).toContain(`<Gather input="speech dtmf" action="${PUBLIC_API}/telnyx/voice/turn?c=${callId}" speechTimeout="2" timeout="6" numDigits="1" language="en-US"`);
    expect(start.xml).not.toContain('actionOnEmptyResult');
    expect(start.xml).not.toContain('method="POST" speechTimeout');
    expect(start.xml).toContain(`<Redirect method="POST">${PUBLIC_API}/telnyx/voice/turn?c=${callId}</Redirect>`);
    // The default voice, Polly Joanna (Neural), is one TeXML speaks by the same name.
    expect(start.xml).toContain('<Say voice="Polly.Joanna-Neural">');
    expect(spoken(start.xml)).toMatch(/^Hi Ada, this is Ava, an AI assistant calling for Jimi Cohen\./);
    expect(await getCall(w.ctx, callId)).toMatchObject({ status: 'in_progress', telnyxSid: base.CallSid, telnyxAccountSid: ACCOUNT_SID });
  });

  it('speaks a voice Telnyx has as chosen, and a Google voice it does not have as Polly Joanna', async () => {
    for (const [chosen, spokenBy] of [
      ['Polly.Matthew-Neural', 'Polly.Matthew-Neural'],
      ['Google.en-US-Chirp3-HD-Aoede', 'Polly.Joanna-Neural'],
      ['Polly.Joanna-Generative', 'Polly.Joanna-Neural'],
    ]) {
      const w = await world();
      await updateSite(w.ctx, (site) => ({ ...site, assistant: { ...site.assistant, voice: chosen } }));
      const { callId, base } = await ringing(w);
      const start = await voice(w, 'start', callId, base);
      expect(start.xml, chosen).toContain(`<Say voice="${spokenBy}">`);
    }
  });

  it('confirms on 1, says the callback number, and writes the outcome when Telnyx reports the end', async () => {
    const w = await world();
    const { booking, callId, base } = await ringing(w);
    await voice(w, 'start', callId, base);
    const turn = await voice(w, 'turn', callId, { ...base, Digits: '1' });
    expect(spoken(turn.xml)).toMatch(/To reach Jimi, call 2 1 2, 5 5 5, 0 1 0 0\. Goodbye\.$/);
    expect(turn.xml).toContain('<Hangup/>');
    expect((await getBooking(w.ctx, booking.id))!.attendance).toEqual({ confirmedAt: NOW, confirmedVia: 'call' });

    const status = await voice(w, 'status', callId, { ...base, CallStatus: 'completed', CallDuration: '21' });
    expect(status.status).toBe(204);
    await w.ctx.settle();
    const entry = (await getBooking(w.ctx, booking.id))!.timeline.find((t) => t.type === 'call_completed');
    expect(entry?.detail).toBe('They confirmed they are coming. Call length: 21 seconds.');
  });

  it('cancels only after the second, explicit yes', async () => {
    const w = await world();
    const { booking, callId, base } = await ringing(w);
    await voice(w, 'start', callId, base);
    const ask = await voice(w, 'turn', callId, { ...base, Digits: '3' });
    expect(ask.xml).toContain('<Gather ');
    expect((await getBooking(w.ctx, booking.id))!.status).toBe('confirmed');
    await voice(w, 'turn', callId, { ...base, SpeechResult: 'yes, please cancel it', Confidence: '0.93' });
    await w.ctx.settle();
    const cancelled = (await getBooking(w.ctx, booking.id))!;
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.cancellation?.by).toBe('assistant');
  });

  it('texts the reschedule link through Telnyx on 2, straight away', async () => {
    const w = await world();
    const { booking, callId, base } = await ringing(w);
    await voice(w, 'start', callId, base);
    const before = w.net.telnyx().length;
    await voice(w, 'turn', callId, { ...base, Digits: '2' });
    await w.ctx.settle();
    const texts = w.net.telnyx().slice(before).filter((r) => r.url === 'https://api.telnyx.com/v2/messages');
    expect(texts).toHaveLength(1);
    expect(texts[0].json).toMatchObject({ from: TELNYX_NUMBER, to: PHONE, messaging_profile_id: PROFILE });
    expect(texts[0].json!.text).toContain(`/booking/${booking.id}?t=`);
    expect(texts[0].json!.webhook_url).toBe(`${PUBLIC_API}/telnyx/sms/status?b=${booking.id}&k=manage_link`);
  });

  it('leaves the voicemail when machine detection hears the beep, with the account id the webhook named', async () => {
    const w = await world();
    const { booking, callId, base } = await ringing(w);
    await voice(w, 'start', callId, base);
    const amd = await voice(w, 'amd', callId, { CallSid: base.CallSid, AccountSid: ACCOUNT_SID, AnsweredBy: 'machine_end_beep' });
    expect(amd.status).toBe(204);
    const update = w.net.telnyx().find((r) => r.url.includes(`/Calls/${encodeURIComponent(base.CallSid)}`))!;
    expect(update.url).toBe(`https://api.telnyx.com/v2/texml/Accounts/${ACCOUNT_SID}/Calls/${encodeURIComponent(base.CallSid)}`);
    expect(update.headers.get('content-type')).toBe('application/x-www-form-urlencoded');
    const texml = update.form.get('Texml')!;
    expect(texml).toMatch(/^<\?xml version="1.0" encoding="UTF-8"\?><Response><Pause length="1"\/><Say voice="Polly.Joanna-Neural">/);
    expect(texml).toMatch(/<Hangup\/><\/Response>$/);
    expect(spoken(texml)).toContain('To reach Jimi, call 2 1 2, 5 5 5, 0 1 0 0.');
    expect(await getCall(w.ctx, callId)).toMatchObject({ status: 'voicemail', voicemailLeft: true });
    await w.ctx.settle();
    // The voicemail promises the link: it goes out by text, through Telnyx.
    expect(w.net.telnyx().some((r) => r.url.endsWith('/messages') && String(r.json?.text).includes(booking.id))).toBe(true);
  });

  it('hangs up on a fax', async () => {
    const w = await world();
    const { callId, base } = await ringing(w);
    await voice(w, 'start', callId, base);
    await voice(w, 'amd', callId, { CallSid: base.CallSid, AccountSid: ACCOUNT_SID, AnsweredBy: 'fax' });
    const update = w.net.telnyx().find((r) => r.url.includes('/Calls/v3'))!;
    expect(update.form.get('Status')).toBe('completed');
  });

  it('refuses every step that is unsigned, signed by another key, stale, or tampered with, and changes nothing', async () => {
    const w = await world();
    const { booking, callId, base } = await ringing(w);
    const form = { ...base, Digits: '3' };
    for (const step of ['start', 'turn', 'status', 'amd']) {
      const path = `/telnyx/voice/${step}?c=${callId}`;
      const signed = telnyxForm(path, form, KEY, w.ctx.now());
      const tampered = new Request(signed.url, { method: 'POST', headers: signed.headers, body: new URLSearchParams({ ...form, Digits: '1' }).toString() });
      const forgeries = [
        telnyxForm(path, form, null, w.ctx.now()),
        telnyxForm(path, form, telnyxKeyPair(), w.ctx.now()),
        telnyxForm(path, form, KEY, w.ctx.now().getTime() - 6 * 60_000),
        telnyxForm(path, form, null, w.ctx.now(), { headers: { 'telnyx-signature-ed25519': 'mock', 'telnyx-timestamp': String(Math.floor(w.ctx.now().getTime() / 1000)) } }),
        tampered,
      ];
      for (const [i, req] of forgeries.entries()) expect((await post(w, req)).status, `${step} forgery ${i}`).toBe(403);
    }
    expect(await getBooking(w.ctx, booking.id)).toMatchObject({ status: 'confirmed', attendance: {} });
  });

  it('keeps each call on its own line: Twilio cannot drive a Telnyx call, and a webhook naming another call is ignored', async () => {
    const w = await world({ secrets: { telnyx: telnyxSecrets(), twilio: { accountSid: TWILIO_SID, authToken: TWILIO_TOKEN, fromNumber: '+15005550006' }, phone: { provider: 'telnyx' } } });
    const { booking, callId, base } = await ringing(w);
    await voice(w, 'start', callId, base);
    // A genuine Twilio signature, for this Telnyx call's id.
    const twilioForm = { CallSid: 'CA' + 'f'.repeat(32), Digits: '1' };
    const path = `/twilio/voice/turn?c=${callId}`;
    const viaTwilio = await post(
      w,
      new Request(`https://jimicohen-meeting.netlify.app/meeting/api${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': computeTwilioSignature(TWILIO_TOKEN, `${PUBLIC_API}${path}`, twilioForm) },
        body: new URLSearchParams(twilioForm).toString(),
      }),
    );
    expect(viaTwilio.xml).toMatch(/<Response><Hangup\/><\/Response>$/);
    // Signed by Telnyx, but about another call, another number or another Telnyx account.
    const others: Record<string, string>[] = [{ CallSid: `v3:${'9'.repeat(30)}` }, { To: '+14155550000' }, { AccountSid: '6a9a7976-012e-45d2-9258-6f5dc68d861e' }];
    for (const other of others) {
      const res = await voice(w, 'turn', callId, { ...base, ...other, Digits: '1' });
      expect(res.xml, JSON.stringify(other)).toMatch(/<Response><Hangup\/><\/Response>$/);
    }
    expect((await getBooking(w.ctx, booking.id))!.attendance).toEqual({});
  });
});

// ───────────────────────── texts ─────────────────────────

describe('texts through Telnyx', () => {
  it('sends with the Messaging API v2: from, to, text, the Messaging Profile and our status address', async () => {
    const w = await world();
    const sent = await sendSms(w.ctx, { to: '+1 415 555 2671', body: 'Your meeting is soon.', bookingId: 'bk_abc123', kind: 'reminder' });
    expect(sent).toMatchObject({ ok: true, provider: 'telnyx' });
    const [req] = w.net.telnyx();
    expect(req.url).toBe('https://api.telnyx.com/v2/messages');
    expect(req.headers.get('authorization')).toBe(`Bearer ${API_KEY}`);
    expect(req.json).toEqual({ from: TELNYX_NUMBER, to: PHONE, text: 'Your meeting is soon.', messaging_profile_id: PROFILE, webhook_url: `${PUBLIC_API}/telnyx/sms/status?b=bk_abc123&k=reminder` });
    expect(sent.id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('leaves the Messaging Profile out when none is saved', async () => {
    const w = await world({ secrets: { telnyx: telnyxSecrets({ messagingProfileId: '' }), phone: { provider: 'telnyx' } } });
    await sendSms(w.ctx, { to: PHONE, body: 'hello' });
    expect(Object.keys(w.net.telnyx()[0].json!).sort()).toEqual(['from', 'text', 'to', 'webhook_url']);
  });

  it('keeps the opt-out rules: a number that said STOP is not texted, and a STOP Telnyx reports is a skip', async () => {
    const w = await world();
    await blockNumber(w.ctx, PHONE, ['sms']);
    expect(await sendSms(w.ctx, { to: PHONE, body: 'hi' })).toMatchObject({ ok: false, skipped: 'recipient_opted_out' });
    expect(w.net.telnyx()).toHaveLength(0);

    const holder: { ctx?: TestCtx } = {};
    const { memoryKV } = await import('../../server/lib/store');
    const kv = memoryKV();
    const net = telnyxNetwork(() => holder.ctx!.now(), { kv });
    const other = await world();
    other.ctx.fetch = net.fetch;
    holder.ctx = other.ctx;
    await kv.setJSON('dev/fail/telnyx-sms', { status: 422, code: '40300', message: 'Blocked due to STOP message' });
    expect(await sendSms(other.ctx, { to: PHONE, body: 'hi' })).toMatchObject({ ok: false, provider: 'telnyx', skipped: 'recipient_opted_out' });
  });

  it('a STOP texted in switches reminder texts and calls off and sends nothing back', async () => {
    const w = await world();
    const booking = await book(w.ctx);
    const before = w.net.telnyx().length;
    const res = await post(w, telnyxEvent('/telnyx/sms', inboundText(PHONE, TELNYX_NUMBER, 'STOP'), KEY, w.ctx.now()));
    expect(res.status).toBe(204);
    await w.ctx.settle();
    const stored = (await getBooking(w.ctx, booking.id))!;
    expect(stored.consent).toMatchObject({ sms: false, call: false });
    expect(stored.timeline.at(-1)).toMatchObject({ type: 'sms_opt_out' });
    expect(await isNumberBlocked(w.ctx, PHONE, 'sms')).toBe(true);
    expect(await isNumberBlocked(w.ctx, PHONE, 'call')).toBe(true);
    expect(w.net.telnyx().slice(before)).toHaveLength(0);
    // And no reminder text goes to that number any more.
    expect(await sendSms(w.ctx, { to: PHONE, body: 'reminder' })).toMatchObject({ ok: false, skipped: 'recipient_opted_out' });
  });

  it('answers C with a confirmation, sent as a new text after the webhook is answered, once per message', async () => {
    const w = await world();
    const booking = await book(w.ctx);
    const before = w.net.telnyx().length;
    const event = inboundText(PHONE, TELNYX_NUMBER, ' c ');
    expect((await post(w, telnyxEvent('/telnyx/sms', event, KEY, w.ctx.now()))).status).toBe(204);
    // Telnyx sends the event again when an answer is lost: it is answered once.
    expect((await post(w, telnyxEvent('/telnyx/sms', event, KEY, w.ctx.now()))).status).toBe(204);
    await w.ctx.settle();
    expect((await getBooking(w.ctx, booking.id))!.attendance).toEqual({ confirmedAt: NOW, confirmedVia: 'sms' });
    const replies = w.net.telnyx().slice(before);
    expect(replies).toHaveLength(1);
    expect(replies[0].json).toMatchObject({ from: TELNYX_NUMBER, to: PHONE });
    expect(replies[0].json!.text).toMatch(/^Thanks Ada, you are confirmed for Intro call/);
  });

  it('ignores a text to another number and refuses an unsigned or forged event', async () => {
    const w = await world();
    const booking = await book(w.ctx);
    const before = w.net.telnyx().length;
    expect((await post(w, telnyxEvent('/telnyx/sms', inboundText(PHONE, '+13125550000', 'C'), KEY, w.ctx.now()))).status).toBe(204);
    expect((await post(w, telnyxEvent('/telnyx/sms', inboundText(PHONE, TELNYX_NUMBER, 'C'), null, w.ctx.now()))).status).toBe(403);
    expect((await post(w, telnyxEvent('/telnyx/sms', inboundText(PHONE, TELNYX_NUMBER, 'C'), telnyxKeyPair(), w.ctx.now()))).status).toBe(403);
    expect((await post(w, telnyxEvent('/telnyx/sms', inboundText(PHONE, TELNYX_NUMBER, 'C'), KEY, w.ctx.now().getTime() - 10 * 60_000))).status).toBe(403);
    await w.ctx.settle();
    expect((await getBooking(w.ctx, booking.id))!.attendance).toEqual({});
    expect(w.net.telnyx().slice(before)).toHaveLength(0);
  });

  it('notes an undelivered text on its booking once, and alerts the owner when the cause is on their side', async () => {
    const w = await world();
    const booking = await book(w.ctx);
    const path = `/telnyx/sms/status?b=${booking.id}&k=reminder`;
    expect((await post(w, telnyxEvent(path, failedText(PHONE, '40008'), KEY, w.ctx.now()))).status).toBe(204);
    expect((await post(w, telnyxEvent(path, failedText(PHONE, '40008'), KEY, w.ctx.now()))).status).toBe(204);
    const notes = (await getBooking(w.ctx, booking.id))!.timeline.filter((t) => t.type === 'reminder_sms_undelivered');
    expect(notes).toEqual([{ at: NOW, type: 'reminder_sms_undelivered', detail: `Not delivered to ${PHONE}: the carrier did not accept it. Telnyx error 40008.` }]);
    expect((await listJobs(w.ctx)).filter((j) => j.kind === 'host_alert')).toHaveLength(0);

    await post(w, telnyxEvent(path, failedText(PHONE, '40010', 'b5a3c2d1-0000-4000-a000-000000000001'), KEY, w.ctx.now()));
    const alerts = (await listJobs(w.ctx)).filter((j) => j.kind === 'host_alert');
    expect(alerts).toHaveLength(1);
    expect(alerts[0].body).toContain('Telnyx error 40010');
    expect(alerts[0].body).toContain('Register your number in the Telnyx portal');
  });
});

// ───────────────────────── calls to our number ─────────────────────────

describe('someone calls the Telnyx number', () => {
  it('hears that it is an automated reminder line and the number to call instead, then the call ends', async () => {
    const w = await world();
    const res = await post(w, telnyxForm('/telnyx/voice/inbound', { CallSid: 'v3:inbound000001', From: '+14155550123', To: TELNYX_NUMBER, AccountSid: ACCOUNT_SID, CallStatus: 'ringing' }, KEY, w.ctx.now()));
    expect(res.status).toBe(200);
    expect(res.xml).toMatch(/<Hangup\/><\/Response>$/);
    expect(spoken(res.xml)).toBe(
      'Hello. This number only places automated meeting reminders, and nobody can take your call here. To reach Jimi, please call 2 1 2, 5 5 5, 0 1 0 0. Again, that is 2 1 2, 5 5 5, 0 1 0 0. Thank you, and goodbye.',
    );
  });

  it('points to the confirmation email when no callback number is set, and refuses an unsigned call', async () => {
    const w = await world({ callback: false });
    const form = { CallSid: 'v3:inbound000001', From: '+14155550123', To: TELNYX_NUMBER };
    const res = await post(w, telnyxForm('/telnyx/voice/inbound', form, KEY, w.ctx.now()));
    expect(spoken(res.xml)).toContain('To reach Jimi, please use the link in your booking confirmation email.');
    expect((await post(w, telnyxForm('/telnyx/voice/inbound', form, null, w.ctx.now()))).status).toBe(403);
    // A call to a number that is not this account's is not answered for it.
    const other = await post(w, telnyxForm('/telnyx/voice/inbound', { ...form, To: '+13125550000' }, KEY, w.ctx.now()));
    expect(other.xml).toMatch(/<Response><Hangup\/><\/Response>$/);
  });
});

// ───────────────────────── keywords, places, switches ─────────────────────────

describe('HELP, START and what Telnyx already answered', () => {
  it('answers HELP and INFO with who texts, why, and how to stop', async () => {
    const w = await world();
    const before = w.net.telnyx().length;
    await post(w, telnyxEvent('/telnyx/sms', inboundText(PHONE, TELNYX_NUMBER, 'HELP', '11111111-1111-4111-8111-111111111111'), KEY, w.ctx.now()));
    await post(w, telnyxEvent('/telnyx/sms', inboundText(PHONE, TELNYX_NUMBER, 'info', '22222222-2222-4222-8222-222222222222'), KEY, w.ctx.now()));
    await w.ctx.settle();
    const replies = w.net.telnyx().slice(before).map((r) => r.json!.text as string);
    expect(replies).toHaveLength(2);
    for (const text of replies) {
      expect(text).toMatch(/^Treely: appointment reminder texts for meetings booked/);
      expect(text).toContain('Reply STOP to opt out.');
    }
  });

  it('START and UNSTOP lift a STOP and say so; YES lifts the text block', async () => {
    const w = await world();
    await blockNumber(w.ctx, PHONE, ['sms', 'call']);
    const before = w.net.telnyx().length;
    await post(w, telnyxEvent('/telnyx/sms', inboundText(PHONE, TELNYX_NUMBER, 'UNSTOP', '33333333-3333-4333-8333-333333333333'), KEY, w.ctx.now()));
    await w.ctx.settle();
    expect(await isNumberBlocked(w.ctx, PHONE, 'sms')).toBe(false);
    expect(await isNumberBlocked(w.ctx, PHONE, 'call')).toBe(false);
    const replies = w.net.telnyx().slice(before);
    expect(replies).toHaveLength(1);
    expect(replies[0].json!.text).toContain('you will get appointment reminder texts again');
  });

  it('does not answer a second time when Telnyx already answered the keyword, but still records it', async () => {
    const w = await world();
    await blockNumber(w.ctx, PHONE, ['sms']);
    const before = w.net.telnyx().length;
    const event = inboundText(PHONE, TELNYX_NUMBER, 'START', '44444444-4444-4444-8444-444444444444');
    (event.data as { payload: Record<string, unknown> }).payload.autoresponse_type = 'opt_in';
    await post(w, telnyxEvent('/telnyx/sms', event, KEY, w.ctx.now()));
    await w.ctx.settle();
    expect(await isNumberBlocked(w.ctx, PHONE, 'sms')).toBe(false);
    expect(w.net.telnyx().slice(before)).toHaveLength(0);
  });
});

describe('Telnyx reaches the US and Canada only', () => {
  it('refuses a text to a number elsewhere or a premium 900 number, and sends to Canada', async () => {
    const w = await world();
    const before = w.net.telnyx().length;
    expect(await sendSms(w.ctx, { to: '+33612345678', body: 'hi' })).toMatchObject({ ok: false, skipped: 'outside_us_canada' });
    expect(await sendSms(w.ctx, { to: '+19005550123', body: 'hi' })).toMatchObject({ ok: false });
    expect(await sendSms(w.ctx, { to: '+19765550123', body: 'hi' })).toMatchObject({ ok: false });
    expect(w.net.telnyx().slice(before)).toHaveLength(0);
    expect(await sendSms(w.ctx, { to: '+14165550123', body: 'hi' })).toMatchObject({ ok: true, provider: 'telnyx' });
  });

  it('the rule itself: +1 numbers in the US or Canada, and not premium 900 or an area code not in use', () => {
    expect(telnyxDestinationProblem('+14155552671')).toBeNull();
    expect(telnyxDestinationProblem('+14165550123')).toBeNull();
    expect(telnyxDestinationProblem('+16045550123')).toBeNull();
    for (const number of ['+19005550123', '+19765550123', '+18765550123', '+33612345678', '+447911123456', '+1415555267']) {
      expect(telnyxDestinationProblem(number), number).toBe('outside_us_canada');
    }
  });

  it('places no call outside the US and Canada and says why on the booking', async () => {
    const w = await world();
    const booking = await book(w.ctx, { phone: '+33612345678' });
    expect(await startReminderCall(w.ctx, { booking, purpose: 'reminder' })).toMatchObject({ ok: false, skipped: 'outside_us_canada' });
    expect(w.net.telnyx().filter((r) => r.url.endsWith('/Calls'))).toHaveLength(0);
    // Through the reminder schedule, the reason lands on the booking's timeline.
    w.ctx.clock.set('2026-11-18T13:56:00.000Z');
    await runDueJobs(w.ctx);
    const entry = (await getBooking(w.ctx, booking.id))!.timeline.find((t) => t.type === 'reminder_call_skipped');
    expect(entry?.detail).toContain('calls and texts through Telnyx only go to numbers in the US and Canada');
    // A Canadian number is fine.
    expect(await startReminderCall(w.ctx, { booking, purpose: 'test', to: '+14165550123' })).toMatchObject({ ok: true, provider: 'telnyx' });
  });
});

describe('the Telnyx text switch (off until 10DLC approval)', () => {
  it('is off unless switched on: a reminder text then ends quietly with the reason on the booking, and calls still go', async () => {
    const w = await world({ secrets: { telnyx: telnyxSecrets({ smsEnabled: undefined }), phone: { provider: 'telnyx' } } });
    const booking = await book(w.ctx);
    expect(w.net.telnyx().filter((r) => r.url.endsWith('/messages'))).toHaveLength(0);
    w.ctx.clock.set('2026-11-18T13:46:00.000Z');
    await runDueJobs(w.ctx);
    expect(w.net.telnyx().filter((r) => r.url.endsWith('/messages'))).toHaveLength(0);
    const entry = (await getBooking(w.ctx, booking.id))!.timeline.find((t) => t.type === 'reminder_sms_skipped');
    expect(entry?.detail).toBe('texts switched off until 10DLC approval');
    expect((await integrationsStatus(w.ctx)).telnyx?.smsEnabled).toBe(false);
    // Calls are not affected.
    expect(await startReminderCall(w.ctx, { booking: (await getBooking(w.ctx, booking.id))!, purpose: 'reminder' })).toMatchObject({ ok: true, provider: 'telnyx' });
  });

  it('TELNYX_SMS_ENABLED decides for the default account, over what is saved', async () => {
    const off = await world({ env: { overrides: { telnyxSmsEnabled: 'false' } } });
    expect(await sendSms(off.ctx, { to: PHONE, body: 'hi' })).toMatchObject({ ok: false, skipped: 'sms_switched_off' });
    await expect(updateIntegrations(off.ctx, { telnyx: { smsEnabled: true } })).rejects.toMatchObject({ status: 422 });
    const on = await world({ secrets: { telnyx: telnyxSecrets({ smsEnabled: undefined }), phone: { provider: 'telnyx' } }, env: { overrides: { telnyxSmsEnabled: 'true' } } });
    expect(await sendSms(on.ctx, { to: PHONE, body: 'hi' })).toMatchObject({ ok: true, provider: 'telnyx' });
    expect((await integrationsStatus(on.ctx)).environment.telnyx?.smsEnabled).toBe(true);
  });
});

describe('texts a day and an hour before, through Telnyx', () => {
  it('a meeting type can send texts at 24 hours and 1 hour, and both go out through Telnyx', async () => {
    const w = await world();
    const intro = (await getEventTypeBySlug(w.ctx, 'intro'))!;
    await saveEventType(w.ctx, {
      ...intro,
      reminders: [
        { id: 'rem_sms_24h', enabled: true, channel: 'sms', audience: 'invitee', trigger: 'before_start', offsetMinutes: 1440 },
        { id: 'rem_sms_1h', enabled: true, channel: 'sms', audience: 'invitee', trigger: 'before_start', offsetMinutes: 60 },
      ],
    });
    await book(w.ctx);
    const texts = () => w.net.telnyx().filter((r) => r.url.endsWith('/messages') && r.json!.to === PHONE);
    const confirmations = texts().length;
    w.ctx.clock.set('2026-11-17T14:01:00.000Z');
    await runDueJobs(w.ctx);
    expect(texts()).toHaveLength(confirmations + 1);
    w.ctx.clock.set('2026-11-18T13:01:00.000Z');
    await runDueJobs(w.ctx);
    expect(texts()).toHaveLength(confirmations + 2);
    expect(texts().at(-1)!.json).toMatchObject({ from: TELNYX_NUMBER, messaging_profile_id: PROFILE });
  });
});

describe('Telnyx webhooks without our call id', () => {
  it('our own reminder call answered through the voice URL gets the live reminder, not the "nobody here" message', async () => {
    const w = await world();
    const { callId, base } = await ringing(w);
    const res = await post(w, telnyxForm('/telnyx/voice/inbound', { ...base, CallStatus: 'in-progress', Direction: 'outbound-api' }, KEY, w.ctx.now()));
    expect(res.status).toBe(200);
    expect(res.xml).toContain('<Gather');
    expect(spoken(res.xml)).not.toContain('nobody can take your call');
    expect((await getCall(w.ctx, callId))!.status).toBe('in_progress');
  });

  it('a call from our number we know nothing about just ends', async () => {
    const w = await world();
    const res = await post(w, telnyxForm('/telnyx/voice/inbound', { CallSid: 'v3:unknown00001', AccountSid: ACCOUNT_SID, From: TELNYX_NUMBER, To: PHONE }, KEY, w.ctx.now()));
    expect(res.xml).toMatch(/<Response><Hangup\/><\/Response>$/);
    // Nor does one to the number of a reminder call under way, when it names another call.
    const { callId, base } = await ringing(w);
    await voice(w, 'start', callId, { ...base, CallStatus: 'in-progress' });
    const turns = (await getCall(w.ctx, callId))!.turns.length;
    const other = await post(w, telnyxForm('/telnyx/voice/inbound', { ...base, CallSid: 'v3:unknown00002' }, KEY, w.ctx.now()));
    expect(other.xml).toMatch(/<Response><Hangup\/><\/Response>$/);
    expect((await getCall(w.ctx, callId))!.turns).toHaveLength(turns);
  });

  it('a status at the bare status address updates the call it names', async () => {
    const w = await world();
    const { callId, base } = await ringing(w);
    await voice(w, 'start', callId, { ...base, CallStatus: 'in-progress' });
    // A status for some other call changes nothing: another number, or the same number under another call id.
    await post(w, telnyxForm('/telnyx/voice/status', { CallSid: 'v3:someoneelse01', AccountSid: ACCOUNT_SID, From: TELNYX_NUMBER, To: '+14155550000', CallStatus: 'completed' }, KEY, w.ctx.now()));
    await post(w, telnyxForm('/telnyx/voice/status', { CallSid: 'v3:someoneelse02', AccountSid: ACCOUNT_SID, From: TELNYX_NUMBER, To: PHONE, CallStatus: 'completed' }, KEY, w.ctx.now()));
    expect(await getCall(w.ctx, callId)).toMatchObject({ status: 'in_progress', ended: false });
    const res = await post(w, telnyxForm('/telnyx/voice/status', { ...base, CallStatus: 'no-answer', CallDuration: '0' }, KEY, w.ctx.now()));
    expect(res.status).toBeLessThan(300);
    expect(await getCall(w.ctx, callId)).toMatchObject({ status: 'no_answer', ended: true });
  });
});

// ───────────────────────── switching ─────────────────────────

describe('choosing the phone service', () => {
  const TWILIO = { accountSid: TWILIO_SID, authToken: TWILIO_TOKEN, fromNumber: '+15005550006' };

  it('saves Telnyx details checked field by field, and switches the service that texts and calls', async () => {
    const w = await world({ secrets: { twilio: TWILIO } });
    expect((await integrationsStatus(w.ctx)).phone).toEqual({ provider: 'twilio', configured: true, calls: true, fromNumber: '+15005550006' });

    await expect(updateIntegrations(w.ctx, { telnyx: { applicationId: 'app-1', publicKey: 'short', messagingProfileId: 'nope', fromNumber: '555' } })).rejects.toMatchObject({
      status: 422,
      fields: {
        'telnyx.applicationId': expect.stringContaining('TeXML Application ID'),
        'telnyx.publicKey': expect.stringContaining('public key'),
        'telnyx.messagingProfileId': expect.stringContaining('Messaging Profile ID'),
        'telnyx.fromNumber': expect.stringContaining('Telnyx number'),
      },
    });
    await expect(updateIntegrations(w.ctx, { phone: { provider: 'vonage' } })).rejects.toMatchObject({ status: 422 });

    const saved = await updateIntegrations(w.ctx, { telnyx: { apiKey: API_KEY, applicationId: APP_ID, fromNumber: '+1 (312) 555-0199', publicKey: KEY.publicKey } });
    // Saving Telnyx does not put it in use.
    expect(saved.phone?.provider).toBe('twilio');
    expect(saved.telnyx).toMatchObject({ configured: true, calls: true, applicationId: APP_ID, fromNumber: TELNYX_NUMBER, publicKey: KEY.publicKey });
    expect(saved.telnyx?.apiKeyMasked).not.toContain(API_KEY.slice(8, 30));
    expect(JSON.stringify(saved)).not.toContain(API_KEY);
    await sendSms(w.ctx, { to: PHONE, body: 'one' });
    expect(w.net.sent.at(-1)!.url).toMatch(/^https:\/\/api\.twilio\.com\//);

    const telnyx = await updateIntegrations(w.ctx, { phone: { provider: 'telnyx' } });
    expect(telnyx.phone).toEqual({ provider: 'telnyx', configured: true, calls: true, fromNumber: TELNYX_NUMBER });
    // Texts through Telnyx start switched off (10DLC approval comes first).
    expect(telnyx.telnyx?.smsEnabled).toBe(false);
    expect(await sendSms(w.ctx, { to: PHONE, body: 'off' })).toMatchObject({ ok: false, skipped: 'sms_switched_off' });
    expect((await updateIntegrations(w.ctx, { telnyx: { smsEnabled: true } })).telnyx?.smsEnabled).toBe(true);
    await sendSms(w.ctx, { to: PHONE, body: 'two' });
    expect(w.net.sent.at(-1)!.url).toBe('https://api.telnyx.com/v2/messages');
    // Both services keep their details; the API key is stored sealed.
    expect(await getStoredSecrets(w.ctx)).toMatchObject({ twilio: TWILIO, telnyx: { apiKey: API_KEY }, phone: { provider: 'telnyx' } });
    expect(JSON.stringify(await w.ctx.kv.getJSON('secrets'))).not.toContain(API_KEY);

    const back = await updateIntegrations(w.ctx, { phone: { provider: 'twilio' } });
    expect(back.phone?.provider).toBe('twilio');
    expect((await getStoredSecrets(w.ctx)).phone).toBeUndefined();
    expect((await getStoredSecrets(w.ctx)).telnyx?.apiKey).toBe(API_KEY);
    await sendSms(w.ctx, { to: PHONE, body: 'three' });
    expect(w.net.sent.at(-1)!.url).toMatch(/^https:\/\/api\.twilio\.com\//);
  });

  it('the dashboard tests go through the service in use and name it', async () => {
    const w = await world();
    expect(await runIntegrationTest(w.ctx, { channel: 'sms', to: PHONE })).toEqual({ ok: true, detail: `Test text sent to ${PHONE} through Telnyx.` });
    const call = await runIntegrationTest(w.ctx, { channel: 'call', to: PHONE });
    expect(call).toMatchObject({ ok: true });
    expect(call.detail).toMatch(/^Calling \+14155552671 now through Telnyx\./);
    expect(w.net.telnyx().some((r) => r.url.endsWith('/Calls'))).toBe(true);

    const bare = await world({ secrets: { phone: { provider: 'telnyx' } } });
    expect(await runIntegrationTest(bare.ctx, { channel: 'sms', to: PHONE })).toEqual({ ok: false, detail: 'Telnyx is not set up yet. Save your Telnyx details first.' });
    expect((await runIntegrationTest(bare.ctx, { channel: 'call', to: PHONE })).detail).toMatch(/^Reminder calls through Telnyx need/);
  });

  it('takes Telnyx values from the environment too, for the default account', async () => {
    const w = await world({
      secrets: {},
      env: { overrides: { telnyxApiKey: API_KEY, telnyxApplicationId: APP_ID, telnyxFromNumber: TELNYX_NUMBER, telnyxPublicKey: KEY.publicKey, telnyxSmsEnabled: 'true' } },
    });
    expect((await getSecrets(w.ctx)).telnyx).toMatchObject({ apiKey: API_KEY, applicationId: APP_ID });
    // TELNYX_API_KEY alone puts Telnyx in use for the default account; nothing is written to storage.
    expect(await getStoredSecrets(w.ctx)).toEqual({});
    expect((await integrationsStatus(w.ctx)).phone?.provider).toBe('telnyx');
    await expect(updateIntegrations(w.ctx, { phone: { provider: 'twilio' } })).rejects.toMatchObject({ status: 422 });
    expect((await integrationsStatus(w.ctx)).environment.telnyx).toMatchObject({ apiKey: true, applicationId: true, fromNumber: true, publicKey: true, messagingProfileId: false });
    expect(await sendSms(w.ctx, { to: PHONE, body: 'from env' })).toMatchObject({ ok: true, provider: 'telnyx' });
  });

  it('a callback number cannot be the Telnyx number either', async () => {
    const w = await world();
    const { applySitePatch } = await import('../../server/lib/admin/site');
    await expect(applySitePatch(w.ctx, await getSite(w.ctx), { assistant: { callbackNumber: TELNYX_NUMBER } })).rejects.toMatchObject({
      fields: { 'assistant.callbackNumber': 'That is your Telnyx number, which places the calls. Use a different number that people can call back on.' },
    });
    expect(await startReminderCall(w.ctx, { booking: await book(w.ctx), purpose: 'test', to: PHONE }).then(async (r) => (r.ok ? 'placed' : r.skipped))).toBe('placed');
    await updateSite(w.ctx, (site) => ({ ...site, assistant: { ...site.assistant, callbackNumber: TELNYX_NUMBER } }));
    expect(await startReminderCall(w.ctx, { booking: await book(w.ctx, { email: 'c@example.com', start: '2026-11-18T15:00:00.000Z' }), purpose: 'test', to: PHONE })).toMatchObject({ skipped: 'no_callback_number' });
  });

  it('Twilio is untouched while it is in use: the same request as before, even with Telnyx saved', async () => {
    const w = await world({ secrets: { twilio: TWILIO, telnyx: telnyxSecrets() } });
    const booking = await book(w.ctx);
    expect(await startReminderCall(w.ctx, { booking, purpose: 'reminder' })).toMatchObject({ ok: true, provider: 'twilio' });
    const call = w.net.sent.find((r) => r.url.endsWith('/Calls.json'))!;
    expect(call.url).toBe(`https://api.twilio.com/2010-04-01/Accounts/${TWILIO_SID}/Calls.json`);
    const callId = new URL(call.form.get('Url')!).searchParams.get('c')!;
    expect(Object.fromEntries(call.form)).toEqual({
      To: PHONE,
      From: '+15005550006',
      Url: `${PUBLIC_API}/twilio/voice/start?c=${callId}`,
      Method: 'POST',
      StatusCallback: `${PUBLIC_API}/twilio/voice/status?c=${callId}`,
      StatusCallbackMethod: 'POST',
      StatusCallbackEvent: 'completed',
      Timeout: '25',
      TimeLimit: '300',
      MachineDetection: 'DetectMessageEnd',
      AsyncAmd: 'true',
      AsyncAmdStatusCallback: `${PUBLIC_API}/twilio/voice/amd?c=${callId}`,
      AsyncAmdStatusCallbackMethod: 'POST',
    });
    expect((await getCall(w.ctx, callId)) as unknown as Record<string, unknown>).not.toHaveProperty('line');
    expect(w.net.telnyx()).toHaveLength(0);
    // A Telnyx webhook for a Twilio call is not this call's.
    const res = await voice(w, 'turn', callId, { CallSid: 'v3:abcdefabcdef', Digits: '1', To: PHONE });
    expect(res.xml).toMatch(/<Response><Hangup\/><\/Response>$/);
  });
});

describe('telnyxVoice', () => {
  it('passes Polly voices through, turns Generative into Neural and Google voices into Joanna', () => {
    expect(telnyxVoice('Polly.Matthew-Neural')).toBe('Polly.Matthew-Neural');
    expect(telnyxVoice('Polly.Joanna-Generative')).toBe('Polly.Joanna-Neural');
    expect(telnyxVoice('Google.en-US-Chirp3-HD-Aoede')).toBe('Polly.Joanna-Neural');
    expect(telnyxVoice('alice')).toBe('alice');
    expect(telnyxVoice('Telnyx.NaturalHD.astra')).toBe('Telnyx.NaturalHD.astra');
    expect(telnyxVoice('something-else')).toBe('Polly.Joanna-Neural');
  });
});
