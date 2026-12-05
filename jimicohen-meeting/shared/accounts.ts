/**
 * What the front end and the server share about accounts (treely.si): the product's numbers and the rules
 * for an account's address. The registry itself is server/lib/accounts.ts.
 */
import { SHORT_LINK_ALIASES, SHORT_LINK_NAMES } from './shortLinks';

/** The platform's name, in emails and on its own pages. */
export const PLATFORM_NAME = 'Treely';
/** What a plan costs, in cents of US dollars, every month. */
export const PLAN_PRICE_CENTS = 900;
/** Trees one paid month plants. */
export const TREES_PER_MONTH = 90;
/** How long a plan whose payment failed keeps its pages open. */
export const PAST_DUE_GRACE_DAYS = 7;
/** Jimi's account: the default one, with the data that was there before accounts existed. */
export const DEFAULT_ACCOUNT_SLUG = 'jimi';

/**
 * Names that can never be an account's address: the app's own paths, the short pages and their treely.si
 * names, the platform's pages, and every folder the build publishes at the top of the site.
 */
export const RESERVED_SLUGS: ReadonlySet<string> = new Set([
  'meeting',
  'meet',
  'pod',
  'jimi',
  'jimicohen',
  'default',
  'ecochampions',
  'admin',
  'api',
  'signup',
  'login',
  'pricing',
  'about',
  'terms',
  'privacy',
  'assets',
  'brand',
  'og',
  'host',
  'booking',
  'www',
  'app',
  'help',
  'support',
  // the rest of what is (or may be) published at the top of the site, and the platform's own words
  'embed',
  'favicon',
  'robots',
  'sitemap',
  'static',
  'public',
  'dev',
  'platform',
  'account',
  'accounts',
  'stripe',
  'billing',
  'checkout',
  'verify',
  'reset',
  'logout',
  'settings',
  'dashboard',
  'treely',
  'treegens',
  'mail',
  'email',
  'status',
  'blog',
  'docs',
  'contact',
  '__stripe',
  ...SHORT_LINK_NAMES,
  ...Object.keys(SHORT_LINK_ALIASES),
]);

export const SLUG_MIN = 3;
export const SLUG_MAX = 30;

/** "  Ada-Lovelace " → "ada-lovelace". */
export function normalizeSlug(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

/** Why a name cannot be an address, in words for the sign-up form, or null when it can. Does not look at who has it. */
export function slugProblem(slug: string): string | null {
  if (slug.length < SLUG_MIN) return `Use at least ${SLUG_MIN} characters.`;
  if (slug.length > SLUG_MAX) return `Use at most ${SLUG_MAX} characters.`;
  if (!/^[a-z0-9-]+$/.test(slug)) return 'Use only lower case letters, numbers and hyphens.';
  if (slug.startsWith('-') || slug.endsWith('-')) return 'Start and end with a letter or a number.';
  if (slug.includes('--')) return 'Use one hyphen at a time.';
  if (RESERVED_SLUGS.has(slug)) return 'That name is taken. Try another one.';
  return null;
}

/** "$9" for 900, "$9.50" for 950. */
export function dollars(cents: number): string {
  return cents % 100 === 0 ? `$${cents / 100}` : `$${(cents / 100).toFixed(2)}`;
}
