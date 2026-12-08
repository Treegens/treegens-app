/**
 * Trees: one tree for every meeting that was attended, credited to the person who booked it.
 *
 * The rule. A booking counts as attended when it is confirmed (not cancelled), its end is at least 24 hours
 * ago, and the host has not marked it a no-show. Marking a no-show later takes the tree back; clearing a
 * no-show later gives it. Only meetings that end at or after the account's start marker count (the first
 * scheduled run after this went live): nothing before it is ever counted.
 *
 * How it stays exact.
 *   - The booking itself carries the marker (`booking.tree`), written with compare-and-swap. A booking has
 *     at most one tree, whoever looks at it and however often.
 *   - The account's tally (`trees/state` in the account's own store: its total, a count per month, the start
 *     marker) is changed by named operations. It remembers the last few hundred operation ids, so applying
 *     one twice changes nothing. The marker stays `pending` until the tally has it, and whoever finds a
 *     pending marker finishes it.
 *
 * How it stays cheap. The scheduled run reads one small record per account. It reads the booking index only
 * when something can be due: `nextAt` is the earliest "end + 24 hours" among the meetings it has not settled
 * yet, and never later than a day after the last look. A meeting booked or moved after that look ends after
 * it, so it cannot be due before then.
 */
import type { Booking } from '../../shared/types';
import { randomId } from './crypto';
import type { Ctx } from './ctx';
import { getBooking, getBookingIndex, updateBooking } from './repo';
import { DAY_MS } from './time';

/** How long after a meeting ends the host has to mark a no-show before the tree is counted. */
export const TREE_WAIT_MS = DAY_MS;

export const TREE_STATE_KEY = 'trees/state';
const KEEP_OPS = 400;
const KEEP_TODO = 200;
const CAS_ATTEMPTS = 16;
/** Bookings one run settles at most; the rest wait two minutes for the next run. */
const SWEEP_LIMIT = 200;

export interface TreeState {
  /** when counting started for this account: meetings that ended before it never count */
  startAt: string;
  /** trees counted so far */
  total: number;
  /** per calendar month (UTC) of the count: "2026-12" → 3 */
  months: Record<string, number>;
  /** every meeting that ended at or before this moment has been looked at */
  sweptTo: string;
  /** the next moment a scheduled run has to look at the booking index */
  nextAt: string;
  /** the last operations applied to the total, newest last: applying one again changes nothing */
  ops: string[];
  /** bookings whose tree changed outside the scheduled run and may not have reached the total yet */
  todo: string[];
}

export interface TreeTotals {
  total: number;
  thisMonth: number;
}

function monthOf(date: Date): string {
  return date.toISOString().slice(0, 7);
}

function count(n: unknown): number {
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function tidy(raw: Partial<TreeState> | null): TreeState | null {
  if (!raw || typeof raw.startAt !== 'string' || !Number.isFinite(Date.parse(raw.startAt))) return null;
  const months: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw.months ?? {})) if (/^\d{4}-\d{2}$/.test(k) && count(v) > 0) months[k] = count(v);
  return {
    startAt: raw.startAt,
    total: count(raw.total),
    months,
    sweptTo: typeof raw.sweptTo === 'string' && Number.isFinite(Date.parse(raw.sweptTo)) ? raw.sweptTo : raw.startAt,
    nextAt: typeof raw.nextAt === 'string' && Number.isFinite(Date.parse(raw.nextAt)) ? raw.nextAt : raw.startAt,
    ops: Array.isArray(raw.ops) ? raw.ops.filter((o): o is string => typeof o === 'string') : [],
    todo: Array.isArray(raw.todo) ? raw.todo.filter((o): o is string => typeof o === 'string') : [],
  };
}

export async function getTreeState(ctx: Ctx): Promise<TreeState | null> {
  return tidy(await ctx.kv.getJSON<Partial<TreeState>>(TREE_STATE_KEY));
}

/** The account's trees: all of them, and the ones counted this calendar month. Zero before counting started. */
export async function getTreeTotals(ctx: Ctx): Promise<TreeTotals> {
  const state = await getTreeState(ctx);
  return { total: state?.total ?? 0, thisMonth: state?.months[monthOf(ctx.now())] ?? 0 };
}

/**
 * Compare-and-swap on the tally. `fn` gets the fresh record (null before counting started) and answers the
 * next one, or null to leave it. It may run more than once.
 */
async function updateState(ctx: Ctx, fn: (s: TreeState | null) => TreeState | null): Promise<TreeState | null> {
  for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
    const found = await ctx.kv.getJSONWithEtag<Partial<TreeState>>(TREE_STATE_KEY);
    const current = tidy(found?.value ?? null);
    const next = fn(current);
    if (!next) return current;
    const written = await ctx.kv.setJSON(TREE_STATE_KEY, next, found ? { onlyIfMatch: found.etag } : { onlyIfNew: true });
    if (written.modified) return next;
    await Promise.resolve();
  }
  throw new Error('trees: the tally is busy');
}

/** Starts counting for this account, once: the start marker is now. Answers the record either way. */
export async function ensureTreeStart(ctx: Ctx): Promise<TreeState> {
  const nowIso = ctx.now().toISOString();
  const state = await updateState(ctx, (s) => (s ? null : { startAt: nowIso, total: 0, months: {}, sweptTo: nowIso, nextAt: nowIso, ops: [], todo: [] }));
  if (!state) throw new Error('trees: the start marker could not be saved');
  return state;
}

/** Adds or takes back one tree in the tally, once per operation id. */
async function applyOp(ctx: Ctx, op: string, delta: 1 | -1, month: string): Promise<void> {
  await updateState(ctx, (s) => {
    if (!s || s.ops.includes(op)) return null;
    const months = { ...s.months };
    const inMonth = Math.max(0, (months[month] ?? 0) + delta);
    if (inMonth > 0) months[month] = inMonth;
    else delete months[month];
    return { ...s, total: Math.max(0, s.total + delta), months, ops: [...s.ops, op].slice(-KEEP_OPS) };
  });
}

/** Whether this booking should have a tree right now. Pure. */
export function attended(b: Pick<Booking, 'status' | 'end' | 'attendance'>, nowMs: number, startMs: number): boolean {
  const endMs = Date.parse(b.end);
  if (b.status !== 'confirmed' || !Number.isFinite(endMs) || !Number.isFinite(startMs)) return false;
  if (b.attendance?.noShow === true) return false;
  return endMs >= startMs && nowMs >= endMs + TREE_WAIT_MS;
}

export type TreeOutcome = 'counted' | 'removed' | 'unchanged';

/**
 * Brings one booking's tree in line with the rule: counts it, takes it back, or leaves it. Safe to run any
 * number of times, by the scheduled run and by the dashboard at once.
 */
export async function settleBookingTree(ctx: Ctx, bookingId: string, state?: TreeState | null): Promise<TreeOutcome> {
  const tally = state ?? (await getTreeState(ctx));
  if (!tally) return 'unchanged';
  const startMs = Date.parse(tally.startAt);
  let booking = await getBooking(ctx, bookingId);
  if (!booking) return 'unchanged';

  // A change that was written to the booking but never reached the tally is finished first.
  if (booking.tree?.pending) booking = await finish(ctx, booking);

  const nowMs = ctx.now().getTime();
  const want = attended(booking, nowMs, startMs);
  const has = booking.tree?.counted === true;
  if (want === has) return 'unchanged';

  const at = new Date(nowMs).toISOString();
  const op = randomId('tree');
  let changed = false;
  const saved = await updateBooking(ctx, booking.id, (b) => {
    changed = false;
    // The freshest copy decides: somebody else may have settled it meanwhile.
    if (b.tree?.pending || attended(b, nowMs, startMs) !== want || (b.tree?.counted === true) === want) return b;
    changed = true;
    return {
      ...b,
      // A tree that is taken back leaves the month it was counted in.
      tree: { counted: want, at, month: want ? monthOf(new Date(nowMs)) : (b.tree?.month ?? monthOf(new Date(nowMs))), op, pending: true },
      timeline: [...(b.timeline ?? []), { at, type: want ? 'tree_counted' : 'tree_removed' }],
    };
  });
  if (!saved || !changed) {
    if (saved?.tree?.pending) await finish(ctx, saved);
    return 'unchanged';
  }
  await finish(ctx, saved);
  return want ? 'counted' : 'removed';
}

/** Applies a pending marker to the tally and clears `pending`. */
async function finish(ctx: Ctx, booking: Booking): Promise<Booking> {
  const marker = booking.tree;
  if (!marker?.pending) return booking;
  await applyOp(ctx, marker.op, marker.counted ? 1 : -1, marker.month);
  const saved = await updateBooking(ctx, booking.id, (b) => (b.tree?.pending && b.tree.op === marker.op ? { ...b, tree: { counted: b.tree.counted, at: b.tree.at, month: b.tree.month, op: b.tree.op } } : b));
  return saved ?? booking;
}

/**
 * For the dashboard: the booking's no-show mark just changed. The booking is noted in the tally first, so a
 * change that is interrupted half way is finished by the next scheduled run.
 */
export async function settleTreeAfterChange(ctx: Ctx, bookingId: string): Promise<TreeOutcome> {
  const state = await updateState(ctx, (s) => (!s || s.todo.includes(bookingId) ? null : { ...s, todo: [...s.todo, bookingId].slice(-KEEP_TODO) }));
  if (!state) return 'unchanged';
  const outcome = await settleBookingTree(ctx, bookingId, state);
  await updateState(ctx, (s) => (s && s.todo.includes(bookingId) ? { ...s, todo: s.todo.filter((id) => id !== bookingId) } : null));
  return outcome;
}

export interface TreeSweep {
  /** trees counted by this run */
  counted: number;
  /** trees taken back by this run */
  removed: number;
  /** bookings looked at */
  checked: number;
  /** the booking index was not read: nothing could be due yet */
  idle?: true;
  /** counting started with this run */
  started?: true;
}

/**
 * The scheduled run's part: counts a tree for every meeting that became "attended" since the last look.
 * `untilMs` is when the run has to stop; what it does not get to waits for the next run.
 */
export async function countAttendedTrees(ctx: Ctx, untilMs = Number.POSITIVE_INFINITY): Promise<TreeSweep> {
  const out: TreeSweep = { counted: 0, removed: 0, checked: 0 };
  const state = await getTreeState(ctx);
  if (!state) {
    await ensureTreeStart(ctx);
    return { ...out, started: true };
  }
  const tally = (outcome: TreeOutcome): void => {
    if (outcome === 'counted') out.counted++;
    else if (outcome === 'removed') out.removed++;
  };

  // Changes made from the dashboard that may have been interrupted.
  for (const id of state.todo) {
    if (ctx.now().getTime() >= untilMs) return out;
    out.checked++;
    tally(await settleBookingTree(ctx, id, state));
    await updateState(ctx, (s) => (s && s.todo.includes(id) ? { ...s, todo: s.todo.filter((x) => x !== id) } : null));
  }

  const nowMs = ctx.now().getTime();
  if (nowMs < Date.parse(state.nextAt)) return { ...out, idle: true };

  const sweptMs = Date.parse(state.sweptTo);
  const dueMs = nowMs - TREE_WAIT_MS;
  const open = (await getBookingIndex(ctx))
    .filter((e) => e.status === 'confirmed' && Date.parse(e.end) > sweptMs)
    .sort((a, b) => Date.parse(a.end) - Date.parse(b.end));
  const due = open.filter((e) => Date.parse(e.end) <= dueMs);
  const batch = due.slice(0, SWEEP_LIMIT);

  let reachedMs = sweptMs;
  let stopped = batch.length < due.length;
  for (let i = 0; i < batch.length; i++) {
    if (ctx.now().getTime() >= untilMs) {
      stopped = true;
      break;
    }
    out.checked++;
    tally(await settleBookingTree(ctx, batch[i].id, state));
    // Only up to a meeting whose end no later one shares: the ones with the same end are still to come.
    const endMs = Date.parse(batch[i].end);
    const nextEnd = i + 1 < batch.length ? Date.parse(batch[i + 1].end) : Number.POSITIVE_INFINITY;
    if (nextEnd > endMs) reachedMs = endMs;
  }

  const sweptTo = stopped ? reachedMs : Math.max(sweptMs, dueMs);
  const waiting = open.find((e) => Date.parse(e.end) > sweptTo);
  const nextAt = stopped ? nowMs : Math.min(nowMs + TREE_WAIT_MS, waiting ? Date.parse(waiting.end) + TREE_WAIT_MS : Number.POSITIVE_INFINITY);
  await updateState(ctx, (s) => (s ? { ...s, sweptTo: new Date(Math.max(Date.parse(s.sweptTo), sweptTo)).toISOString(), nextAt: new Date(nextAt).toISOString() } : null));
  return out;
}
