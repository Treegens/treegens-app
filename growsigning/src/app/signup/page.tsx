import { AuthForm } from '@/components/AuthForm';
import { legalPagesOn } from '@/lib/legal';

export const metadata = { title: 'Create account' };

// LEGAL_PAGES is a setting of the running server: read it when the page is asked for.
export const dynamic = 'force-dynamic';

export default function Page() {
  return <AuthForm mode="signup" legal={legalPagesOn()} />;
}
