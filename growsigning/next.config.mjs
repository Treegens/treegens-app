// Kept in step with BASE_POLICY in src/proxy.ts (tests/security-audit-live.test.ts checks both).
// Scripts may only come from this site, and a page may only talk to this site: an injected <script src> from elsewhere
// does not run, and fetch, XHR and WebSocket cannot send a document to another host. Inline scripts and eval are still
// allowed: the framework writes inline scripts into pages that are built ahead of time, and pdf.js is loaded through
// new Function (src/components/PdfDoc.tsx). A policy with a nonce instead is the next step (docs/controls.md, 8.9).
const BASE_POLICY = "object-src 'none'; base-uri 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; connect-src 'self' blob: data:; worker-src 'self' blob:";
// Pages that open a document, a form, an agreement or a help request for whoever holds the address: never listed or
// kept by a search engine, whichever crawler finds them (src/app/robots.ts asks the same of crawlers that read it).
const PRIVATE = ['/sign/:path*', '/f/:path*', '/app/:path*', '/embed/:path*', '/agree/:path*', '/check/:path*', '/help/request/:path*', '/api/:path*',
  '/in-person/:path*', '/r/:path*', '/reset', '/verify-email', '/two-step-reset', '/change-email', '/archive-confirm'];

/** @type {import('next').NextConfig} */
export default {
  // Lets several dev servers run side by side on one checkout (each with its own NEXT_DIST_DIR).
  distDir: process.env.NEXT_DIST_DIR || '.next',
  serverExternalPackages: ['pdf-lib', '@pdf-lib/fontkit', 'nodemailer', 'pdfjs-dist'],
  poweredByHeader: false,
  async headers() {
    return [{
      source: '/:path*',
      headers: [
        { key: 'X-Content-Type-Options', value: 'nosniff' },
        { key: 'Referrer-Policy', value: 'same-origin' },
        { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
        // Browsers that have seen this site once use https for it for two years, so nobody on the same network can
        // answer a typed address over plain http with a page of their own. "preload" waits for the owner (docs/controls.md).
        { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains' },
        { key: 'Permissions-Policy', value: 'camera=(self), microphone=(), geolocation=(), payment=(), usb=(), browsing-topics=()' },
        // What no page here ever needs: plugins (object, embed) and a <base> that moves where relative links go; and
        // where scripts may come from and whom a page may talk to (BASE_POLICY above). The pages below that set
        // frame-ancestors repeat all of it, so whichever header a browser is given, every rule is in it.
        { key: 'Content-Security-Policy', value: BASE_POLICY },
        // A page opened from another site gets no handle on this one, and the other way round. Sign-in with Google or
        // Microsoft and payment go by redirect, not by pop-up, so nothing here needs one.
        { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
      ],
    }, {
      // Answers of the API (documents, PDFs, JSON) cannot be pulled into another site's page as a picture, a script or
      // a media file. /api/public/ is left out: the click-to-agree script on customers' own websites reads it.
      source: '/api/:path((?!public/).*)',
      headers: [{ key: 'Cross-Origin-Resource-Policy', value: 'same-origin' }],
    },
    ...PRIVATE.map((source) => ({ source, headers: [{ key: 'X-Robots-Tag', value: 'noindex, nofollow, noarchive' }] })),
    {
      // Click-to-agree terms are made to be shown in a frame on a customer's own website (public/clickwrap.js). A
      // browser that sees frame-ancestors ignores X-Frame-Options, so only these pages may be framed, by any site, and
      // only with ?embed=1: the page then records the acceptance as made through a frame. Without it a page framed
      // elsewhere would be recorded as our own page, so it may not be framed at all (the rule below).
      // What a frame can and cannot guarantee is said in src/lib/clickwrap.ts (EMBED_CAN, EMBED_CANNOT).
      source: '/agree/:path*',
      has: [{ type: 'query', key: 'embed', value: '1' }],
      headers: [{ key: 'Content-Security-Policy', value: `frame-ancestors *; ${BASE_POLICY}` }],
    }, {
      source: '/agree/:path*',
      missing: [{ type: 'query', key: 'embed', value: '1' }],
      headers: [{ key: 'Content-Security-Policy', value: `frame-ancestors 'self'; ${BASE_POLICY}` }],
    }];
  },
};
