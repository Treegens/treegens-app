import type { Metadata } from 'next';

// A signing link opens its document for whoever holds it: a search engine or a link preview that finds one must
// never list it or keep a copy (src/app/robots.ts says the same for every crawler that reads it).
export const metadata: Metadata = { robots: { index: false, follow: false, nocache: true, googleBot: { index: false, follow: false, noimageindex: true } } };
// No referrer is sent to other sites from here anyway: the whole site sends Referrer-Policy: same-origin (next.config.mjs).

export default function SignLayout({ children }: { children: React.ReactNode }) {
  return children;
}
