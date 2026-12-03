import type { MetadataRoute } from 'next';

// Pages that open a document, a form, an agreement or a help request for whoever holds the address are never for
// search engines (privacy-missed-3). The signing page also says so itself (src/app/sign/[token]/layout.tsx).
export default function robots(): MetadataRoute.Robots {
  return {
    rules: [{ userAgent: '*', disallow: ['/sign/', '/f/', '/agree/', '/help/request/', '/api/', '/app/', '/embed/', '/in-person/', '/reset', '/verify-email', '/two-step-reset', '/change-email', '/archive-confirm', '/r/'] }],
  };
}
