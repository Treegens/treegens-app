/**
 * One tree for every meeting that was attended (server/lib/trees.ts): counted once per booking, 24 hours
 * after it ends, unless the host marked a no-show; taken back when a no-show is marked later; never for a
 * cancelled meeting; never for a meeting that ended before counting started.
 */
import { describe, expect, it } from 'vitest';
import { runScheduled } from '../../server/cron';
import { cancelBooking, createBooking } from '../../server/lib/booking';
import type { Env } from '../../server/lib/ctx';
import { getBooking, getSite, saveSite, updateBooking, updateHost } from '../../server/lib/repo';
import { attended, countAttendedTrees, ensureTreeStart, getTreeState, getTreeTotals, settleBookingTree, settleTreeAfterChange, TREE_STATE_KEY, TREE_WAIT_MS } from '../../server/lib/trees';
import { makeTestCtx, markSetUp, type TestCtx } from '../helpers/ctx';

const NOW = '2026-11-16T09:00:00.000Z';
const HOUR = 3_600_000;
const START = '2026-11-18T14:00:00.000Z';
const END_MS = Date.parse('2026-11-18T14:15:00.000Z');
const ENV: Partial<Env> = { overrides: { resendApiKey: 're_test_key' } };

async function setup(): Promise<TestCtx> {
  const ctx = makeTestCtx({ now: NOW, env: ENV });
  const site = await getSite(ctx);
  await saveSite(ctx, { ...site, email: { ...site.email, fromEmail: 'meetings@jimicohen.com' } });
  await updateHost(ctx, 'host_owner', (h) => ({ ...h, email: 'jimi@example.com' }));
  await markSetUp(ctx);
  ctx.fetch = (async () => new Response(JSON.stringify({ id: 'email-1' }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch;
  return ctx;
}

async function book(ctx: TestCtx, start = START, name = 'Ada Lovelace'): Promise<string> {
  const { booking } = await createBooking(ctx, { slug: 'intro', start, durationMin: 15, name, email: `${name.split(' ')[0].toLowerCase()}@example.com`, timezone: 'UTC' });
  await ctx.settle();
  return booking.id;
}

async function markNoShow(ctx: TestCtx, id: string, noShow: boolean): Promise<void> {
  await updateBooking(ctx, id, (b) => ({ ...b, attendance: { ...b.attendance, noShow } }));
}

describe('the rule', () => {
  const start = Date.parse(NOW);
  const b = { status: 'confirmed' as const, end: new Date(END_MS).toISOString(), attendance: {} };

  it('counts a confirmed meeting 24 hours after it ends, and not a moment before', () => {
    expect(TREE_WAIT_MS).toBe(24 * HOUR);
    expect(attended(b, END_MS + 24 * HOUR - 1, start)).toBe(false);
    expect(attended(b, END_MS + 24 * HOUR, start)).toBe(true);
  });

  it('never counts a no-show, a cancelled meeting, or one that ended before counting started', () => {
    const later = END_MS + 30 * HOUR;
    expect(attended({ ...b, attendance: { noShow: true } }, later, start)).toBe(false);
    expect(attended({ ...b, status: 'cancelled' }, later, start)).toBe(false);
    expect(attended(b, later, END_MS + 1)).toBe(false);
    expect(attended(b, later, END_MS)).toBe(true);
  });
});

describe('the scheduled run', () => {
  it('starts counting on its first run and stores the start marker', async () => {
    const ctx = await setup();
    expect(await getTreeState(ctx)).toBeNull();
    expect(await countAttendedTrees(ctx)).toEqual({ counted: 0, removed: 0, checked: 0, started: true });
    expect(await getTreeState(ctx)).toMatchObject({ startAt: NOW, total: 0 });
    // The marker never moves.
    ctx.clock.advance(HOUR);
    await countAttendedTrees(ctx);
    expect((await getTreeState(ctx))?.startAt).toBe(NOW);
  });

  it('counts one tree per attended booking, exactly once however often it runs', async () => {
    const ctx = await setup();
    await countAttendedTrees(ctx);
    const id = await book(ctx);

    // Before the meeting, right after it, and 23 hours 59 minutes after it: nothing.
    for (const at of [END_MS - HOUR, END_MS + 60_000, END_MS + 24 * HOUR - 60_000]) {
      ctx.clock.set(at);
      await countAttendedTrees(ctx);
      expect((await getTreeTotals(ctx)).total).toBe(0);
      expect((await getBooking(ctx, id))?.tree ?? null).toBeNull();
    }

    ctx.clock.set(END_MS + 24 * HOUR);
    expect(await countAttendedTrees(ctx)).toMatchObject({ counted: 1, removed: 0 });
    expect(await getTreeTotals(ctx)).toEqual({ total: 1, thisMonth: 1 });
    const booking = await getBooking(ctx, id);
    expect(booking?.tree).toMatchObject({ counted: true, at: ctx.now().toISOString(), month: '2026-11' });
    expect(booking?.tree?.pending).toBeUndefined();
    expect(booking?.timeline.at(-1)).toEqual({ at: ctx.now().toISOString(), type: 'tree_counted' });

    // Again and again, also much later, and by settling the booking directly: still one tree.
    for (let i = 0; i < 5; i++) {
      ctx.clock.advance(7 * HOUR);
      expect(await countAttendedTrees(ctx)).toMatchObject({ counted: 0 });
      expect(await settleBookingTree(ctx, id)).toBe('unchanged');
    }
    expect((await getTreeTotals(ctx)).total).toBe(1);
    expect((await getBooking(ctx, id))?.timeline.filter((t) => t.type === 'tree_counted')).toHaveLength(1);
  });

  it('runs as part of every scheduled run, for the default account too', async () => {
    const ctx = await setup();
    expect((await runScheduled(ctx)).trees).toMatchObject({ started: true });
    await book(ctx);
    ctx.clock.set(END_MS + 24 * HOUR + 60_000);
    expect((await runScheduled(ctx)).trees).toMatchObject({ counted: 1 });
    expect((await getTreeTotals(ctx)).total).toBe(1);
  });

  it('reads the booking index only when a meeting can be due', async () => {
    const ctx = await setup();
    await countAttendedTrees(ctx);
    await book(ctx);
    ctx.clock.advance(60_000);
    // The first look after the start finds the meeting and notes when it becomes due.
    expect(await countAttendedTrees(ctx)).not.toHaveProperty('idle');
    expect((await getTreeState(ctx))?.nextAt).toBe(new Date(Date.parse(NOW) + 60_000 + 24 * HOUR).toISOString());
    const reads: string[] = [];
    const get = ctx.kv.getJSON.bind(ctx.kv);
    ctx.kv.getJSON = (async (key: string) => {
      reads.push(key);
      return get(key);
    }) as typeof ctx.kv.getJSON;
    ctx.clock.advance(2 * 60_000);
    expect(await countAttendedTrees(ctx)).toMatchObject({ idle: true });
    expect(reads).toEqual([TREE_STATE_KEY]);
  });

  it('counts each of several meetings once, the ones that end at the same moment included', async () => {
    const ctx = await setup();
    await countAttendedTrees(ctx);
    const a = await book(ctx, '2026-11-18T14:00:00.000Z', 'Ada Lovelace');
    const b = await book(ctx, '2026-11-18T15:00:00.000Z', 'Grace Hopper');
    const c = await book(ctx, '2026-11-19T15:00:00.000Z', 'Mary Jackson');
    ctx.clock.set('2026-11-19T15:30:00.000Z');
    expect(await countAttendedTrees(ctx)).toMatchObject({ counted: 2 });
    ctx.clock.set('2026-11-20T15:15:00.000Z');
    expect(await countAttendedTrees(ctx)).toMatchObject({ counted: 1 });
    expect((await getTreeTotals(ctx)).total).toBe(3);
    for (const id of [a, b, c]) expect((await getBooking(ctx, id))?.tree?.counted).toBe(true);
  });

  it('does not count a no-show marked within the 24 hours', async () => {
    const ctx = await setup();
    await countAttendedTrees(ctx);
    const id = await book(ctx);
    ctx.clock.set(END_MS + 3 * HOUR);
    await markNoShow(ctx, id, true);
    ctx.clock.set(END_MS + 25 * HOUR);
    expect(await countAttendedTrees(ctx)).toMatchObject({ counted: 0, checked: 1 });
    expect((await getTreeTotals(ctx)).total).toBe(0);
    expect((await getBooking(ctx, id))?.tree ?? null).toBeNull();
    // Nor on any later run.
    ctx.clock.advance(48 * HOUR);
    await countAttendedTrees(ctx);
    expect((await getTreeTotals(ctx)).total).toBe(0);
  });

  it('never counts a cancelled meeting', async () => {
    const ctx = await setup();
    await countAttendedTrees(ctx);
    const id = await book(ctx);
    await cancelBooking(ctx, id, { by: 'invitee' });
    await ctx.settle();
    ctx.clock.set(END_MS + 30 * HOUR);
    expect(await countAttendedTrees(ctx)).toMatchObject({ counted: 0 });
    expect(await settleBookingTree(ctx, id)).toBe('unchanged');
    expect((await getTreeTotals(ctx)).total).toBe(0);
    expect((await getBooking(ctx, id))?.tree ?? null).toBeNull();
  });

  it('does not back-count: a meeting that ended before counting started never gets a tree', async () => {
    const ctx = await setup();
    const before = await book(ctx, '2026-11-18T14:00:00.000Z', 'Ada Lovelace');
    const after = await book(ctx, '2026-11-20T14:00:00.000Z', 'Grace Hopper');
    // Counting starts (the deploy) ten hours after the first meeting ended: inside its 24 hours.
    ctx.clock.set(END_MS + 10 * HOUR);
    expect(await countAttendedTrees(ctx)).toMatchObject({ started: true });
    ctx.clock.set('2026-11-22T00:00:00.000Z');
    expect(await countAttendedTrees(ctx)).toMatchObject({ counted: 1 });
    expect((await getTreeTotals(ctx)).total).toBe(1);
    expect((await getBooking(ctx, before))?.tree ?? null).toBeNull();
    expect((await getBooking(ctx, after))?.tree?.counted).toBe(true);
    // Not through the dashboard either.
    expect(await settleTreeAfterChange(ctx, before)).toBe('unchanged');
    expect((await getTreeTotals(ctx)).total).toBe(1);
  });

  it('counts nothing at all before the start marker exists', async () => {
    const ctx = await setup();
    const id = await book(ctx);
    ctx.clock.set(END_MS + 30 * HOUR);
    expect(await settleBookingTree(ctx, id)).toBe('unchanged');
    expect(await settleTreeAfterChange(ctx, id)).toBe('unchanged');
    expect(await getTreeState(ctx)).toBeNull();
  });
});

describe('a no-show marked later', () => {
  it('takes the tree back, once, and clearing it gives the tree again', async () => {
    const ctx = await setup();
    await countAttendedTrees(ctx);
    const id = await book(ctx);
    ctx.clock.set(END_MS + 25 * HOUR);
    await countAttendedTrees(ctx);
    expect((await getTreeTotals(ctx)).total).toBe(1);

    ctx.clock.advance(5 * HOUR);
    await markNoShow(ctx, id, true);
    expect(await settleTreeAfterChange(ctx, id)).toBe('removed');
    expect(await getTreeTotals(ctx)).toEqual({ total: 0, thisMonth: 0 });
    expect((await getBooking(ctx, id))?.tree).toMatchObject({ counted: false });
    expect((await getBooking(ctx, id))?.timeline.at(-1)?.type).toBe('tree_removed');
    // Told twice, and seen again by the scheduled run: nothing more is taken.
    expect(await settleTreeAfterChange(ctx, id)).toBe('unchanged');
    ctx.clock.advance(26 * HOUR);
    await countAttendedTrees(ctx);
    expect((await getTreeTotals(ctx)).total).toBe(0);

    await markNoShow(ctx, id, false);
    expect(await settleTreeAfterChange(ctx, id)).toBe('counted');
    expect((await getTreeTotals(ctx)).total).toBe(1);
    expect((await getTreeState(ctx))?.todo).toEqual([]);
  });

  it('a change that stopped half way is finished by the next scheduled run, and counted once', async () => {
    const ctx = await setup();
    await ensureTreeStart(ctx);
    const id = await book(ctx);
    ctx.clock.set(END_MS + 25 * HOUR);
    // The marker reached the booking, the tally did not hear of it, and the dashboard had noted the booking.
    await updateBooking(ctx, id, (b) => ({ ...b, tree: { counted: true, at: ctx.now().toISOString(), month: '2026-11', op: 'tree_interrupted', pending: true } }));
    const state = await getTreeState(ctx);
    await ctx.kv.setJSON(TREE_STATE_KEY, { ...state, todo: [id] });

    await countAttendedTrees(ctx);
    expect((await getTreeTotals(ctx)).total).toBe(1);
    expect((await getBooking(ctx, id))?.tree?.pending).toBeUndefined();
    expect((await getTreeState(ctx))?.todo).toEqual([]);
    await countAttendedTrees(ctx);
    await settleBookingTree(ctx, id);
    expect((await getTreeTotals(ctx)).total).toBe(1);
  });
});
