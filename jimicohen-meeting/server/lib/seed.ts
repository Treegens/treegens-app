/**
 * The one-time changes to the live data: the setup of the short links (docs: README, "Short links"), and
 * after it the move of the voice assistant off the old default model, the hours moves, and the move of every
 * host who followed Google Calendar's time zone back to following their device.
 *
 *   jimicohen.com/meet  opens a meeting with the owner alone: the starter "Meeting" (renamed "Meeting with
 *                       Jimi" while it still has its starter title), or another solo meeting of theirs. The
 *                       name reads in a sentence ("Your Meeting with Jimi is confirmed"); the link's own
 *                       preview says "Meet with Jimi" (shared/shortLinks.ts).
 *   jimicohen.com/pod   opens the Eco Champions conversation: a joint meeting of the owner and every
 *                       co-host, in the Eco Champions look. A joint meeting the owner made whose name
 *                       already says Eco Champions or podcast is used; otherwise a new, unlisted one is made.
 *
 * Who runs it: only the scheduled function of the published deploy (netlify/functions/cron.mts passes
 * `oneTimeMoves`), and locally the dev route POST /dev/one-time-moves. Never a page view, the dashboard,
 * a draft deploy, the dev server's timer or POST /dev/run-jobs.
 *
 * Safe to run twice and at the same time: each step only fills in what is missing (a key absent from the
 * map, an event with a fixed id, a brand on an event that has none), so a second run finds everything in
 * place and writes nothing. A permanent marker (`migrations/short-links-v1`, never pruned) is written last.
 * It never edits the profile, the site's look, the welcome text, or any event's description, lengths,
 * hosts or hours; it renames only the untouched starter title.
 */
import { ECO_CHAMPIONS_BRAND_ID, isBrandId } from '../../shared/brands';
import { ALL_DAY_HOURS, DEFAULT_ASSISTANT, WEEKDAY_HOURS, defaultTextReminders, newEventType } from '../../shared/defaults';
import type { EventType, Host, ReminderRule, ShortName, SiteSettings } from '../../shared/types';
import { freeSlug } from './admin/event-types';
import type { Ctx, KV } from './ctx';
import { KEYS, getSecrets, listHosts, getSite, updateEventTypes, updateHost, updateSite } from './repo';
import { firstName } from './templates';

export const MOVE_MARKER = `${KEYS.migrationPrefix}short-links-v1`;

export const MEET_EVENT_ID = 'evt_meet_with_jimi';
export const POD_EVENT_ID = 'evt_eco_champions';
export const POD_TITLE = 'Eco Champions conversation';
export const POD_DESCRIPTION =
  'A conversation with the hosts of Eco Champions, the podcast interviewing the forces of nature on climate and sustainability. Guests, partners and fellow champions of the living earth are all welcome. Pick a time that suits you and it goes straight into our calendars.';
/** The starter event's title, the only title the setup ever changes. */
const STARTER_TITLE = 'Meeting';
const MAX_HOSTS = 20;
/** A joint meeting with one of these in its title or link is taken over for /pod. */
const POD_WORDS = ['eco', 'champion', 'pod'];

export interface LinkReport {
  eventTypeId: string;
  created?: boolean;
  renamed?: boolean;
  branded?: boolean;
  takenOver?: boolean;
}

export interface SeedReport {
  meet?: LinkReport | 'kept';
  pod?: LinkReport | 'kept';
}

export interface Plan {
  /** the next event type list; unchanged when nothing needs doing */
  list: EventType[];
  changed: boolean;
  /** the event type each missing link should open */
  targets: Partial<Record<ShortName, string>>;
  report: SeedReport;
}

function byPosition(a: EventType, b: EventType): number {
  return a.position - b.position || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
}

function nextPosition(list: EventType[]): number {
  return list.reduce((max, e) => Math.max(max, Number.isFinite(e.position) ? e.position : 0), -1) + 1;
}

/**
 * What to do to the event types and the link map, worked out from what is stored. Pure: tested on its own,
 * and run again inside the compare-and-swap on the freshest list (it ends the same way on its own output).
 */
export function planShortLinks(input: EventType[], hosts: Host[], site: SiteSettings, nowIso: string): Plan {
  const list = structuredClone(input).sort(byPosition);
  const ownerId = site.ownerHostId;
  const owner = hosts.find((h) => h.id === ownerId) ?? hosts.find((h) => h.role === 'owner') ?? null;
  const links = site.shortLinks ?? {};
  const targets: Plan['targets'] = {};
  const report: SeedReport = {};
  let changed = false;
  const taken = (): Set<string> => new Set(list.map((e) => e.slug.toLowerCase()));

  // ── /meet: a meeting with the owner alone, in their own look ──
  if (!('meet' in links)) {
    const solo = (e: EventType): boolean => e.kind === 'solo' && e.hostIds.length === 1 && e.hostIds[0] === ownerId && !isBrandId(e.brandId);
    const publicFirst = (a: EventType, b: EventType): number => Number(a.visibility !== 'public') - Number(b.visibility !== 'public');
    const pick = (active: boolean): EventType | undefined => {
      const starter = list.find((e) => e.id === 'evt_meeting' && solo(e) && e.active === active);
      return starter ?? list.filter((e) => solo(e) && e.active === active).sort((a, b) => publicFirst(a, b) || byPosition(a, b))[0];
    };
    // An active one first: a paused one only when there is nothing else, so /meet does not start out closed.
    let target = pick(true) ?? pick(false);
    const who = firstName(owner?.name ?? '') || firstName(site.profile?.name ?? '') || 'me';
    let created = false;
    let renamed = false;
    if (!target) {
      const existing = list.find((e) => e.id === MEET_EVENT_ID);
      if (existing) target = existing;
      else {
        target = newEventType(nowIso, {
          id: MEET_EVENT_ID,
          slug: freeSlug(`meet-with-${who}`, taken()),
          title: `Meeting with ${who}`,
          description: 'Partnerships, speaking, press or a deeper conversation.',
          emoji: '🌱',
          hostIds: [ownerId],
          durations: [30, 45, 60],
          defaultDuration: 30,
          position: nextPosition(list),
        });
        list.push(target);
        created = true;
        changed = true;
      }
    }
    if (target.title === STARTER_TITLE) {
      target.title = `Meeting with ${who}`;
      renamed = true;
      changed = true;
    }
    targets.meet = target.id;
    report.meet = { eventTypeId: target.id, ...(created ? { created } : {}), ...(renamed ? { renamed } : {}) };
  } else {
    report.meet = 'kept';
  }

  // ── /pod: the Eco Champions conversation, the owner and every co-host ──
  if (!('pod' in links)) {
    let target: EventType | undefined =
      list.find((e) => e.id === POD_EVENT_ID && e.brandId === ECO_CHAMPIONS_BRAND_ID) ?? list.find((e) => e.brandId === ECO_CHAMPIONS_BRAND_ID);
    let entry: LinkReport | null = target ? { eventTypeId: target.id } : null;
    if (!target) {
      const says = (e: EventType): boolean => {
        const text = `${e.title} ${e.slug}`.toLowerCase();
        return POD_WORDS.some((w) => text.includes(w));
      };
      const joint = list
        .filter((e) => e.active === true && e.kind === 'collective' && e.hostIds.length >= 2 && e.hostIds.includes(ownerId) && !isBrandId(e.brandId) && says(e))
        .sort((a, b) => b.hostIds.length - a.hostIds.length || b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
      if (joint[0]) {
        target = joint[0];
        target.brandId = ECO_CHAMPIONS_BRAND_ID;
        changed = true;
        entry = { eventTypeId: target.id, takenOver: true, branded: true };
      }
    }
    if (!target) {
      const existing = list.find((e) => e.id === POD_EVENT_ID);
      if (existing) {
        // Made by an earlier run that did not finish, and changed since: it is used as it is.
        target = existing;
        entry = { eventTypeId: existing.id };
      } else {
        const members = hosts
          .filter((h) => h.role === 'member' && h.id !== ownerId)
          .sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? '') || a.id.localeCompare(b.id));
        const hostIds = [ownerId, ...members.map((h) => h.id)].slice(0, MAX_HOSTS);
        target = newEventType(nowIso, {
          id: POD_EVENT_ID,
          slug: freeSlug('eco-champions', taken()),
          title: POD_TITLE,
          description: POD_DESCRIPTION,
          emoji: '🌿',
          color: '',
          kind: hostIds.length > 1 ? 'collective' : 'solo',
          hostIds,
          durations: [30, 60],
          defaultDuration: 30,
          locations: [{ type: 'google_meet' }],
          visibility: 'unlisted',
          active: true,
          brandId: ECO_CHAMPIONS_BRAND_ID,
          position: nextPosition(list),
        });
        list.push(target);
        changed = true;
        entry = { eventTypeId: target.id, created: true, branded: true };
      }
    }
    targets.pod = target.id;
    report.pod = entry ?? { eventTypeId: target.id };
  } else {
    report.pod = 'kept';
  }

  return { list, changed, targets, report };
}

/** Stores that have seen the marker. Each production request opens its own store, so there it is one read per run. */
const DONE = new WeakSet<KV>();

/**
 * Runs the setup once. Returns what it did, or 'already_done' when the marker is there. Throws when the
 * store fails (the scheduled run wraps it, so the reminders still go out).
 */
export async function runShortLinkMove(ctx: Ctx, opts?: { readMarker?: boolean }): Promise<SeedReport | 'already_done'> {
  // The dev route always reads the marker: a local store can be wiped (POST /dev/reset) under a live server.
  if (!opts?.readMarker && DONE.has(ctx.kv)) return 'already_done';
  if (await ctx.kv.getJSON(MOVE_MARKER)) {
    DONE.add(ctx.kv);
    return 'already_done';
  }
  const now = ctx.now().toISOString();
  const [site, hosts] = await Promise.all([getSite(ctx), listHosts(ctx)]);

  // Step 1: the event types, in one swap of the list.
  const plan = await updateEventTypes<Plan>(ctx, (list) => {
    const p = planShortLinks(list, hosts, site, now);
    return p.changed ? { next: p.list, result: p } : { keep: p };
  });

  // Step 2: the link map, each key only while it is still missing. A choice made in the meantime wins.
  await updateSite(ctx, (fresh) => {
    const current = fresh.shortLinks ?? {};
    const next = { ...current };
    for (const [name, id] of Object.entries(plan.targets) as [ShortName, string][]) {
      if (!(name in next)) next[name] = id;
    }
    return { ...fresh, shortLinks: next };
  });

  // Step 3: the marker, last, so a run that stopped half way is finished by the next one.
  await ctx.kv.setJSON(MOVE_MARKER, { at: now, report: plan.report }, { onlyIfNew: true });
  DONE.add(ctx.kv);
  ctx.log('info', 'short links: one-time setup done', plan.report);
  return plan.report;
}

// ───────────────────────── the voice assistant's model ─────────────────────────

export const MODEL_MOVE_MARKER = `${KEYS.migrationPrefix}assistant-model-v1`;
/** The default model before Claude Haiku 5.5 with thinking off took over (server/lib/voice.ts DEFAULT_MODEL). */
export const OLD_DEFAULT_MODEL = 'claude-opus-5-5';

const MODEL_DONE = new WeakSet<KV>();

/**
 * Moves the voice assistant off the old default model, once. A site that says "claude-opus-5-5" while no
 * Anthropic key was ever saved (none in the dashboard, and no real one in the environment: getSecrets applies
 * the environment rule in runtime.ts) only says so because that was the default, so it gets the new default.
 * With a key saved the owner may have chosen it, and it stays. Run and guarded like the short link setup above:
 * the deploy's scheduled function and POST /dev/one-time-moves, a compare-and-swap, the marker written last.
 */
export async function runAssistantModelMove(ctx: Ctx, opts?: { readMarker?: boolean }): Promise<'moved' | 'kept' | 'already_done'> {
  if (!opts?.readMarker && MODEL_DONE.has(ctx.kv)) return 'already_done';
  if (await ctx.kv.getJSON(MODEL_MOVE_MARKER)) {
    MODEL_DONE.add(ctx.kv);
    return 'already_done';
  }
  const keySaved = !!(await getSecrets(ctx)).anthropic?.apiKey?.trim();
  let moved = false;
  // Read first, so a site that has nothing to change is not written to.
  if (!keySaved && (await getSite(ctx)).assistant?.model === OLD_DEFAULT_MODEL) {
    await updateSite(ctx, (fresh) => {
      moved = fresh.assistant?.model === OLD_DEFAULT_MODEL;
      return moved ? { ...fresh, assistant: { ...fresh.assistant, model: DEFAULT_ASSISTANT.model } } : fresh;
    });
  }
  const result = moved ? 'moved' : 'kept';
  await ctx.kv.setJSON(MODEL_MOVE_MARKER, { at: ctx.now().toISOString(), result, keySaved }, { onlyIfNew: true });
  MODEL_DONE.add(ctx.kv);
  ctx.log('info', 'assistant model: one-time move done', { result, keySaved });
  return result;
}

const HOURS_MOVE_MARKER = 'migrations/open-hours-v1';
const HOURS_DONE = new WeakSet<KV>();

/** True for a schedule still exactly as the old starter left it: weekdays 9 to 5, no days off or extra hours. */
function untouchedStarter(s: Host['schedules'][number]): boolean {
  return (s.overrides ?? []).length === 0 && JSON.stringify(s.weekly) === JSON.stringify(WEEKDAY_HOURS);
}

/**
 * Opens the old starter hours, once. Every host's schedule that still reads weekdays 9 to 5 exactly as the
 * starter made it becomes every day, all day, so any free spot in the connected calendars can be booked.
 * A schedule anyone has changed stays as it is. Run and guarded like the moves above.
 */
export async function runOpenHoursMove(ctx: Ctx, opts?: { readMarker?: boolean }): Promise<{ opened: number } | 'already_done'> {
  if (!opts?.readMarker && HOURS_DONE.has(ctx.kv)) return 'already_done';
  if (await ctx.kv.getJSON(HOURS_MOVE_MARKER)) {
    HOURS_DONE.add(ctx.kv);
    return 'already_done';
  }
  let opened = 0;
  for (const host of await listHosts(ctx)) {
    if (!host.schedules.some(untouchedStarter)) continue;
    let changed = 0; // counted inside the write, which may run again on a conflict
    await updateHost(ctx, host.id, (fresh) => {
      changed = 0;
      const schedules = fresh.schedules.map((s) => {
        if (!untouchedStarter(s)) return s;
        changed++;
        return { ...s, weekly: structuredClone(ALL_DAY_HOURS) };
      });
      return { ...fresh, schedules };
    });
    opened += changed;
  }
  await ctx.kv.setJSON(HOURS_MOVE_MARKER, { at: ctx.now().toISOString(), opened }, { onlyIfNew: true });
  HOURS_DONE.add(ctx.kv);
  ctx.log('info', 'hours: one-time move done', { opened });
  return { opened };
}

const OWNER_HOURS_MARKER = 'migrations/owner-all-day-v1';
const OWNER_HOURS_DONE = new WeakSet<KV>();

/**
 * The owner asked for every free spot in their calendar to be bookable (2026-11-28), whatever hours they
 * had saved. Once: every schedule of the owner becomes every day, all day (date overrides kept), and every
 * event type the owner hosts loses its extra hour window and its daily cap. Co-hosts keep their own hours.
 */
export async function runOwnerAllDayMove(ctx: Ctx, opts?: { readMarker?: boolean }): Promise<{ schedules: number; eventTypes: number } | 'already_done'> {
  if (!opts?.readMarker && OWNER_HOURS_DONE.has(ctx.kv)) return 'already_done';
  if (await ctx.kv.getJSON(OWNER_HOURS_MARKER)) {
    OWNER_HOURS_DONE.add(ctx.kv);
    return 'already_done';
  }
  const owner = (await listHosts(ctx)).find((h) => h.role === 'owner');
  let schedules = 0;
  let eventTypes = 0;
  if (owner) {
    await updateHost(ctx, owner.id, (fresh) => {
      schedules = fresh.schedules.length;
      return { ...fresh, schedules: fresh.schedules.map((s) => ({ ...s, weekly: structuredClone(ALL_DAY_HOURS) })) };
    });
    await updateEventTypes(ctx, (list) => {
      eventTypes = 0;
      const next = list.map((e) => {
        if (!e.hostIds.includes(owner.id)) return e;
        const sch = e.scheduling;
        if (!sch.restrictHours && (sch.maxPerDay ?? null) === null) return e;
        eventTypes++;
        return { ...e, scheduling: { ...sch, restrictHours: null, maxPerDay: null } };
      });
      return eventTypes ? { next, result: undefined } : { keep: undefined };
    });
  }
  await ctx.kv.setJSON(OWNER_HOURS_MARKER, { at: ctx.now().toISOString(), schedules, eventTypes }, { onlyIfNew: true });
  OWNER_HOURS_DONE.add(ctx.kv);
  ctx.log('info', 'owner hours: one-time move done', { schedules, eventTypes });
  return { schedules, eventTypes };
}

// ───────────────────────── time zones follow the device ─────────────────────────

export const ZONE_MOVE_MARKER = `${KEYS.migrationPrefix}zone-follows-device-v1`;
const ZONE_MOVE_DONE = new WeakSet<KV>();

/**
 * The owner asked for the time zone to be the one they are in, automatically (2026-11-29). Until then the first
 * Google connection moved a host who followed their device over to "Follow Google Calendar", which kept the
 * calendar's zone however far they travelled. Once: every host in "google" mode goes back to "device". The zone
 * itself stays as it is until their next visit to the dashboard or their own page reports the device's zone.
 * A host who chose "Keep it fixed" is left alone. Run and guarded like the moves above; logs counts only.
 */
export async function runZoneFollowsDeviceMove(ctx: Ctx, opts?: { readMarker?: boolean }): Promise<{ moved: number; hosts: number } | 'already_done'> {
  if (!opts?.readMarker && ZONE_MOVE_DONE.has(ctx.kv)) return 'already_done';
  if (await ctx.kv.getJSON(ZONE_MOVE_MARKER)) {
    ZONE_MOVE_DONE.add(ctx.kv);
    return 'already_done';
  }
  const hosts = await listHosts(ctx);
  let moved = 0;
  for (const host of hosts) {
    // Read first, so a host with nothing to change is not written to.
    if (host.timezoneMode !== 'google') continue;
    let changed = false; // decided inside the write, which may run again on a conflict
    await updateHost(ctx, host.id, (fresh) => {
      changed = fresh.timezoneMode === 'google';
      return changed ? { ...fresh, timezoneMode: 'device' } : fresh;
    });
    if (changed) moved++;
  }
  await ctx.kv.setJSON(ZONE_MOVE_MARKER, { at: ctx.now().toISOString(), moved, hosts: hosts.length }, { onlyIfNew: true });
  ZONE_MOVE_DONE.add(ctx.kv);
  ctx.log('info', 'time zones: one-time move done', { moved, hosts: hosts.length });
  return { moved, hosts: hosts.length };
}

// ───────────────────────── texts a day and an hour before ─────────────────────────

export const TEXT_TIMES_MARKER = `${KEYS.migrationPrefix}telnyx-text-times-v1`;
const TEXT_TIMES_DONE = new WeakSet<KV>();

/** The one text rule the old default gave every meeting type: to the guest, 15 minutes before. */
function oldDefaultText(r: ReminderRule): boolean {
  return r.channel === 'sms' && r.audience === 'invitee' && r.trigger === 'before_start' && r.offsetMinutes === 15;
}

/**
 * With Telnyx sending the texts (2026-12), a guest's reminder texts go 24 hours and 1 hour before the meeting.
 * Once, for Jimi's own account (the deploy's scheduled run only does this one): every meeting type whose texts
 * to the guest are exactly the old default (one text, 15 minutes before) gets the two new ones in its place,
 * switched on or off as the old one was. A meeting type with any other texts to the guest was set up by hand
 * and stays as it is. Emails, calls and texts to the host are not touched. Run and guarded like the moves above.
 */
export async function runTelnyxTextTimesMove(ctx: Ctx, opts?: { readMarker?: boolean }): Promise<{ eventTypes: number } | 'already_done'> {
  if (!opts?.readMarker && TEXT_TIMES_DONE.has(ctx.kv)) return 'already_done';
  if (await ctx.kv.getJSON(TEXT_TIMES_MARKER)) {
    TEXT_TIMES_DONE.add(ctx.kv);
    return 'already_done';
  }
  let eventTypes = 0; // counted inside the write, which may run again on a conflict
  await updateEventTypes(ctx, (list) => {
    eventTypes = 0;
    const next = list.map((e) => {
      const texts = e.reminders.filter((r) => r.channel === 'sms' && r.audience === 'invitee');
      if (texts.length !== 1 || !oldDefaultText(texts[0])) return e;
      const taken = new Set(e.reminders.filter((r) => r !== texts[0]).map((r) => r.id));
      const fresh = defaultTextReminders(texts[0].enabled).map((r) => (taken.has(r.id) ? { ...r, id: `${r.id}_text` } : r));
      eventTypes++;
      return { ...e, reminders: e.reminders.flatMap((r) => (r === texts[0] ? fresh : [r])) };
    });
    return eventTypes ? { next, result: undefined } : { keep: undefined };
  });
  await ctx.kv.setJSON(TEXT_TIMES_MARKER, { at: ctx.now().toISOString(), eventTypes }, { onlyIfNew: true });
  TEXT_TIMES_DONE.add(ctx.kv);
  ctx.log('info', 'text times: one-time move done', { eventTypes });
  return { eventTypes };
}
