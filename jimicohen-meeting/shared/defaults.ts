import type {
  AssistantSettings,
  EventType,
  Host,
  ReminderRule,
  Schedule,
  SiteSettings,
  Theme,
  WeeklyHours,
} from './types';

/** How many Google accounts one person can connect, the main account included. */
export const MAX_GOOGLE_ACCOUNTS_PER_HOST = 20;

/** Default look: matches jimicohen.com (deep forest, cream ink, leaf green, Fraunces + Inter). */
export const DEFAULT_THEME: Theme = {
  preset: 'forest',
  scheme: 'fixed',
  colors: {
    primary: '#5ede8e',
    accent: '#e0b04e',
    background: '#0b1d14',
    surface: '#122d1f',
    text: '#f2ede2',
    muted: '#a8a493',
    border: '#2a4636',
  },
  darkColors: null,
  background: { type: 'mesh', gradientFrom: '#0b1d14', gradientTo: '#143524', gradientAngle: 160, pattern: 'none', overlayOpacity: 0.4, blur: 0 },
  fontHeading: 'fraunces',
  fontBody: 'inter',
  fontScale: 1,
  radius: 18,
  buttonStyle: 'solid',
  buttonShape: 'pill',
  cardStyle: 'glass',
  shadow: 2,
  layout: 'split',
  calendarStyle: 'bubbles',
  slotStyle: 'list',
  density: 'comfortable',
  avatarShape: 'circle',
  showAvatar: true,
  coverAssetId: null,
  coverHeight: 0,
  logoAssetId: null,
  timeFormat: 'auto',
  weekStart: 'auto',
  animations: 'subtle',
  confetti: true,
  texts: {
    ctaLabel: 'Confirm booking',
    pickTimeLabel: 'Pick a time',
    confirmationTitle: "You're booked",
    // Neutral on purpose: whether an email or a calendar invitation follows is said by the page itself, from what really goes out.
    confirmationBody: 'Thanks, {{invitee_first_name}}. Here are the details of your meeting.',
    footerNote: '',
  },
  customCss: '',
  hideBranding: false,
};

export const WEEKDAY_HOURS: WeeklyHours = {
  0: [],
  1: [{ start: '09:00', end: '17:00' }],
  2: [{ start: '09:00', end: '17:00' }],
  3: [{ start: '09:00', end: '17:00' }],
  4: [{ start: '09:00', end: '17:00' }],
  5: [{ start: '09:00', end: '17:00' }],
  6: [],
};

/** Every day, all day: any free spot in the calendar can be booked. New co-hosts start here (admin/hosts.ts). */
export const ALL_DAY_HOURS: WeeklyHours = {
  0: [{ start: '00:00', end: '24:00' }],
  1: [{ start: '00:00', end: '24:00' }],
  2: [{ start: '00:00', end: '24:00' }],
  3: [{ start: '00:00', end: '24:00' }],
  4: [{ start: '00:00', end: '24:00' }],
  5: [{ start: '00:00', end: '24:00' }],
  6: [{ start: '00:00', end: '24:00' }],
};

export function defaultSchedule(id = 'sch_default'): Schedule {
  return { id, name: 'Working hours', weekly: structuredClone(WEEKDAY_HOURS), overrides: [] };
}

export const DEFAULT_ASSISTANT: AssistantSettings = {
  name: 'Ava',
  voice: 'Polly.Joanna-Neural',
  language: 'en-US',
  persona: 'Warm, brief and professional. Sounds like a capable executive assistant.',
  // The quickest replies on a phone line, with thinking turned off (server/lib/voice.ts modelRequest).
  model: 'claude-haiku-5-5',
  callWindowStartHour: 8,
  callWindowEndHour: 21,
  callbackNumber: '',
};

/**
 * Why reminder calls have no number to give for calling back, or null when they have one. The number may not
 * be the one that places the call (47 CFR 64.1200(b)(2)), so the Twilio number does not count. Digits are
 * compared, so "+1 500 555 0006" and "+15005550006" are the same number.
 */
export function callbackProblem(assistant: { callbackNumber?: string } | null | undefined, twilioNumber: string | null | undefined): 'missing' | 'twilio_number' | null {
  const digits = (value: unknown): string => (typeof value === 'string' ? value.replace(/\D/g, '') : '');
  const callback = digits(assistant?.callbackNumber);
  if (!callback) return 'missing';
  return callback === digits(twilioNumber) ? 'twilio_number' : null;
}

export const DEFAULT_CONSENT_TEXT =
  "By adding your number you agree to receive reminder texts and an automated reminder call from {{host_first_name}}'s AI assistant about this meeting. Message and data rates may apply.";

/** The default consent for texts alone: on a meeting without a reminder call, or when the call is switched off. */
export const DEFAULT_SMS_CONSENT_TEXT = 'By adding your number you agree to receive texts about this meeting, such as the confirmation and reminders. Message and data rates may apply.';

/**
 * The words of the text reminder checkbox on the booking form, exactly as carriers expect to see them
 * (10DLC). Unchecked until the visitor ticks it; stored with the booking when they do.
 */
export const SMS_OPT_IN_TEXT = 'I agree to receive appointment reminder texts from Treely. Msg & data rates may apply. Reply STOP to opt out.';

/** The default consent for the reminder call alone: texts have their own checkbox and wording. */
export const DEFAULT_CALL_CONSENT_TEXT =
  "By choosing the reminder call you agree to receive an automated reminder call from {{host_first_name}}'s AI assistant about this meeting.";

/**
 * The consent wording when no call is agreed to. The default wording names a call, so it has a texts-only
 * twin. A wording the owner wrote is theirs and is shown as written.
 */
export function smsOnlyConsentText(consentText: string): string {
  return consentText.trim() === DEFAULT_CONSENT_TEXT ? DEFAULT_SMS_CONSENT_TEXT : consentText;
}

/**
 * The consent wording shown under the reminder call switch. The default wording names texts too, so it has a
 * call-only twin; a wording the owner wrote is theirs and is shown as written, with its names filled in.
 */
export function callOnlyConsentText(consentText: string): string {
  return consentText.trim() === DEFAULT_CONSENT_TEXT ? DEFAULT_CALL_CONSENT_TEXT : consentText;
}

/** How long before the meeting the reminder call of a new meeting type rings. */
export const DEFAULT_CALL_LEAD_MINUTES = 5;

/**
 * The reminders a new meeting type starts with (a new account's starter meetings too): emails and texts a day
 * and an hour before, and the call 5 minutes before the start, close enough that the guest only has to open
 * the link. A meeting type that was saved earlier keeps the rules it has; this is never applied to it (the
 * one-time move in server/lib/seed.ts, runTelnyxTextTimesMove, only replaces the old single 15-minute text).
 */
export function defaultReminders(): ReminderRule[] {
  return [
    { id: 'rem_email_24h', enabled: true, channel: 'email', audience: 'invitee', trigger: 'before_start', offsetMinutes: 1440 },
    { id: 'rem_email_1h', enabled: true, channel: 'email', audience: 'invitee', trigger: 'before_start', offsetMinutes: 60 },
    ...defaultTextReminders(),
    { id: 'rem_call_5m', enabled: true, channel: 'call', audience: 'invitee', trigger: 'before_start', offsetMinutes: DEFAULT_CALL_LEAD_MINUTES },
  ];
}

/** The text reminders a new meeting type starts with: 24 hours and 1 hour before. */
export function defaultTextReminders(enabled = true): ReminderRule[] {
  return [
    { id: 'rem_sms_24h', enabled, channel: 'sms', audience: 'invitee', trigger: 'before_start', offsetMinutes: 1440 },
    { id: 'rem_sms_1h', enabled, channel: 'sms', audience: 'invitee', trigger: 'before_start', offsetMinutes: 60 },
  ];
}

export function defaultOwnerHost(nowIso: string, timezone = 'UTC'): Host {
  return {
    id: 'host_owner',
    role: 'owner',
    name: 'Jimi Cohen',
    email: '',
    title: '',
    avatarAssetId: null,
    timezone,
    timezoneMode: 'device',
    schedules: [defaultSchedule()],
    defaultScheduleId: 'sch_default',
    google: null,
    googleExtra: [],
    icsFeeds: [],
    inviteTokenHash: null,
    notify: { email: true, sms: false },
    calendarHealth: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

export function defaultSite(nowIso: string): SiteSettings {
  return {
    ownerHostId: 'host_owner',
    profile: {
      name: 'Jimi Cohen',
      headline: 'Book time with Jimi',
      welcome: 'Pick a meeting type below and choose a time that works. Times show in your own time zone.',
      avatarAssetId: null,
      links: [],
    },
    theme: structuredClone(DEFAULT_THEME),
    assistant: { ...DEFAULT_ASSISTANT },
    booking: { reminderOptInDefault: true, consentText: DEFAULT_CONSENT_TEXT, privacyUrl: '' },
    email: { provider: 'auto', fromName: 'Jimi Cohen', fromEmail: '', replyTo: '' },
    updatedAt: nowIso,
  };
}

export function newEventType(nowIso: string, partial: Partial<EventType> & Pick<EventType, 'id' | 'slug' | 'title'>): EventType {
  return {
    description: '',
    emoji: '',
    color: '',
    coverAssetId: null,
    kind: 'solo',
    hostIds: ['host_owner'],
    durations: [30],
    defaultDuration: 30,
    locations: [{ type: 'google_meet' }],
    visibility: 'public',
    active: true,
    scheduling: {
      minNoticeMinutes: 240,
      maxDaysAhead: 60,
      dateRange: null,
      bufferBeforeMin: 0,
      bufferAfterMin: 10,
      slotIncrementMin: 30,
      maxPerDay: null,
      scheduleIds: {},
      restrictHours: null,
    },
    questions: [{ id: 'q_topic', label: 'What would you like to talk about?', type: 'textarea', required: false }],
    // Guests are invited by Google from the host's own account, so letting visitors add them is the owner's choice.
    allowGuests: false,
    maxGuests: 5,
    phone: 'optional',
    reminders: defaultReminders(),
    confirmation: { message: '', redirectUrl: '' },
    googleInvite: true,
    themeOverride: null,
    position: 0,
    createdAt: nowIso,
    updatedAt: nowIso,
    ...partial,
  };
}

export function starterEventTypes(nowIso: string): EventType[] {
  return [
    newEventType(nowIso, {
      id: 'evt_intro',
      slug: 'intro',
      title: 'Intro call',
      description: 'A quick hello to see how we can work together.',
      emoji: '👋',
      durations: [15],
      defaultDuration: 15,
      position: 0,
      scheduling: {
        minNoticeMinutes: 240,
        maxDaysAhead: 45,
        dateRange: null,
        bufferBeforeMin: 0,
        bufferAfterMin: 5,
        slotIncrementMin: 15,
        maxPerDay: null,
        scheduleIds: {},
        restrictHours: null,
      },
    }),
    newEventType(nowIso, {
      id: 'evt_meeting',
      slug: 'meeting',
      title: 'Meeting',
      description: 'Partnerships, speaking, press or a deeper conversation.',
      emoji: '🌱',
      durations: [30, 45, 60],
      defaultDuration: 30,
      position: 1,
    }),
  ];
}

/**
 * Slugs that collide with app routes and may not be used for event types: the routes, the static folders
 * under /meeting (brand art, preview pictures) and the short links' names, so /meeting/pod never means
 * something else than jimicohen.com/pod.
 */
export const RESERVED_SLUGS = ['admin', 'api', 'assets', 'booking', 'host', 'embed', 'embed.js', 'favicon.svg', 'index.html', 'brand', 'og', 'meet', 'pod'];
