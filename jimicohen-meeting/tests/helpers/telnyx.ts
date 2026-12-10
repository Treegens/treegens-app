/**
 * Telnyx for tests: an Ed25519 key pair standing in for an account's signing key, webhook requests signed the
 * way Telnyx signs them (`${timestamp}|${raw body}`, headers telnyx-signature-ed25519 and telnyx-timestamp),
 * and a fetch that answers from the in-process Telnyx stand-in (server/lib/mocks.ts) while keeping every
 * request it was sent.
 *
 *   const key = telnyxKeyPair();
 *   const net = telnyxNetwork(ctx);        // ctx.fetch for the test context
 *   const req = telnyxForm('/telnyx/voice/start?c=call_x', { CallSid: 'v3:...' }, key, ctx.now());
 */
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { createMockFetch, mockTelnyxAccountSid } from '../../server/lib/mocks';
import { memoryKV } from '../../server/lib/store';
import type { KV } from '../../server/lib/ctx';

export interface TelnyxKey {
  privateKey: KeyObject;
  /** base64 of the 32 raw public key bytes: what Telnyx's portal shows as the Public Key */
  publicKey: string;
}

export function telnyxKeyPair(): TelnyxKey {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const der = publicKey.export({ format: 'der', type: 'spki' });
  return { privateKey, publicKey: Buffer.from(der.subarray(der.length - 32)).toString('base64') };
}

/** The two headers Telnyx adds, for this body at this moment. */
export function telnyxSignature(key: TelnyxKey, body: string, at: Date | number): Record<string, string> {
  const timestamp = String(Math.floor((typeof at === 'number' ? at : at.getTime()) / 1000));
  const signature = sign(null, Buffer.from(`${timestamp}|${body}`, 'utf8'), key.privateKey).toString('base64');
  return { 'telnyx-signature-ed25519': signature, 'telnyx-timestamp': timestamp };
}

/** The app's own internal address, as the function sees it behind the proxy. */
export const INTERNAL_API = 'https://jimicohen-meeting.netlify.app/meeting/api';

/** A TeXML webhook: a form post, signed (pass `key: null` for none, or `headers` to override). */
export function telnyxForm(
  path: string,
  form: Record<string, string>,
  key: TelnyxKey | null,
  at: Date | number,
  opts: { headers?: Record<string, string>; base?: string } = {},
): Request {
  const body = new URLSearchParams(form).toString();
  const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': 'Telnyx Webhooks', ...(key ? telnyxSignature(key, body, at) : {}), ...opts.headers };
  return new Request(`${opts.base ?? INTERNAL_API}${path}`, { method: 'POST', headers, body });
}

/** A messaging webhook: a JSON event, signed. */
export function telnyxEvent(path: string, event: Record<string, unknown>, key: TelnyxKey | null, at: Date | number, opts: { headers?: Record<string, string>; base?: string } = {}): Request {
  const body = JSON.stringify(event);
  const headers: Record<string, string> = { 'content-type': 'application/json', ...(key ? telnyxSignature(key, body, at) : {}), ...opts.headers };
  return new Request(`${opts.base ?? INTERNAL_API}${path}`, { method: 'POST', headers, body });
}

/** message.received, as Telnyx posts it for a text to `to` from `from`. */
export function inboundText(from: string, to: string, text: string, id = '7ee4241c-f127-47e5-9c34-3aac291f8058'): Record<string, unknown> {
  return {
    data: {
      record_type: 'event',
      id: `evt-${id}`,
      event_type: 'message.received',
      occurred_at: '2026-11-16T09:00:00.000Z',
      payload: { record_type: 'message', direction: 'inbound', id, type: 'SMS', from: { phone_number: from, carrier: 'T-MOBILE USA, INC.', line_type: 'Wireless' }, to: [{ phone_number: to, status: 'webhook_delivered' }], text, errors: [] },
    },
    meta: { attempt: 1, delivered_to: 'https://jimicohen.com/meeting/api/telnyx/sms' },
  };
}

/** message.finalized for one of our texts, failed with a Telnyx error code. */
export function failedText(to: string, code: string, id = '40385f64-5717-4562-b3fc-2c963f66afa6'): Record<string, unknown> {
  return {
    data: {
      record_type: 'event',
      id: `evt-${id}`,
      event_type: 'message.finalized',
      occurred_at: '2026-11-16T09:00:00.000Z',
      payload: { record_type: 'message', direction: 'outbound', id, type: 'SMS', to: [{ phone_number: to, status: 'delivery_failed' }], errors: [{ code, title: 'Undeliverable' }] },
    },
  };
}

export interface SentRequest {
  method: string;
  url: string;
  headers: Headers;
  /** the body as sent: JSON for most calls, a form for the call update */
  body: string;
  json: Record<string, any> | null;
  form: URLSearchParams;
}

/**
 * A fetch for the test context that sends Telnyx (and Anthropic, Twilio, Google...) requests to the in-process
 * stand-ins, with a store of their own, and remembers each request.
 */
export function telnyxNetwork(
  now: () => Date,
  opts: { kv?: KV } = {},
): { fetch: typeof fetch; sent: SentRequest[]; telnyx: () => SentRequest[]; kv: KV; placed: () => Promise<{ sid: string; callId: string | null; to: string }[]> } {
  const kv = opts.kv ?? memoryKV();
  const mock = createMockFetch({ kv, now });
  const sent: SentRequest[] = [];
  const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const body = typeof init?.body === 'string' ? init.body : '';
    let json: Record<string, any> | null = null;
    try {
      json = body ? JSON.parse(body) : null;
    } catch {
      json = null;
    }
    sent.push({ method: (init?.method ?? 'GET').toUpperCase(), url, headers: new Headers(init?.headers), body, json, form: new URLSearchParams(body) });
    return mock(input, init);
  }) as typeof fetch;
  // The calls the stand-in placed, with the id Telnyx gives each (it reaches us only in the call's webhooks).
  const placed = async () => Promise.all((await kv.list('dev/telnyx-calls/')).map(async (key) => (await kv.getJSON<{ sid: string; callId: string | null; to: string }>(key))!));
  return { fetch: fetchImpl, sent, telnyx: () => sent.filter((r) => r.url.startsWith('https://api.telnyx.com/')), kv, placed };
}

export { mockTelnyxAccountSid };
