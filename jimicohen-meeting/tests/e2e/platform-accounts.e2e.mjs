/**
 * treely.si: anyone signs up for booking pages of their own. The local server plays treely.si on the same
 * origin as jimicohen.com: / is the platform's front page, /<name>/... an account's pages, /meeting/... Jimi's.
 * Stripe is the local stand-in (server/lib/mocks.ts, server/lib/stripeDev.ts): its Checkout and billing pages
 * are served by the dev server at /__stripe/..., and its events are signed and posted to the real webhook.
 */
import { DEFAULT_PASSWORD, SETUP_CODE, defineSuite } from './lib.mjs';
import { MONDAY, PHONE_VIEWPORT, bookInBrowser, overflowReport, wallDay, zoned } from './public-helpers.mjs';

const PASSWORD = 'a long enough password';
const NY = 'America/New_York';
/** Wednesday 10:00 in the account owner's zone (UTC, the browser's zone at sign-up). */
const WED_10 = '2026-11-18T10:00:00.000Z';

function accountUrl(s, slug, route = '') {
  return `${s.server.origin}/${slug}${route}`;
}

/** The link in the sign-up email to `email`, as the owner taps it. */
async function verifyLink(s, email) {
  const [mail] = (await s.waitForOutbox({ kind: 'email', to: email, subject: /Confirm your email/ })).slice(-1);
  const m = /(http:\/\/localhost:\d+\/signup\/verify\?a=[a-z0-9-]+&t=[A-Za-z0-9_-]+)/.exec(mail.text ?? '');
  s.expect(!!m, 'a link in the sign-up email').toBe(true);
  return m[1];
}

/** Bookings of one account, through the dev view (with the account's header). */
async function accountBookings(s, slug) {
  return (await s.apiOk('GET', '/dev/bookings', { headers: { 'X-Meeting-Account': slug } })).bookings;
}

async function signUpInBrowser(s, page, { name, email, slug, code }) {
  await page.goto(`${s.server.origin}/signup`);
  await page.getByRole('heading', { name: 'Make your booking page' }).waitFor();
  await page.getByRole('textbox', { name: 'Your name' }).fill(name);
  await page.getByRole('textbox', { name: 'Email' }).fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  const address = page.getByRole('textbox', { name: "Your page's address" });
  if (slug) await address.fill(slug);
  await page.getByText(/is free$/).waitFor();
  if (code !== undefined) await page.getByRole('textbox', { name: 'Code (if you have one)' }).fill(code);
  await page.getByRole('button', { name: 'Create my page' }).click();
  await page.getByRole('heading', { name: 'Check your email' }).waitFor();
}

async function setStripeOnPlatformPage(s) {
  await s.setupAdmin();
  const jimi = await s.newPage({ signedIn: true });
  await jimi.goto(s.url('/admin/platform'));
  await jimi.getByRole('heading', { name: 'Platform', level: 1 }).waitFor();
  await jimi.getByLabel('Secret key').fill('sk_test_e2estandin12345');
  await jimi.getByLabel('Webhook signing secret').fill('whsec_e2e_standin_secret');
  await jimi.getByRole('button', { name: 'Save Stripe settings' }).click();
  await jimi.getByText('Stripe settings saved').waitFor();
  await jimi.getByText(/Saved: sk_test_…2345 \(test mode\)/).waitFor();
  s.expect(await jimi.getByRole('textbox', { name: 'Webhook address for Stripe' }).inputValue(), 'webhook address shown').toBe(`${s.server.origin}/meeting/api/stripe/webhook`);
  for (const event of ['checkout.session.completed', 'customer.subscription.updated', 'customer.subscription.deleted', 'invoice.paid', 'invoice.payment_failed']) {
    await jimi.getByText(event, { exact: true }).waitFor();
  }
  await s.screenshot(jimi, 'platform page with stripe keys');
  return jimi;
}

export default defineSuite('platform-accounts', { mockCreds: true }, async (t) => {
  for (const { width, label } of [
    { width: 390, label: '390' },
    { width: 1280, label: '1280' },
  ]) {
    await t.scenario(`sign up with TREEGEN at ${label} px, confirm the email, and take a real booking`, { reset: true }, async (s) => {
      await s.setClock(MONDAY);
      const phone = width === 390;
      const view = phone ? PHONE_VIEWPORT : { viewport: { width, height: 900 } };
      const slug = phone ? 'ada-lovelace' : 'grace-h';
      const email = phone ? 'ada@example.com' : 'grace@example.com';
      // Jimi's dashboard exists, with his address for notices.
      await s.apiOk('POST', '/auth/setup', { body: { code: SETUP_CODE, password: DEFAULT_PASSWORD, deviceTimezone: 'UTC', email: 'jimi@jimicohen.test' } });
      const owner = await s.newPage({ ...view, timezoneId: 'UTC' });

      await s.step('the front page shows the deal and the price, and no counter', async () => {
        await owner.goto(`${s.server.origin}/`);
        await owner.getByRole('heading', { name: 'Booking pages that plant trees', level: 1 }).waitFor();
        await owner.getByRole('heading', { name: 'For every meeting your guests show up to, we plant one tree' }).waitFor();
        s.expect((await owner.getByTestId('price').innerText()).replace(/\s+/g, ' '), 'the price').toContain('$9 a month');
        s.expect(await owner.getByTestId('trees-this-month').count(), 'the old counter').toBe(0);
        s.expect(await overflowReport(owner), 'nothing wider than the screen').toMatchObject({ scrolls: false, offenders: [] });
        await s.screenshot(owner, `front page ${label}`);
      });

      await s.step('signs up with the code, typed in lower case', async () => {
        await owner.getByRole('link', { name: 'Sign up' }).first().click();
        await signUpInBrowser(s, owner, { name: phone ? 'Ada Lovelace' : 'Grace Hopper', email, slug: phone ? undefined : slug, code: 'treegen' });
        await owner.getByText('Your code worked: your page is free.').waitFor();
        s.expect(await overflowReport(owner), 'nothing wider than the screen').toMatchObject({ scrolls: false, offenders: [] });
        await s.screenshot(owner, `check your email ${label}`);
      });

      await s.step('the page stays closed until the email is confirmed', async () => {
        const visitor = await s.newPage({ timezoneId: NY });
        await visitor.goto(accountUrl(s, slug));
        await visitor.getByRole('heading', { name: 'This booking page is not open yet' }).waitFor();
      });

      await s.step('the link in the email confirms it and opens the dashboard, signed in', async () => {
        await owner.goto(await verifyLink(s, email));
        await owner.getByRole('heading', { name: 'Your email is confirmed' }).waitFor();
        s.expect(new URL(owner.url()).search, 'the token left the address bar').toBe('');
        await owner.getByRole('link', { name: 'Open my dashboard' }).click();
        await owner.waitForURL((u) => u.pathname === `/${slug}/admin`);
        await owner.getByRole('heading', { name: /^(Good|Welcome|Hello|Hi)/, level: 1 }).or(owner.getByRole('heading', { level: 1 }).first()).first().waitFor();
        // Free with the code: nothing asks to start a plan, but the account waits for Jimi.
        await owner.locator('.pl-banner').getByText("Your account is waiting for approval. We'll email you when it's live.").waitFor();
        s.expect(await overflowReport(owner), 'nothing wider than the screen').toMatchObject({ scrolls: false, offenders: [] });
        await s.screenshot(owner, `dashboard waiting ${label}`);
      });

      await s.step('the page waits for approval, and Jimi is told once', async () => {
        const visitor = await s.newPage({ timezoneId: NY, ...(phone ? PHONE_VIEWPORT : {}) });
        await visitor.goto(accountUrl(s, slug));
        await visitor.getByRole('heading', { name: 'This page is waiting for approval' }).waitFor();
        await s.screenshot(visitor, `waiting for approval ${label}`);
        const told = await s.waitForOutbox({ kind: 'email', to: 'jimi@jimicohen.test', subject: /^New Treely sign-up waiting: / });
        s.expect(told, 'one email to Jimi').toHaveLength(1);
        s.expect(told[0].subject, 'subject').toBe(`New Treely sign-up waiting: ${phone ? 'Ada Lovelace' : 'Grace Hopper'} (localhost:${s.server.port}/${slug})`);
      });

      await s.step('Jimi approves it on the Platform page, and the owner hears it is live', async () => {
        const jimi = await s.newPage({ signedIn: true, ...view });
        await jimi.goto(s.url('/admin/platform'));
        const waiting = jimi.getByRole('region', { name: 'Waiting for approval' }).or(jimi.locator('.pl-waiting'));
        await waiting.getByText(phone ? 'Ada Lovelace' : 'Grace Hopper').waitFor();
        await waiting.getByRole('button', { name: 'Preview' }).click();
        await waiting.getByText('Intro call').first().waitFor();
        await s.screenshot(jimi, `platform waiting list ${label}`);
        await waiting.getByRole('button', { name: `Approve ${phone ? 'Ada Lovelace' : 'Grace Hopper'}` }).click();
        await jimi.getByText(`${phone ? 'Ada Lovelace' : 'Grace Hopper'}'s page is live`).waitFor();
        s.expect(await jimi.locator('.pl-waiting').count(), 'nobody waiting any more').toBe(0);
        await s.waitForOutbox({ kind: 'email', to: email, subject: 'Your Treely page is live' });
        await owner.reload();
        await owner.locator('.adm-pagehead__title').first().waitFor();
        await owner.waitForLoadState('networkidle');
        s.expect(await owner.locator('.pl-banner').count(), 'no banner once live').toBe(0);
      });

      let booked;
      await s.step('a visitor books a real meeting on the new page', async () => {
        const visitor = await s.newPage({ timezoneId: NY, ...(phone ? PHONE_VIEWPORT : {}) });
        await visitor.goto(accountUrl(s, slug));
        await visitor.getByRole('heading', { name: phone ? 'Book time with Ada' : 'Book time with Grace', level: 1 }).waitFor();
        await visitor.getByRole('link', { name: /Intro call/ }).click();
        await visitor.waitForURL((u) => u.pathname === `/${slug}/intro`);
        const day = wallDay(WED_10, NY);
        await visitor.locator('.bw-cal:not(.is-loading)').waitFor();
        await visitor.locator(`.bw-day[data-day="${day}"]`).click();
        await visitor.locator(`.bw-slot[data-start="${Date.parse(WED_10)}"]`).click();
        const form = visitor.getByRole('form', { name: 'Your details' });
        await form.getByRole('textbox', { name: 'Name', exact: true }).fill('Lin Booker');
        await form.getByRole('textbox', { name: 'Email', exact: true }).fill('lin@example.com');
        await s.linger(visitor);
        await visitor.getByRole('button', { name: 'Confirm booking' }).click();
        await visitor.getByRole('heading', { name: "You're booked" }).waitFor();
        await s.settle();
        s.expect(await overflowReport(visitor), 'nothing wider than the screen').toMatchObject({ scrolls: false, offenders: [] });
        await s.screenshot(visitor, `booked on the new page ${label}`);
        booked = (await accountBookings(s, slug)).find((b) => b.invitee.email === 'lin@example.com');
        s.expect(booked, 'the booking is the account’s').toMatchObject({ start: WED_10, status: 'confirmed' });
        s.expect(booked.manageUrl, 'its manage link is on the account’s address').toMatch(new RegExp(`/${slug}/booking/`));
        s.expect(await accountBookings(s, 'jimi'), "nothing in Jimi's bookings").toEqual([]);
      });

      await s.step('the owner gets the notice, from the platform in the owner’s name, and sees it in the dashboard', async () => {
        const notice = await s.waitForOutbox({ kind: 'email', to: email, subject: /Lin Booker/ });
        s.expect(notice.at(-1).from, 'sender name').toMatch(phone ? /^Ada Lovelace </ : /^Grace Hopper </);
        const confirmation = await s.waitForOutbox({ kind: 'email', to: 'lin@example.com' });
        s.expect(confirmation.at(-1).replyTo, 'replies go to the owner').toBe(email);
        await owner.goto(accountUrl(s, slug, '/admin/bookings'));
        await owner.getByText('Lin Booker').first().waitFor();
      });

      await s.step('the manage link opens on the account’s address', async () => {
        const visitor = await s.newPage({ timezoneId: NY });
        await visitor.goto(booked.manageUrl.replace(/^https?:\/\/[^/]+/, s.server.origin));
        await visitor.getByRole('heading', { name: 'Intro call', level: 1 }).waitFor();
        await visitor.getByText(/^Lin, here is your meeting with /).waitFor();
        await visitor.getByRole('link', { name: 'Cancel meeting' }).waitFor();
      });
    });
  }

  await t.scenario('sign up without a code, pay through the Stripe stand-in, and the plan runs; ending it closes the pages', { reset: true }, async (s) => {
    await s.setClock(MONDAY);
    await setStripeOnPlatformPage(s);
    const owner = await s.newPage({ timezoneId: 'UTC' });
    await s.step('signs up without a code', async () => {
      await signUpInBrowser(s, owner, { name: 'Pat Payer', email: 'pat@example.com', slug: 'pat-payer' });
      await owner.getByText('After that, start your plan from your dashboard: $9 a month. We plant one tree for every meeting your guests show up to.').waitFor();
      await owner.goto(await verifyLink(s, 'pat@example.com'));
      await owner.getByRole('link', { name: 'Open my dashboard' }).click();
      await owner.waitForURL((u) => u.pathname === '/pat-payer/admin');
    });

    await s.step('the dashboard asks to start the plan, and the page is closed until then', async () => {
      await owner.locator('.pl-banner').getByText('Start your plan: $9 a month. We plant one tree for every meeting your guests show up to.').waitFor();
      const visitor = await s.newPage({ timezoneId: NY });
      await visitor.goto(accountUrl(s, 'pat-payer'));
      await visitor.getByRole('heading', { name: 'This booking page is not open yet' }).waitFor();
      await s.screenshot(owner, 'dashboard asks for the plan');
    });

    await s.step('Start my plan goes to Checkout for $9 a month; paying brings the owner back with the plan running', async () => {
      await owner.locator('.pl-banner').getByRole('link', { name: 'Start my plan' }).click();
      await owner.getByRole('heading', { name: 'Start your plan: $9 a month' }).waitFor();
      await owner.getByRole('button', { name: 'Start my plan' }).click();
      await owner.waitForURL(/\/__stripe\/checkout\/cs_test_/);
      await owner.getByText('$9.00 per month').waitFor();
      await s.screenshot(owner, 'stripe stand-in checkout');
      await owner.getByRole('button', { name: 'Pay $9.00' }).click();
      await owner.waitForURL((u) => u.pathname === '/pat-payer/admin/plan');
      await owner.getByRole('heading', { name: 'Your plan is running' }).waitFor();
      // Paying plants nothing by itself: trees come from meetings people show up to.
      s.expect(await owner.getByTestId('plan-trees').textContent(), 'trees from meetings').toBe('0');
      await owner.getByText('trees through your meetings so far.', { exact: false }).waitFor();
      await owner.getByText('$9 a month. We plant one tree for every meeting your guests show up to.').waitFor();
      await s.screenshot(owner, 'plan running');
      s.expect((await s.outbox({ service: 'stripe', kind: 'checkout' })).at(-1), 'the checkout asked for').toMatchObject({ amount: 900, currency: 'usd', interval: 'month' });
    });

    await s.step('the page is open, and the front page has no counter for the payment to move', async () => {
      const visitor = await s.newPage({ timezoneId: NY });
      await visitor.goto(accountUrl(s, 'pat-payer'));
      await visitor.getByRole('link', { name: /Intro call/ }).waitFor();
      await visitor.goto(`${s.server.origin}/`);
      await visitor.getByTestId('impact').waitFor();
      s.expect(await visitor.getByTestId('trees-this-month').count(), 'the old counter').toBe(0);
      s.expect((await visitor.locator('.tp').innerText()).includes('90'), 'the old 90 trees').toBe(false);
      const info = await (await visitor.request.get(`${s.server.origin}/meeting/api/platform/info`)).json();
      s.expect(Object.keys(info).sort(), 'what the front page is told').toEqual(['canEmail', 'codeEnabled', 'name', 'priceCents', 'signupsOpen']);
    });

    await s.step('ending the plan in billing closes the public pages, and the dashboard says how to start again', async () => {
      await owner.getByRole('button', { name: 'Manage billing' }).click();
      await owner.waitForURL(/\/__stripe\/portal\/bps_/);
      await owner.getByRole('button', { name: 'Cancel plan' }).click();
      await owner.waitForURL((u) => u.pathname === '/pat-payer/admin/plan');
      await owner.getByText('Your plan has ended, so your booking page is closed. Start it again to open it.').waitFor();
      const visitor = await s.newPage({ timezoneId: NY });
      await visitor.goto(accountUrl(s, 'pat-payer'));
      await visitor.getByRole('heading', { name: 'This booking page is closed' }).waitFor();
      await visitor.getByText('This booking page is closed.', { exact: true }).waitFor();
      await visitor.goto(accountUrl(s, 'pat-payer', '/intro'));
      await visitor.getByRole('heading', { name: 'This booking page is closed' }).waitFor();
      await s.screenshot(visitor, 'closed page');
      // The dashboard still opens.
      await owner.goto(accountUrl(s, 'pat-payer', '/admin/bookings'));
      await owner.locator('.pl-banner').getByText('Your plan has ended, so your booking page is closed.').waitFor();
    });
    s.allowConsoleErrors(/status of 403/);
  });

  await t.scenario("two accounts cannot see each other's data, also signed in to both in one browser", { reset: true }, async (s) => {
    await s.setClock(MONDAY);
    const make = async (slug, name) => {
      const client = s.visitor();
      await client.ok('POST', '/platform/signup', { body: { name, email: `${slug}@example.com`, password: PASSWORD, slug, code: 'TREEGEN', timezone: 'UTC' } });
      await s.settle();
      const link = new URL(await verifyLink(s, `${slug}@example.com`));
      await client.ok('POST', '/platform/verify', { body: { slug: link.searchParams.get('a'), t: link.searchParams.get('t') } });
      // Jimi approves it (this scenario's client holds his session).
      const { accounts } = await s.apiOk('GET', '/platform/admin/accounts');
      await s.apiOk('PUT', `/platform/admin/accounts/${accounts.find((a) => a.slug === slug).id}`, { body: { approval: 'approved' } });
    };
    await s.setupAdmin();
    await make('anna-a', 'Anna Alpha');
    await make('ben-b', 'Ben Beta');
    const browser = await s.newPage({ timezoneId: 'UTC' });

    await s.step("signing in to Anna's dashboard does not open Ben's", async () => {
      await browser.goto(accountUrl(s, 'anna-a', '/admin'));
      await browser.getByRole('heading', { name: 'Sign in' }).waitFor();
      await browser.getByLabel('Password', { exact: true }).fill(PASSWORD);
      await browser.getByRole('button', { name: 'Sign in' }).click();
      await browser.locator('.adm-side__name', { hasText: 'Anna Alpha' }).waitFor();
      await browser.goto(accountUrl(s, 'ben-b', '/admin'));
      await browser.getByRole('heading', { name: 'Sign in' }).waitFor();
      s.expect(await browser.getByText('Anna Alpha').count(), "nothing of Anna's on Ben's sign-in").toBe(0);
    });

    await s.step('signed in to both, each dashboard shows its own data only', async () => {
      await browser.getByLabel('Password', { exact: true }).fill(PASSWORD);
      await browser.getByRole('button', { name: 'Sign in' }).click();
      await browser.locator('.adm-side__name', { hasText: 'Ben Beta' }).waitFor();
      // A booking on Anna's page.
      const visitor = await s.newPage({ timezoneId: NY });
      await visitor.goto(accountUrl(s, 'anna-a', '/intro'));
      await visitor.locator('.bw-cal:not(.is-loading)').waitFor();
      await visitor.locator(`.bw-day[data-day="${wallDay(WED_10, NY)}"]`).click();
      await visitor.locator(`.bw-slot[data-start="${Date.parse(WED_10)}"]`).click();
      const form = visitor.getByRole('form', { name: 'Your details' });
      await form.getByRole('textbox', { name: 'Name', exact: true }).fill('Only Anna Guest');
      await form.getByRole('textbox', { name: 'Email', exact: true }).fill('guest@example.com');
      await s.linger(visitor);
      await visitor.getByRole('button', { name: 'Confirm booking' }).click();
      await visitor.getByRole('heading', { name: "You're booked" }).waitFor();
      await s.settle();

      await browser.goto(accountUrl(s, 'anna-a', '/admin/bookings'));
      await browser.getByText('Only Anna Guest').first().waitFor();
      await browser.goto(accountUrl(s, 'ben-b', '/admin/bookings'));
      await browser.getByRole('heading', { name: 'Bookings', level: 1 }).waitFor();
      await browser.locator('.adm-side__name', { hasText: 'Ben Beta' }).waitFor();
      s.expect(await browser.getByText('Only Anna Guest').count(), "Anna's booking on Ben's dashboard").toBe(0);
      await s.screenshot(browser, "ben's bookings");
      // Ben's page still offers the time Anna's guest took.
      const other = await s.newPage({ timezoneId: NY });
      await other.goto(accountUrl(s, 'ben-b', '/intro'));
      await other.locator('.bw-cal:not(.is-loading)').waitFor();
      await other.locator(`.bw-day[data-day="${wallDay(WED_10, NY)}"]`).click();
      await other.locator(`.bw-slot[data-start="${Date.parse(WED_10)}"]`).waitFor();
    });

    await s.step("one account's manage link and images do not work through the other", async () => {
      const [booking] = await accountBookings(s, 'anna-a');
      const api = s.visitor();
      s.expect((await api.request('GET', `/public/bookings/${booking.id}`, { query: { t: booking.manageToken }, headers: { 'X-Meeting-Account': 'ben-b' } })).status, 'through Ben').toBe(404);
      s.expect((await api.request('GET', `/public/bookings/${booking.id}`, { query: { t: booking.manageToken }, headers: { 'X-Meeting-Account': 'anna-a' } })).status, 'through Anna').toBe(200);
      s.expect((await api.request('GET', `/public/bookings/${booking.id}`, { query: { t: booking.manageToken } })).status, "through Jimi's").toBe(404);
    });
    s.allowConsoleErrors(/status of 401/);
  });

  await t.scenario('jimicohen.com/meeting, /meet, /pod, /jimi and /ecochampions work as before', { reset: true }, async (s) => {
    await s.setClock(MONDAY);
    await s.setupAdmin({ timezone: 'Europe/London' });
    await s.runOneTimeMoves();
    await s.step("Jimi's own pages, his dashboard and his short links", async () => {
      const page = await s.newPage({ timezoneId: NY });
      await page.goto(s.url('/'));
      await page.getByRole('heading', { name: 'Book time with Jimi', level: 1 }).waitFor();
      await page.getByRole('link', { name: /Intro call/ }).waitFor();
      for (const [path, heading] of [
        ['/meet', 'Meeting with Jimi'],
        ['/jimi', 'Meeting with Jimi'],
        ['/pod', 'Eco Champions conversation'],
        ['/ecochampions', 'Eco Champions conversation'],
      ]) {
        await page.goto(`${s.server.origin}${path}`);
        await page.getByRole('heading', { name: heading, level: 1 }).waitFor();
        s.expect(new URL(page.url()).pathname, `${path} stays on its address`).toBe(path);
      }
      const jimi = await s.newPage({ signedIn: true });
      await jimi.goto(s.url('/admin'));
      await jimi.locator('.adm-side__name', { hasText: 'Jimi Cohen' }).waitFor();
      // Jimi's dashboard has the Platform page and no plan.
      await jimi.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Platform' }).waitFor();
      s.expect(await jimi.locator('.pl-banner').count(), 'no plan banner for Jimi').toBe(0);
    });
    await s.step("a booking on Jimi's page is his, as before", async () => {
      const page = await s.newPage({ timezoneId: NY });
      const start = zoned('2026-11-18', '10:00', 'Europe/London');
      const booking = await bookInBrowser(s, page, { start, zone: NY, details: { name: 'Old Friend', email: 'friend@example.com' } });
      s.expect(booking.manageUrl, 'manage link on jimicohen.com/meeting').toMatch(/\/meeting\/booking\//);
    });
  });
});
