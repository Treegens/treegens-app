/**
 * Provider webhooks. These are posts from Twilio's and Telnyx's servers, not from a browser: they carry no
 * Origin and no X-Requested-With header, so the CSRF check of the browser-facing routes must not be
 * applied here. What proves a request is genuine is its signature, which the handlers verify themselves
 * (403 when it is missing or wrong): Twilio's X-Twilio-Signature over the public URL, Telnyx's Ed25519
 * telnyx-signature-ed25519 over the timestamp and the raw body.
 */
import { registerBookingJobHandlers } from '../lib/booking';
import { HttpError, route, type Route } from '../lib/http';
import { handleInboundSms, handleSmsStatus, handleTelnyxSms, handleTelnyxSmsStatus } from '../lib/sms';
import { handleInboundCall, handleVoiceWebhook } from '../lib/voice';

// A call can end with a queued message being sent straight away: the job runner needs its handlers.
registerBookingJobHandlers();

type VoiceStep = 'start' | 'turn' | 'status' | 'amd';
const VOICE_STEPS: readonly string[] = ['start', 'turn', 'status', 'amd'];

export const routes: Route[] = [
  route('POST', '/twilio/voice/:step', async ({ ctx, req, params }) => {
    if (!VOICE_STEPS.includes(params.step)) throw new HttpError(404, 'not_found', 'Not found.');
    return handleVoiceWebhook(ctx, req, params.step as VoiceStep);
  }),

  route('POST', '/twilio/sms', async ({ ctx, req }) => handleInboundSms(ctx, req)),

  // What became of a text we sent: Twilio reports it here after the carrier has had its say.
  route('POST', '/twilio/sms/status', async ({ ctx, req }) => handleSmsStatus(ctx, req)),

  // Telnyx (TeXML for calls, the Messaging API v2 for texts). "inbound" is the TeXML Application's voice URL:
  // someone calling our number. The reminder calls name their own start, turn, amd and status addresses.
  route('POST', '/telnyx/voice/:step', async ({ ctx, req, params }) => {
    if (params.step === 'inbound') return handleInboundCall(ctx, req);
    if (!VOICE_STEPS.includes(params.step)) throw new HttpError(404, 'not_found', 'Not found.');
    return handleVoiceWebhook(ctx, req, params.step as VoiceStep, 'telnyx');
  }),

  route('POST', '/telnyx/sms', async ({ ctx, req }) => handleTelnyxSms(ctx, req)),

  route('POST', '/telnyx/sms/status', async ({ ctx, req }) => handleTelnyxSmsStatus(ctx, req)),
];
