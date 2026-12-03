// Routes for running the product yourself. GET /api/health is for monitoring (src/server/selfhost.ts says what it
// checks and what it never says). It needs no login, because a monitor has none.
import { route, json } from './router.ts';
import { health } from './selfhost.ts';

// ?backup=1: a late off-site backup counts as a failure too (for an uptime monitor, not for the platform's restarts).
route('GET', '/health', (c) => {
  const h = health({ backup: c.q.get('backup') === '1' });
  return json(h, h.ok ? 200 : 503);
}, 'public');
