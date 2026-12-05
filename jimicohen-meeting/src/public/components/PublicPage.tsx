import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { CloudOff, Compass, RefreshCw, WifiOff } from 'lucide-react';
import { BUILTIN_BRANDS, isBrandId } from '../../../shared/brands';
import type { PublicSite, Theme } from '../../../shared/types';
import type { ThemeAssets } from '../../../shared/theme';
import { STATIC_BASE } from '../../lib/api';
import { useAppHref } from '../../lib/links';
import { ThemeScope, cachedTheme } from '../../lib/theme';
import { Button, ButtonLink, Skeleton, cx } from '../../ui';
import '../../styles/public.css';
import { useEmbedAutoHeight, useEmbedEscape, withEmbed } from '../lib/embed';

export interface PublicPageProps {
  /** the theme to render with. Leave out while loading: `boot`, else the theme seen on the last visit, is used. */
  theme?: Theme;
  assets?: ThemeAssets | null;
  /** the look before the page has data (a short link's own brand, see shortBootTheme) */
  boot?: { theme: Theme; assets: ThemeAssets } | null;
  /** the brand the page is shown in (PublicSite.brand.id): its look is remembered for its next first paint too */
  brandId?: string | null;
  /** `?embed=1`: no backdrop, no page chrome, height reported to the parent window */
  embed?: boolean;
  /** how wide the content may get */
  width?: 'wide' | 'medium' | 'narrow';
  className?: string;
  children: ReactNode;
}

/** The frame every public screen sits in: theme scope, page gutters, embed behaviour. */
export function PublicPage({ theme, assets, boot: bootTheme, brandId = null, embed = false, width = 'wide', className, children }: PublicPageProps) {
  const ref = useRef<HTMLElement>(null);
  useEmbedAutoHeight(embed, ref);
  useEmbedEscape(embed);
  const boot = theme ? null : (bootTheme ?? cachedTheme());

  // Embedded: browsers paint an opaque canvas behind an iframe whose root color scheme differs
  // from the host page's, which hides the host background we promised to let through. ThemeScope
  // sets the root scheme from the theme (dark for the default look), so in embed mode put the root
  // back to the neutral scheme almost every host page has. The widget keeps its own scheme: it is
  // set on the scope element, so form controls and scrollbars inside the card are unaffected.
  // This effect runs after ThemeScope's (child effects first) and again whenever the theme changes.
  useEffect(() => {
    if (!embed) return;
    document.documentElement.style.colorScheme = 'normal';
  }, [embed, theme]);
  return (
    // A loading, offline or error screen shown before the data arrived is never remembered as the look of the next visit.
    <ThemeScope theme={theme ?? boot!.theme} assets={theme ? assets : boot!.assets} backdrop={!embed} remember={!!theme} brandId={theme ? brandId : null}>
      <main ref={ref} className={cx('pp', `pp--${width}`, embed && 'pp--embed', className)}>
        {children}
      </main>
    </ThemeScope>
  );
}

/**
 * Shows a brand's icons while a page in that brand is open, and puts the site's back afterwards: the tab icon, the
 * icon a phone keeps on its home screen, and the small PNG tab icon where the page has one (the short pages do). The
 * app's own pages have no home screen icon of their own, so one is added only while a brand shows; without it the
 * phone uses jimicohen.com's, which is Jimi's. These are the brand's built-in files, as on jimicohen.com/pod.
 */
export function useBrandIcon(brand: PublicSite['brand']): void {
  const iconUrl = brand?.iconUrl ?? null;
  const art = brand && isBrandId(brand.id) ? BUILTIN_BRANDS[brand.id].art : null;
  const touchUrl = art ? `${STATIC_BASE}/${art.touchIcon}` : null;
  const pngUrl = art ? `${STATIC_BASE}/${art.faviconPng}` : null;

  useEffect(() => {
    if (!touchUrl) return;
    const undo: (() => void)[] = [];
    const swap = (link: HTMLLinkElement, href: string) => {
      const previous = link.getAttribute('href');
      link.setAttribute('href', href);
      undo.push(() => (previous !== null ? link.setAttribute('href', previous) : link.removeAttribute('href')));
    };
    const touch = document.querySelector<HTMLLinkElement>('link[rel="apple-touch-icon"]');
    if (touch) swap(touch, touchUrl);
    else {
      const added = document.createElement('link');
      added.rel = 'apple-touch-icon';
      added.href = touchUrl;
      added.dataset.brandIcon = 'touch';
      document.head.appendChild(added);
      undo.push(() => added.remove());
    }
    const png = document.querySelector<HTMLLinkElement>('link[rel="icon"][type="image/png"]');
    if (png && pngUrl) swap(png, pngUrl);
    return () => {
      for (const step of undo.reverse()) step();
    };
  }, [touchUrl, pngUrl]);

  useEffect(() => {
    if (!iconUrl) return;
    const link = document.querySelector<HTMLLinkElement>('link[rel="icon"][type="image/svg+xml"]') ?? document.querySelector<HTMLLinkElement>('link[rel="icon"]');
    if (!link) return;
    const previous = { href: link.getAttribute('href'), type: link.getAttribute('type') };
    link.setAttribute('href', iconUrl);
    if (!/\.svg(?:$|\?)/i.test(iconUrl)) link.removeAttribute('type');
    return () => {
      if (previous.href !== null) link.setAttribute('href', previous.href);
      if (previous.type !== null) link.setAttribute('type', previous.type);
    };
  }, [iconUrl]);
}

/** Sets the tab title while the screen is mounted. */
export function useDocumentTitle(title: string | null | undefined): void {
  useEffect(() => {
    if (!title) return;
    const previous = document.title;
    document.title = title;
    return () => {
      document.title = previous;
    };
  }, [title]);
}

export interface PageMessageProps {
  kind: 'missing' | 'error' | 'offline';
  title: string;
  description: string;
  onRetry?: () => void;
  /** where "See all meeting types" goes. Leave out to hide the link. */
  homeHref?: string;
  embed?: boolean;
}

/** A whole-page state: not found, failed to load, offline. */
export function PageMessage({ kind, title, description, onRetry, homeHref, embed = false }: PageMessageProps) {
  // On a short link's page the app's own pages are a plain link away (src/lib/links.tsx).
  const app = useAppHref();
  return (
    <div className="pp-card pp-message" role={kind === 'missing' ? undefined : 'alert'}>
      {/* Same look as the kit's EmptyState, with a page-level heading. */}
      <div className={cx('ui-empty ui-empty--center', kind !== 'missing' && 'ui-empty--danger')}>
        <span className="ui-empty__icon" aria-hidden="true">
          {kind === 'missing' ? <Compass /> : kind === 'offline' ? <WifiOff /> : <CloudOff />}
        </span>
        <h1 className="ui-empty__title">{title}</h1>
        <p className="ui-empty__desc">{description}</p>
        <div className="ui-empty__action">
          {onRetry ? (
            <Button variant="primary" iconLeft={<RefreshCw size={16} />} onClick={onRetry}>
              Try again
            </Button>
          ) : null}
          {homeHref ? (
            app.outside ? (
              <ButtonLink href={app.href(homeHref)} variant={onRetry ? 'secondary' : 'primary'}>
                See all meeting types
              </ButtonLink>
            ) : (
              <ButtonLink to={withEmbed(homeHref, embed)} variant={onRetry ? 'secondary' : 'primary'}>
                See all meeting types
              </ButtonLink>
            )
          ) : null}
        </div>
      </div>
    </div>
  );
}

/** Placeholder with the outline of the booking card, shown while the event loads. */
export function WidgetSkeleton() {
  return (
    <div className="bw bw--skeleton" aria-busy="true">
      <p className="u-vh" role="status">
        Loading the booking page
      </p>
      <div className="bw__card" aria-hidden="true">
        <div className="bw__body">
          <div className="bw__summary">
            <div className="bw-summary">
              <Skeleton circle width={52} height={52} />
              <Skeleton width="46%" height={14} />
              <Skeleton width="78%" height={34} />
              <Skeleton lines={3} height={14} />
            </div>
          </div>
          <div className="bw__main">
            <div className="bw-pick">
              <div className="bw-pick__cal">
                <Skeleton width={140} height={26} />
                <div className="bw-skelgrid">
                  {Array.from({ length: 42 }, (_, i) => (
                    <Skeleton key={i} className="bw-skelgrid__cell" />
                  ))}
                </div>
              </div>
              <div className="bw-pick__slots">
                <div className="bw-slots">
                  <div className="bw-slots__head">
                    <Skeleton width="62%" height={20} />
                  </div>
                  <ul role="list" className="bw-slots__list">
                    {Array.from({ length: 6 }, (_, i) => (
                      <li key={i}>
                        <Skeleton className="bw-slot-skel" />
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
