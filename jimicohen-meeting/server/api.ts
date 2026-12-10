/**
 * The whole HTTP API behind `/meeting/api/*`: one dispatcher over the route tables in
 * server/routes. Runs unchanged in the Netlify function, the local dev server and tests.
 *
 * Which account a request is for (server/lib/accounts.ts):
 *   - The app sends `X-Meeting-Account: <slug>` with every call made from an account's pages
 *     (treely.si/<slug>/...). No header: the default account, Jimi's (jimicohen.com/meeting, /meet, /pod).
 *   - An address that cannot carry a header (an image, a download, a navigation to Google, a webhook Twilio
 *     or Telnyx calls) names the account in its path: /meeting/api/a/<slug>/... A header that names another
 *     account than the path is refused.
 *   - Twilio's and Telnyx's webhooks only ever go by the path, never by a header. Google's callback goes by its signed
 *     state (google.ts), Stripe's by the event's own data (billing.ts).
 *   - An unknown address answers 404.
 * The routes then run with that account's context: its prefixed store, its own keys, its own links.
 * The platform's routes (/platform, /account, /stripe) get the runtime's context and check sessions themselves.
 */
import { accountBySlug, accountCtx, accountOpenState, defaultCtx, type Account } from './lib/accounts';
import { hasValidSecretKey } from './lib/crypto';
import { API_PREFIX, type Ctx } from './lib/ctx';
import { stateAccountSlug } from './lib/google';
import { dispatch, HttpError, json, type Route } from './lib/http';
import { routes as adminRoutes } from './routes/admin';
import { routes as authRoutes } from './routes/auth';
import { routes as devRoutes } from './routes/dev';
import { routes as googleRoutes } from './routes/google';
import { routes as healthRoutes } from './routes/health';
import { routes as hostRoutes } from './routes/host';
import { ACCOUNT_HEADER, routes as platformRoutes } from './routes/platform';
import { routes as publicRoutes } from './routes/public';
import { routes as webhookRoutes } from './routes/webhooks';

/** Every account route that can answer for this context. Dev routes exist only next to mocked providers. */
export function allRoutes(ctx: Ctx): Route[] {
  const routes = [...publicRoutes, ...webhookRoutes, ...authRoutes, ...adminRoutes, ...hostRoutes, ...googleRoutes, ...healthRoutes];
  return ctx.env.mockProviders ? [...routes, ...devRoutes] : routes;
}

/** `/meeting/api/a/<slug>/rest` → { slug, path: /meeting/api/rest }. */
function splitAccountPath(pathname: string): { slug: string | null; path: string } {
  const m = /^\/meeting\/api\/a\/([^/]*)(\/.*)?$/.exec(pathname);
  if (!m) return { slug: null, path: pathname };
  let slug: string;
  try {
    slug = decodeURIComponent(m[1]);
  } catch {
    slug = '';
  }
  return { slug, path: `${API_PREFIX}${m[2] ?? ''}` };
}

const PLATFORM_PATH = /^\/(platform|account|stripe)(\/|$)/;
const WEBHOOK_PATH = /^\/(twilio|telnyx)(\/|$)/;
const DEV_PATH = /^\/dev(\/|$)/;
/** Dev views of one account's data; the rest of the dev routes look after the whole store. */
const DEV_ACCOUNT_PATH = /^\/dev\/(bookings|jobs|calls)\/?$/;
/** What a visitor can no longer do while an account's pages are closed. */
const CLOSED_PUBLIC = [/^\/public\/event\//, /^\/public\/slots\/?$/, /^\/public\/bookings\/?$/, /^\/public\/bookings\/[^/]+\/reschedule\/?$/];

/**
 * Which account a request names, and how: by the path (/meeting/api/a/<slug>/...), by the header, by the
 * Google state, or not at all (the default account). Twilio's and Telnyx's webhooks are only ever taken by their path:
 * a header on them is not looked at. Throws 400 when the path and the header name two accounts. Pure.
 */
export function requestAccount(req: Request, url: URL): { slug: string | null; via: 'path' | 'header' | 'state' | 'none'; path: string; rest: string } {
  const { slug: pathSlug, path } = splitAccountPath(url.pathname);
  const rest = path.startsWith(API_PREFIX) ? path.slice(API_PREFIX.length) : path;
  if (rest === '/google/callback' || rest === '/google/callback/') {
    // Google comes back to one address for every account: the state says whose sign-in it was.
    const slug = stateAccountSlug(url.searchParams.get('state'));
    return { slug, via: slug === null ? 'none' : 'state', path, rest };
  }
  const header = WEBHOOK_PATH.test(rest) ? '' : (req.headers.get(ACCOUNT_HEADER) ?? '').trim().toLowerCase();
  if (pathSlug !== null && header !== '' && header !== pathSlug.toLowerCase()) {
    throw new HttpError(400, 'account_mismatch', 'This request names two different accounts.');
  }
  if (pathSlug !== null) return { slug: pathSlug, via: 'path', path, rest };
  if (header !== '') return { slug: header, via: 'header', path, rest };
  return { slug: null, via: 'none', path, rest };
}

function notFound(): HttpError {
  return new HttpError(404, 'account_not_found', 'There is no booking page at this address.');
}

export async function handle(req: Request, base: Ctx): Promise<Response> {
  if (!hasValidSecretKey(base)) {
    // Without the master secret nothing can be signed or decrypted. Say so once, clearly, instead of failing per route.
    base.log('error', 'MEETING_SECRET_KEY is missing or too short; refusing to serve the API');
    return json({ error: { code: 'not_configured', message: 'The scheduler is not set up yet. Please try again later.' } }, 503, {
      'X-Request-Id': base.requestId,
    });
  }
  let url: URL;
  try {
    url = new URL(req.url);
  } catch {
    return dispatch(allRoutes(base), defaultCtx(base), req);
  }
  const { slug: pathSlug, path } = splitAccountPath(url.pathname);
  const rest = path.startsWith(API_PREFIX) ? path.slice(API_PREFIX.length) : path;
  const fail = (ctx: Ctx, err: unknown): Promise<Response> => dispatch([], ctx, req, { path, fail: err });

  // The platform's own routes: never for an account's path.
  if (PLATFORM_PATH.test(rest)) {
    if (pathSlug !== null) return fail(base, notFound());
    return dispatch(platformRoutes, base, req, { path });
  }

  // Dev routes look after the whole store (the dev clock, the outbox, the mocks), except the views of one account.
  if (base.env.mockProviders && DEV_PATH.test(rest) && !DEV_ACCOUNT_PATH.test(rest)) return dispatch(devRoutes, base, req, { path });

  try {
    const { slug } = requestAccount(req, url);

    let account: Account | 'default' = 'default';
    if (slug !== null) {
      const found = await accountBySlug(base, slug);
      if (!found) throw notFound();
      account = found;
    }
    const ctx = await accountCtx(base, account);

    if (account !== 'default') {
      const state = accountOpenState(account, ctx.now().getTime());
      if (!state.open && CLOSED_PUBLIC.some((re) => re.test(rest))) {
        return fail(ctx, new HttpError(403, 'account_closed', state.message));
      }
      ctx.closed = state.open ? undefined : { reason: state.reason, message: state.message };
    }
    return dispatch(allRoutes(ctx), ctx, req, { path });
  } catch (err) {
    return fail(defaultCtx(base), err);
  }
}
