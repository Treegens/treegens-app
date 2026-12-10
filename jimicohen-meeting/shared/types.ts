/**
 * Shared data model + API contract. Source of truth for server and client.
 * All instants are UTC ISO-8601 strings. All wall-clock values (HH:MM, YYYY-MM-DD)
 * are interpreted in an explicitly named IANA zone.
 */

export type ISODateTime = string; // "2026-11-17T12:00:00.000Z"
export type IanaZone = string; // "Africa/Nairobi"
export type HHMM = string; // "09:00". "24:00" is allowed as a range end.
export type LocalDate = string; // "2026-11-17"
export type Weekday = 0 | 1 | 2 | 3 | 4 | 5 | 6; // 0 = Sunday

// ───────────────────────────── Theme / design ─────────────────────────────

export interface ThemeColors {
  primary: string; // brand colour, buttons, selected states
  accent: string; // secondary highlight
  background: string; // page background base
  surface: string; // card background
  text: string;
  muted: string; // secondary text
  border: string;
}

export interface ThemeBackground {
  type: 'solid' | 'gradient' | 'mesh' | 'pattern' | 'image';
  gradientFrom?: string;
  gradientTo?: string;
  gradientAngle?: number; // degrees
  pattern?: 'dots' | 'grid' | 'topo' | 'leaves' | 'waves' | 'none';
  imageAssetId?: string | null;
  overlayOpacity?: number; // 0..1 dark/light scrim over image
  blur?: number; // px
}

export interface Theme {
  preset: string; // preset key or "custom"
  scheme: 'fixed' | 'auto'; // auto = use darkColors when the visitor prefers dark
  colors: ThemeColors;
  darkColors?: ThemeColors | null;
  background: ThemeBackground;
  fontHeading: string; // key in FONT_CATALOG
  fontBody: string;
  fontScale: number; // 0.9 .. 1.15
  radius: number; // px, 0..28
  buttonStyle: 'solid' | 'outline' | 'soft' | 'gradient';
  buttonShape: 'rounded' | 'pill' | 'square';
  cardStyle: 'flat' | 'bordered' | 'elevated' | 'glass';
  shadow: 0 | 1 | 2 | 3;
  layout: 'split' | 'stacked' | 'centered';
  calendarStyle: 'grid' | 'minimal' | 'bubbles';
  slotStyle: 'list' | 'grid' | 'chips';
  density: 'comfortable' | 'compact';
  avatarShape: 'circle' | 'rounded' | 'square';
  showAvatar: boolean;
  coverAssetId?: string | null;
  coverHeight: number; // px, 0 = no cover
  logoAssetId?: string | null;
  timeFormat: 'auto' | '12h' | '24h';
  weekStart: 'auto' | 'sunday' | 'monday';
  animations: 'none' | 'subtle' | 'lively';
  confetti: boolean;
  texts: {
    ctaLabel: string; // "Confirm booking"
    pickTimeLabel: string; // "Pick a time"
    confirmationTitle: string; // "You're booked"
    confirmationBody: string; // supports {{variables}}
    footerNote: string;
  };
  customCss: string;
  hideBranding: boolean;
}

// ───────────────────────────── Availability ─────────────────────────────

export interface TimeRange {
  start: HHMM;
  end: HHMM;
}

export type WeeklyHours = Record<Weekday, TimeRange[]>;

export interface DateOverride {
  date: LocalDate; // in the host's time zone
  ranges: TimeRange[]; // empty = unavailable all day
}

export interface Schedule {
  id: string;
  name: string;
  weekly: WeeklyHours;
  overrides: DateOverride[];
}

// ───────────────────────────── Hosts ─────────────────────────────

/**
 * One connected Google account. `Host.google` (the main account) and every entry of `Host.googleExtra` have
 * this shape, so an account can move between the two without filling anything in.
 */
export interface HostGoogle {
  /**
   * "gacc_" + 24 hex characters (server/lib/googleAccounts.ts). Absent on a main account written before
   * accounts had ids, or by an older deploy: it is then computed from the record, and stored by the next write.
   */
  id?: string;
  email: string;
  /** Google's own id for the account (ID token or userinfo "sub"). Never sent to the browser. */
  sub?: string;
  refreshTokenEnc: string; // sealed with purpose "google-refresh"
  scopes: string[];
  busyCalendarIds: string[]; // calendars checked for conflicts; [] still means "primary"
  writeCalendarId: string; // calendar events are written to ("primary" by default); used on the main account only
  gmailSend: boolean; // gmail.send scope granted; used on the owner's main account only
  status: 'ok' | 'needs_reconnect';
  connectedAt: ISODateTime; // first connected to this host
  /**
   * When Google said the refresh token runs out: it only says so while the OAuth consent screen is in
   * "Testing", where a connection lasts 7 days. Absent for a connection that does not expire.
   */
  refreshExpiresAt?: ISODateTime;
  /** the last time Google's consent screen was completed for this account */
  refreshedAt?: ISODateTime;
  /** the last verdict of a read of this account, written only when it changes */
  health?: { ok: boolean; message?: string; at: ISODateTime } | null;
}

/** An entry of Host.googleExtra. Its id is always stored. */
export type GoogleAccount = HostGoogle & { id: string };

export interface IcsFeed {
  id: string;
  label: string;
  urlEnc: string; // sealed with purpose "ics-url"
}

export interface Host {
  id: string;
  role: 'owner' | 'member';
  name: string;
  email: string;
  title?: string;
  avatarAssetId?: string | null;
  phone?: string; // E.164, for host SMS notifications
  timezone: IanaZone;
  /** google = follow Google Calendar's zone, device = follow the browser the host last used, fixed = never change automatically */
  timezoneMode: 'google' | 'device' | 'fixed';
  schedules: Schedule[];
  defaultScheduleId: string;
  /** The main Google account: new meetings go there, Gmail sends from it (owner), "Follow Google Calendar" reads it. */
  google?: HostGoogle | null;
  /** Every other connected Google account of this host. Their busy times block this host too. */
  googleExtra?: GoogleAccount[];
  icsFeeds: IcsFeed[];
  inviteTokenHash?: string | null; // sha256 of the member self-service token
  notify: { email: boolean; sms: boolean };
  calendarHealth?: { ok: boolean; message?: string; at: ISODateTime } | null;
  createdAt: ISODateTime;
  updatedAt: ISODateTime;
}

// ───────────────────────────── Event types ─────────────────────────────

export type EventKind = 'solo' | 'collective' | 'round_robin';

export type LocationType =
  | 'google_meet'
  | 'phone_host_calls' // host calls the invitee (phone required)
  | 'phone_invitee_calls' // invitee calls the number in value
  | 'in_person' // value = address
  | 'custom_link' // value = url (Zoom room etc.)
  | 'ask_invitee'; // invitee types the location

export interface LocationConfig {
  type: LocationType;
  value?: string;
  label?: string; // optional display label override
}

export type QuestionType = 'text' | 'textarea' | 'select' | 'radio' | 'checkbox' | 'url' | 'number';

export interface Question {
  id: string;
  label: string;
  type: QuestionType;
  required: boolean;
  options?: string[];
  placeholder?: string;
}

export type ReminderChannel = 'email' | 'sms' | 'call';

export interface ReminderRule {
  id: string;
  enabled: boolean;
  channel: ReminderChannel;
  audience: 'invitee' | 'host';
  trigger: 'before_start' | 'after_end';
  offsetMinutes: number; // >= 0
  subject?: string; // email only; template
  body?: string; // template; empty = built-in default for the channel
}

export interface EventScheduling {
  minNoticeMinutes: number;
  maxDaysAhead: number; // rolling window
  dateRange?: { start: LocalDate; end: LocalDate } | null; // optional hard window (owner tz)
  bufferBeforeMin: number;
  bufferAfterMin: number;
  slotIncrementMin: number; // 5..120
  maxPerDay?: number | null; // per assigned host, per host-local day, for this event type
  /** Which schedule each host uses for this event. Missing = host.defaultScheduleId */
  scheduleIds: Record<string, string>;
  /** Optional extra restriction in the owner's zone; intersected with every host's hours */
  restrictHours?: WeeklyHours | null;
}

export interface EventType {
  id: string;
  slug: string;
  title: string;
  description: string;
  emoji?: string;
  color?: string; // overrides theme primary on this event
  coverAssetId?: string | null;
  kind: EventKind;
  hostIds: string[]; // solo = 1, collective/round_robin >= 2
  durations: number[]; // minutes, ascending
  defaultDuration: number;
  locations: LocationConfig[]; // >1 = invitee chooses
  visibility: 'public' | 'unlisted';
  active: boolean;
  scheduling: EventScheduling;
  questions: Question[];
  allowGuests: boolean;
  maxGuests: number;
  phone: 'hidden' | 'optional' | 'required';
  reminders: ReminderRule[];
  confirmation: { message?: string; redirectUrl?: string };
  /** Add the invitee as an attendee on the Google Calendar event (Google emails them the invite) */
  googleInvite: boolean;
  themeOverride?: Partial<Theme> | null;
  /** The brand of this meeting's pages and messages (shared/brands.ts). Absent, null or unknown: the owner's own look. */
  brandId?: BrandId | null;
  position: number;
  createdAt: ISODateTime;
  updatedAt: ISODateTime;
}

// ───────────────────────────── Bookings ─────────────────────────────

export interface BookingLocation {
  type: LocationType;
  label: string; // "Google Meet", "Phone call", ...
  value?: string; // address / phone / link / invitee text
  joinUrl?: string; // meet or custom link
}

export interface TimelineEntry {
  at: ISODateTime;
  type: string; // "created", "reminder_email_sent", "call_completed", ...
  detail?: string;
  /** the reminder call this entry is about (calls/<id>). What was said stays on the call record, which is pruned after 90 days. */
  callId?: string;
  /** dashboard view only: the call's transcript, read from the call record while it is kept. Never stored on the booking. */
  transcript?: string;
}

export interface Booking {
  id: string;
  /** random mark of the last write, so a writer whose answer got lost can tell its own write landed (repo.updateBooking) */
  rev?: string;
  eventTypeId: string;
  eventSlug: string;
  eventTitle: string;
  kind: EventKind;
  hostIds: string[]; // assigned hosts
  start: ISODateTime;
  end: ISODateTime;
  durationMin: number;
  status: 'confirmed' | 'cancelled';
  invitee: { name: string; email: string; phone?: string; timezone: IanaZone; locale?: string };
  guests: string[];
  answers: { questionId: string; label: string; value: string }[];
  location: BookingLocation;
  consent: { sms: boolean; call: boolean; at: ISODateTime; text: string };
  google?: {
    hostId: string;
    /** the Google account holding the event: set when we created it, or after a read found our booking in it */
    accountId?: string;
    /** that account's address at the time, for messages */
    accountEmail?: string;
    /** the event could not be found in any connected account: nothing is written to Google for this booking any more */
    detached?: boolean;
    calendarId: string;
    eventId: string;
    htmlLink?: string;
    meetUrl?: string;
    syncedAt?: ISODateTime;
    /**
     * The start and end the event holds in Google, as last written by us (absent on events written before
     * this was kept). Work finished again after an interruption skips a change Google already has, since
     * every change emails each attendee.
     */
    syncedStart?: ISODateTime;
    syncedEnd?: ISODateTime;
    error?: string;
  } | null;
  /**
   * How the invitee's calendar gets the meeting, decided once and never changed (server/lib/invite.ts).
   * google: Google Calendar invites them (they are on the Google event). file: our own emails carry the
   * invitation, and the Google event holds the hosts only. Absent: made before this was kept, or nothing
   * has reached the invitee yet.
   */
  inviteVia?: 'google' | 'file';
  attendance: { confirmedAt?: ISODateTime; confirmedVia?: 'call' | 'sms' | 'link'; noShow?: boolean };
  /**
   * The tree for this meeting (server/lib/trees.ts): one is counted 24 hours after an attended meeting ends,
   * and taken back when the host marks a no-show later. `counted` says which of the two is true now, `month`
   * the calendar month (UTC) it was counted in, `op` the change's id in the account's tally, and `pending`
   * that the tally may not have it yet. Absent: no tree was ever counted.
   */
  tree?: { counted: boolean; at: ISODateTime; month: string; op: string; pending?: boolean } | null;
  cancellation?: {
    at: ISODateTime;
    by: 'invitee' | 'host' | 'assistant';
    reason?: string;
    /** 'host_link': cancelled on the booking page opened from a host's link (a host email or the dashboard), not from the dashboard itself */
    via?: 'host_link';
  } | null;
  rescheduledFromStart?: ISODateTime | null;
  /** every move, by anyone (the SEQUENCE of the calendar files) */
  rescheduleCount: number;
  /**
   * Moves made on the booking page by the invitee or through a host's link (the invitee holds the same
   * link), which the page's cap counts. Not the owner's own moves. Missing on bookings saved before it was
   * kept: read as rescheduleCount then.
   */
  inviteeMoves?: number;
  /**
   * Work after a change that is not finished yet: the calendar, the reminders and the notices. Written in
   * the same save that makes the change, removed once that work is done. reconcileBookings finishes it
   * when the request that started it was cut off.
   */
  followUp?: {
    kind: 'created' | 'rescheduled' | 'cancelled';
    id: string;
    at: ISODateTime;
    /**
     * Who made the change. 'host' is a host's link (any host, or the invitee, who holds the same link). 'owner' is
     * the owner with the session checked (the dashboard, or the booking page while signed in): the owner is not
     * told about their own move. A marker written before 'owner' existed says 'host' for those: everyone is told.
     */
    by?: 'invitee' | 'host' | 'owner' | 'assistant';
    /** with 'rescheduled': hosts the move handed the meeting to (a round robin whose host left); they are told of a new booking */
    newHostIds?: string[];
  };
  source: 'page' | 'embed' | 'admin';
  utm?: Record<string, string>;
  /**
   * The brand the booking was made under, copied from its event type at that moment and never changed. Its
   * pages, messages, calendar event and file use it. Absent (every booking from before brands): the owner's look.
   */
  brandId?: BrandId | null;
  timeline: TimelineEntry[];
  createdAt: ISODateTime;
  updatedAt: ISODateTime;
}

/** Compact entry kept in the single CAS-protected booking index */
export interface BookingIndexEntry {
  id: string;
  start: ISODateTime;
  end: ISODateTime;
  hostIds: string[];
  eventTypeId: string;
  status: 'confirmed' | 'cancelled';
  inviteeName: string;
  inviteeEmail: string;
  eventTitle: string;
  /**
   * Random mark of the booking request that took this time. That request recognises its own write by it
   * when the storage client lost the answer and somebody else wrote to the index in between.
   */
  req?: string;
  /**
   * When that request took the time (epoch ms). A retry of the same request (same key, so the same id)
   * finds the entry; once it is older than any request can run, the retry takes it over instead of
   * waiting for a first try that is no longer running.
   */
  takenAt?: number;
}

// ───────────────────────────── Jobs (outbound messages + sync) ─────────────────────────────

export type MessageKind =
  | 'confirmation' // invitee, right after booking
  | 'host_new' // host, right after booking
  | 'rescheduled'
  | 'cancelled'
  | 'reminder'
  | 'followup'
  | 'manage_link' // sent when the assistant promises a reschedule/cancel link
  | 'host_alert'; // operational alert to the owner

export interface Job {
  key: string; // storage key: jobs/<dueAt>_<id>
  id: string;
  type: 'message' | 'gcal_sync';
  bookingId: string;
  dueAt: ISODateTime;
  channel?: ReminderChannel;
  audience?: 'invitee' | 'host';
  kind?: MessageKind;
  ruleId?: string;
  subject?: string;
  body?: string;
  attempt: number;
  createdAt: ISODateTime;
}

export interface SendResult {
  ok: boolean;
  provider: string; // "resend" | "gmail" | "twilio" | "telnyx" | "mock" | "none"
  id?: string;
  error?: string;
  skipped?: string; // reason when deliberately not sent (no consent, outside call window, not configured)
  /** with ok false: the request went out but no answer came back in time, so it may have been delivered */
  uncertain?: boolean;
}

// ───────────────────────────── Voice calls ─────────────────────────────

export interface CallRecord {
  id: string; // our id, passed in webhook URLs
  bookingId: string;
  twilioSid?: string;
  to: string;
  status: 'queued' | 'in_progress' | 'completed' | 'voicemail' | 'no_answer' | 'failed';
  turns: { role: 'assistant' | 'caller'; text: string; at: ISODateTime }[];
  pendingCancel: boolean;
  outcome?: 'confirmed' | 'reschedule_requested' | 'cancelled' | 'no_decision' | 'voicemail';
  createdAt: ISODateTime;
  updatedAt: ISODateTime;
}

// ───────────────────────────── Site settings + secrets ─────────────────────────────

export interface AssistantSettings {
  name: string; // "Ava"
  voice: string; // Twilio <Say> voice, e.g. "Google.en-US-Chirp3-HD-Aoede"
  language: string; // "en-US"
  persona: string; // extra guidance for tone
  model: string; // Claude model id
  callWindowStartHour: number; // invitee-local, inclusive
  callWindowEndHour: number; // invitee-local, exclusive
  /**
   * E.164. Said at the end of every reminder call and voicemail so people can call back (US rules for
   * artificial voice calls, 47 CFR 64.1200(b)(2)). Never the Twilio number the calls come from. Without one,
   * no reminder call is placed. Absent on sites saved before it existed.
   */
  callbackNumber?: string;
}

export interface SiteSettings {
  ownerHostId: string;
  profile: {
    name: string;
    headline: string;
    welcome: string;
    avatarAssetId?: string | null;
    links: { label: string; url: string }[];
  };
  theme: Theme;
  assistant: AssistantSettings;
  booking: {
    reminderOptInDefault: boolean; // SMS/call toggles start on when a phone is entered
    consentText: string;
    privacyUrl?: string;
  };
  email: {
    provider: 'auto' | 'resend' | 'gmail' | 'none';
    fromName: string;
    fromEmail: string; // used with Resend; Gmail always sends as the connected account
    replyTo: string;
  };
  /** The owner's changes to the built-in brands (Design). Absent: none. Entries with an unknown id are kept and ignored. */
  brands?: BrandSettings[];
  /** Which event type each short link opens (shared/shortLinks.ts). A missing key: not set up yet. null: turned off. */
  shortLinks?: Partial<Record<ShortName, string | null>>;
  updatedAt: ISODateTime;
}

// ───────────────────────────── Brands and short links ─────────────────────────────

/** A built-in brand (shared/brands.ts). */
export type BrandId = 'brand_eco_champions';

/** A root address on the public domain that opens one booking calendar (shared/shortLinks.ts). */
export type ShortName = 'meet' | 'pod';

/** The owner's changes to a built-in brand, stored in the site settings. Written only from Design. */
export interface BrandSettings {
  id: BrandId;
  /** the brand's look; theme.logoAssetId is an uploaded logo, null for the built-in one */
  theme: Theme;
  /** the sender name on emails about its meetings; '' = the built-in default */
  emailFromName: string;
  updatedAt: ISODateTime;
}

/** Which phone service sends texts and places reminder calls. Absent: Twilio, as before Telnyx existed. */
export type PhoneProvider = 'twilio' | 'telnyx';

export interface TelnyxSecrets {
  /** v2 API key (secret) */
  apiKey: string;
  /** the TeXML Application that places and answers the calls (numeric id) */
  applicationId: string;
  /** E.164 number calls and texts come from */
  fromNumber: string;
  /** the account's Ed25519 public key (base64), for checking webhook signatures. Not a secret. */
  publicKey: string;
  /** optional: the Messaging Profile texts go out with */
  messagingProfileId?: string;
  /** optional: the Telnyx account id (a UUID). Looked up from the API key when it is not given. */
  accountSid?: string;
  /**
   * Texts through Telnyx go out only when this is on (off until the number's 10DLC registration is approved).
   * Calls do not depend on it.
   */
  smsEnabled?: boolean;
}

export interface Secrets {
  google?: { clientId: string; clientSecret: string };
  twilio?: { accountSid: string; authToken: string; fromNumber: string; messagingServiceSid?: string };
  telnyx?: TelnyxSecrets;
  /** which of the two phone services is in use; only one is at a time */
  phone?: { provider: PhoneProvider };
  anthropic?: { apiKey: string };
  resend?: { apiKey: string };
}

// ═════════════════════════════ API contract ═════════════════════════════
// Every route lives under `${BASE}/api`. JSON in, JSON out. Errors: { error: { code, message, fields? } }.

export interface ApiError {
  error: { code: string; message: string; fields?: Record<string, string> };
}

// ───────── public ─────────

export interface PublicHost {
  id: string;
  name: string;
  title?: string;
  avatarUrl: string | null;
}

export interface PublicEventType {
  id: string;
  slug: string;
  title: string;
  description: string;
  emoji?: string;
  color?: string;
  coverUrl: string | null;
  kind: EventKind;
  hosts: PublicHost[];
  durations: number[];
  defaultDuration: number;
  locations: { type: LocationType; label: string; detail?: string }[];
  questions: Question[];
  allowGuests: boolean;
  maxGuests: number;
  phone: 'hidden' | 'optional' | 'required';
  minNoticeMinutes: number;
  maxDaysAhead: number;
  themeOverride?: Partial<Theme> | null;
  /**
   * Google Calendar sends the invitee (and any guests) an invitation for a booking of this meeting: the event
   * type asks for it and the host who will organise it has Google connected. Absent: not known (treat as yes).
   */
  calendarInvite?: boolean;
  /** Reminder channels this meeting really uses. `call`: it has a reminder call. Absent: as site.features says. */
  reminderChannels?: { call: boolean };
  /** "https://jimicohen.com/pod" when a short link opens this meeting */
  shortUrl?: string;
}

export interface PublicSite {
  /** set when the account's pages are closed (sign-up not finished, no plan, switched off): eventTypes is empty then */
  closed?: { reason: string; message: string };
  profile: { name: string; headline: string; welcome: string; avatarUrl: string | null; links: { label: string; url: string }[] };
  theme: Theme;
  /** resolved asset URLs for theme images */
  themeAssets: { coverUrl: string | null; logoUrl: string | null; backgroundUrl: string | null };
  eventTypes: PublicEventType[]; // public + active only
  /** consentTextSms: the wording shown when only texts are agreed to (no reminder call). Absent: consentText. */
  booking: { reminderOptInDefault: boolean; consentText: string; consentTextSms?: string; privacyUrl?: string };
  assistantName: string;
  /** email: the site emails invitees (a confirmation, reminders). Absent: not known (treat as yes). */
  features: { sms: boolean; calls: boolean; email?: boolean };
  ownerTimezone: IanaZone;
  /** The brand this page is shown in (its profile, theme and assets are the brand's then). null or absent: the owner's own pages. */
  brand?: { id: string; name: string; iconUrl: string | null } | null;
}

/** GET /public/event/:slug */
export interface PublicEventResponse {
  site: PublicSite;
  eventType: PublicEventType;
}

/** GET /public/short/:name: what a short link opens right now. */
export type ShortLinkResponse =
  | { name: ShortName; url: string; state: 'open'; site: PublicSite; eventType: PublicEventType }
  | { name: ShortName; url: string; state: 'closed'; reason: 'paused' | 'unassigned' | 'not_open'; site: PublicSite };

/** GET /public/slots?slug=&duration=&from=&to=[&reschedule=<bookingId>&t=<token>] */
export interface SlotsResponse {
  slots: { start: ISODateTime }[]; // ascending
  durationMin: number;
  hostTimezone: IanaZone;
  /** set when availability could not be computed (calendar connection problem) */
  unavailableReason?: 'calendar_error' | 'inactive';
  // Before first-run setup GET /public/slots and POST /public/bookings answer 503 `not_open`.
}

export interface CreateBookingRequest {
  slug: string;
  start: ISODateTime;
  durationMin: number;
  name: string;
  email: string;
  phone?: string;
  timezone: IanaZone;
  locale?: string;
  guests?: string[];
  answers?: Record<string, string | string[] | boolean>; // by question id
  locationIndex?: number; // index into eventType.locations
  locationText?: string; // for ask_invitee
  consent?: { sms: boolean; call: boolean };
  source?: 'page' | 'embed';
  utm?: Record<string, string>;
  /** honeypot — must be empty */
  website?: string;
  /** ms the form was open; bots submit instantly */
  elapsedMs?: number;
  /**
   * Random key made once per booking form and sent again on every retry. A retry whose first try did
   * go through (only the answer got lost) gets that booking back instead of a second one.
   */
  requestKey?: string;
}

export interface PublicBooking {
  id: string;
  status: 'confirmed' | 'cancelled';
  eventTitle: string;
  eventSlug: string;
  start: ISODateTime;
  end: ISODateTime;
  durationMin: number;
  hosts: PublicHost[];
  invitee: { name: string; email: string; phone?: string; timezone: IanaZone };
  guests: string[];
  location: BookingLocation;
  confirmationMessage?: string;
  redirectUrl?: string;
  canReschedule: boolean;
  canCancel: boolean;
  /**
   * What reaches the invitee, so the page promises nothing else. email: this site emails them (confirmation,
   * reminders). calendarInvite: Google sends them an invitation for the event. Absent: not known (treat both as yes).
   */
  delivery?: { email: boolean; calendarInvite: boolean };
  /** outlook: Outlook.com (personal accounts); office365: Microsoft 365 work and school calendars */
  calendarLinks: { google: string; outlook: string; office365?: string; ics: string };
  /** byName: who cancelled, when that is known (the owner); absent when any host could have done it */
  cancellation?: { at: ISODateTime; by: string; reason?: string; byName?: string } | null;
  rescheduledFromStart?: ISODateTime | null;
  attendanceConfirmed: boolean;
  /** a tree was counted for this meeting: it was attended (server/lib/trees.ts) */
  treePlanted?: boolean;
  /** 'paused': the meeting cannot be moved because its event type is paused (canReschedule is false then) */
  rescheduleBlocked?: 'paused';
  /** the signed-in owner opened the page from a host's link: the page then has the dashboard's rights (see the public routes) */
  ownerView?: boolean;
}

/** POST /public/bookings → 201 */
export interface CreateBookingResponse {
  booking: PublicBooking;
  manageToken: string;
}

/** GET /public/bookings/:id?t= */
export interface GetBookingResponse {
  booking: PublicBooking;
  site: PublicSite;
  eventType: PublicEventType | null;
}

/** POST /public/bookings/:id/cancel */
export interface CancelBookingRequest {
  t: string;
  reason?: string;
}

/** POST /public/bookings/:id/reschedule */
export interface RescheduleBookingRequest {
  t: string;
  start: ISODateTime;
  timezone?: IanaZone;
}

// ───────── auth ─────────

/** GET /auth/state */
export interface AuthState {
  setupRequired: boolean;
  authenticated: boolean;
}
/** POST /auth/setup { code, password, deviceTimezone } · POST /auth/login { password } · POST /auth/logout · POST /auth/password { current, next } */

// ───────── admin ─────────

export interface AdminHost {
  id: string;
  role: 'owner' | 'member';
  name: string;
  email: string;
  title?: string;
  avatarAssetId?: string | null;
  avatarUrl: string | null;
  phone?: string;
  timezone: IanaZone;
  timezoneMode: 'google' | 'device' | 'fixed';
  schedules: Schedule[];
  defaultScheduleId: string;
  /** the main Google account */
  google: {
    /** the account's id, for the per-account routes (absent only from an older server) */
    id?: string;
    email: string;
    status: 'ok' | 'needs_reconnect';
    busyCalendarIds: string[];
    writeCalendarId: string;
    gmailSend: boolean;
    /** the connection stops working then (consent screen still in "Testing"); see HostGoogle */
    refreshExpiresAt?: ISODateTime;
    connectedAt?: ISODateTime;
    health?: { ok: boolean; message?: string; at: ISODateTime } | null;
  } | null;
  /** every other Google account of the host (absent from an older server) */
  googleExtra?: AdminGoogleAccount[];
  icsFeeds: { id: string; label: string }[];
  hasInviteLink: boolean;
  notify: { email: boolean; sms: boolean };
  calendarHealth?: { ok: boolean; message?: string; at: ISODateTime } | null;
}

/** PUT /admin/hosts/:id and PUT /host/:id accept this (all optional) */
export interface HostUpdate {
  name?: string;
  email?: string;
  title?: string;
  avatarAssetId?: string | null;
  phone?: string;
  timezone?: IanaZone;
  timezoneMode?: 'google' | 'device' | 'fixed';
  /** the browser's zone; applied when timezoneMode = device */
  deviceTimezone?: IanaZone;
  schedules?: Schedule[];
  defaultScheduleId?: string;
  busyCalendarIds?: string[];
  writeCalendarId?: string;
  /** the calendars that block times in one Google account (main or extra). An empty list is refused. */
  googleCalendars?: { accountId: string; busyCalendarIds: string[] };
  notify?: { email: boolean; sms: boolean };
  addIcsFeed?: { label: string; url: string };
  removeIcsFeedId?: string;
}

/** PUT /admin/hosts/:id and PUT /host/:id answer with this */
export interface HostUpdateResponse {
  host: AdminHost;
  /** the host's zone after the update */
  timezone: IanaZone;
  /** true when this update moved the host to another zone (a new device, a new Google Calendar zone) */
  timezoneChanged: boolean;
}

export interface GoogleCalendarListItem {
  id: string;
  summary: string;
  primary: boolean;
  accessRole: string;
  backgroundColor?: string;
}

/** An extra Google account of a host, as the dashboard and the co-host page see it. Never the token or the sub. */
export interface AdminGoogleAccount {
  id: string;
  email: string;
  status: 'ok' | 'needs_reconnect';
  busyCalendarIds: string[];
  connectedAt: ISODateTime;
  refreshExpiresAt?: ISODateTime;
  health: { ok: boolean; message?: string; at: ISODateTime } | null;
}

/** GET .../google/:accountId/removal: what removing that account would change, so the dialog can say so first. */
export interface GoogleRemovalPreview {
  main: boolean;
  email: string;
  /** upcoming confirmed bookings whose event is in this account (from at most 200 upcoming records) */
  upcomingEvents: number;
  /** true when 200 records were read and there may be more */
  atLeast?: boolean;
  /** main account of the owner only: emails go out through this Gmail and nothing replaces it */
  emailStops?: boolean;
  /** main account of the owner only, when its Gmail sends the emails: what sends them afterwards */
  emailFallback?: 'resend' | 'none';
  /** main account only: the time zone followed this account */
  timezoneModeBecomes?: 'device';
  /** main account only: how many extra accounts still count */
  extrasKeepBlocking?: number;
}

/** DELETE .../google/:accountId */
export interface GoogleAccountRemoved {
  ok: true;
  host: AdminHost;
  removed: { id: string; email: string; main: boolean };
  effects: { timezoneMode: 'google' | 'device' | 'fixed'; emailFallback?: 'resend' | 'none'; detached: number };
}

export interface IntegrationsStatus {
  baseUrl: string;
  /** the account's API address for webhooks (Twilio): https://jimicohen.com/meeting/api, https://treely.si/meeting/api/a/<slug> */
  apiBaseUrl?: string;
  /** what the platform lends an account other than the default one: its Google app and its email */
  platform?: { google: boolean; email: boolean };
  google: { configured: boolean; clientIdMasked?: string; redirectUri: string; ownerConnected: boolean; ownerEmail?: string };
  twilio: {
    /** texts can be sent: credentials plus a number or a Messaging Service */
    configured: boolean;
    /** calls can be placed: that needs a phone number of its own, a Messaging Service alone cannot call */
    calls?: boolean;
    accountSidMasked?: string;
    fromNumber?: string;
    messagingServiceSid?: string;
  };
  /**
   * The phone service in use and what it can do right now: the Twilio card's values when Twilio is in use,
   * Telnyx's when Telnyx is. Absent from answers made before Telnyx existed (read it as Twilio).
   */
  phone?: { provider: PhoneProvider; configured: boolean; calls: boolean; fromNumber?: string };
  telnyx?: {
    /** texts can be sent: an API key and a number */
    configured: boolean;
    /** calls can be placed: also a TeXML Application and the public key that proves Telnyx's webhooks */
    calls: boolean;
    apiKeyMasked?: string;
    applicationId?: string;
    fromNumber?: string;
    publicKey?: string;
    messagingProfileId?: string;
    accountSid?: string;
    /** texts through Telnyx are switched on (they stay off until 10DLC approval) */
    smsEnabled?: boolean;
  };
  anthropic: { configured: boolean; model: string };
  email: {
    setting: 'auto' | 'resend' | 'gmail' | 'none';
    resolved: 'resend' | 'gmail' | 'none';
    resendConfigured: boolean;
    gmailAvailable: boolean;
    fromEmail: string;
    /**
     * Set when Gmail is the sender but cannot send right now: Google asked the owner to sign in
     * again, or the Google keys were removed. `resolved` is then 'none' and `gmailAvailable` false.
     */
    gmailProblem?: 'needs_reconnect' | 'keys_missing';
  };
  /**
   * Which credentials are set in the deployment's environment. Those win over anything saved in
   * the dashboard, so the dashboard shows them as fixed instead of offering Replace and Remove.
   */
  environment?: {
    google: { clientId: boolean; clientSecret: boolean };
    twilio: { accountSid: boolean; authToken: boolean; fromNumber: boolean };
    telnyx?: { apiKey: boolean; applicationId: boolean; fromNumber: boolean; publicKey: boolean; messagingProfileId: boolean; smsEnabled: boolean };
    anthropic: { apiKey: boolean };
    resend: { apiKey: boolean };
  };
}

/** PUT /admin/integrations — only provided keys change; empty string clears a secret */
export interface IntegrationsUpdate {
  google?: { clientId?: string; clientSecret?: string };
  twilio?: { accountSid?: string; authToken?: string; fromNumber?: string; messagingServiceSid?: string };
  telnyx?: { apiKey?: string; applicationId?: string; fromNumber?: string; publicKey?: string; messagingProfileId?: string; accountSid?: string; smsEnabled?: boolean };
  /** switches the phone service in use */
  phone?: { provider?: PhoneProvider };
  anthropic?: { apiKey?: string };
  resend?: { apiKey?: string };
}

/** POST /admin/integrations/test */
export interface IntegrationTestRequest {
  channel: 'email' | 'sms' | 'call' | 'google' | 'anthropic';
  to?: string; // email address or phone
  /** with channel 'google': whose accounts (default the owner) */
  hostId?: string;
  /** with channel 'google': test this one account. Without it every account of that host is tested. */
  accountId?: string;
}
export interface IntegrationTestResponse {
  ok: boolean;
  detail: string;
}

export interface AdminBooking extends Booking {
  hosts: PublicHost[];
  manageUrl: string; // manage link the host can open or forward
  /**
   * GET /admin/bookings/:id only: a cancelled meeting whose event has not come off Google Calendar yet,
   * with nothing gone wrong so far (the removal is on its way or queued). The drawer says "Being removed".
   */
  calendarRemoving?: boolean;
}

/** GET /admin/bookings?scope=upcoming|past|cancelled&q=&limit=&offset= */
export interface AdminBookingsResponse {
  bookings: AdminBooking[];
  total: number;
  /** how many bookings each tab holds, whatever is being searched for */
  counts?: { upcoming: number; past: number; cancelled: number };
}

export interface AdminOverview {
  upcoming: AdminBooking[]; // next 8
  stats: { upcomingCount: number; last30Count: number; cancelledLast30: number; confirmedByAssistant: number };
  /** trees counted for this account's attended meetings: all of them, and this calendar month's */
  trees: { total: number; thisMonth: number };
  checklist: { key: string; label: string; done: boolean; href: string }[];
  /**
   * tone: 'danger' for what stops bookings reaching anyone (shown first, in red); warnings otherwise.
   * title: a headline above the message. actionLabel: the words on the link to `href` (default "Fix this").
   */
  warnings: { key: string; message: string; href?: string; tone?: 'danger' | 'warning'; title?: string; actionLabel?: string }[];
  publicUrl: string;
}

/**
 * POST /admin/event-types-check (body: the event type being edited, saved or not) answers with
 * this. For a joint meeting it says whether its hosts' working hours ever line up. Calendars and
 * bookings are left out on purpose: this is about hours that can never work, not a busy week.
 */
export interface SharedHoursCheck {
  ok: boolean;
  /** when not ok: what to tell the owner, in a sentence or two */
  message?: string;
  /** when not ok: 'no_overlap' = everyone has hours but never at the same time, 'no_hours' = someone has none at all */
  reason?: 'no_overlap' | 'no_hours';
  /** when not ok: the dashboard page where it is fixed (Availability for the owner's hours, Team for a co-host's) */
  href?: string;
}

/** GET /admin/bootstrap — everything the dashboard needs on load */
export interface AdminBootstrap {
  /** which account this dashboard is; the default account is Jimi's */
  account?: { slug: string; isDefault: boolean };
  site: SiteSettings;
  hosts: AdminHost[];
  eventTypes: EventType[];
  integrations: IntegrationsStatus;
  publicUrl: string;
  /** base URL to use in embed snippets (script src and iframe src); falls back to publicUrl */
  embedBaseUrl?: string;
  /** voices offered for the AI assistant */
  voiceOptions?: { id: string; label: string }[];
  /** template variables available in reminder wording */
  templateVariables?: { key: string; description: string }[];
  /** the short links and what each opens; null until the one-time setup has filled site.shortLinks */
  shortLinks?: { name: ShortName; url: string; eventTypeId: string | null }[] | null;
}

/** POST /admin/hosts → { host: AdminHost, inviteUrl } · POST /admin/hosts/:id/invite → { inviteUrl } */
export interface HostInviteResponse {
  host: AdminHost;
  inviteUrl: string;
  /** POST /admin/hosts with addToEventTypeIds: the event types the new co-host was added to */
  eventTypes?: EventType[];
  /** ...and the ones they could not be added to, with the reason */
  notAddedTo?: { id: string; message: string }[];
}

/** POST /admin/assets (body: { dataUrl, purpose }) → { id, url } */
export interface AssetUploadResponse {
  id: string;
  url: string;
}

/** GET /host/:id?t= — member self-service */
export interface HostSelfResponse {
  host: AdminHost;
  siteName: string;
  theme: Theme;
  googleConfigured: boolean;
  calendars: GoogleCalendarListItem[] | null;
}

// ───────────────────────── accounts and plans (treely.si) ─────────────────────────

export type AccountPlan = 'free_code' | 'active' | 'past_due' | 'canceled' | 'pending';

/** GET /account/plan: the plan of the account whose dashboard this is. */
export interface PublicPlan {
  isDefault: boolean;
  slug: string;
  plan: AccountPlan;
  /** whether the public pages are open */
  open: boolean;
  closedReason?: 'unverified' | 'pending' | 'past_due' | 'canceled' | 'off' | 'awaiting_approval' | 'rejected';
  /** Jimi's say on the account: a free account waits for him, a paid plan approves itself */
  approval?: 'pending' | 'approved' | 'rejected';
  verified: boolean;
  email?: string;
  /** trees counted for this account's attended meetings (server/lib/trees.ts) */
  trees: number;
  priceCents: number;
  /** the platform has its Stripe keys, so a plan can be started */
  billingReady: boolean;
  /** a Stripe customer exists, so "Manage billing" can open the portal */
  hasBilling: boolean;
  graceEndsAt?: string;
  disabled?: boolean;
}

/** GET /platform/info: what treely.si shows before anyone signs in. */
export interface PlatformInfo {
  name: string;
  signupsOpen: boolean;
  /** the platform can email (needed to prove the address at sign-up) */
  canEmail: boolean;
  codeEnabled: boolean;
  priceCents: number;
}

/**
 * GET /platform/admin/accounts: trees counted for attended meetings on every account together (Jimi's
 * included), and what paid months pledged under the old plan (90 a month, no longer added to).
 */
export interface PlatformTrees {
  total: number;
  thisMonth: number;
  pledgedBefore: number;
}

export interface SignupRequest {
  name: string;
  email: string;
  password: string;
  slug: string;
  code?: string;
  timezone?: string;
}

export interface SignupResponse {
  slug: string;
  plan: AccountPlan;
  /** where to go next: the account's dashboard */
  dashboardUrl: string;
}

/** GET /platform/admin: the Platform page of the default account's dashboard. Keys are never sent back. */
export interface PlatformSettingsView {
  freeCode: { enabled: boolean; code: string };
  signupsOpen: boolean;
  stripe: { secretKeySet: boolean; secretKeyHint: string; webhookSecretSet: boolean; priceId: string; testMode: boolean };
  /** the address to give Stripe for the webhook endpoint */
  webhookUrl: string;
  webhookEvents: string[];
}

export interface PlatformAccountRow {
  approval: 'pending' | 'approved' | 'rejected';
  id: string;
  name: string;
  slug: string;
  email: string;
  plan: AccountPlan;
  createdAt: string;
  /** trees counted for this account's attended meetings */
  trees: number;
  verified: boolean;
  disabled: boolean;
  url: string;
}
