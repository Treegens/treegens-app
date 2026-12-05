/**
 * Typed client for every route under `/meeting/api` (spec sections 4.5 and 4.6).
 * One named function per route. All of them throw ApiFailure { status, code, message, fields }.
 *
 * Response shapes this client expects (it also accepts the bare entity where a wrapper is listed):
 *   PUT  /admin/site                     → { site }
 *   POST|PUT /admin/event-types...       → { eventType }
 *   GET  /admin/hosts                    → { hosts }           PUT /admin/hosts/:id, PUT /host/:id → { host }
 *   GET  .../calendars                   → { calendars }
 *   GET|POST /admin/bookings/:id...      → { booking }
 *   POST /public/bookings/:id/(cancel|reschedule|confirm) → { booking }
 *   GET  /public/slots                   → SlotsResponse; `from` / `to` are sent as UTC ISO strings
 *
 * In dev with VITE_MOCK_API set, requests are answered by src/dev/mockApi.ts (in-memory data).
 * That branch is compiled out of production builds.
 */
import type {
  AdminBooking,
  AdminBookingsResponse,
  AdminBootstrap,
  AdminHost,
  AdminOverview,
  AssetUploadResponse,
  AuthState,
  CreateBookingRequest,
  CreateBookingResponse,
  EventType,
  GetBookingResponse,
  GoogleAccountRemoved,
  GoogleCalendarListItem,
  GoogleRemovalPreview,
  HostInviteResponse,
  HostSelfResponse,
  HostUpdate,
  IntegrationTestRequest,
  IntegrationTestResponse,
  IntegrationsStatus,
  IntegrationsUpdate,
  PlatformAccountRow,
  PlatformInfo,
  PlatformSettingsView,
  PublicBooking,
  PublicEventResponse,
  PublicPlan,
  SignupRequest,
  SignupResponse,
  PublicSite,
  SharedHoursCheck,
  ShortLinkResponse,
  ShortName,
  SiteSettings,
  SlotsResponse,
  Theme,
} from '../../shared/types';
import { ApiFailure, defaultMessageForStatus } from './apiError';
import { ACCOUNT_SLUG, STATIC_BASE } from './mount';
import { readFileAsDataUrl } from '../ui/util';

export { ApiFailure, errorMessage, isApiFailure } from './apiError';

/**
 * The path the app's pages are mounted at, without a trailing slash: "/meeting" for the default account,
 * "/<name>" on an account's pages (treely.si/<name>). The app's files are under STATIC_BASE either way.
 */
export const APP_BASE = ACCOUNT_SLUG ? `/${ACCOUNT_SLUG}` : STATIC_BASE;
export { STATIC_BASE };
/** "/meeting/api": every call goes here; an account's pages name the account in a header. */
export const API_BASE = `${STATIC_BASE}/api`;
/**
 * The API for addresses that cannot carry a header (an image, a download, a page Google is opened from):
 * "/meeting/api", or "/meeting/api/a/<name>" on an account's pages.
 */
export const API_URL_BASE = ACCOUNT_SLUG ? `${API_BASE}/a/${encodeURIComponent(ACCOUNT_SLUG)}` : API_BASE;
/** The header that names the account (server/routes/platform.ts ACCOUNT_HEADER). */
export const ACCOUNT_HEADER = 'X-Meeting-Account';

type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';
type QueryValue = string | number | boolean | null | undefined;
export type Query = Record<string, QueryValue>;

export interface CallOptions {
  /** cancel the request, e.g. when the visitor moves to another month */
  signal?: AbortSignal;
}

function queryString(query?: Query): string {
  if (!query) return '';
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === '') continue;
    params.set(key, String(value));
  }
  const s = params.toString();
  return s ? `?${s}` : '';
}

let onUnauthorized: (() => void) | null = null;

/** The dashboard shell registers this to return to the sign-in screen when the session expires. */
export function setUnauthorizedHandler(handler: (() => void) | null): void {
  onUnauthorized = handler;
}

function notifyUnauthorized(path: string, status: number): void {
  if (status === 401 && path.startsWith('/admin') && onUnauthorized) onUnauthorized();
}

async function request<T>(method: Method, path: string, options: { query?: Query; body?: unknown; signal?: AbortSignal; noAccount?: boolean } = {}): Promise<T> {
  if (import.meta.env.DEV && import.meta.env.VITE_MOCK_API) {
    const { mockRequest } = await import('../dev/mockApi');
    try {
      return await mockRequest<T>(method, path, options.query ?? {}, options.body, options.signal);
    } catch (e) {
      if (e instanceof ApiFailure) notifyUnauthorized(path, e.status);
      throw e;
    }
  }

  const headers: Record<string, string> = { Accept: 'application/json', 'X-Requested-With': 'meeting' };
  // On an account's pages every call is that account's. The platform's own pages and Jimi's send none.
  if (ACCOUNT_SLUG && !options.noAccount) headers[ACCOUNT_HEADER] = ACCOUNT_SLUG;
  let body: string | undefined;
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.body);
  }

  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}${queryString(options.query)}`, {
      method,
      headers,
      body,
      credentials: 'same-origin',
      cache: 'no-store',
      signal: options.signal,
    });
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') throw e;
    throw new ApiFailure(0, 'network', defaultMessageForStatus(0));
  }

  let data: unknown = undefined;
  if (res.status !== 204) {
    const text = await res.text().catch(() => '');
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = undefined;
      }
    }
  }

  if (!res.ok) {
    const err = (data as { error?: { code?: unknown; message?: unknown; fields?: unknown } } | undefined)?.error;
    const code = typeof err?.code === 'string' ? err.code : res.status === 401 ? 'unauthorized' : 'http_error';
    const message = typeof err?.message === 'string' && err.message ? err.message : defaultMessageForStatus(res.status);
    const fields = err?.fields && typeof err.fields === 'object' ? (err.fields as Record<string, string>) : undefined;
    notifyUnauthorized(path, res.status);
    throw new ApiFailure(res.status, code, message, fields);
  }
  return data as T;
}

/** Accepts `{ [key]: value }` or the bare value. */
function unwrap<T>(res: unknown, key: string): T {
  if (res && typeof res === 'object' && !Array.isArray(res) && key in (res as Record<string, unknown>)) {
    return (res as Record<string, unknown>)[key] as T;
  }
  return res as T;
}

const enc = encodeURIComponent;

function toIso(t: string | number | Date): string {
  return typeof t === 'string' ? t : new Date(t).toISOString();
}

// ═════════════════════════════ public ═════════════════════════════

/** GET /public/site: profile, theme and the listed event types. */
export function getPublicSite(opts?: CallOptions): Promise<PublicSite> {
  return request('GET', '/public/site', opts);
}

/** GET /public/event/:slug: one event type (also resolves unlisted ones) plus the site. 404 when unknown or inactive. */
export function getPublicEvent(slug: string, opts?: CallOptions): Promise<PublicEventResponse> {
  return request('GET', `/public/event/${enc(slug)}`, opts);
}

/** GET /public/short/:name: what jimicohen.com/meet or /pod opens right now (open, or closed with the reason). */
export function getShortLink(name: ShortName, opts?: CallOptions): Promise<ShortLinkResponse> {
  return request('GET', `/public/short/${enc(name)}`, opts);
}

export interface SlotsQuery {
  slug: string;
  durationMin: number;
  /** start of the range (inclusive): epoch ms, Date or ISO string */
  from: string | number | Date;
  /** end of the range (exclusive). The server clamps the range to 62 days. */
  to: string | number | Date;
  /** when rescheduling: the booking being moved, so its own slot counts as free */
  rescheduleBookingId?: string;
  /** manage token of that booking */
  token?: string;
}

/** GET /public/slots: bookable start times in a range, ascending. */
export function getSlots(q: SlotsQuery, opts?: CallOptions): Promise<SlotsResponse> {
  return request('GET', '/public/slots', {
    query: { slug: q.slug, duration: q.durationMin, from: toIso(q.from), to: toIso(q.to), reschedule: q.rescheduleBookingId, t: q.rescheduleBookingId ? q.token : undefined },
    signal: opts?.signal,
  });
}

/**
 * POST /public/bookings. Errors worth handling by code:
 * 409 `slot_taken` (refresh slots, keep the form), 409 `booking_limit` (too many upcoming meetings for the
 * email), 409 `in_progress` (the same request is still being saved), 503 `calendar_unavailable`,
 * 422 `invalid` (see `fields`), 429 (`phone_limit`: too many bookings with reminders for the number today;
 * `email_limit`: too many bookings made with the email address today).
 * Send the same `requestKey` on every retry of one form: a retry whose first try went through gets that booking back.
 */
export function createBooking(body: CreateBookingRequest): Promise<CreateBookingResponse> {
  return request('POST', '/public/bookings', { body });
}

/**
 * GET /public/bookings/:id?t=: a booking for its manage page. 404 for a wrong token. `as: 'host'` when the
 * page was opened from a host's link: for the signed-in owner the answer then allows what the dashboard does.
 */
export function getBooking(id: string, token: string, opts?: CallOptions & { as?: 'host' }): Promise<GetBookingResponse> {
  return request('GET', `/public/bookings/${enc(id)}`, { query: { t: token, as: opts?.as }, signal: opts?.signal });
}

/**
 * POST /public/bookings/:id/cancel. `as: 'host'` when the page was opened from a host's link: the
 * cancellation is then recorded as made by a host.
 */
export async function cancelBooking(id: string, token: string, reason?: string, as?: 'host'): Promise<PublicBooking> {
  return unwrap(await request('POST', `/public/bookings/${enc(id)}/cancel`, { body: { t: token, reason: reason || undefined, as } }), 'booking');
}

/**
 * POST /public/bookings/:id/reschedule. 409 `slot_taken` when the new time is gone, 409 / 429 `move_limit`
 * when the meeting has been moved too often. `timezone` is the invitee's own zone; with `as: 'host'` (the
 * page was opened from a host's link) leave it out, the server ignores it then anyway.
 */
export async function rescheduleBooking(id: string, token: string, start: string, timezone?: string, as?: 'host'): Promise<PublicBooking> {
  return unwrap(await request('POST', `/public/bookings/${enc(id)}/reschedule`, { body: { t: token, start, timezone, as } }), 'booking');
}

/** POST /public/bookings/:id/confirm: the invitee says "I'll be there". With `as: 'host'` the server refuses (409 `host_link`). */
export async function confirmBooking(id: string, token: string, as?: 'host'): Promise<PublicBooking> {
  return unwrap(await request('POST', `/public/bookings/${enc(id)}/confirm`, { body: { t: token, as } }), 'booking');
}

/** URL of the .ics download for a booking (GET /public/bookings/:id/ics?t=). */
export function bookingIcsUrl(id: string, token: string): string {
  return `${API_URL_BASE}/public/bookings/${enc(id)}/ics?t=${enc(token)}`;
}

/** URL an uploaded image is served from (GET /assets/:id), or null without an id. */
export function assetUrl(id: string | null | undefined): string | null {
  return id ? `${API_URL_BASE}/assets/${enc(id)}` : null;
}

/** Absolute URL of an app route, for sharing: appUrl('/intro') → "https://jimicohen.com/meeting/intro". */
export function appUrl(route = '/'): string {
  const path = route.startsWith('/') ? route : `/${route}`;
  return `${window.location.origin}${APP_BASE}${path === '/' ? '' : path}`;
}

// ═════════════════════════════ auth ═════════════════════════════

/** GET /auth/state: first run? signed in? */
export function getAuthState(opts?: CallOptions): Promise<AuthState> {
  return request('GET', '/auth/state', opts);
}

/** POST /auth/setup: first run only. Creates the admin password and signs in. */
export async function setup(input: { code: string; password: string; deviceTimezone?: string; email?: string }): Promise<void> {
  await request('POST', '/auth/setup', { body: input });
}

/** POST /auth/login. 401 for a wrong password, 429 when rate limited. */
export async function login(password: string): Promise<void> {
  await request('POST', '/auth/login', { body: { password } });
}

/** POST /auth/logout */
export async function logout(): Promise<void> {
  await request('POST', '/auth/logout', { body: {} });
}

/** POST /auth/password */
export async function changePassword(current: string, next: string): Promise<void> {
  await request('POST', '/auth/password', { body: { current, next } });
}

/** GET /auth/forgot: whether "Forgot your password?" can email a link (else the setup code is the way). */
export async function getForgotOptions(): Promise<{ byEmail: boolean }> {
  const answer = await request<{ byEmail?: unknown }>('GET', '/auth/forgot');
  return { byEmail: answer?.byEmail === true };
}

/** POST /auth/forgot: emails a reset link to the typed address when it is the owner's. The answer is the same whatever happens. */
export async function requestResetLink(email: string): Promise<{ message: string }> {
  const answer = await request<{ message?: unknown }>('POST', '/auth/forgot', { body: { email } });
  return { message: typeof answer?.message === 'string' ? answer.message : 'If that address belongs to this dashboard, a link is on its way.' };
}

/** POST /auth/reset/check: whether the link the page was opened with still works. */
export async function checkResetLink(token: string): Promise<boolean> {
  const answer = await request<{ valid?: unknown }>('POST', '/auth/reset/check', { body: { token } });
  return answer?.valid === true;
}

/** POST /auth/reset: a new password from an emailed link. Signs this browser in and every other one out. 410 when the link has ended. */
export async function resetWithLink(token: string, password: string): Promise<void> {
  await request('POST', '/auth/reset', { body: { token, password } });
}

// ═════════════════════════════ admin ═════════════════════════════

/** GET /admin/bootstrap: everything the dashboard needs on load. */
export function getBootstrap(opts?: CallOptions): Promise<AdminBootstrap> {
  return request('GET', '/admin/bootstrap', opts);
}

/** GET /admin/overview: home screen data. */
export function getOverview(opts?: CallOptions): Promise<AdminOverview> {
  return request('GET', '/admin/overview', opts);
}

/** Recursive partial for PUT /admin/site: send only what changed. Arrays are replaced whole. */
export type DeepPartial<T> = T extends (infer U)[] ? U[] : T extends object ? { [K in keyof T]?: DeepPartial<T[K]> } : T;

/** PUT /admin/site: partial site settings (profile, theme, assistant, booking, email). Returns the saved site. */
export async function saveSite(patch: DeepPartial<SiteSettings>): Promise<SiteSettings> {
  return unwrap(await request('PUT', '/admin/site', { body: patch }), 'site');
}

/** POST /admin/event-types: the server fills in defaults for everything you leave out. */
export async function createEventType(input: Partial<EventType>): Promise<EventType> {
  return unwrap(await request('POST', '/admin/event-types', { body: input }), 'eventType');
}

/** PUT /admin/event-types/:id */
export async function updateEventType(id: string, patch: Partial<EventType>): Promise<EventType> {
  return unwrap(await request('PUT', `/admin/event-types/${enc(id)}`, { body: patch }), 'eventType');
}

/** DELETE /admin/event-types/:id */
export async function deleteEventType(id: string): Promise<void> {
  await request('DELETE', `/admin/event-types/${enc(id)}`);
}

/** POST /admin/event-types/:id/duplicate */
export async function duplicateEventType(id: string): Promise<EventType> {
  return unwrap(await request('POST', `/admin/event-types/${enc(id)}/duplicate`, { body: {} }), 'eventType');
}

/** PUT /admin/event-types-order: ids in the order they should appear. */
export async function reorderEventTypes(ids: string[]): Promise<void> {
  await request('PUT', '/admin/event-types-order', { body: { ids } });
}

/**
 * POST /admin/event-types-check: for a joint meeting, whether its hosts' working hours ever line
 * up. Takes the event type as it is on screen, saved or not. Nothing is stored.
 */
export function checkSharedHours(draft: Partial<EventType>, opts?: CallOptions): Promise<SharedHoursCheck> {
  return request('POST', '/admin/event-types-check', { body: draft, signal: opts?.signal });
}

/** GET /admin/hosts */
export async function listHosts(opts?: CallOptions): Promise<AdminHost[]> {
  return unwrap(await request('GET', '/admin/hosts', opts), 'hosts');
}

/**
 * POST /admin/hosts: adds a co-host. The invite link in the answer is shown once. `addToEventTypeIds`: meetings
 * they join at once (the answer lists them in eventTypes, and any that could not be changed in notAddedTo).
 */
export function createHost(input: { name: string; email: string; addToEventTypeIds?: string[] }): Promise<HostInviteResponse> {
  return request('POST', '/admin/hosts', { body: input });
}

/** PUT /admin/brands/:id: the owner's changes to a built-in brand's look (a partial theme), logo and sender name. */
export async function updateBrand(id: string, patch: { theme?: DeepPartial<Theme>; emailFromName?: string }): Promise<SiteSettings> {
  return unwrap(await request('PUT', `/admin/brands/${enc(id)}`, { body: patch }), 'site');
}

/** PUT /admin/short-links: what a short link opens (null turns it off). `brand`: give the event the link's own look too. */
export function setShortLink(name: ShortName, eventTypeId: string | null, brand?: boolean): Promise<{ shortLinks: SiteSettings['shortLinks']; eventType?: EventType }> {
  return request('PUT', '/admin/short-links', { body: brand === undefined ? { name, eventTypeId } : { name, eventTypeId, brand } });
}

/** PUT /admin/hosts/:id */
export async function updateHost(id: string, update: HostUpdate): Promise<AdminHost> {
  return unwrap(await request('PUT', `/admin/hosts/${enc(id)}`, { body: update }), 'host');
}

/** A host update together with what the server says about the time zone. */
export interface HostZoneAnswer {
  host: AdminHost;
  /** true when this update moved the host to another zone. null when the answer does not say (the in-browser mock). */
  timezoneChanged: boolean | null;
}

function zoneAnswer(res: unknown): HostZoneAnswer {
  const changed = res && typeof res === 'object' ? (res as { timezoneChanged?: unknown }).timezoneChanged : undefined;
  return { host: unwrap<AdminHost>(res, 'host'), timezoneChanged: typeof changed === 'boolean' ? changed : null };
}

/**
 * PUT /admin/hosts/:id { deviceTimezone }: tells the server which zone this device is in. It only
 * moves a host whose zone follows their device, and `timezoneChanged` says whether it did.
 */
export async function reportDeviceZone(id: string, deviceTimezone: string): Promise<HostZoneAnswer> {
  return zoneAnswer(await request('PUT', `/admin/hosts/${enc(id)}`, { body: { deviceTimezone } }));
}

/** DELETE /admin/hosts/:id. 409 while an event type still uses the host. */
export async function deleteHost(id: string): Promise<void> {
  await request('DELETE', `/admin/hosts/${enc(id)}`);
}

/** POST /admin/hosts/:id/invite: a fresh self-service link. The old one stops working. */
export function regenerateInvite(id: string): Promise<{ inviteUrl: string; host?: AdminHost }> {
  return request('POST', `/admin/hosts/${enc(id)}/invite`, { body: {} });
}

/** GET /admin/hosts/:id/calendars: the host's Google calendars. */
export async function getHostCalendars(id: string, opts?: CallOptions): Promise<GoogleCalendarListItem[]> {
  return unwrap(await request('GET', `/admin/hosts/${enc(id)}/calendars`, opts), 'calendars');
}

/** POST /admin/hosts/:id/google/disconnect */
export async function disconnectGoogle(id: string): Promise<void> {
  await request('POST', `/admin/hosts/${enc(id)}/google/disconnect`, { body: {} });
}

/** GET /admin/hosts/:id/google/:accountId/calendars: the calendars of one Google account of the host. */
export async function getAccountCalendars(hostId: string, accountId: string, opts?: CallOptions): Promise<GoogleCalendarListItem[]> {
  return unwrap(await request('GET', `/admin/hosts/${enc(hostId)}/google/${enc(accountId)}/calendars`, opts), 'calendars');
}

/** GET /admin/hosts/:id/google/:accountId/removal: what removing that account would change. */
export function getRemovalPreview(hostId: string, accountId: string, opts?: CallOptions): Promise<GoogleRemovalPreview> {
  return request('GET', `/admin/hosts/${enc(hostId)}/google/${enc(accountId)}/removal`, opts);
}

/** DELETE /admin/hosts/:id/google/:accountId */
export function removeGoogleAccount(hostId: string, accountId: string): Promise<GoogleAccountRemoved> {
  return request('DELETE', `/admin/hosts/${enc(hostId)}/google/${enc(accountId)}`);
}

export interface BookingsQuery {
  scope: 'upcoming' | 'past' | 'cancelled';
  /** free text: invitee name or email, event title */
  q?: string;
  limit?: number;
  offset?: number;
}

/** GET /admin/bookings */
export function listBookings(query: BookingsQuery, opts?: CallOptions): Promise<AdminBookingsResponse> {
  return request('GET', '/admin/bookings', { query: { ...query }, signal: opts?.signal });
}

/** GET /admin/bookings/:id */
export async function getAdminBooking(id: string, opts?: CallOptions): Promise<AdminBooking> {
  return unwrap(await request('GET', `/admin/bookings/${enc(id)}`, opts), 'booking');
}

/** POST /admin/bookings/:id/cancel */
export async function adminCancelBooking(id: string, reason?: string): Promise<AdminBooking> {
  return unwrap(await request('POST', `/admin/bookings/${enc(id)}/cancel`, { body: { reason: reason || undefined } }), 'booking');
}

/** POST /admin/bookings/:id/no-show */
export async function setNoShow(id: string, noShow: boolean): Promise<AdminBooking> {
  return unwrap(await request('POST', `/admin/bookings/${enc(id)}/no-show`, { body: { noShow } }), 'booking');
}

/**
 * DELETE /admin/bookings/:id : erases a cancelled or past booking for good (refused with 409 for an upcoming one).
 * 409 `calendar_event_left`: the cancelled meeting's event could not be taken off Google Calendar. Ask the owner,
 * then send `leaveCalendarEvent` to delete it anyway, with the event left where it is.
 */
export async function deleteAdminBooking(id: string, opts?: { leaveCalendarEvent?: boolean }): Promise<void> {
  await request('DELETE', `/admin/bookings/${enc(id)}`, opts?.leaveCalendarEvent ? { query: { leaveCalendarEvent: 1 } } : {});
}

/** URL of the CSV export (GET /admin/bookings.csv). Use it as a download link. */
export function bookingsCsvUrl(query?: { scope?: BookingsQuery['scope']; q?: string }): string {
  return `${API_URL_BASE}/admin/bookings.csv${queryString(query)}`;
}

/** GET /admin/integrations: connection status. Never contains secrets. */
export function getIntegrations(opts?: CallOptions): Promise<IntegrationsStatus> {
  return request('GET', '/admin/integrations', opts);
}

/** PUT /admin/integrations: only the keys you send change. An empty string clears a secret. */
export async function saveIntegrations(update: IntegrationsUpdate): Promise<IntegrationsStatus> {
  return unwrap(await request('PUT', '/admin/integrations', { body: update }), 'integrations');
}

/** POST /admin/integrations/test: sends a real test email, text or call, or probes Google / Anthropic. */
export function testIntegration(body: IntegrationTestRequest): Promise<IntegrationTestResponse> {
  return request('POST', '/admin/integrations/test', { body });
}

export type AssetPurpose = 'avatar' | 'host-avatar' | 'cover' | 'logo' | 'background' | 'event-cover';

/** POST /admin/assets: uploads an image given as a data: URL (png, jpeg, webp or gif, at most 3 MB). */
export function uploadAsset(dataUrl: string, purpose: AssetPurpose | string): Promise<AssetUploadResponse> {
  return request('POST', '/admin/assets', { body: { dataUrl, purpose } });
}

export const MAX_ASSET_BYTES = 3 * 1024 * 1024;
export const ASSET_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];

/** Checks a picked file, reads it as a data URL and uploads it. Throws ApiFailure with a friendly message. */
export async function uploadImageFile(file: File, purpose: AssetPurpose | string): Promise<AssetUploadResponse & { dataUrl: string }> {
  if (!ASSET_MIME_TYPES.includes(file.type)) throw new ApiFailure(422, 'invalid', 'Please choose a PNG, JPEG, WebP or GIF image.');
  if (file.size > MAX_ASSET_BYTES) throw new ApiFailure(413, 'too_large', 'That image is larger than 3 MB. Please choose a smaller one.');
  const dataUrl = await readFileAsDataUrl(file).catch(() => {
    throw new ApiFailure(422, 'invalid', 'We could not read that file. Please try another image.');
  });
  const uploaded = await uploadAsset(dataUrl, purpose);
  return { ...uploaded, dataUrl };
}

/** DELETE /admin/assets/:id */
export async function deleteAsset(id: string): Promise<void> {
  await request('DELETE', `/admin/assets/${enc(id)}`);
}

// ═════════════════════════════ co-host self-service ═════════════════════════════

/** GET /host/:id?t=: what a co-host sees through their invite link. 404 for a wrong token. */
export function getHostSelf(id: string, token: string, opts?: CallOptions): Promise<HostSelfResponse> {
  return request('GET', `/host/${enc(id)}`, { query: { t: token }, signal: opts?.signal });
}

/** PUT /host/:id?t=: the co-host updates their own hours, zone, calendars or feeds. */
export async function updateHostSelf(id: string, token: string, update: HostUpdate): Promise<AdminHost> {
  return unwrap(await request('PUT', `/host/${enc(id)}`, { query: { t: token }, body: update }), 'host');
}

/** PUT /host/:id?t= { deviceTimezone }: the co-host's page reports the zone of the device it is opened on. */
export async function reportDeviceZoneSelf(id: string, token: string, deviceTimezone: string): Promise<HostZoneAnswer> {
  return zoneAnswer(await request('PUT', `/host/${enc(id)}`, { query: { t: token }, body: { deviceTimezone } }));
}

/** GET /host/:id/calendars?t= */
export async function getHostSelfCalendars(id: string, token: string, opts?: CallOptions): Promise<GoogleCalendarListItem[]> {
  return unwrap(await request('GET', `/host/${enc(id)}/calendars`, { query: { t: token }, signal: opts?.signal }), 'calendars');
}

/** POST /host/:id/google/disconnect?t=: the co-host disconnects their own Google Calendar. Returns the host as it is now. */
export async function disconnectGoogleSelf(id: string, token: string): Promise<AdminHost> {
  return unwrap(await request('POST', `/host/${enc(id)}/google/disconnect`, { query: { t: token }, body: {} }), 'host');
}

/** GET /host/:id/google/:accountId/calendars?t= */
export async function getAccountCalendarsSelf(id: string, token: string, accountId: string, opts?: CallOptions): Promise<GoogleCalendarListItem[]> {
  return unwrap(await request('GET', `/host/${enc(id)}/google/${enc(accountId)}/calendars`, { query: { t: token }, signal: opts?.signal }), 'calendars');
}

/** GET /host/:id/google/:accountId/removal?t= */
export function getRemovalPreviewSelf(id: string, token: string, accountId: string, opts?: CallOptions): Promise<GoogleRemovalPreview> {
  return request('GET', `/host/${enc(id)}/google/${enc(accountId)}/removal`, { query: { t: token }, signal: opts?.signal });
}

/** DELETE /host/:id/google/:accountId?t= */
export function removeGoogleAccountSelf(id: string, token: string, accountId: string): Promise<GoogleAccountRemoved> {
  return request('DELETE', `/host/${enc(id)}/google/${enc(accountId)}`, { query: { t: token } });
}

// ═════════════════════════════ google ═════════════════════════════

export interface GoogleConnectParams {
  hostId: string;
  /** where Google sends the person back to: a path under the app base, e.g. `${APP_BASE}/admin/integrations` */
  returnTo: string;
  /** also ask for permission to send email from Gmail */
  gmail?: boolean;
  /** co-host invite token when a co-host connects their own calendar */
  token?: string;
  /** "Use a different Google account": Google shows its account chooser */
  switchAccount?: boolean;
  /** "Add another Google account": Google shows its account chooser, and the account is added next to the others */
  add?: boolean;
  /** reconnect this one account (main or extra) */
  accountId?: string;
}

/**
 * URL that starts the Google OAuth redirect (GET /google/connect). Navigate the whole page to it
 * (`window.location.assign(url)`): popups are blocked by policy. The person comes back to
 * `returnTo` with `?google=connected` (and `&zone=<IANA zone>` when their time zone changed with
 * it) or `?google=error&reason=...`.
 */
export function googleConnectUrl({ hostId, returnTo, gmail = false, token, switchAccount = false, add = false, accountId }: GoogleConnectParams): string {
  if (import.meta.env.DEV && import.meta.env.VITE_MOCK_API) {
    const sep = returnTo.includes('?') ? '&' : '?';
    const intent = add ? '&mock_google_intent=extra' : accountId ? `&mock_google_intent=reconnect&mock_google_account=${enc(accountId)}` : switchAccount ? '&mock_google_intent=replace' : '';
    return `${returnTo}${sep}google=connected&mock_google_host=${enc(hostId)}${gmail ? '&mock_google_gmail=1' : ''}${intent}`;
  }
  return `${API_URL_BASE}/google/connect${queryString({
    host: hostId,
    gmail: gmail && !add ? 1 : 0,
    return: returnTo,
    t: token,
    add: add ? 1 : undefined,
    account: !add && accountId ? accountId : undefined,
    switch: switchAccount && !add && !accountId ? 1 : undefined,
  })}`;
}

/** The query parameters a return from Google leaves on the page it lands on. Read them, then remove them. */
export const GOOGLE_RETURN_PARAMS = ['google', 'reason', 'zone', 'gresult', 'gaccount', 'gnote', 'gwanted'] as const;

// ═════════════════════════════ the platform (treely.si) ═════════════════════════════

/** GET /platform/info: the price, the pledge, trees so far, whether sign-ups are open. */
export function getPlatformInfo(opts?: CallOptions): Promise<PlatformInfo> {
  return request('GET', '/platform/info', { ...opts, noAccount: true });
}

/** GET /platform/slug?name=: is this address free? */
export function checkSlug(name: string, opts?: CallOptions): Promise<{ slug: string; available: boolean; problem?: string }> {
  return request('GET', '/platform/slug', { query: { name }, ...opts, noAccount: true });
}

/** POST /platform/signup: makes the account and signs this browser in to it. */
export function signUp(body: SignupRequest): Promise<SignupResponse> {
  return request('POST', '/platform/signup', { body, noAccount: true });
}

/** POST /platform/verify: the link from the sign-up email, used once. Signs this browser in. */
export function verifySignup(slug: string, token: string): Promise<{ slug: string; dashboardUrl: string; already?: boolean }> {
  return request('POST', '/platform/verify', { body: { slug, t: token }, noAccount: true });
}

/** GET /account/plan: this account's plan (its dashboard only). */
export function getPlan(opts?: CallOptions): Promise<PublicPlan> {
  return request('GET', '/account/plan', opts);
}

/** POST /account/checkout: the address of Stripe Checkout for the plan. */
export async function startPlanCheckout(): Promise<string> {
  return (await request<{ url: string }>('POST', '/account/checkout', { body: {} })).url;
}

/** POST /account/portal: the address of Stripe's billing page. */
export async function openBillingPortal(): Promise<string> {
  return (await request<{ url: string }>('POST', '/account/portal', { body: {} })).url;
}

/** POST /account/verify/resend: the link that proves the email, once more. */
export async function resendVerifyEmail(): Promise<void> {
  await request('POST', '/account/verify/resend', { body: {} });
}

/** GET /platform/admin: the Platform page (the default account's dashboard). */
export function getPlatformAdmin(opts?: CallOptions): Promise<PlatformSettingsView> {
  return request('GET', '/platform/admin', { ...opts, noAccount: true });
}

export interface PlatformAdminUpdate {
  freeCode?: { enabled?: boolean; code?: string };
  signupsOpen?: boolean;
  stripe?: { secretKey?: string; webhookSecret?: string; priceId?: string };
}

/** PUT /platform/admin: only what is sent changes; an empty key clears it. */
export function savePlatformAdmin(update: PlatformAdminUpdate): Promise<PlatformSettingsView> {
  return request('PUT', '/platform/admin', { body: update, noAccount: true });
}

/** GET /platform/admin/accounts */
export function getPlatformAccounts(opts?: CallOptions): Promise<{ accounts: PlatformAccountRow[]; trees: PlatformInfo['trees'] }> {
  return request('GET', '/platform/admin/accounts', { ...opts, noAccount: true });
}

/** PUT /platform/admin/accounts/:id: switch an account off, or on again. */
export async function setAccountDisabled(id: string, disabled: boolean): Promise<PlatformAccountRow> {
  return unwrap(await request('PUT', `/platform/admin/accounts/${enc(id)}`, { body: { disabled }, noAccount: true }), 'account');
}

/** PUT /platform/admin/accounts/:id: approve an account, reject it, or put it back to waiting. */
export async function setAccountApproval(id: string, approval: 'approved' | 'rejected' | 'pending'): Promise<PlatformAccountRow> {
  return unwrap(await request('PUT', `/platform/admin/accounts/${enc(id)}`, { body: { approval }, noAccount: true }), 'account');
}

export interface AccountPreview {
  profile: { name: string; headline: string; welcome: string; links: { label: string; url: string }[] };
  eventTypes: { title: string; description: string; active: boolean; slug: string }[];
  url: string;
}

/** GET /platform/admin/accounts/:id/preview: what a waiting account put on its page, as text. */
export function getAccountPreview(id: string, opts?: CallOptions): Promise<AccountPreview> {
  return request('GET', `/platform/admin/accounts/${enc(id)}/preview`, { ...opts, noAccount: true });
}
