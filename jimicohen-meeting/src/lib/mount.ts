/**
 * Which part of the site this page is, read once from the address the page was loaded at.
 *
 *   /meeting/...                 the default account (Jimi's), as it always was
 *   /meet, /pod, /jimi, ...      a short link's page (shared/shortLinks.ts)
 *   /                            treely.si: the platform's own page
 *   /signup, /signup/verify      signing up, and the link that proves the email
 *   /login                       "find your page": goes to /<name>/admin
 *   /<name>/...                  an account's pages: its booking pages, its dashboard, its co-host links
 *
 * The app's own files always live under /meeting (vite `base`), whatever the address.
 */
import { DEFAULT_ACCOUNT_SLUG, RESERVED_SLUGS, slugProblem } from '../../shared/accounts';
import { shortNameOfPath } from '../../shared/shortLinks';

export type Mount =
  | { kind: 'app' }
  | { kind: 'short' }
  | { kind: 'account'; slug: string }
  | { kind: 'platform'; page: 'home' | 'signup' | 'verify' | 'login' | 'missing' };

/** "/meeting": where the app's own files are, whatever page this is. */
export const STATIC_BASE = import.meta.env.BASE_URL.replace(/\/+$/, '');

export function mountOf(pathname: string): Mount {
  const path = typeof pathname === 'string' ? pathname : '/';
  if (path === STATIC_BASE || path.startsWith(`${STATIC_BASE}/`)) return { kind: 'app' };
  if (shortNameOfPath(path)) return { kind: 'short' };
  const first = path.split('/')[1] ?? '';
  if (first === '') return { kind: 'platform', page: 'home' };
  if (first === 'signup') return { kind: 'platform', page: /^\/signup\/verify\/?$/.test(path) ? 'verify' : 'signup' };
  if (first === 'login') return { kind: 'platform', page: 'login' };
  if (first === DEFAULT_ACCOUNT_SLUG) return { kind: 'app' };
  // Only the shape is checked here; the API says whether anyone has the name.
  if (!RESERVED_SLUGS.has(first) && slugProblem(first) === null) return { kind: 'account', slug: first };
  return { kind: 'platform', page: 'missing' };
}

export const MOUNT: Mount = typeof window !== 'undefined' ? mountOf(window.location.pathname) : { kind: 'app' };

/** The account whose pages these are, or null for the default account and the platform's own pages. */
export const ACCOUNT_SLUG: string | null = MOUNT.kind === 'account' ? MOUNT.slug : null;

/** True on an account other than the default one (treely.si/<name>/...). */
export const IS_ACCOUNT = ACCOUNT_SLUG !== null;
