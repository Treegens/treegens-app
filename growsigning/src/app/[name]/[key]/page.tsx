// A person's own link with a readable address: growsigning.com/<name>/<key> (src/server/personallink.ts). The key
// stands for that person's signing token, so this opens their signing page straight away, with nothing to pick or
// type first. A key that opens nothing answers like any page that does not exist, and lookups are counted for each
// internet address, the same limit as the share page's, so nobody can try keys one after another.
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { tokenOfPersonalLink, isPersonalKey } from '@/server/personallink';
import { rateLimit } from '@/server/util';
import { clientIp } from '@/server/router';
import { SHARE_LOOKUPS_PER_MINUTE } from '@/lib/policy';
import { isShareName } from '@/lib/sharename';

export const dynamic = 'force-dynamic';

type Props = { params: Promise<{ name: string; key: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> };

export const metadata: Metadata = { title: 'Open your document', robots: { index: false, follow: false, nocache: true }, referrer: 'no-referrer' };

// What the emails add to a link ("?mute=1" stops the reminders) goes on to the signing page as it came.
const KEPT = ['mute', 'embed', 'origin'];

export default async function PersonalLink({ params, searchParams }: Props) {
  const { name, key } = await params;
  if (!isShareName(name) || !isPersonalKey(key)) notFound();
  const h = await headers();
  const ip = clientIp(new Request('http://personal.invalid/', { headers: { 'x-forwarded-for': h.get('x-forwarded-for') || '' } }));
  try {
    if (ip && ip !== 'unknown') rateLimit(`share-look:${ip}`, SHARE_LOOKUPS_PER_MINUTE, 60_000);
    else rateLimit('share-look:everyone', SHARE_LOOKUPS_PER_MINUTE * 10, 60_000);
  } catch {
    notFound();
  }
  const token = tokenOfPersonalLink(name, key);
  if (!token) notFound();
  const q = await searchParams;
  const rest = new URLSearchParams();
  for (const k of KEPT) {
    const v = q[k];
    if (typeof v === 'string') rest.set(k, v);
  }
  redirect(`/sign/${token}${rest.size ? `?${rest}` : ''}`);
}
