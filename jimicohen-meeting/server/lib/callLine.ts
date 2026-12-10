/**
 * The one place where placing and steering a reminder call differs between Twilio and Telnyx. voice.ts keeps
 * the whole conversation (what is said, what the caller's answers do, the voicemail, the outcome) and asks a
 * CallLine for the provider's side: placing the call, hanging it up, switching it to the voicemail message,
 * and writing the few verbs whose TwiML and TeXML forms differ.
 *
 * TeXML follows TwiML closely (https://developers.telnyx.com/docs/voice/programmable-voice/texml-twiml-compatibility).
 * What differs and is handled here:
 *   - placing: POST /v2/texml/Accounts/{account_sid}/Calls with a JSON body and ApplicationSid, instead of
 *     Twilio's form post to /Accounts/{sid}/Calls.json. The parameter names are Twilio's (To, From, Url,
 *     StatusCallback, MachineDetection, AsyncAmd, AsyncAmdStatusCallback, Timeout, TimeLimit).
 *   - steering a live call: POST /v2/texml/Accounts/{account_sid}/Calls/{call_sid} (form: Status or Texml).
 *   - <Gather>: TeXML documents no method or actionOnEmptyResult attribute (the action is requested with the
 *     TeXML Application's own method, which must be POST) and takes speechTimeout in seconds, not "auto". The
 *     <Redirect> after the Gather, already there for Twilio, catches a silence either way.
 *   - <Say> voices: see telnyx.ts telnyxVoice.
 *   - call ids: Telnyx's are "v3:..." strings, Twilio's "CA" plus hex.
 */
import type { Ctx } from './ctx';
import { getTelnyxAccount, TELNYX_CALL_SID, telnyxAccountSid, TelnyxError, telnyxFeaturesOf, telnyxRequest, telnyxVoice, type TelnyxAccount } from './telnyx';
import { getTwilioAccount, TwilioError, twilioRequestAs, xmlEscape, type TwilioAccount } from './twilio';
import { phoneProvider } from './phone';

export type LineKind = 'twilio' | 'telnyx';

export interface PlaceCall {
  to: string;
  url: string;
  statusUrl: string;
  amdUrl: string;
  ringSec: number;
  limitSec: number;
}

/** A failure placing or steering a call, the same for both services. */
export interface LineFailure {
  timedOut: boolean;
  /** one of the skip reasons (invalid_phone, region_not_enabled, ...) when retrying cannot help */
  permanent?: string;
  message: string;
}

export interface CallLine {
  kind: LineKind;
  /** what a SendResult names: "twilio", "telnyx" or "mock" */
  provider: string;
  fromNumber: string;
  /** Places the call; the provider's call id when it gave one. Throws; see failure(). */
  place(ctx: Ctx, p: PlaceCall): Promise<string | undefined>;
  /** Hangs up a live call. `accountSid` is the one the call's own webhook named (Telnyx). */
  hangup(ctx: Ctx, sid: string, accountSid?: string): Promise<void>;
  /** Replaces what a live call is doing with these verbs (no <Response> around them). */
  replace(ctx: Ctx, sid: string, verbs: string, accountSid?: string): Promise<void>;
  /** The call id when `sid` is one of this service's, else undefined. */
  sid(value: string | null | undefined): string | undefined;
}

// Twilio error codes that describe the number or the account's calling permissions. Retrying cannot fix them.
const PERMANENT_TWILIO_CALL_ERRORS: Record<number, string> = {
  21211: 'invalid_phone',
  21214: 'unreachable_number',
  21215: 'region_not_enabled',
  21216: 'number_blocked',
  21217: 'invalid_phone',
  21219: 'number_not_verified',
};

// The same for Telnyx (Telnyx's API error list): a number it cannot read, and a TeXML Application with no
// Outbound Voice Profile, which refuses every call until the owner assigns one.
const PERMANENT_TELNYX_CALL_ERRORS: Record<string, string> = {
  '10002': 'invalid_phone',
  '10016': 'invalid_phone',
  D7: 'no_voice_profile',
  D38: 'no_voice_profile',
};

/** What went wrong, in the shared form; null for anything that is not a provider error (a bug: rethrow it). */
export function lineFailure(err: unknown): LineFailure | null {
  if (err instanceof TwilioError) {
    const permanent = err.code !== null ? PERMANENT_TWILIO_CALL_ERRORS[err.code] : undefined;
    return { timedOut: err.timedOut, message: err.message, ...(permanent ? { permanent } : {}) };
  }
  if (err instanceof TelnyxError) {
    const permanent = err.code !== null ? PERMANENT_TELNYX_CALL_ERRORS[err.code] : undefined;
    return { timedOut: err.timedOut, message: err.message, ...(permanent ? { permanent } : {}) };
  }
  return null;
}

const TWILIO_CALL_SID = /^CA[0-9A-Za-z]{4,64}$/;

export function twilioLine(account: TwilioAccount): CallLine {
  return {
    kind: 'twilio',
    provider: account.provider,
    fromNumber: account.fromNumber,
    async place(ctx, p) {
      const created = await twilioRequestAs(ctx, account, 'POST', '/Calls.json', {
        To: p.to,
        From: account.fromNumber,
        Url: p.url,
        Method: 'POST',
        StatusCallback: p.statusUrl,
        StatusCallbackMethod: 'POST',
        StatusCallbackEvent: 'completed',
        Timeout: String(p.ringSec),
        TimeLimit: String(p.limitSec),
        MachineDetection: 'DetectMessageEnd',
        AsyncAmd: 'true',
        AsyncAmdStatusCallback: p.amdUrl,
        AsyncAmdStatusCallbackMethod: 'POST',
      });
      return typeof created?.sid === 'string' && TWILIO_CALL_SID.test(created.sid) ? created.sid : undefined;
    },
    async hangup(ctx, sid) {
      await twilioRequestAs(ctx, account, 'POST', `/Calls/${sid}.json`, { Status: 'completed' });
    },
    async replace(ctx, sid, verbs) {
      await twilioRequestAs(ctx, account, 'POST', `/Calls/${sid}.json`, { Twiml: `<Response>${verbs}</Response>` });
    },
    sid: (value) => (typeof value === 'string' && TWILIO_CALL_SID.test(value) ? value : undefined),
  };
}

export function telnyxLine(account: TelnyxAccount): CallLine {
  const callPath = async (ctx: Ctx, sid: string, given?: string): Promise<string> => {
    // The account id the call's own (signed) webhook named, else the configured or looked up one.
    const accountSid = given ?? (await telnyxAccountSid(ctx, account));
    return `/texml/Accounts/${encodeURIComponent(accountSid)}/Calls/${encodeURIComponent(sid)}`;
  };
  return {
    kind: 'telnyx',
    provider: account.provider,
    fromNumber: account.fromNumber,
    async place(ctx, p) {
      const accountSid = await telnyxAccountSid(ctx, account);
      // https://developers.telnyx.com/api-reference/texml-rest-commands/initiate-an-outbound-call
      const created = await telnyxRequest(ctx, account, 'POST', `/texml/Accounts/${encodeURIComponent(accountSid)}/Calls`, {
        json: {
          ApplicationSid: account.applicationId,
          To: p.to,
          From: account.fromNumber,
          Url: p.url,
          UrlMethod: 'POST',
          StatusCallback: p.statusUrl,
          StatusCallbackMethod: 'POST',
          StatusCallbackEvent: 'completed',
          Timeout: p.ringSec,
          TimeLimit: p.limitSec,
          MachineDetection: 'DetectMessageEnd',
          AsyncAmd: true,
          AsyncAmdStatusCallback: p.amdUrl,
          AsyncAmdStatusCallbackMethod: 'POST',
        },
      });
      // The documented answer has from, to and status; the call id (call_sid or sid) is taken when it is there.
      const sid = [created?.call_sid, created?.sid, created?.data?.call_sid].find((v) => typeof v === 'string' && TELNYX_CALL_SID.test(v));
      return sid;
    },
    async hangup(ctx, sid, accountSid) {
      await telnyxRequest(ctx, account, 'POST', await callPath(ctx, sid, accountSid), { form: { Status: 'completed' } });
    },
    async replace(ctx, sid, verbs, accountSid) {
      await telnyxRequest(ctx, account, 'POST', await callPath(ctx, sid, accountSid), { form: { Texml: `<?xml version="1.0" encoding="UTF-8"?><Response>${verbs}</Response>` } });
    },
    sid: (value) => (typeof value === 'string' && TELNYX_CALL_SID.test(value) ? value : undefined),
  };
}

/** The line of one service, when it is set up for calls (a number to call from; for Telnyx also the application and key). */
export async function callLineOf(ctx: Ctx, kind: LineKind): Promise<CallLine | null> {
  if (kind === 'telnyx') {
    const account = await getTelnyxAccount(ctx);
    return account && telnyxFeaturesOf(account).calls ? telnyxLine(account) : null;
  }
  const account = await getTwilioAccount(ctx);
  return account && account.fromNumber ? twilioLine(account) : null;
}

/** The line of the service in use. */
export async function activeCallLine(ctx: Ctx): Promise<CallLine | null> {
  return callLineOf(ctx, await phoneProvider(ctx));
}

// ───────────────────────── markup ─────────────────────────

export interface Speech {
  voice: string;
  language: string;
  /** absent: Twilio (every call record from before Telnyx) */
  line?: LineKind;
}

export function sayVerb(text: string, s: Speech): string {
  const voice = s.line === 'telnyx' ? telnyxVoice(s.voice) : s.voice;
  // Provider voices ("Polly.…", "Google.…") carry their own language. The basic voices need one.
  const language = voice.includes('.') ? '' : ` language="${xmlEscape(s.language)}"`;
  return `<Say voice="${xmlEscape(voice)}"${language}>${xmlEscape(text)}</Say>`;
}

/** Listen for speech or one key while `inner` plays; the answer is posted to `action`. */
export function gatherVerb(action: string, inner: string, s: Speech): string {
  const a = xmlEscape(action);
  const language = xmlEscape(s.language);
  if (s.line === 'telnyx') {
    // https://developers.telnyx.com/docs/voice/programmable-voice/texml-verbs/gather
    return `<Gather input="speech dtmf" action="${a}" speechTimeout="2" timeout="6" numDigits="1" language="${language}" hints="yes, no, reschedule, cancel, confirm">${inner}</Gather>`;
  }
  return (
    `<Gather input="speech dtmf" action="${a}" method="POST" speechTimeout="auto" timeout="6" numDigits="1"` +
    ` actionOnEmptyResult="true" language="${language}" hints="yes, no, reschedule, cancel, confirm">` +
    `${inner}</Gather>`
  );
}
