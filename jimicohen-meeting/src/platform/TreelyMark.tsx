/**
 * Treely's mark: a sprout inside a clock face. The ring and its three dots (12, 3 and 9 o'clock) are the
 * clock, the stem rises from 6 o'clock, and the two leaves stand where the hands would. The same drawing is
 * public/favicon.svg.
 *
 * The gradients get ids of their own on every use (useId), so two marks on one page never share or shadow
 * each other's paint. With `grow`, the parts follow the CSS variable --grow (0 to 1) of an ancestor, which
 * the landing page sets from the scroll position (src/platform/parallax.ts): the stem draws, then the
 * leaves open. Without the variable the mark is whole.
 */
import { useId } from 'react';

export interface TreelyMarkProps {
  size?: number;
  /** Read out as the image's name. Left out, the mark is decoration next to the written name. */
  title?: string;
  /** the parts follow --grow (see above) */
  grow?: boolean;
  className?: string;
}

export function TreelyMark({ size = 34, title, grow = false, className }: TreelyMarkProps) {
  const uid = useId().replace(/[^A-Za-z0-9_-]/g, '');
  const bg = `tl-bg-${uid}`;
  const leaf = `tl-leaf-${uid}`;
  const classes = ['tl-mark', grow ? 'tl-mark--grow' : '', className ?? ''].filter(Boolean).join(' ');
  return (
    <svg className={classes} width={size} height={size} viewBox="0 0 64 64" role={title ? 'img' : undefined} aria-label={title} aria-hidden={title ? undefined : true} focusable="false">
      <defs>
        <linearGradient id={bg} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#1d6140" />
          <stop offset="1" stopColor="#0b2b1c" />
        </linearGradient>
        <linearGradient id={leaf} x1="0" y1="1" x2="1" y2="0">
          <stop offset="0" stopColor="#3fcf7c" />
          <stop offset="1" stopColor="#b6f5c9" />
        </linearGradient>
      </defs>
      <rect width="64" height="64" rx="17" fill={`url(#${bg})`} />
      <circle className="tl-mark__ring" cx="32" cy="32" r="21.5" fill="none" stroke="#f2ede2" strokeOpacity=".22" strokeWidth="2.5" />
      <g fill="#f2ede2" fillOpacity=".55">
        <circle className="tl-mark__dot tl-mark__dot--9" cx="10.5" cy="32" r="1.6" />
        <circle className="tl-mark__dot tl-mark__dot--12" cx="32" cy="10.5" r="1.6" />
        <circle className="tl-mark__dot tl-mark__dot--3" cx="53.5" cy="32" r="1.6" />
      </g>
      <path className="tl-mark__stem" d="M32 53V33" pathLength={1} fill="none" stroke="#f2ede2" strokeWidth="3.6" strokeLinecap="round" />
      <path className="tl-mark__leaf tl-mark__leaf--big" d="M32 34C31 22 37 14.5 47 13.5C48.5 24 42.5 32.5 32 34Z" fill={`url(#${leaf})`} />
      <path className="tl-mark__leaf tl-mark__leaf--small" d="M32 40C24.5 40.5 19 36.5 17.5 29.5C25 28.5 31 32.5 32 40Z" fill="#5ede8e" />
    </svg>
  );
}
