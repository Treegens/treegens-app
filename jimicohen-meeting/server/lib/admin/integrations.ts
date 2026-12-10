/**
 * Integrations as the dashboard sees them: what is connected (never the credentials
 * themselves), saving credentials, and the "send a test" actions.
 *
 * Credentials come from two places: what the owner saved here (sealed in storage) and, on top
 * of that, values set in the deployment's environment. Saving always starts from what is
 * stored, never from the merged view, so an environment value is never copied into storage.
 */
import Anthropic from '@anthropic-ai/sdk';
import type {
  Booking,
  Host,
  IntegrationTestResponse,
  IntegrationsStatus,
  PhoneProvider,
  Secrets,
  SendResult,
  SiteSettings,
} from '../../../shared/types';
import { randomId } from '../crypto';
import { apiBaseUrl, isDefaultAccount, type Ctx } from '../ctx';
import { renderEmailHtml, renderEmailText, resolveEmailProvider, sendEmail } from '../email';
import { GoogleApiError, GoogleAuthError, googleFreeBusy, googleRedirectUri } from '../google';
import { accountsOf, findAccount, type AccountRef } from '../googleAccounts';
import { getHost, getSecrets, getSite, getStoredSecrets, listHosts, saveSecrets, updateSite } from '../repo';
import { sendSms } from '../sms';
import { firstName } from '../templates';
import { phoneFeatures, phoneProvider } from '../phone';
import { getTelnyxAccount, isTelnyxAccountSid, publicKeyFrom, telnyxFeaturesOf } from '../telnyx';
import { getTwilioAccount, normalizePhone } from '../twilio';
import { FieldErrors, isEmail, isPlainObject, requireObject } from '../validate';
import { anthropicClient, askModel, DEFAULT_MODEL, MODEL_DEADLINE_SLACK_MS, MODEL_TIMEOUT_MS, modelRequest, parseModelMove, startReminderCall } from '../voice';
import { type Bag, given } from './fields';
import { MODEL_ID_PATTERN } from './site';
import { maskMiddle, ownerOf } from './view';

const DAY_MS = 86_400_000;
const GOOGLE_CLIENT_SUFFIX = '.apps.googleusercontent.com';
/** The key test may wait longer than a call does: it reports how long the answer took instead of hiding it. */
const KEY_TEST_TIMEOUT_MS = 15_000;

/** Which values are set in the deployment's environment and therefore win over anything saved here. */
export interface EnvironmentFlags {
  google: { clientId: boolean; clientSecret: boolean };
  twilio: { accountSid: boolean; authToken: boolean; fromNumber: boolean };
  telnyx: { apiKey: boolean; applicationId: boolean; fromNumber: boolean; publicKey: boolean; messagingProfileId: boolean; smsEnabled: boolean };
  anthropic: { apiKey: boolean };
  resend: { apiKey: boolean };
}

export type IntegrationsView = IntegrationsStatus & { environment: EnvironmentFlags };

function isSet(value: unknown): boolean {
  return typeof value === 'string' && value.trim() !== '';
}

export function environmentFlags(ctx: Ctx): EnvironmentFlags {
  const o = ctx.env.overrides ?? {};
  return {
    google: { clientId: isSet(o.googleClientId), clientSecret: isSet(o.googleClientSecret) },
    twilio: { accountSid: isSet(o.twilioAccountSid), authToken: isSet(o.twilioAuthToken), fromNumber: isSet(o.twilioFromNumber) },
    telnyx: {
      apiKey: isSet(o.telnyxApiKey),
      applicationId: isSet(o.telnyxApplicationId),
      fromNumber: isSet(o.telnyxFromNumber),
      publicKey: isSet(o.telnyxPublicKey),
      messagingProfileId: isSet(o.telnyxMessagingProfileId),
      smsEnabled: isSet(o.telnyxSmsEnabled),
    },
    anthropic: { apiKey: isSet(o.anthropicApiKey) },
    resend: { apiKey: isSet(o.resendApiKey) },
  };
}

/** "1234….apps.googleusercontent.com": recognisable, not usable. */
function maskClientId(clientId: string): string {
  if (clientId.endsWith(GOOGLE_CLIENT_SUFFIX) && clientId.length > GOOGLE_CLIENT_SUFFIX.length + 4) return `${clientId.slice(0, 4)}…${GOOGLE_CLIENT_SUFFIX}`;
  return maskMiddle(clientId);
}

/** GET /admin/integrations. Booleans, addresses the owner chose and masked identifiers only. */
export async function integrationsStatus(ctx: Ctx, known?: { site?: SiteSettings; hosts?: Host[] }): Promise<IntegrationsView> {
  const site = known?.site ?? (await getSite(ctx));
  const hosts = known?.hosts ?? (await listHosts(ctx));
  const [secrets, twilio, telnyx, resolved] = await Promise.all([getSecrets(ctx), getTwilioAccount(ctx), getTelnyxAccount(ctx), resolveEmailProvider(ctx)]);
  const owner = ownerOf(hosts, site);

  const google: IntegrationsStatus['google'] = {
    configured: isSet(secrets.google?.clientId) && isSet(secrets.google?.clientSecret),
    redirectUri: googleRedirectUri(ctx),
    ownerConnected: !!owner?.google,
  };
  if (isSet(secrets.google?.clientId)) google.clientIdMasked = maskClientId(secrets.google!.clientId);
  if (owner?.google) google.ownerEmail = owner.google.email;

  // Texts go out with a number or a Messaging Service. A call needs a number of its own (see twilioFeatures).
  const twilioStatus: IntegrationsStatus['twilio'] = {
    configured: !!twilio && (isSet(twilio.fromNumber) || isSet(twilio.messagingServiceSid)),
    calls: !!twilio && isSet(twilio.fromNumber),
  };
  if (twilio) {
    twilioStatus.accountSidMasked = maskMiddle(twilio.accountSid);
    if (isSet(twilio.fromNumber)) twilioStatus.fromNumber = twilio.fromNumber;
    if (isSet(twilio.messagingServiceSid)) twilioStatus.messagingServiceSid = twilio.messagingServiceSid;
  }

  // Telnyx: texts need the key and a number; calls also the TeXML Application and the public key (telnyx.ts).
  const telnyxCan = telnyxFeaturesOf(telnyx);
  const telnyxStatus: NonNullable<IntegrationsStatus['telnyx']> = { configured: telnyxCan.sms, calls: telnyxCan.calls };
  if (telnyx) {
    telnyxStatus.apiKeyMasked = maskMiddle(telnyx.apiKey);
    if (isSet(telnyx.applicationId)) telnyxStatus.applicationId = telnyx.applicationId;
    if (isSet(telnyx.fromNumber)) telnyxStatus.fromNumber = telnyx.fromNumber;
    if (isSet(telnyx.messagingProfileId)) telnyxStatus.messagingProfileId = telnyx.messagingProfileId;
    if (isSet(telnyx.accountSid)) telnyxStatus.accountSid = telnyx.accountSid;
    telnyxStatus.smsEnabled = telnyx.smsEnabled === true;
  }
  // The public key is not a secret: it is shown so the owner can compare it with the portal's.
  if (isSet(secrets.telnyx?.publicKey)) telnyxStatus.publicKey = secrets.telnyx!.publicKey;
  const provider: PhoneProvider = secrets.phone?.provider === 'telnyx' ? 'telnyx' : 'twilio';
  const phone: NonNullable<IntegrationsStatus['phone']> =
    provider === 'telnyx'
      ? { provider, configured: telnyxStatus.configured, calls: telnyxStatus.calls, ...(telnyxStatus.fromNumber ? { fromNumber: telnyxStatus.fromNumber } : {}) }
      : { provider, configured: twilioStatus.configured, calls: twilioStatus.calls === true, ...(twilioStatus.fromNumber ? { fromNumber: twilioStatus.fromNumber } : {}) };

  // Gmail sends through the owner's Google connection. While that connection cannot be used
  // (the keys are gone, or Google wants a new sign-in) nothing goes out, and the dashboard has
  // to say so instead of "Sending from Gmail". This is a view for the screens only: the sender
  // itself keeps trying, so queued messages are retried and not dropped as "not configured".
  const gmailGranted = owner?.google?.gmailSend === true;
  const gmailProblem: IntegrationsStatus['email']['gmailProblem'] = !gmailGranted ? undefined : !google.configured ? 'keys_missing' : owner?.google?.status !== 'ok' ? 'needs_reconnect' : undefined;
  const gmailDown = resolved === 'gmail' && gmailProblem !== undefined;
  const email: IntegrationsStatus['email'] = {
    setting: site.email?.provider ?? 'auto',
    resolved: gmailDown ? 'none' : resolved,
    resendConfigured: isSet(secrets.resend?.apiKey),
    gmailAvailable: gmailGranted && gmailProblem === undefined,
    fromEmail: site.email?.fromEmail ?? '',
  };
  if (gmailDown) email.gmailProblem = gmailProblem;

  return {
    baseUrl: ctx.env.publicBaseUrl,
    apiBaseUrl: apiBaseUrl(ctx),
    ...(isDefaultAccount(ctx) ? {} : { platform: { google: !!ctx.env.overrides?.googleClientId, email: !!ctx.env.overrides?.resendApiKey && !!ctx.env.platformFromEmail } }),
    google,
    twilio: twilioStatus,
    telnyx: telnyxStatus,
    phone,
    anthropic: { configured: isSet(secrets.anthropic?.apiKey), model: site.assistant?.model || DEFAULT_MODEL },
    email,
    environment: environmentFlags(ctx),
  };
}

// ───────────────────────── saving credentials ─────────────────────────

interface SecretRule {
  group: 'google' | 'twilio' | 'telnyx' | 'anthropic' | 'resend';
  key: string;
  test: (value: string) => boolean;
  message: string;
}

const NO_SPACES = /^[\x21-\x7E]+$/;

const SECRET_RULES: SecretRule[] = [
  {
    group: 'google',
    key: 'clientId',
    test: (v) => v.length <= 200 && NO_SPACES.test(v) && v.endsWith(GOOGLE_CLIENT_SUFFIX) && v.length > GOOGLE_CLIENT_SUFFIX.length,
    message: 'This does not look like a Google client ID. It should end with .apps.googleusercontent.com',
  },
  { group: 'google', key: 'clientSecret', test: (v) => v.length >= 8 && v.length <= 200 && NO_SPACES.test(v), message: 'This does not look like a Google client secret. Copy it again from Google Cloud.' },
  { group: 'twilio', key: 'accountSid', test: (v) => /^AC[0-9a-zA-Z]{32}$/.test(v), message: 'An Account SID starts with AC and has 34 characters.' },
  { group: 'twilio', key: 'authToken', test: (v) => v.length >= 16 && v.length <= 128 && NO_SPACES.test(v), message: 'This does not look like a Twilio auth token. Copy it again from the Twilio Console.' },
  { group: 'twilio', key: 'fromNumber', test: (v) => /^\+[1-9]\d{6,14}$/.test(v), message: 'Use the international format for your Twilio number, for example +14155550123.' },
  { group: 'twilio', key: 'messagingServiceSid', test: (v) => /^MG[0-9a-zA-Z]{32}$/.test(v), message: 'A Messaging Service SID starts with MG and has 34 characters.' },
  { group: 'telnyx', key: 'apiKey', test: (v) => v.length >= 20 && v.length <= 300 && NO_SPACES.test(v), message: 'This does not look like a Telnyx API key. Copy it again from the Telnyx portal, under API Keys.' },
  { group: 'telnyx', key: 'applicationId', test: (v) => /^\d{6,30}$/.test(v), message: 'A TeXML Application ID is a long number. Copy it from the application in the Telnyx portal.' },
  { group: 'telnyx', key: 'fromNumber', test: (v) => /^\+[1-9]\d{6,14}$/.test(v), message: 'Use the international format for your Telnyx number, for example +14155550123.' },
  { group: 'telnyx', key: 'publicKey', test: (v) => publicKeyFrom(v) !== null, message: 'This does not look like a Telnyx public key. Copy it again from the Telnyx portal, under Keys and Credentials, Public Key.' },
  { group: 'telnyx', key: 'messagingProfileId', test: (v) => isTelnyxAccountSid(v), message: 'A Messaging Profile ID looks like 0f512bda-ae1e-4597-8e11-e5f5686b97d3. Copy it from the profile in the Telnyx portal.' },
  { group: 'telnyx', key: 'accountSid', test: (v) => isTelnyxAccountSid(v), message: 'An account ID looks like 6a9a7976-012e-45d2-9258-6f5dc68d861e.' },
  { group: 'anthropic', key: 'apiKey', test: (v) => v.startsWith('sk-ant-') && v.length >= 20 && v.length <= 300 && NO_SPACES.test(v), message: 'An Anthropic API key starts with sk-ant-. Copy it again from the Claude Console.' },
  { group: 'resend', key: 'apiKey', test: (v) => v.length >= 8 && v.length <= 200 && NO_SPACES.test(v), message: 'This does not look like a Resend API key. Copy it again from Resend.' },
];

/**
 * PUT /admin/integrations. Only the keys that were sent change: a value replaces what is
 * stored, an empty string clears it, a missing key (or undefined) leaves it alone.
 * `anthropic.model` is accepted too and saved with the assistant settings.
 */
export async function updateIntegrations(ctx: Ctx, body: unknown): Promise<IntegrationsView> {
  const update = requireObject(body);
  const errors = new FieldErrors();
  const changes: { rule: SecretRule; value: string }[] = [];

  for (const rule of SECRET_RULES) {
    if (!given(update, rule.group)) continue;
    const group = update[rule.group];
    if (!isPlainObject(group)) {
      errors.add(rule.group, 'These settings are not readable.');
      continue;
    }
    if (!given(group, rule.key)) continue;
    const raw = group[rule.key];
    if (typeof raw !== 'string') {
      errors.add(`${rule.group}.${rule.key}`, rule.message);
      continue;
    }
    // Phone numbers are often pasted with spaces or dashes. Everything else is taken as typed.
    const value = rule.key === 'fromNumber' ? raw.replace(/[\s().-]/g, '') : raw.trim();
    if (value !== '' && !rule.test(value)) errors.add(`${rule.group}.${rule.key}`, rule.message);
    else changes.push({ rule, value });
  }

  let provider: PhoneProvider | undefined;
  if (given(update, 'phone')) {
    const phone = update.phone;
    if (!isPlainObject(phone) || (phone.provider !== 'twilio' && phone.provider !== 'telnyx')) errors.add('phone.provider', 'Choose Twilio or Telnyx.');
    else if (isSet(ctx.env.overrides?.telnyxApiKey)) errors.add('phone.provider', 'Telnyx is chosen in your deployment settings (TELNYX_API_KEY). Remove it there to use Twilio.');
    else provider = phone.provider;
  }
  // Texts through Telnyx: on or off (off until 10DLC approval). TELNYX_SMS_ENABLED, when set, decides instead.
  let smsEnabled: boolean | undefined;
  if (isPlainObject(update.telnyx) && given(update.telnyx, 'smsEnabled')) {
    if (typeof update.telnyx.smsEnabled !== 'boolean') errors.add('telnyx.smsEnabled', 'Choose on or off.');
    else if (ctx.env.overrides?.telnyxSmsEnabled !== undefined) errors.add('telnyx.smsEnabled', 'Set in your deployment settings (TELNYX_SMS_ENABLED).');
    else smsEnabled = update.telnyx.smsEnabled;
  }

  let model: string | undefined;
  const anthropic: Bag | null = isPlainObject(update.anthropic) ? update.anthropic : null;
  if (anthropic && given(anthropic, 'model')) {
    const raw = typeof anthropic.model === 'string' ? anthropic.model.trim() : '';
    if (MODEL_ID_PATTERN.test(raw)) model = raw;
    else errors.add('anthropic.model', 'That does not look like a model ID.');
  }
  errors.throwIfAny();

  if (changes.length > 0 || provider !== undefined || smsEnabled !== undefined) {
    // What the owner saved, without environment values on top: those must never end up in storage.
    const stored = await getStoredSecrets(ctx);
    const next: Secrets = {
      google: { clientId: stored.google?.clientId ?? '', clientSecret: stored.google?.clientSecret ?? '' },
      twilio: {
        accountSid: stored.twilio?.accountSid ?? '',
        authToken: stored.twilio?.authToken ?? '',
        fromNumber: stored.twilio?.fromNumber ?? '',
        messagingServiceSid: stored.twilio?.messagingServiceSid ?? '',
      },
      telnyx: {
        apiKey: stored.telnyx?.apiKey ?? '',
        applicationId: stored.telnyx?.applicationId ?? '',
        fromNumber: stored.telnyx?.fromNumber ?? '',
        publicKey: stored.telnyx?.publicKey ?? '',
        messagingProfileId: stored.telnyx?.messagingProfileId ?? '',
        accountSid: stored.telnyx?.accountSid ?? '',
        ...((smsEnabled ?? stored.telnyx?.smsEnabled) === true ? { smsEnabled: true } : {}),
      },
      // Only one phone service is in use at a time.
      ...((provider ?? stored.phone?.provider) === 'telnyx' ? { phone: { provider: 'telnyx' as const } } : {}),
      anthropic: { apiKey: stored.anthropic?.apiKey ?? '' },
      resend: { apiKey: stored.resend?.apiKey ?? '' },
    };
    for (const { rule, value } of changes) (next[rule.group] as Record<string, string>)[rule.key] = value;
    // saveSecrets drops groups that ended up completely empty.
    await saveSecrets(ctx, next);
  }
  if (model !== undefined) {
    const site = await getSite(ctx);
    // A compare-and-swap, so a Design or brand save made at the same moment is not lost.
    if (site.assistant.model !== model) await updateSite(ctx, (fresh) => ({ ...fresh, assistant: { ...fresh.assistant, model } }));
  }
  return integrationsStatus(ctx);
}

// ───────────────────────── tests ─────────────────────────

const TEST_CHANNELS = ['email', 'sms', 'call', 'google', 'anthropic'] as const;
export type TestChannel = (typeof TEST_CHANNELS)[number];

export function parseTestChannel(value: unknown): TestChannel | null {
  return (TEST_CHANNELS as readonly unknown[]).includes(value) ? (value as TestChannel) : null;
}

const SKIP_REASONS: Record<string, string> = {
  email_not_configured: 'No email provider is set up yet. Add a Resend key and a from address, or allow sending from Gmail.',
  invalid_recipient: 'That email address does not look right.',
  sms_not_configured: 'Twilio is not set up yet. Save your Twilio details first.',
  calls_not_configured: 'Reminder calls need a Twilio phone number. Add one first.',
  no_callback_number:
    'Reminder calls need a callback number first: every call ends by saying a number people can call back on, and it cannot be your Twilio number. Add it in Settings, under AI assistant.',
  invalid_phone: 'That phone number does not look right. Use the international format, for example +14155550123.',
  unsupported_number: 'That kind of number cannot be used for tests. Try a normal mobile number.',
  recipient_opted_out: 'That number has opted out of texts. Text START to your Twilio number from it, then try again.',
  opted_out: 'That number has asked not to be called.',
  region_not_enabled: 'Your Twilio account is not allowed to reach that country yet. Enable it under Geo permissions in Twilio.',
  number_not_verified: 'This is a Twilio trial account, which can only reach numbers you have verified in Twilio.',
  number_blocked: 'Twilio refuses to call that number.',
  unreachable_number: 'Twilio could not reach that number.',
  not_a_mobile_number: 'That number cannot receive texts. Try a mobile number.',
  no_public_url: 'Calls need a public https address for this site. Set PUBLIC_BASE_URL in the deployment.',
};

/**
 * The same reasons for an account on Telnyx: "Twilio" becomes "Telnyx", and the few that are about how each
 * service is set up say where to look in Telnyx's portal instead.
 */
const TELNYX_SKIP_REASONS: Record<string, string> = {
  calls_not_configured: 'Reminder calls through Telnyx need the API key, your Telnyx number, the TeXML Application ID and the public key. Add the ones that are missing first.',
  recipient_opted_out: 'That number has opted out of texts. Text START to your Telnyx number from it, then try again.',
  region_not_enabled: 'Your Telnyx Messaging Profile is not allowed to reach that country yet. Add it to the allowed destinations of the profile in the Telnyx portal.',
  number_blocked: 'Telnyx refuses to call that number.',
  unreachable_number: 'Telnyx could not reach that number.',
  sms_switched_off: 'Texts through Telnyx are switched off until your number is approved for texting (10DLC). Switch them on in this card once it is.',
  outside_us_canada: 'Telnyx calls and texts only go to numbers in the US and Canada. Try a US or Canadian number.',
  no_voice_profile: 'Telnyx refused the call: the TeXML Application has no Outbound Voice Profile. Assign one in the Telnyx portal, under Voice, Outbound Voice Profiles, then try again.',
};

function skipReason(skipped: string, provider: PhoneProvider): string | undefined {
  if (provider === 'telnyx') return TELNYX_SKIP_REASONS[skipped] ?? SKIP_REASONS[skipped]?.replace(/\bTwilio\b/g, 'Telnyx');
  return SKIP_REASONS[skipped];
}

function problem(result: SendResult, fallback: string, provider: PhoneProvider = 'twilio'): string {
  const reason = result.skipped ? skipReason(result.skipped, provider) : undefined;
  if (reason) return reason;
  const detail = (result.error ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
  return detail ? `${fallback} ${detail}` : fallback;
}

function providerName(provider: string): string {
  if (provider === 'resend') return 'Resend';
  if (provider === 'gmail') return 'Gmail';
  if (provider === 'mock') return 'the local test outbox';
  return provider;
}

async function testEmail(ctx: Ctx, site: SiteSettings, owner: Host | null, to: unknown): Promise<IntegrationTestResponse> {
  const typed = typeof to === 'string' ? to.trim() : '';
  if (typed !== '' && !isEmail(typed)) return { ok: false, detail: 'That email address does not look right.' };
  // Without an address the test goes to the owner: the reply-to address, their own, or their Google account.
  let recipient = typed || [site.email?.replyTo, owner?.email, owner?.google?.email].find((address) => isEmail(address));
  // An account sending through the platform's sender (anything but its own Gmail) tests to the address it
  // signed up with and nowhere else: otherwise this button writes to strangers from the platform's address.
  if (!isDefaultAccount(ctx) && (await resolveEmailProvider(ctx)) !== 'gmail') {
    const registered = (ctx.account?.email ?? '').trim();
    if (!isEmail(registered)) return { ok: false, detail: 'The test email could not be sent.' };
    if (typed !== '' && typed.toLowerCase() !== registered.toLowerCase()) {
      return { ok: false, detail: `A test email can only go to the address you signed up with, ${registered}.` };
    }
    recipient = registered;
  }
  if (!recipient) return { ok: false, detail: 'Enter an email address to send the test to.' };

  const siteName = site.profile?.name || 'your booking page';
  const content = {
    heading: 'Email is working',
    paragraphs: [
      `This is a test from the booking page of ${siteName}.`,
      'Confirmations, reminders and updates about meetings will arrive from this address.',
    ],
    footer: 'You asked for this test from the Integrations page of your dashboard.',
  };
  const result = await sendEmail(ctx, {
    to: recipient,
    subject: `Test email from ${siteName}`,
    text: renderEmailText(content),
    html: renderEmailHtml({ site, preheader: 'Your booking page can send email.', ...content }),
  });
  if (result.ok) return { ok: true, detail: `Test email sent to ${recipient} through ${providerName(result.provider)}. It can take a minute to arrive.` };
  return { ok: false, detail: problem(result, 'The test email was not sent.') };
}

async function testSms(ctx: Ctx, site: SiteSettings, to: unknown): Promise<IntegrationTestResponse> {
  const provider = await phoneProvider(ctx);
  if (!(await phoneFeatures(ctx)).sms) return { ok: false, detail: skipReason('sms_not_configured', provider)! };
  const number = typeof to === 'string' ? normalizePhone(to) : null;
  if (!number) return { ok: false, detail: 'Enter a mobile number in the international format, for example +14155550123.' };
  const result = await sendSms(ctx, { to: number, body: `Test from the booking page of ${site.profile?.name || 'your site'}: texts are working.` });
  if (result.ok) return { ok: true, detail: provider === 'telnyx' ? `Test text sent to ${number} through Telnyx.` : `Test text sent to ${number}.` };
  return { ok: false, detail: problem(result, 'The test text was not sent.', provider) };
}

/** A booking that exists only for the length of a test call. It is never stored. */
function sampleBooking(ctx: Ctx, site: SiteSettings, owner: Host | null, to: string): Booking {
  const now = ctx.now();
  const start = new Date(now.getTime() + DAY_MS);
  const iso = now.toISOString();
  return {
    id: randomId('test'),
    eventTypeId: 'test',
    eventSlug: 'test',
    eventTitle: 'Test meeting',
    kind: 'solo',
    hostIds: owner ? [owner.id] : [],
    start: start.toISOString(),
    end: new Date(start.getTime() + 30 * 60_000).toISOString(),
    durationMin: 30,
    status: 'confirmed',
    invitee: { name: owner?.name || site.profile?.name || 'there', email: owner?.email || 'test@example.com', phone: to, timezone: owner?.timezone || 'UTC' },
    guests: [],
    answers: [],
    location: { type: 'google_meet', label: 'Google Meet' },
    consent: { sms: false, call: true, at: iso, text: 'Test call requested from the dashboard.' },
    google: null,
    attendance: {},
    cancellation: null,
    rescheduledFromStart: null,
    rescheduleCount: 0,
    source: 'admin',
    timeline: [],
    createdAt: iso,
    updatedAt: iso,
  };
}

async function testCall(ctx: Ctx, site: SiteSettings, owner: Host | null, to: unknown): Promise<IntegrationTestResponse> {
  const provider = await phoneProvider(ctx);
  if (!(await phoneFeatures(ctx)).calls) return { ok: false, detail: skipReason('calls_not_configured', provider)! };
  const number = typeof to === 'string' ? normalizePhone(to) : null;
  if (!number) return { ok: false, detail: 'Enter a phone number in the international format, for example +14155550123.' };
  const result = await startReminderCall(ctx, { booking: sampleBooking(ctx, site, owner, number), purpose: 'test', to: number });
  const through = provider === 'telnyx' ? ' through Telnyx' : '';
  if (result.ok) return { ok: true, detail: `Calling ${number} now${through}. ${site.assistant?.name || 'Your assistant'} will say it is a test call, and nothing will be changed.` };
  return { ok: false, detail: problem(result, 'The test call could not be placed.', provider) };
}

function blocksText(count: number): string {
  return count === 1 ? '1 busy block' : `${count} busy blocks`;
}

/** Reads the next 7 days of one account. Both error classes only carry sentences written in google.ts. */
async function readAccount(ctx: Ctx, ref: AccountRef): Promise<{ ok: true; blocks: number } | { ok: false; reconnect: boolean; message: string }> {
  if (ref.account.status === 'needs_reconnect') return { ok: false, reconnect: true, message: 'needs to be reconnected' };
  const now = ctx.now().getTime();
  try {
    return { ok: true, blocks: (await googleFreeBusy(ctx, ref, { start: now, end: now + 7 * DAY_MS })).length };
  } catch (err) {
    if (err instanceof GoogleAuthError) return { ok: false, reconnect: true, message: err.message };
    if (err instanceof GoogleApiError) return { ok: false, reconnect: false, message: err.message };
    throw err;
  }
}

/** One account (`accountId`), or every account of the host with a line for each. */
async function testGoogle(ctx: Ctx, host: Host | null, isOwner: boolean, accountId?: string): Promise<IntegrationTestResponse> {
  if (!host) return { ok: false, detail: 'That person is no longer on the team.' };
  const calendar = isOwner ? 'Your Google Calendar' : `${firstName(host.name) || 'Their'}'s Google Calendar`;
  let refs = accountsOf(host);
  if (accountId) {
    const one = findAccount(host, { id: accountId });
    if (!one) return { ok: false, detail: 'That Google account is not connected any more. Reload the page.' };
    refs = [one];
  }
  if (refs.length === 0) return { ok: false, detail: `${calendar} is not connected yet.` };
  if (refs.length === 1 && !accountId && refs[0].main) {
    // The one account there is: said as before.
    const [ref] = refs;
    const read = await readAccount(ctx, ref);
    if (read.ok) return { ok: true, detail: `Connected as ${ref.account.email}. Found ${blocksText(read.blocks)} in the next 7 days.` };
    if (ref.account.status === 'needs_reconnect') return { ok: false, detail: `${calendar} needs to be reconnected. Google asked for a new sign-in.` };
    return { ok: false, detail: read.message };
  }
  const reads = await Promise.all(refs.map(async (ref) => ({ ref, read: await readAccount(ctx, ref) })));
  const lines = reads.map(({ ref, read }, i) => {
    const email = ref.account.email;
    if (read.ok) return i === 0 ? `${email}: ${blocksText(read.blocks)} in the next 7 days.` : `${email}: ${blocksText(read.blocks)}.`;
    if (read.reconnect) return `${email} needs to be reconnected.`;
    return `${email}: ${read.message}`;
  });
  return { ok: reads.every((r) => r.read.ok), detail: lines.join(' ') };
}

function anthropicProblem(err: unknown, model: string): string {
  // Most specific first.
  if (err instanceof Anthropic.APIConnectionTimeoutError) return 'Claude took too long to answer. Please try again.';
  if (err instanceof Anthropic.AuthenticationError) return 'Anthropic did not accept this key. Check that it was copied in full, then save it again.';
  if (err instanceof Anthropic.PermissionDeniedError) return `This key is not allowed to use ${model}.`;
  if (err instanceof Anthropic.NotFoundError) return `Anthropic does not know the model "${model}", or this key cannot use it. Choose another model.`;
  if (err instanceof Anthropic.BadRequestError) return `Anthropic turned the test down for ${model}. Check the model, and that the account has credit.`;
  if (err instanceof Anthropic.RateLimitError) return 'Anthropic is limiting this key right now. Wait a minute and try again.';
  if (err instanceof Anthropic.InternalServerError) return 'Anthropic is having trouble right now. Please try again in a moment.';
  if (err instanceof Anthropic.APIConnectionError) return 'Anthropic could not be reached. Please try again.';
  if (err instanceof Anthropic.APIError) {
    if (err.status === 402) return 'The Anthropic account has a billing problem. Add credit in the Claude Console, then try again.';
    return `Anthropic answered with an error${err.status ? ` (${err.status})` : ''}. Please try again.`;
  }
  return 'The test could not be completed. Please try again.';
}

/**
 * One short turn with the configured key and model, sent exactly the way a reminder call sends its own
 * (voice.ts modelRequest and askModel: the same thinking setting, structured reply, effort and refusal
 * fallback), so the test passes only when a call would get a usable answer too. It may wait longer than a
 * call, and says so when the answer would have been too slow for one.
 */
async function testAnthropic(ctx: Ctx, site: SiteSettings): Promise<IntegrationTestResponse> {
  const apiKey = (await getSecrets(ctx)).anthropic?.apiKey?.trim();
  if (!apiKey) return { ok: false, detail: 'No Anthropic key has been added yet.' };
  const configured = site.assistant?.model?.trim() ?? '';
  const model = MODEL_ID_PATTERN.test(configured) ? configured : DEFAULT_MODEL;

  const client = anthropicClient(ctx, apiKey, KEY_TEST_TIMEOUT_MS);
  const request = modelRequest(
    model,
    'You are a voice assistant on a phone call for a scheduling app. This turn is a connection test.',
    'This is a connection test. Reply with say set to "ready" and action set to "continue".',
  );

  const started = ctx.now().getTime();
  let reply: Awaited<ReturnType<typeof askModel>>;
  try {
    reply = await askModel(ctx, client, request, new AbortController().signal);
  } catch (err) {
    ctx.log('warn', 'integrations: the Anthropic test failed', { reason: err instanceof Error ? err.name : 'unknown', status: err instanceof Anthropic.APIError ? err.status : undefined });
    return { ok: false, detail: anthropicProblem(err, model) };
  }

  const ms = ctx.now().getTime() - started;
  const timing = ms > 0 ? ` in ${(ms / 1000).toFixed(1)} seconds` : '';
  if (reply.stopReason === 'refusal') return { ok: true, detail: `The key works and ${model} answered${timing}, although it declined the test message itself.` };
  if (!parseModelMove(reply.text)) return { ok: false, detail: `${model} answered, but not in the form reminder calls need, so calls would use the simple script. Choose another model.` };
  const callMs = MODEL_TIMEOUT_MS + MODEL_DEADLINE_SLACK_MS;
  if (ms > callMs) return { ok: true, detail: `The key works, but ${model} took ${(ms / 1000).toFixed(1)} seconds. On a call a reply slower than ${(callMs / 1000).toFixed(1)} seconds gives way to the simple script.` };
  return { ok: true, detail: `The key works. ${model} answered${timing}.` };
}

/**
 * POST /admin/integrations/test. Always answers with { ok, detail }: a test that goes wrong is
 * a result to show, not an error to throw.
 */
export async function runIntegrationTest(ctx: Ctx, body: unknown): Promise<IntegrationTestResponse> {
  const request: Bag = isPlainObject(body) ? body : {};
  const channel = parseTestChannel(request.channel);
  if (!channel) return { ok: false, detail: 'Choose what to test: email, sms, call, google or anthropic.' };
  try {
    const [site, hosts] = await Promise.all([getSite(ctx), listHosts(ctx)]);
    const owner = ownerOf(hosts, site);
    switch (channel) {
      case 'email':
        return await testEmail(ctx, site, owner, request.to);
      case 'sms':
        return await testSms(ctx, site, request.to);
      case 'call':
        return await testCall(ctx, site, owner, request.to);
      case 'google': {
        const hostId = typeof request.hostId === 'string' && request.hostId !== '' ? request.hostId : owner?.id;
        const host = hostId ? await getHost(ctx, hostId) : null;
        const accountId = typeof request.accountId === 'string' && request.accountId !== '' ? request.accountId : undefined;
        return await testGoogle(ctx, host, !!host && host.id === owner?.id, accountId);
      }
      case 'anthropic':
        return await testAnthropic(ctx, site);
    }
  } catch (err) {
    ctx.log('error', 'integrations: a test crashed', { channel, error: err instanceof Error ? err.name : 'unknown' });
    return { ok: false, detail: 'The test could not be completed. Please try again in a moment.' };
  }
}
