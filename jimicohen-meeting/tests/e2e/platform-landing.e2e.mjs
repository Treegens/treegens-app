/**
 * treely.si's front page: the sprout mark, the deal (one tree for every meeting people show up to), the AI
 * reminder call with the guest's choice shown as a choice, no "trees pledged this month" counter, and depth
 * that follows the scroll position, which goes away completely for someone who asked for reduced motion.
 */
import { defineSuite } from './lib.mjs';
import { MONDAY, overflowReport } from './public-helpers.mjs';

/** The transform of every layer the scroll moves, and the page's --grow, read in the page. */
const layers = (page) =>
  page.evaluate(() => ({
    transforms: [...document.querySelectorAll('[data-parallax], [data-parallax-scroll]')].map((el) => getComputedStyle(el).transform),
    inline: [...document.querySelectorAll('[data-parallax], [data-parallax-scroll]')].map((el) => el.style.transform),
    grow: document.querySelector('[data-grow]').style.getPropertyValue('--grow'),
  }));

/** Scrolls so that `selector` sits `fraction` of a screen below the top, and lets a frame paint. */
async function scrollToward(page, selector, fraction) {
  await page.evaluate(
    ([sel, f]) => {
      const el = document.querySelector(sel);
      window.scrollTo(0, Math.max(0, el.getBoundingClientRect().top + window.scrollY - window.innerHeight * f));
    },
    [selector, fraction],
  );
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
}

export default defineSuite('platform-landing', { mockCreds: true }, async (t) => {
  await t.scenario('the front page: the mark, the deal, the reminder call, and no counter', { reset: true }, async (s) => {
    await s.setClock(MONDAY);
    const page = await s.newPage({ viewport: { width: 1280, height: 860 } });
    await page.goto(`${s.server.origin}/`);

    await s.step('the hero says what it is, with the price and the way in', async () => {
      await page.getByRole('heading', { name: 'Booking pages that plant trees', level: 1 }).waitFor();
      await page.getByText('For every meeting they show up to, we plant one tree.').waitFor();
      await page.getByText('$9 a month. Free with a code. A simple alternative to Calendly.').waitFor();
      s.expect(await page.getByRole('link', { name: 'Make your booking page' }).first().getAttribute('href'), 'sign-up link').toBe('/signup');
      s.expect(await page.title(), 'tab title').toBe('Treely: booking pages that plant trees');
    });

    await s.step('there is no "trees pledged this month" counter, and nothing of the old plan', async () => {
      s.expect(await page.getByTestId('trees-this-month').count(), 'the counter').toBe(0);
      s.expect(await page.locator('.tp-count').count(), 'the counter block').toBe(0);
      const text = await page.locator('.tp').innerText();
      for (const gone of ['pledged', '90 trees', 'every paid month', 'this month']) s.expect(text.toLowerCase().includes(gone), `"${gone}" on the page`).toBe(false);
      // No long dash anywhere a person reads.
      s.expect(/[–—]/.test(text), 'a long dash on the page').toBe(false);
    });

    await s.step('the deal: one tree for every meeting people show up to, and what counts as showing up', async () => {
      const deal = page.getByTestId('impact');
      await deal.getByRole('heading', { name: 'For every meeting your guests show up to, we plant one tree', level: 2 }).waitFor();
      await deal.getByText('Not for every booking. For every meeting that really happens. It gives your guests a reason to show up.').waitFor();
      for (const step of ['Someone books a time', 'The meeting happens', 'We plant the tree']) await deal.getByRole('heading', { name: step, level: 3 }).waitFor();
      await deal.getByText('A day after it ends, we count it as attended. If your guest did not come, mark it a no-show in your dashboard and no tree is counted.').waitFor();
      await deal.getByText(/Trees go in the ground in batches through Treegens/).waitFor();
      s.expect((await page.getByTestId('price').innerText()).replace(/\s+/g, ' '), 'the price').toContain('$9 a month');
      await page.getByTestId('price').getByText('Have a code? Enter it when you sign up and your page is free.', { exact: false }).waitFor();
    });

    await s.step('the reminder call is a section of its own, and promises only what the app does', async () => {
      const call = page.getByTestId('reminder-call');
      await call.getByRole('heading', { name: 'A call from an AI assistant, about 5 minutes before', level: 2 }).waitFor();
      await call.getByText('Only if your guest says yes.').waitFor();
      await call.getByText('so the phone rings between 5 and 3 minutes before the start', { exact: false }).waitFor();
      await call.getByText('Calls go out once you connect a phone line (Twilio or Telnyx)', { exact: false }).waitFor();
      await call.getByText('Until then no call is offered or made.', { exact: false }).waitFor();
      // What the call says, in the words the call really uses (server/lib/voice.ts).
      const script = (await call.getByTestId('call-script').innerText()).replace(/\s+/g, ' ');
      s.expect(script, 'the call').toContain('this is Ava, an AI assistant calling for Maya Okafor. A quick reminder about your Intro call today at 3:00 PM your time. When you show up, a tree gets planted in your name. Are you still able to make it?');
    });

    await s.step('the opt-in is shown as the choice it is: off until the guest switches it on', async () => {
      const optIn = page.getByTestId('call-optin');
      const toggle = optIn.getByRole('switch', { name: /Reminder call from Ava, Maya's AI assistant/ });
      s.expect(await toggle.getAttribute('aria-checked'), 'the switch at first').toBe('false');
      await optIn.getByText('Off means no call.', { exact: false }).waitFor();
      const before = await optIn.boundingBox();
      await toggle.click();
      s.expect(await toggle.getAttribute('aria-checked'), 'after a tap').toBe('true');
      await optIn.getByText('By adding your number you agree to receive reminder texts and an automated reminder call', { exact: false }).waitFor();
      // The consent wording has its room: nothing below the switch moves.
      s.expect(Math.round((await optIn.boundingBox()).height), 'height of the form after the tap').toBe(Math.round(before.height));
      await toggle.press('Space');
      s.expect(await toggle.getAttribute('aria-checked'), 'after the space bar').toBe('false');
    });

    await s.step('the mark is the sprout, and two marks on one page do not share gradient ids', async () => {
      const marks = page.locator('svg.tl-mark');
      s.expect(await marks.count(), 'marks on the page').toBeGreaterThan(1);
      const ids = await page.evaluate(() => [...document.querySelectorAll('svg.tl-mark linearGradient')].map((g) => g.id));
      s.expect(new Set(ids).size, 'different gradient ids').toBe(ids.length);
      const painted = await page.evaluate(() =>
        [...document.querySelectorAll('svg.tl-mark')].every((svg) => {
          const own = new Set([...svg.querySelectorAll('linearGradient')].map((g) => `url(#${g.id})`));
          return own.has(svg.querySelector('rect').getAttribute('fill')) && own.has(svg.querySelector('.tl-mark__leaf--big').getAttribute('fill'));
        }),
      );
      s.expect(painted, 'every mark paints with its own gradients').toBe(true);
      // The old arrow shape is gone, and the tab icon is the same sprout.
      s.expect(await page.locator('path[d="M32 12 46 34H38l10 14H16l10-14h-8z"]').count(), 'the old mark').toBe(0);
      const icon = await (await page.request.get(`${s.server.origin}/meeting/favicon.svg`)).text();
      s.expect(icon, 'the tab icon').toContain('M32 34C31 22 37 14.5 47 13.5C48.5 24 42.5 32.5 32 34Z');
      s.expect(icon, 'the tab icon keeps the clock ring').toContain('r="21.5"');
    });

    await s.step('the sign-up page carries the sprout and the new plan line', async () => {
      const signup = await s.newPage({ viewport: { width: 1280, height: 860 } });
      await signup.goto(`${s.server.origin}/signup`);
      await signup.getByText('Free with a code. Otherwise $9 a month. We plant one tree for every meeting your guests show up to.').waitFor();
      s.expect(await signup.locator('.tp-top svg.tl-mark').count(), 'the mark in the header').toBe(1);
      await signup.getByText('One tree for every meeting people show up to. Planted through Treegens.').waitFor();
    });
  });

  await t.scenario('depth follows the scroll, and reduced motion moves nothing at all', { reset: true }, async (s) => {
    await s.setClock(MONDAY);

    await s.step('with motion: the layers move with the scroll, and the sprout opens as the deal comes into view', async () => {
      const page = await s.newPage({ viewport: { width: 1280, height: 860 }, reducedMotion: 'no-preference' });
      await page.goto(`${s.server.origin}/`);
      await page.getByTestId('impact').waitFor();
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
      const top = await layers(page);
      // Nothing has scrolled: the far layer of the hero is where the layout put it.
      s.expect(top.inline[0], 'the hero layer at the top').toBe('translate3d(0px, 0px, 0px)');
      // On this screen the top edge of the deal is just in view under the hero, so the sprout has barely begun.
      s.expect(Number(top.grow), 'the sprout before the deal is scrolled to').toBeLessThan(0.35);

      await scrollToward(page, '#impact', 0.75);
      const mid = await layers(page);
      const y = (matrix) => Number(/matrix\(1, 0, 0, 1, 0, (-?[\d.]+)\)/.exec(matrix)?.[1] ?? NaN);
      // The far layer has moved down, so on screen it drifts up slower than the words. Only ever up and down.
      s.expect(y(mid.transforms[0]), 'the hero layer after scrolling').toBeGreaterThan(10);
      for (const m of mid.transforms) s.expect(/^(none|matrix\(1, 0, 0, 1, 0, -?[\d.]+\))$/.test(m), `only a vertical move (${m})`).toBe(true);
      s.expect(Number(mid.grow), 'the sprout as the deal enters').toBeGreaterThan(Number(top.grow));
      s.expect(Number(mid.grow), 'the sprout as the deal enters').toBeLessThan(0.9);
      await s.screenshot(page, 'scroll deal entering', { fullPage: false });

      await scrollToward(page, '#impact', 0.05);
      s.expect((await layers(page)).grow, 'the sprout once the deal is in view').toBe('1.000');
      // The statement stays put while the steps move past it.
      const pinTop = async () => Math.round((await page.locator('.tp-pledge__pin').boundingBox()).y);
      const stepTop = async () => Math.round((await page.locator('.tp-step').first().boundingBox()).y);
      await scrollToward(page, '.tp-price', 0.7);
      const [pinA, stepA] = [await pinTop(), await stepTop()];
      await page.mouse.wheel(0, 160);
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
      s.expect(await pinTop(), 'the statement stays where it is').toBe(pinA);
      s.expect(await stepTop(), 'the steps move past it').toBe(stepA - 160);
      await s.screenshot(page, 'scroll deal pinned', { fullPage: false });

      // The page scrolls freely: the wheel moved it by exactly what was asked, and nothing is wider than the screen.
      s.expect(await overflowReport(page), 'overflow').toMatchObject({ scrolls: false, offenders: [] });
    });

    await s.step('with reduced motion: no transform is ever set, and the sprout is whole', async () => {
      const page = await s.newPage({ viewport: { width: 1280, height: 860 }, reducedMotion: 'reduce' });
      await page.goto(`${s.server.origin}/`);
      await page.getByTestId('impact').waitFor();
      for (const [selector, fraction] of [['#impact', 0.75], ['#impact', 0.05], ['#reminder-call', 0.3]]) {
        await scrollToward(page, selector, fraction);
        const now = await layers(page);
        s.expect(now.transforms.length, 'layers on the page').toBeGreaterThan(2);
        for (const m of now.transforms) s.expect(m, 'transform with reduced motion').toBe('none');
        for (const m of now.inline) s.expect(m, 'inline transform with reduced motion').toBe('');
        s.expect(now.grow, '--grow with reduced motion').toBe('');
      }
      // Whole: the leaves are at full size and the stem is drawn.
      const leaf = await page.evaluate(() => getComputedStyle(document.querySelector('.tl-mark--grow .tl-mark__leaf--big')).transform);
      s.expect(leaf, 'the big leaf').toBe('matrix(1, 0, 0, 1, 0, 0)');
      // Asking for reduced motion while the page is open stops the movement too.
      const live = await s.newPage({ viewport: { width: 1280, height: 860 }, reducedMotion: 'no-preference' });
      await live.goto(`${s.server.origin}/`);
      await live.getByTestId('impact').waitFor();
      await scrollToward(live, '#impact', 0.75);
      s.expect((await layers(live)).inline[0], 'moving at first').not.toBe('');
      await live.emulateMedia({ reducedMotion: 'reduce' });
      await s.eventually(async () => s.expect((await layers(live)).inline.every((m) => m === ''), 'everything is put back').toBe(true));
    });

    await s.step('on a phone the movement is half as large, and the page still fits', async () => {
      const wide = await s.newPage({ viewport: { width: 1280, height: 780 }, reducedMotion: 'no-preference' });
      const phone = await s.newPage({ viewport: { width: 390, height: 780 }, reducedMotion: 'no-preference' });
      const drift = async (page) => {
        await page.goto(`${s.server.origin}/`);
        await page.getByTestId('impact').waitFor();
        await page.evaluate(() => window.scrollTo(0, 300));
        await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
        return Number(/translate3d\(0px, ([\d.]+)px/.exec((await layers(page)).inline[0])?.[1]);
      };
      s.expect(await drift(wide), 'drift on a wide screen after 300 px').toBe(105);
      s.expect(await drift(phone), 'drift on a phone after 300 px').toBe(52.5);
    });
  });

  for (const width of [360, 390, 768, 1280, 1440]) {
    await t.scenario(`the front page fits a ${width} px screen`, { reset: true }, async (s) => {
      await s.setClock(MONDAY);
      const page = await s.newPage({ viewport: { width, height: width < 700 ? 780 : 900 }, reducedMotion: 'no-preference' });
      await page.goto(`${s.server.origin}/`);
      await page.getByTestId('reminder-call').waitFor();
      s.expect(await overflowReport(page), 'at the top').toMatchObject({ scrolls: false, offenders: [] });
      await scrollToward(page, '#reminder-call', 0.4);
      s.expect(await overflowReport(page), 'in the middle').toMatchObject({ scrolls: false, offenders: [] });
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      s.expect(await overflowReport(page), 'at the bottom').toMatchObject({ scrolls: false, offenders: [] });
      // Every tap target on the page is at least 40 px tall.
      const small = await page.evaluate(() => [...document.querySelectorAll('.tp a, .tp button')].filter((el) => el.getBoundingClientRect().height < 40).map((el) => el.textContent.trim().slice(0, 30)));
      s.expect(small, 'tap targets under 40 px').toEqual([]);
      await s.screenshot(page, `front page ${width}`);
    });
  }
});
