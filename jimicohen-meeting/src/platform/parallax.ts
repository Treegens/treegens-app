/**
 * Scroll-linked depth for the landing page. No library, no scroll-jacking: the page scrolls as it always
 * does, and a few layers are moved with transforms on top of that. Nothing here changes the layout.
 *
 * Inside `root`, in the markup:
 *   data-parallax-scroll="0.3"   moves down by 0.3 px for every px the page has scrolled (a background layer
 *                                that drifts slower than the copy). Stops once its section has left the screen.
 *   data-parallax="40"           moves up to 40 px either way as its section passes the middle of the screen,
 *                                and sits exactly where the layout put it when the section is centred.
 *   data-grow                    gets the CSS variable --grow, from 0 when its top enters the screen to 1 a
 *                                little later (the sprout mark opens with it: TreelyMark, platform.css).
 *
 * One passive scroll listener, one requestAnimationFrame per frame at most, all reads before all writes.
 * With prefers-reduced-motion nothing is listened to and nothing is moved: no transform is ever set, and
 * --grow stays unset (the mark is whole). Under 640 px the movement is half as large.
 */

const SMALL_SCREEN = '(max-width: 639.98px)';
const REDUCED = '(prefers-reduced-motion: reduce)';

function numberOf(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/** Starts the effects. Returns the function that stops them and puts every layer back. */
export function startParallax(root: HTMLElement): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => undefined;
  const reduced = window.matchMedia(REDUCED);
  const small = window.matchMedia(SMALL_SCREEN);
  const sectionOf = (el: HTMLElement): HTMLElement => el.closest<HTMLElement>('[data-parallax-section]') ?? el;
  const drift = Array.from(root.querySelectorAll<HTMLElement>('[data-parallax-scroll]')).map((el) => ({ el, section: sectionOf(el), rate: numberOf(el.dataset.parallaxScroll, 0) }));
  const float = Array.from(root.querySelectorAll<HTMLElement>('[data-parallax]')).map((el) => ({ el, section: sectionOf(el), reach: numberOf(el.dataset.parallax, 0) }));
  const grow = Array.from(root.querySelectorAll<HTMLElement>('[data-grow]'));

  let frame = 0;
  let running = false;

  const reset = (): void => {
    for (const { el } of [...drift, ...float]) el.style.transform = '';
    for (const el of grow) el.style.removeProperty('--grow');
  };

  const paint = (): void => {
    frame = 0;
    if (!running) return;
    const vh = window.innerHeight || 1;
    const scale = small.matches ? 0.5 : 1;
    // Read everything first, then write, so the browser lays the page out once.
    const driftY = drift.map(({ section, rate }) => {
      const rect = section.getBoundingClientRect();
      // How far the section's top has gone above the top of the screen, and no further than its own height.
      const gone = Math.min(Math.max(-rect.top, 0), rect.height);
      return gone * rate * scale;
    });
    const floatY = float.map(({ section, reach }) => {
      const rect = section.getBoundingClientRect();
      const fromCentre = (rect.top + rect.height / 2 - vh / 2) / vh;
      return Math.max(-1, Math.min(1, fromCentre)) * reach * scale;
    });
    const grown = grow.map((el) => {
      const rect = el.getBoundingClientRect();
      const p = Math.max(0, Math.min(1, (vh - rect.top) / (vh * 0.7)));
      // Half the effect on a small screen: the mark starts half open.
      return small.matches ? 0.5 + p / 2 : p;
    });
    drift.forEach(({ el }, i) => (el.style.transform = `translate3d(0, ${driftY[i].toFixed(1)}px, 0)`));
    float.forEach(({ el }, i) => (el.style.transform = `translate3d(0, ${floatY[i].toFixed(1)}px, 0)`));
    grow.forEach((el, i) => el.style.setProperty('--grow', grown[i].toFixed(3)));
  };

  const schedule = (): void => {
    if (running && frame === 0) frame = window.requestAnimationFrame(paint);
  };

  const sync = (): void => {
    const want = !reduced.matches;
    if (want === running) return;
    running = want;
    if (running) {
      window.addEventListener('scroll', schedule, { passive: true });
      window.addEventListener('resize', schedule, { passive: true });
      schedule();
    } else {
      window.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
      if (frame) window.cancelAnimationFrame(frame);
      frame = 0;
      reset();
    }
  };

  reduced.addEventListener('change', sync);
  small.addEventListener('change', schedule);
  sync();

  return () => {
    reduced.removeEventListener('change', sync);
    small.removeEventListener('change', schedule);
    window.removeEventListener('scroll', schedule);
    window.removeEventListener('resize', schedule);
    if (frame) window.cancelAnimationFrame(frame);
    frame = 0;
    running = false;
    reset();
  };
}
